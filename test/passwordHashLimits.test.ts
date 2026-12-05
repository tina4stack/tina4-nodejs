/*
 * Copyright (c) 2026 Code Infinity
 * SPDX-License-Identifier: MPL-2.0
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */

/**
 * Stored password hashes: the iteration count, the same rule in all four
 * frameworks (real PBKDF2, no doubles):
 *
 *   - The count is plain ASCII digits and a whole number from 1 to
 *     MAX_PASSWORD_ITERATIONS (5,000,000). Anything else - a sign, a blank, an
 *     underscore, other scripts' digits, trailing text, a count above the
 *     ceiling - is refused before any hashing work, so a stored value can never
 *     make one check run for minutes.
 *   - hashPassword refuses to write a count outside the same range.
 *
 * The spelling list is the shared one: the Python, PHP and Ruby suites carry
 * the same values.
 *
 * Run with: npx tsx test/passwordHashLimits.test.ts
 */
import { pbkdf2Sync } from "node:crypto";
import { hashPassword, checkPassword, MAX_PASSWORD_ITERATIONS } from "../packages/core/src/index.ts";

const PASSWORD = "secret123";
const SALT = "abcd";
const CEILING = 5_000_000;

let passed = 0;
let failed = 0;
function check(label: string, condition: boolean, detail = ""): void {
  if (condition) {
    passed++;
    console.log(`  \x1b[32mPASS\x1b[0m ${label}`);
  } else {
    failed++;
    console.log(`  \x1b[31mFAIL\x1b[0m ${label} ${detail}`);
  }
}

/** A stored hash whose count field reads countText and whose digest is the real PBKDF2 at `iterations`. */
function stored(countText: string, iterations: number): string {
  const digest = pbkdf2Sync(PASSWORD, SALT, iterations, 32, "sha256").toString("hex");
  return `pbkdf2_sha256$${countText}$${SALT}$${digest}`;
}

function throwsRange(fn: () => unknown): string {
  try { fn(); return "no error"; } catch (error) {
    return error instanceof RangeError ? (error as Error).message : `${(error as Error).name}: ${(error as Error).message}`;
  }
}

console.log("=== Password hash iteration limits ===\n");

check("the ceiling is five million", MAX_PASSWORD_ITERATIONS === CEILING, String(MAX_PASSWORD_ITERATIONS));

for (const spelling of ["+1000", " 1000", "1000 ", "1000\n", "1_000",
  "１０００", "١٠٠٠",
  "1000abc", "0x3e8", "1e3", "0", "-5", "abc", "",
  "2147483647", "99999999999999999999"]) {
  check(`an iteration count of ${JSON.stringify(spelling)} is refused`,
    checkPassword(PASSWORD, stored(spelling, 1000)) === false);
}

for (const spelling of ["1000", "01000"]) {
  check(`a plain digit count of ${JSON.stringify(spelling)} still verifies`,
    checkPassword(PASSWORD, stored(spelling, 1000)) === true);
}

check("a count at the ceiling still verifies", checkPassword(PASSWORD, stored(String(CEILING), CEILING)) === true);
check("a count above the ceiling is refused even with the right digest",
  checkPassword(PASSWORD, stored(String(CEILING + 1), CEILING + 1)) === false);

for (const iterations of [0, -1, CEILING + 1, 1.5]) {
  const message = throwsRange(() => hashPassword(PASSWORD, SALT, iterations));
  check(`hashPassword refuses an iteration count of ${iterations}`,
    message === "iterations must be a whole number from 1 to 5000000", message);
}

const hashed = hashPassword(PASSWORD);
check("hashPassword still writes the default count",
  hashed.split("$")[1] === "260000" && checkPassword(PASSWORD, hashed) === true, hashed);

console.log(`\nResults: ${passed} passed, ${failed} failed\n`);
process.exit(failed > 0 ? 1 : 0);
