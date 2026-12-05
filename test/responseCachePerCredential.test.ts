/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * A cached response to a request with credentials is served to those credentials only.
 *
 * ADR-0020 rule 1, as amended on 2026-12-05: a response to a request that
 * carried credentials (a Bearer token, the API key, or a session cookie whose
 * session holds a signed-in identity) may still be stored when it says
 * `public`, `s-maxage` or `must-revalidate`, but it is stored under a hash of
 * those credentials. Another caller, anonymous or not, cannot build that key
 * and so never receives it. The raw credential is never part of a key.
 * Responses to anonymous requests keep the old rules, including being served to
 * a caller who happens to hold a token.
 *
 * Node has no app-wide slot for the function-style responseCache, so it is
 * attached to every route of one route group. Real dispatch through the front
 * controller by TestClient, real tokens, real sessions, the real cache backend.
 * Case names match tina4-python, tina4-php and tina4-ruby.
 */
import { TestClient, defaultRouter, getToken, responseCache, clearCache } from "../packages/core/src/index.ts";
import { _getResponseBackend } from "../packages/core/src/cache.ts";

const API_KEY = "per-credential-api-key-0123456789";
const priorKey = process.env.TINA4_API_KEY;
process.env.TINA4_API_KEY = API_KEY;

let passed = 0;
let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (ok) { passed++; console.log(`  PASS ${name}`); } else { failed++; console.log(`  FAIL ${name} ${detail}`); }
}

const SHARED = ["public", "must-revalidate", "public, s-maxage=60"];
const slug = (cc: string) => cc.replace(/[ ,=]/g, "");

// Every page route sits in one group carrying the cache.
defaultRouter.group("/rcpc", (group: any) => {
  const page = (name: string, cacheControl: string, secure = true) => {
    const route = group.get(`/${name}`, async (req: any, res: any) => {
      const who = req.user?.sub ?? (req.headers?.authorization ? "api-key" : "anonymous");
      res.header("Cache-Control", cacheControl);
      return res.json({ page_for: who });
    });
    if (secure) route.secure(); else route.noAuth();
  };
  for (const cc of SHARED) for (const kind of ["anon", "other", "same"]) page(`${kind}-${slug(cc)}`, cc);
  page("session", "public");
  page("api-key", "public");
  page("hash-only", "public");
  page("anonymous-page", "public", false);
}, [responseCache({ ttl: 60 })]);

defaultRouter.get("/rcpc-login", async (req: any, res: any) => {
  const user = String(req.query?.user ?? "");
  req.session.set("token", getToken({ sub: user }, 600));
  return res.json({ signed_in: user });
}).noAuth();

const client = new TestClient();
const tokens = new Map<string, string>();
const bearer = (user: string) => {
  if (!tokens.has(user)) tokens.set(user, getToken({ sub: user }, 600));
  return { Authorization: `Bearer ${tokens.get(user)}` };
};
// The store is written as the response ends; give it a tick to land.
const settle = () => new Promise((resolve) => setTimeout(resolve, 50));
const get = async (path: string, headers: Record<string, string> = {}) => {
  const r = await client.get(path, { headers });
  await settle();
  return { status: r.status, body: r.body, json: r.json() as any, cache: r.headers["x-cache"] ?? r.headers["X-Cache"] };
};
const sessionCookie = async (user: string) => {
  const r = await client.get(`/rcpc-login?user=${user}`);
  const line = r.getHeaderList("set-cookie")[0];
  if (r.status !== 200 || !line) throw new Error(`the sign-in route set no session cookie (status ${r.status})`);
  return { Cookie: line.split(";")[0] };
};

