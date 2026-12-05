/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * The shared response cache honours the response's own freshness lifetime.
 *
 * RFC 9111 s4.2.1 reads the lifetime from s-maxage, then max-age, then
 * Expires; s4.2.4 forbids serving a stale response, and must-revalidate
 * (s5.2.2.2) forbids it without revalidation, which this cache cannot do. So a
 * response that is stale on arrival (max-age=0, s-maxage=0, Expires: 0) is
 * never stored, and an entry never outlives the lifetime the response states.
 * ADR-0020's opt-in for a response to an authorised request (public /
 * s-maxage / must-revalidate) is unchanged for a response that is still fresh
 * - the positive control below pins it.
 *
 * Real dispatch through the TestClient front controller, real tokens, the real
 * cache backend. Case names match tina4-python, tina4-php and tina4-ruby.
 * Run with: npx tsx test/responseCacheFreshness.test.ts
 */
import { TestClient, defaultRouter, getToken, responseCache, clearCache } from "../packages/core/src/index.ts";

let passed = 0;
let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (ok) { passed++; console.log(`  PASS ${name}`); }
  else { failed++; console.error(`  FAIL ${name} ${detail}`); }
}

/** A secured, cached route whose body names the caller. */
function route(name: string, headers: Record<string, string>): string {
  const path = `/rcf/${name}`;
  defaultRouter.get(path, async (req: any, res: any) => {
    for (const [key, value] of Object.entries(headers)) res.header(key, value);
    return res.json({ page_for: req.user?.sub ?? null });
  }).secure().middleware(responseCache({ ttl: 60 }));
  return path;
}

const client = new TestClient();
// One token per user: a cached entry is served to the same credential only
// (ADR-0020 rule 1 as amended 2026-12-05).
const tokens = new Map<string, string>();
const as = (user: string) => {
  if (!tokens.has(user)) tokens.set(user, getToken({ sub: user }, 600));
  return { headers: { Authorization: `Bearer ${tokens.get(user)}` } };
};
// The store is written as the response ends; give it a tick to land.
const settle = () => new Promise((resolve) => setTimeout(resolve, 50));
const pageFor = async (path: string, user: string) => {
  const r = await client.get(path, as(user));
  await settle();
  return { status: r.status, body: r.json() as any, cache: r.headers["x-cache"] ?? r.headers["X-Cache"] };
};

console.log("=== Response cache freshness (Node) ===");
await clearCache();
try {
  const stale: Array<[string, Record<string, string>]> = [
    ["max-age-zero-must-revalidate", { "Cache-Control": "max-age=0, must-revalidate" }],
    ["public-max-age-zero", { "Cache-Control": "public, max-age=0" }],
    ["s-maxage-zero", { "Cache-Control": "s-maxage=0" }],
    ["public-expires-zero", { "Cache-Control": "public", Expires: "0" }],
  ];
  for (const [name, headers] of stale) {
    const path = route(name, headers);
    const first = await pageFor(path, "alice");
    const second = await pageFor(path, "bob");
    check(`response cache does not store a response that is stale on arrival (${name})`,
      first.body?.page_for === "alice" && second.status === 200 && second.body?.page_for === "bob",
      `first=${JSON.stringify(first.body)} second=${JSON.stringify(second.body)}`);
  }
  {
    const path = route("s-maxage-one", { "Cache-Control": "public, s-maxage=1" });
    const first = await pageFor(path, "alice");
    const fresh = await pageFor(path, "alice");
    await new Promise((resolve) => setTimeout(resolve, 1300));
    const later = await pageFor(path, "alice");
    check("response cache keeps an entry no longer than its own lifetime",
      first.cache === "MISS" && fresh.cache === "HIT" && later.cache === "MISS",
      `first=${first.cache} fresh=${fresh.cache} later=${later.cache}`);
  }
  {
    const path = route("public-fresh", { "Cache-Control": "public, max-age=60" });
    const first = await pageFor(path, "alice");
    const second = await pageFor(path, "alice");
    check("response cache still serves a fresh public response",
      first.body?.page_for === "alice" && second.body?.page_for === "alice" && second.cache === "HIT",
      `second=${JSON.stringify(second.body)} cache=${second.cache}`);
  }
} finally {
  await clearCache();
}
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
