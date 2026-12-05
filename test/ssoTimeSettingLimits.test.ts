/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * TINA4_SSO_CLOCK_SKEW and TINA4_SSO_JWKS_MAX_AGE, the same rule in all four
 * frameworks: plain ASCII digits (surrounding blanks allowed), at most 300 and
 * 86400 seconds. Anything else fails configuration with an error naming the
 * variable. A huge leeway used to be accepted and switched the ID token's
 * expiry check off. Configuration only: nothing here contacts a provider.
 *
 * Run with: npx tsx test/ssoTimeSettingLimits.test.ts
 */
import { Sso, SsoError } from "../packages/core/src/index.ts";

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

const BASE = { issuer: "http://127.0.0.1:9", clientId: "app", clientSecret: "s", redirectUri: "http://127.0.0.1:7148/auth/callback" };
const SETTINGS: Array<[string, "clockSkew" | "jwksMaxAge", number]> = [
  ["TINA4_SSO_CLOCK_SKEW", "clockSkew", 300], ["TINA4_SSO_JWKS_MAX_AGE", "jwksMaxAge", 86400]];
for (const [name] of SETTINGS) delete process.env[name];

function refusal(make: () => unknown): string {
  try { make(); return "accepted"; } catch (error) {
    return error instanceof SsoError ? (error as Error).message : `${(error as Error).name}: ${(error as Error).message}`;
  }
}

console.log("=== SSO time setting limits ===\n");

check("the ceilings are 300 and 86400", Sso.MAX_CLOCK_SKEW === 300 && Sso.MAX_JWKS_MAX_AGE === 86400);

for (const [name, option, ceiling] of SETTINGS) {
  for (const value of [String(ceiling + 1), "99999999999999999999", "-1", "+60", "6_0", "60s", "1e3",
    "６０", "٦٠", "", " 60", "60 ", " 45 "]) {
    process.env[name] = value;
    const fromEnv = refusal(() => new Sso(BASE));
    delete process.env[name];
    const fromOption = refusal(() => new Sso({ ...BASE, [option]: value }));
    check(`${name}=${JSON.stringify(value)} fails configuration`, fromEnv.includes(name) && fromOption.includes(name),
      `${fromEnv} / ${fromOption}`);
  }
  const above = refusal(() => new Sso({ ...BASE, [option]: ceiling + 1 }));
  check(`an argument above the ceiling of ${name} fails configuration`, above.includes(name), above);
  for (const [text, expected] of [["0", 0], ["45", 45], [String(ceiling), ceiling]] as Array<[string, number]>) {
    process.env[name] = text;
    const fromEnv = new Sso(BASE)[option];
    delete process.env[name];
    const fromOption = new Sso({ ...BASE, [option]: expected })[option];
    check(`${name}=${JSON.stringify(text)} is accepted`, fromEnv === expected && fromOption === expected, `${fromEnv}/${fromOption}`);
  }
}

const defaults = new Sso(BASE);
check("the defaults are unchanged", defaults.clockSkew === 60 && defaults.jwksMaxAge === 3600);

console.log(`\nResults: ${passed} passed, ${failed} failed\n`);
process.exit(failed > 0 ? 1 : 0);