console.log("=== Response cache per credential (Node) ===");
await clearCache();
try {
  for (const cc of SHARED) {
    {
      const path = `/rcpc/anon-${slug(cc)}`;
      const first = await get(path, bearer("alice"));
      const anonymous = await get(path);
      check(`response_cache_does_not_serve_a_credentialed_page_to_an_anonymous_caller (${cc})`,
        first.json?.page_for === "alice" && anonymous.status === 401 && !anonymous.body.includes("alice"),
        `first=${first.body} anonymous=${anonymous.status}`);
    }
    {
      const path = `/rcpc/other-${slug(cc)}`;
      const first = await get(path, bearer("alice"));
      const other = await get(path, bearer("bob"));
      check(`response_cache_does_not_serve_a_credentialed_page_to_another_credential (${cc})`,
        first.json?.page_for === "alice" && other.status === 200 && other.json?.page_for === "bob" && other.cache === "MISS",
        `other=${other.body} cache=${other.cache}`);
    }
    {
      const path = `/rcpc/same-${slug(cc)}`;
      const first = await get(path, bearer("alice"));
      await get(path, bearer("bob"));
      await get(path);
      const again = await get(path, bearer("alice"));
      check(`response_cache_serves_a_credentialed_page_again_to_the_same_credential (${cc})`,
        first.cache === "MISS" && again.status === 200 && again.json?.page_for === "alice" && again.cache === "HIT",
        `first=${first.cache} again=${again.body} cache=${again.cache}`);
    }
  }
  {
    const alice = await sessionCookie("alice");
    const bob = await sessionCookie("bob");
    const first = await get("/rcpc/session", alice);
    const anonymous = await get("/rcpc/session");
    const other = await get("/rcpc/session", bob);
    const again = await get("/rcpc/session", alice);
    check("response_cache_partitions_a_signed_in_session_by_credential",
      first.json?.page_for === "alice" && anonymous.status === 401 && other.json?.page_for === "bob"
        && other.cache === "MISS" && again.json?.page_for === "alice" && again.cache === "HIT",
      `first=${first.body} anon=${anonymous.status} other=${other.body}/${other.cache} again=${again.body}/${again.cache}`);
  }
  {
    const key = { Authorization: `Bearer ${API_KEY}` };
    const first = await get("/rcpc/api-key", key);
    const anonymous = await get("/rcpc/api-key");
    const other = await get("/rcpc/api-key", bearer("bob"));
    const again = await get("/rcpc/api-key", key);
    check("response_cache_partitions_the_api_key_by_credential",
      first.json?.page_for === "api-key" && anonymous.status === 401 && other.json?.page_for === "bob"
        && again.json?.page_for === "api-key" && again.cache === "HIT",
      `first=${first.body} anon=${anonymous.status} other=${other.body} again=${again.body}/${again.cache}`);
  }
  {
    const alice = bearer("alice");
    const session = await sessionCookie("carol");
    const a = await get("/rcpc/hash-only", alice);
    const s = await get("/rcpc/hash-only", session);
    const backend: any = await _getResponseBackend();
    const store: Map<string, { value: unknown }> = backend.store;
    const keys = [...store.keys()].filter((k) => k.includes("/rcpc/hash-only"));
    const everything = JSON.stringify(keys.map((k) => [k, store.get(k)?.value]));
    const token = alice.Authorization.slice("Bearer ".length);
    const sessionId = session.Cookie.split("=")[1];
    check("response_cache_stores_only_a_hash_of_the_credential",
      a.status === 200 && s.status === 200 && keys.length === 2 && keys.every((k) => k.includes("#credential="))
        && !everything.includes(token) && !everything.includes(API_KEY) && !everything.includes(sessionId),
      `keys=${JSON.stringify(keys)}`);
  }
  {
    const first = await get("/rcpc/anonymous-page");
    const later = await get("/rcpc/anonymous-page", bearer("alice"));
    check("response_cache_still_serves_an_anonymous_page_to_a_credentialed_caller",
      first.json?.page_for === "anonymous" && first.cache === "MISS" && later.json?.page_for === "anonymous" && later.cache === "HIT",
      `first=${first.body}/${first.cache} later=${later.body}/${later.cache}`);
  }
} finally {
  await clearCache();
  if (priorKey === undefined) delete process.env.TINA4_API_KEY; else process.env.TINA4_API_KEY = priorKey;
}
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
