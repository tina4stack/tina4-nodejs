/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * Every test file lives where test/run-all.ts looks for it.
 *
 * run-all.ts runs `test/*.test.ts` (top level) plus test/integration.ts. A test
 * file anywhere else is excluded before it is counted: it never runs, never
 * fails, and nothing reports it missing. Two were found that way -
 * packages/core/src/mcp.test.ts (76 cases, also shipped in the npm package via
 * packages/core/src/**) and tests/test_testing.ts, which had been dead since
 * 3.13.99 renamed the assert* helpers it imported. This file fails the run if
 * another one appears.
 *
 * Run with: npx tsx test/noStrayTestFiles.test.ts
 */
import { readdirSync } from "node:fs";
import { join, relative, sep } from "node:path";

const repoRoot = join(import.meta.dirname, "..");
const testDir = join(repoRoot, "test");

/** Directories that never hold this repo's own tests. */
const SKIP_DIRS = new Set(["node_modules", ".git", "dist", ".tmp-home"]);
/** Fixture trees: test inputs, never run as tests themselves. */
const FIXTURE_DIRS = [join(testDir, "fixtures")];

const TEST_NAME = /(\.test|\.spec)\.(ts|mts|js|mjs)$|^test_.*\.(ts|js)$/;

let pass = 0;
let fail = 0;
function assert(name: string, ok: boolean, detail = ""): void {
  if (ok) {
    pass++;
    console.log(`  \x1b[32mPASS\x1b[0m ${name}`);
  } else {
    fail++;
    console.log(`  \x1b[31mFAIL\x1b[0m ${name} ${detail}`);
  }
}

function findTestFiles(dir: string, out: string[]): void {
  if (FIXTURE_DIRS.includes(dir)) return;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory()) {
      if (!SKIP_DIRS.has(e.name)) findTestFiles(join(dir, e.name), out);
    } else if (e.isFile() && TEST_NAME.test(e.name)) {
      out.push(join(dir, e.name));
    }
  }
}

console.log("=== No stray test files ===\n");

const found: string[] = [];
findTestFiles(repoRoot, found);
const stray = found
  .filter((f) => !(join(f, "..") === testDir && f.endsWith(".test.ts")))
  .map((f) => relative(repoRoot, f).split(sep).join("/"));

assert(
  "every test file is a top-level test/*.test.ts that run-all.ts runs",
  stray.length === 0,
  `- outside the runner's reach: ${stray.join(", ")}`,
);
// The scan itself must see the suite, or a broken walk would pass vacuously.
assert(
  "the scan finds the suite's own test files",
  found.some((f) => f === join(testDir, "noStrayTestFiles.test.ts")) && found.length > 400,
  `found ${found.length}`,
);

console.log(`\nResults: ${pass} passed, ${fail} failed`);
process.exitCode = fail > 0 ? 1 : 0;
