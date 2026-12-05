/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * Tests for the inline testing framework itself.
 *
 * This file lived at tests/test_testing.ts, outside the directory test/run-all.ts
 * scans, so it never ran: it imported assertEqual/assertRaises/... long after
 * 3.13.99 renamed them to expect*, and nothing noticed. Moved into test/ (and
 * guarded by test/noStrayTestFiles.test.ts) so it is counted like any other file.
 */

import {
  tests, expectEqual, expectRaises, expectTrue, expectFalse,
  runAll, reset,
} from "../packages/core/src/testing.ts";

// ── Functions under test ───────────────────────────────────────────

const add = tests(
  expectEqual([5, 3], 8),
  expectEqual([0, 0], 0),
  expectEqual([-1, 1], 0),
)(function add(a: unknown, b: unknown): number {
  return (a as number) + (b as number);
});

const upper = tests(
  expectEqual(["hello"], "HELLO"),
  expectEqual(["World"], "WORLD"),
)(function upper(s: unknown): string {
  return (s as string).toUpperCase();
});

const addSafe = tests(
  expectRaises(Error, [null]),
  expectEqual([5, 3], 8),
)(function addSafe(a: unknown, b: unknown = null): number {
  if (b === null) throw new Error("b required");
  return (a as number) + (b as number);
});

const isTruthy = tests(
  expectTrue([10]),
  expectTrue([1]),
  expectFalse([0]),
  expectFalse([""]),
)(function isTruthy(value: unknown): boolean {
  return Boolean(value);
});

// ── Run and verify ─────────────────────────────────────────────────

const results = runAll({ quiet: true });

const errors: string[] = [];
let passed = 0;
function check(ok: boolean, message: string): void {
  if (ok) passed++;
  else errors.push(message);
}

check(!(results.passed !== 11), `expected 11 passed, got ${results.passed}`);
check(!(results.failed !== 0), `expected 0 failed, got ${results.failed}`);
check(!(results.errors !== 0), `expected 0 errors, got ${results.errors}`);
check(!(results.details.length !== 11), `expected 11 details, got ${results.details.length}`);

for (const d of results.details) {
  check(d.status === "passed", `expected passed, got ${d.status} for ${d.name}`);
}

// ── Test deliberate failure ────────────────────────────────────────

reset();

tests(
  expectEqual([1, 1], 999),
)(function badAdd(a: unknown, b: unknown): number {
  return (a as number) + (b as number);
});

const failResults = runAll({ quiet: true });

check(!(failResults.failed !== 1), `expected 1 failed for badAdd, got ${failResults.failed}`);
check(!(failResults.passed !== 0), `expected 0 passed for badAdd, got ${failResults.passed}`);

// ── Test error reporting ───────────────────────────────────────────

reset();

tests(
  expectEqual([1], 1),
)(function willCrash(_a: unknown): number {
  throw new Error("boom");
});

const errorResults = runAll({ quiet: true });

check(!(errorResults.errors !== 1), `expected 1 error for willCrash, got ${errorResults.errors}`);

// ── Report ─────────────────────────────────────────────────────────

for (const e of errors) console.log(`  FAIL ${e}`);
// The summary line test/run-all.ts reads (test/_testSummary.ts).
console.log(`
Results: ${passed} passed, ${errors.length} failed`);
process.exitCode = errors.length === 0 ? 0 : 1;
