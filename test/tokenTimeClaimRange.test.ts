/*
 * Copyright (c) 2026 Code Infinity
 * SPDX-License-Identifier: MPL-2.0
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */

/**
 * Token time claims beyond the integer range, the same cases in all four
 * frameworks: the number is compared as it is. A far-future nbf keeps the token
 * not-yet-valid, a far-future exp keeps it valid, and a claim that is not a
 * finite number is refused (401, never 500). Real HMAC tokens signed with the
 * application secret, through the real dispatch (TestClient).
 *
 * Run with: npx tsx test/tokenTimeClaimRange.test.ts
 */
import { createHmac } from "node:crypto";
import { TestClient, defaultRouter, validToken } from "../packages/core/src/index.ts";

const SECRET = "token-time-claims-secret-0123456789abcdef";
process.env.TINA4_SECRET = SECRET;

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

const b64 = (s: string): string => Buffer.from(s).toString("base64url");
const sign = (payloadJson: string): string => {
  const input = b64('{"alg":"HS256","typ":"JWT"}') + "." + b64(payloadJson);
  return input + "." + createHmac("sha256", SECRET).update(input).digest("base64url");
};

defaultRouter.get("/claims/secure", async (_req: any, res: any) => res.json({ ok: true })).secure();

async function run(): Promise<void> {
  console.log("=== Token time claims beyond the integer range ===\n");
  const client = new TestClient();
  const later = Math.floor(Date.now() / 1000) + 600;
  const cases: Array<[string, string, boolean]> = [
    ["nbf just past the integer range", `{"sub":"u","exp":${later},"nbf":9300000000000000000}`, false],
    ["nbf 1e20", `{"sub":"u","exp":${later},"nbf":1e20}`, false],
    ["nbf infinite", `{"sub":"u","exp":${later},"nbf":1e400}`, false],
    ["exp just past the integer range", '{"sub":"u","exp":9300000000000000000}', true],
    ["exp 1e20", '{"sub":"u","exp":1e20}', true],
    ["exp a 20 digit integer", '{"sub":"u","exp":99999999999999999999}', true],
    ["exp infinite", '{"sub":"u","exp":1e400}', false],
    ["exp negative infinite", '{"sub":"u","exp":-1e400}', false],
  ];
  for (const [name, payload, accepted] of cases) {
    const token = sign(payload);
    const status = (await client.get("/claims/secure", { headers: { Authorization: `Bearer ${token}` } })).status;
    check(`a time claim beyond the integer range is compared as it is: ${name}`,
      (validToken(token) !== null) === accepted && status === (accepted ? 200 : 401), `got ${status}`);
  }
  console.log(`\nResults: ${passed} passed, ${failed} failed\n`);
  defaultRouter.clear();
  process.exit(failed > 0 ? 1 : 0);
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
