/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * A field's pattern must match the WHOLE value (owner ruling, 2026-12-30).
 *
 * Measured on 3.13.174: Node's RegExp.test found a match anywhere, so "abc"
 * took "xabc" and "abcx", and "a|b" took "ab". Python matched from the start
 * only. The same table runs in all four:
 *   tina4-python/tests/test_regex_full_match.py
 *   tina4-php/tests/RegexFullMatchTest.php
 *   tina4-ruby/spec/regex_full_match_spec.rb
 * Pure logic over the real Validator and ORM, plus a real SQLite save.
 *
 * Run with: npx tsx test/regexFullMatch.test.ts
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Validator } from "../packages/core/src/index.ts";
import { matchesWhole, wholeRegExp } from "../packages/core/src/validator.ts";
import { BaseModel, initDatabase, getAdapter, adapterQuery, closeDatabase } from "../packages/orm/src/index.ts";
import { exitOnceDrained } from "../packages/core/src/server.ts";
import { generate } from "../packages/swagger/src/generator.ts";

let pass = 0;
let fail = 0;
function check(name: string, condition: boolean, detail = ""): void {
  if (condition) { pass++; console.log(`  \x1b[32mPASS\x1b[0m ${name}`); }
  else { fail++; console.log(`  \x1b[31mFAIL\x1b[0m ${name} ${detail}`); }
}

// [pattern, value, matches] - the same rows, the same answers, in all four.
const TABLE: Array<[string, string, boolean]> = [
  ["abc", "abc", true], ["abc", "xabc", false], ["abc", "abcx", false],
  ["abc", "a", false], ["abc", "ab", false],
  ["^abc", "abc", true], ["^abc", "xabc", false], ["^abc", "abcx", false],
  ["^abc", "a", false], ["^abc", "ab", false],
  ["abc$", "abc", true], ["abc$", "xabc", false], ["abc$", "abcx", false],
  ["abc$", "a", false], ["abc$", "ab", false],
  ["a|b", "abc", false], ["a|b", "xabc", false], ["a|b", "abcx", false],
  ["a|b", "a", true], ["a|b", "ab", false],
  // the other branch of an alternation is whole too
  ["a|b", "b", true],
  // an already-anchored pattern still works
  ["^abc$", "abc", true],
  // a trailing newline can't slip past $
  ["abc$", "abc\n", false],
  ["^abc$", "abc\n", false],
  // nor can a second line slip past ^ and $
  ["^abc$", "abc\nabc", false],
];

function validatorAccepts(pattern: RegExp | string, value: string): boolean {
  return new Validator({ code: value }).regex("code", pattern).isValid();
}

function ormAccepts(pattern: string, value: string): boolean {
  class FullMatchCode extends BaseModel {
    static tableName = "fullmatch_code";
    static fields = {
      id: { type: "integer" as const, primaryKey: true, autoIncrement: true },
      code: { type: "string" as const, pattern },
    };
  }
  return new FullMatchCode({ code: value }).validate().length === 0;
}

const show = (s: string): string => JSON.stringify(s);

console.log("--- the validator regex rule matches the whole value ---");
for (const [pattern, value, matches] of TABLE) {
  const got = validatorAccepts(pattern, value);
  check(`the validator regex rule matches the whole value: ${show(pattern)} ${show(value)}`,
    got === matches, `got ${got}`);
}

console.log("\n--- an orm field pattern matches the whole value ---");
for (const [pattern, value, matches] of TABLE) {
  const got = ormAccepts(pattern, value);
  check(`an orm field pattern matches the whole value: ${show(pattern)} ${show(value)}`,
    got === matches, `got ${got}`);
}

console.log("\n--- the rest ---");
check("the old partial match is still available by writing it",
  validatorAccepts(".*abc.*", "xabcx") && ormAccepts(".*abc.*", "xabcx"));

check("a pattern keeps its flags",
  validatorAccepts(/ABC/i, "abc") && !validatorAccepts(/ABC/i, "abcx") &&
  ormAccepts("[A-Z]+", "ABC") && !validatorAccepts(/^abc$/m, "abc\nabc"));

check("a RegExp's own line anchors don't let a second line through",
  validatorAccepts(/^abc$/m, "abc") && !validatorAccepts(/^abc$/m, "xyz\nabc") &&
  !matchesWhole(/abc/s, "abc\n"));

{
  // g and y keep lastIndex between calls; a reused RegExp must answer the same every time.
  const sticky = /abc/g;
  const answers = [matchesWhole(sticky, "abc"), matchesWhole(sticky, "abc"), matchesWhole(sticky, "abc")];
  check("a global or sticky pattern answers the same every time",
    answers.every((a) => a) && !wholeRegExp(/abc/gy).flags.includes("g") && !wholeRegExp(/abc/gy).flags.includes("y"),
    JSON.stringify(answers));
}

check("a unicode pattern keeps its u flag",
  matchesWhole(/\p{L}{2}/u, "éé") && !matchesWhole(/\p{L}{2}/u, "ééé"));

{
  // JSON Schema's pattern matches anywhere, so the field's whole-value rule is
  // published as ^(?:pattern)$ and a client validates what the server accepts.
  const spec = generate(
    [{ method: "POST", pattern: "/api/fullmatch", handler: async () => {} }],
    [{
      tableName: "fullmatch_doc", className: "FullMatchDoc",
      fields: {
        id: { type: "integer", primaryKey: true, autoIncrement: true },
        code: { type: "string", pattern: "a|b" },
        anchored: { type: "string", pattern: "^abc$" },
        free: { type: "string" },
      },
    }],
  );
  const props = (spec.components?.schemas as any)?.FullMatchDoc?.properties ?? {};
  const published = new RegExp(props.code?.pattern ?? "");
  const answers = ["a", "b", "ab", "xa"].map((v) => [published.test(v), validatorAccepts("a|b", v)]);
  check("swagger publishes a field pattern anchored",
    JSON.stringify(props.code) === JSON.stringify({ type: "string", pattern: "^(?:a|b)$" }) &&
    JSON.stringify(props.anchored) === JSON.stringify({ type: "string", pattern: "^(?:^abc$)$" }) &&
    props.free?.pattern === undefined &&
    JSON.stringify(answers) === JSON.stringify([[true, true], [true, true], [false, false], [false, false]]),
    JSON.stringify({ props, answers }));
}

async function main(): Promise<void> {
  const tmpDir = mkdtempSync(join(tmpdir(), "tina4-fullmatch-"));
  await initDatabase({ url: `sqlite:///${join(tmpDir, "fullmatch.db")}` });
  try {
    class FullMatchSave extends BaseModel {
      static tableName = "fullmatch_save";
      static fields = {
        id: { type: "integer" as const, primaryKey: true, autoIncrement: true },
        code: { type: "string" as const, pattern: "[A-Z]{3}" },
      };
    }
    await FullMatchSave.createTable();
    const bad = await new FullMatchSave({ code: "ABCD" }).save();
    const good = await new FullMatchSave({ code: "ABC" }).save();
    const rows = (await adapterQuery(getAdapter(), `SELECT code FROM "fullmatch_save"`)) as Array<{ code: string }>;
    check("a partly matching value never reaches the database",
      bad === false && good !== false && JSON.stringify(rows.map((r) => r.code)) === '["ABC"]',
      JSON.stringify({ bad, rows }));
  } finally {
    closeDatabase();
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

main().then(() => {
  console.log(`\n${pass} passed, ${fail} failed`);
  exitOnceDrained(fail > 0 ? 1 : 0);
}).catch((err) => {
  console.error(err);
  exitOnceDrained(1);
});
