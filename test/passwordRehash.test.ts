/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * needsRehash(): after checkPassword() accepts a password, a stored hash that
 * is not in the current pbkdf2_sha256$iterations$salt$hash form, or that uses
 * fewer iterations than new hashes, is replaced with hashPassword(). Node also
 * still verifies the "pbkdf2_sha256:iterations:salt:hash" form tina4-nodejs
 * 3.0.0 to 3.10.67 wrote, so those users still sign in and get rewritten.
 * Real PBKDF2, no test doubles. Case names match tina4-python, tina4-php and
 * tina4-ruby.
 *
 * Run with: npx tsx test/passwordRehash.test.ts
 */
import { hashPassword, checkPassword, needsRehash, Auth } from "../packages/core/src/index.ts";

let passed = 0;
let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (ok) { passed++; console.log(`  PASS ${name}`); }
  else { failed++; console.error(`  FAIL ${name} ${detail}`); }
}

console.log("=== Password rehash (Node) ===");

const hashed = hashPassword("secret12");
check("a new hash uses the dollar form",
  hashed.startsWith("pbkdf2_sha256$260000$") && !hashed.includes(":"), hashed);

check("a current hash needs no rehash", needsRehash(hashed) === false);

const weaker = hashPassword("secret12", undefined, 1000);
check("a hash with fewer iterations needs a rehash",
  checkPassword("secret12", weaker) && needsRehash(weaker) === true && needsRehash(weaker, 1000) === false);

const colon = hashed.replace(/\$/g, ":");
check("a colon hash still verifies", checkPassword("secret12", colon) && !checkPassword("wrong", colon));
check("a colon hash needs a rehash", needsRehash(colon) === true);

const notCurrent = [colon, "", "plain-text", "md5$1$a$b", "pbkdf2_sha256$x$salt$hash", "pbkdf2_sha256$260000$$hash"];
check("a hash that is not in the current form needs a rehash",
  notCurrent.every((stored) => needsRehash(stored) === true),
  JSON.stringify(notCurrent.filter((stored) => !needsRehash(stored))));

// The upgrade pattern a sign-in follows: verify, then rewrite in the "$" form.
let stored = colon;
if (checkPassword("secret12", stored) && needsRehash(stored)) stored = hashPassword("secret12");
check("a sign-in that verifies a colon hash rewrites it in the dollar form",
  stored.startsWith("pbkdf2_sha256$") && !needsRehash(stored) && checkPassword("secret12", stored));

check("Auth.needsRehash is the same helper", Auth.needsRehash === needsRehash);

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
