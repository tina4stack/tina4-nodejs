/*
 * Copyright (c) 2026 Code Infinity
 * SPDX-License-Identifier: MPL-2.0
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */

/**
 * Block output is text, never template code
 * (fixtures/frond_block_output_contract.json, the same file in all four
 * frameworks). Real engine, real template files.
 *
 * Run with: npx tsx test/frondBlockOutputContract.test.ts
 */
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Frond } from "../packages/frond/src/index.ts";
import { removeTempDir } from "./_tempDir.ts";

interface Case {
  name: string;
  templates: Record<string, string>;
  render: string;
  data: Record<string, unknown>;
  expected?: string;
  contains?: string;
  refresh?: { fragment: string; data: Record<string, unknown>; expected: string };
}
const cases = JSON.parse(readFileSync(new URL("./fixtures/frond_block_output_contract.json", import.meta.url), "utf-8")).cases as Case[];
const root = mkdtempSync(join(tmpdir(), "tina4-frond-blocks-"));

let passed = 0;
let failed = 0;
function assert(name: string, condition: boolean, detail = ""): void {
  if (condition) { passed++; console.log(`  \x1b[32mPASS\x1b[0m ${name}`); } else { failed++; console.log(`  \x1b[31mFAIL\x1b[0m ${name} ${detail}`); }
}

for (const [index, one] of cases.entries()) {
  const dir = join(root, String(index));
  mkdirSync(dir);
  for (const [name, source] of Object.entries(one.templates)) writeFileSync(join(dir, name), source);
  const engine = new Frond(dir);
  for (const attempt of ["first", "cached"]) {
    const output = engine.render(one.render, one.data);
    const holds = one.expected !== undefined ? output === one.expected : output.includes(one.contains!);
    assert(`block output is text, never template code: ${one.name} (${attempt})`, holds, output);
  }
  if (one.refresh) {
    const output = Frond.renderLive(one.refresh.fragment, one.refresh.data);
    assert(`the live region refreshes from the block's source: ${one.name}`, output === one.refresh.expected, String(output));
  }
}

removeTempDir(root);
console.log(`\n  Results: ${passed} passed, ${failed} failed\n`);
process.exit(failed > 0 ? 1 : 0);
