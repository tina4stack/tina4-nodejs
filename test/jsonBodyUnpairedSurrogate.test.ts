/*
 * Copyright (c) 2026 Code Infinity
 * SPDX-License-Identifier: MPL-2.0
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */

/**
 * A JSON body whose text escapes half of a surrogate pair (\ud800 with no low
 * half, or a lone \udc00) holds no valid text, so it is read as malformed JSON:
 * req.body is the raw string, as for any other body that does not parse. The
 * same cases run in all four frameworks. Before, the value reached the route
 * and was turned into U+FFFD wherever it was encoded, so two different such
 * passwords (and a real U+FFFD) hashed the same. Real dispatch through
 * TestClient.
 *
 * Run with: npx tsx test/jsonBodyUnpairedSurrogate.test.ts
 */
import { TestClient, defaultRouter } from "../packages/core/src/index.ts";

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

defaultRouter.post("/json/signup", async (req: any, res: any) => {
  const body = req.body;
  if (!body || typeof body !== "object" || Array.isArray(body)) return res.json({ parsed: false, raw: body }, 400);
  return res.json({ parsed: true, body });
}).noAuth();

async function run(): Promise<void> {
  console.log("=== JSON body with an unpaired surrogate escape ===\n");
  const client = new TestClient();
  const post = (text: string) => client.post("/json/signup", { body: text, headers: { "Content-Type": "application/json" } });

  const unpaired: Array<[string, string]> = [
    ["lone high", '{"password":"\\ud800"}'],
    ["lone low", '{"password":"a\\udfffb"}'],
    ["high then not low", '{"password":"\\ud800\\u0041"}'],
    ["in a key", '{"\\ud800":"key"}'],
    ["nested", '{"a":[{"b":"\\udbff"}]}'],
  ];
  for (const [name, text] of unpaired) {
    const r = await post(text);
    const json = r.json() as any;
    check(`a JSON body with an unpaired surrogate is read as malformed: ${name}`,
      r.status === 400 && json.parsed === false && json.raw === text, `got ${r.status} ${JSON.stringify(json)}`);
  }

  const valid: Array<[string, string, unknown]> = [
    ["a full pair", '{"password":"\\ud83d\\ude00"}', { password: "\u{1F600}" }],
    ["an escaped backslash", '{"password":"\\\\ud800"}', { password: "\\ud800" }],
    ["plain", '{"password":"ok"}', { password: "ok" }],
  ];
  for (const [name, text, expected] of valid) {
    const r = await post(text);
    const json = r.json() as any;
    check(`a JSON body with valid text still parses: ${name}`,
      r.status === 200 && json.parsed === true && JSON.stringify(json.body) === JSON.stringify(expected),
      `got ${r.status} ${JSON.stringify(json)}`);
  }

  console.log(`\nResults: ${passed} passed, ${failed} failed\n`);
  defaultRouter.clear();
  process.exit(failed > 0 ? 1 : 0);
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
