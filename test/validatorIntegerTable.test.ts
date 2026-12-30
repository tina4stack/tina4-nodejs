/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * Validator.integer follows the shapes conversion table (ADR-0124 decision 11).
 *
 * On 3.13.173 the four Validator.integer checks disagreed on 1.5, true, "0x1A",
 * "1_000" and "1e3". Node accepted "0x1A" and "1e3", because Number() reads
 * both, and with them "1.0", " 12", "12 ", [1] and whole numbers past
 * 9007199254740991. Every row of the whole-number table in shapes_contract.json
 * (case SHP-16) now gets the same answer from the Validator as from a shape,
 * with the same message. Pure logic over the fixture's rows; nothing mocked.
 *
 * Run with: npx tsx test/validatorIntegerTable.test.ts
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Validator } from "../packages/core/src/validator.ts";

const FIXTURE = JSON.parse(readFileSync(join(import.meta.dirname, "fixtures", "shapes_contract.json"), "utf8"));
const TABLE = FIXTURE.invariants.flatMap((inv: any) => inv.cases).find((c: any) => c.id === "SHP-16").given;

let pass = 0;
let fail = 0;
function check(name: string, condition: boolean, detail = ""): void {
  if (condition) {
    console.log(`  \x1b[32mPASS\x1b[0m ${name}`);
    pass++;
  } else {
    console.log(`  \x1b[31mFAIL\x1b[0m ${name} ${detail}`);
    fail++;
  }
}

const errors = (value: unknown) => new Validator({ value }).integer("value").errors();
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

console.log("=== Validator.integer follows the shapes conversion table (SHP-16) ===\n");

for (const row of TABLE.accepted) {
  const got = errors(row.in);
  check(`passes ${JSON.stringify(row.in)}, which the table accepts`, got.length === 0, JSON.stringify(got));
}
for (const row of TABLE.refused) {
  const got = errors(row.in);
  check(`refuses ${JSON.stringify(row.in)} with "${row.problem}"`,
    same(got, [{ field: "value", message: row.problem }]), JSON.stringify(got));
}
for (const value of [1.5, true, "0x1A", "1_000", "1e3"]) {
  const got = errors(value);
  check(`refuses ${JSON.stringify(value)}, one of the five the frameworks disagreed on`,
    same(got, [{ field: "value", message: "value must be an integer" }]), JSON.stringify(got));
}
for (const row of TABLE.not_given) {
  // Owner, 2026-12-30: empty text is a field left out in shapes only.
  const got = errors(row.in);
  check(`still refuses ${JSON.stringify(row.in)}, which only a shape reads as not given`,
    same(got, [{ field: "value", message: row.converter_refuses }]), JSON.stringify(got));
}
check("refuses a thousand digits with the range words, never Infinity",
  same(errors("9".repeat(1000)), [{ field: "value", message: "value must be at most 9007199254740991" }]) &&
  same(errors(`-${"9".repeat(1000)}`), [{ field: "value", message: "value must be at least -9007199254740991" }]));
check("still skips a field that is not there, or is null",
  new Validator({}).integer("value").isValid() && new Validator({ value: null }).integer("value").isValid());

console.log(`\n  Results: ${pass} passed, ${fail} failed\n`);
process.exit(fail > 0 ? 1 : 0);
