/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * Token handling, driven through the real dispatch (TestClient) wherever a
 * route is involved. The same rules hold in all four frameworks:
 *
 *   - TINA4_API_KEY sent as Bearer opens a secured route with no user attached;
 *     a role guard still refuses it.
 *   - A Bearer token that is presented and fails verification is a 401, even
 *     next to a valid session or a live SSO session. The body slot is the one
 *     carve-out (ADR-0079 s1.3): a body token that fails (an expired or invalid
 *     form token) is skipped, as if no body token had been sent.
 *   - Every token the framework mints carries exp; a lifetime of 0 means the
 *     configured default, and a negative one falls back to it.
 *   - One lifetime rule for every helper: the argument (minutes), else
 *     TINA4_TOKEN_EXPIRES_IN, else TINA4_TOKEN_LIMIT, else 60. A setting that is
 *     not a positive whole number falls back to 60.
 *   - Only a JSON object is a token payload.
 *   - The FreshToken the gate returns for a body token never outlives the
 *     token that was presented.
 *   - The Bearer scheme is matched without regard to case or extra blanks.
 *   - A malformed stored password hash is refused.
 *
 * Run with: npx tsx test/tokenHandling.test.ts
 */
import { createHmac } from "node:crypto";
import {
  TestClient, defaultRouter, getToken, validToken, refreshToken, authenticateRequest,
  authMiddleware, hashPassword, checkPassword,
} from "../packages/core/src/index.ts";
import { Frond } from "../packages/frond/src/index.ts";
import { expiredToken } from "./_expiredToken.ts";
import { exitOnceDrained } from "../packages/core/src/server.ts";

const SECRET = "token-handling-secret-0123456789abcdef";
const API_KEY = "A".repeat(40);
process.env.TINA4_SECRET = SECRET;
process.env.TINA4_API_KEY = API_KEY;
const unset = (name: string): void => { Reflect.deleteProperty(process.env, name); };
unset("TINA4_TOKEN_LIMIT");
unset("TINA4_TOKEN_EXPIRES_IN");
unset("TINA4_JWT_ALGORITHM");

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

const claims = (t: string): Record<string, number> => JSON.parse(Buffer.from(t.split(".")[1], "base64url").toString());
const lifetime = (t: string): number | null => { const c = claims(t); return "exp" in c ? c.exp - c.iat : null; };
const b64 = (s: string): string => Buffer.from(s).toString("base64url");
const sign = (payloadJson: string): string => {
  const input = b64('{"alg":"HS256","typ":"JWT"}') + "." + b64(payloadJson);
  return input + "." + createHmac("sha256", SECRET).update(input).digest("base64url");
};
const bearer = (t: string): Record<string, string> => ({ Authorization: "Bearer " + t });
const formToken = (): string => new Frond().renderString("{{ form_token_value() }}", {}) as string;
const withEnv = (name: string, value: string, fn: () => void): void => {
  process.env[name] = value;
  try { fn(); } finally { unset(name); }
};

const echo = async (req: any, res: any) => res.json({ user: req.user ?? null });
defaultRouter.get("/tok/secure", echo).secure();
defaultRouter.post("/tok/write", echo);
defaultRouter.get("/tok/admin", echo).secure().role("admin");
defaultRouter.get("/tok/login", async (req: any, res: any) => {
  req.session.set("token", getToken({ sub: "u1" }));
  return res.json({ ok: true });
});
// A public route guarded only by authMiddleware, so the middleware decides.
defaultRouter.get("/tok/mw", async (req: any, res: any) => res.json({ auth: req.auth ?? null })).middleware(authMiddleware());
defaultRouter.get("/tok/sso-login", async (req: any, res: any) => {
  // A live provider-verified identity, as the SSO callback stores it.
  req.session.set("_tina4_sso", { identity: { issuer: "https://id.test", subject: "s1" }, expires_at: 0 });
  return res.json({ ok: true });
});
const cookieFrom = (r: any): string => {
  const raw = r.headers["set-cookie"] ?? r.headers["Set-Cookie"] ?? "";
  return String(Array.isArray(raw) ? raw[0] : raw).split(";")[0];
};

async function run(): Promise<void> {
  const client = new TestClient();
  console.log("=== Token handling ===\n");

  // ── API key as Bearer ──────────────────────────────────────────
  let r = await client.get("/tok/secure", { headers: bearer(API_KEY) });
  check("API key as Bearer opens a secured GET", r.status === 200, `got ${r.status}`);
  check("API key as Bearer attaches no user", r.status === 200 && (r.json() as any).user === null, String(r.body));
  r = await client.post("/tok/write", { json: {}, headers: bearer(API_KEY) });
  check("API key as Bearer opens a write route", r.status === 200, `got ${r.status}`);
  r = await client.get("/tok/admin", { headers: bearer(API_KEY) });
  check("API key as Bearer is forbidden on a role-guarded route", r.status === 403, `got ${r.status}`);
  r = await client.get("/tok/secure", { headers: bearer("B".repeat(40)) });
  check("a wrong API key is 401", r.status === 401, `got ${r.status}`);
  r = await client.post("/tok/write", { json: { formToken: API_KEY } });
  check("the API key is not accepted from the body field", r.status === 401, `got ${r.status}`);

  // ── A failed credential is a failure ──────────────────────────
  const token = getToken({ sub: "u1" });
  r = await client.post("/tok/write", { json: { formToken: token }, headers: bearer("not-a-token") });
  check("invalid Bearer + valid body token is 401", r.status === 401, `got ${r.status}`);
  const cookie = cookieFrom(await client.get("/tok/login"));
  r = await client.post("/tok/write", { json: {}, headers: { Cookie: cookie } });
  check("session alone authenticates (control)", r.status === 200, `got ${r.status}`);
  r = await client.post("/tok/write", { json: {}, headers: { ...bearer("not-a-token"), Cookie: cookie } });
  check("invalid Bearer + valid session is 401", r.status === 401, `got ${r.status}`);
  const ssoCookie = cookieFrom(await client.get("/tok/sso-login"));
  r = await client.post("/tok/write", { json: {}, headers: { Cookie: ssoCookie } });
  check("live SSO session alone authenticates (control)", r.status === 200, `got ${r.status}`);
  r = await client.post("/tok/write", { json: {}, headers: { ...bearer("not-a-token"), Cookie: ssoCookie } });
  check("invalid Bearer + live SSO session is 401", r.status === 401, `got ${r.status}`);
  const staleForm = expiredToken({ type: "form", nonce: "n" });
  check("the stale form token really is expired", validToken(staleForm) === null);
  r = await client.post("/tok/write", { json: { formToken: staleForm }, headers: { Cookie: cookie } });
  check("expired form token in the body + valid session is 200", r.status === 200, `got ${r.status}`);
  r = await client.post("/tok/write", { json: { formToken: "not-a-token" }, headers: { Cookie: cookie } });
  check("invalid body token + valid session is 200", r.status === 200, `got ${r.status}`);
  r = await client.post("/tok/write", { json: { formToken: "not-a-token" } });
  check("invalid body token alone is still 401", r.status === 401, `got ${r.status}`);
  r = await client.post("/tok/write", { json: { formToken: getToken({ type: "form", nonce: "n" }) }, headers: { Cookie: cookie } });
  check("a valid form token in the body still falls through to the session", r.status === 200, `got ${r.status}`);

  // ── Every minted token expires ─────────────────────────────────
  for (const lt of [0, -1]) {
    const t = getToken({ sub: "u1" }, SECRET, lt);
    check(`lifetime ${lt}: the configured default (60 minutes)`, lifetime(t) === 3600, String(lifetime(t)));
    r = await client.get("/tok/secure", { headers: bearer(t) });
    check(`lifetime ${lt}: gate accepts it`, r.status === 200, `got ${r.status}`);
    withEnv("TINA4_TOKEN_EXPIRES_IN", "5", () => {
      check(`lifetime ${lt}: follows TINA4_TOKEN_EXPIRES_IN`, lifetime(getToken({ sub: "u1" }, SECRET, lt)) === 300
        && lifetime(getToken({ sub: "u1" }, lt)) === 300 && lifetime(refreshToken(getToken({ sub: "u1" }), lt)!) === 300);
    });
  }

  // ── One lifetime rule for every helper ─────────────────────────
  for (const name of ["TINA4_TOKEN_EXPIRES_IN", "TINA4_TOKEN_LIMIT"]) {
    withEnv(name, "5", () => {
      const p = { sub: "u1" };
      check(`${name}=5: getToken`, lifetime(getToken(p)) === 300, String(lifetime(getToken(p))));
      check(`${name}=5: getToken with a secret`, lifetime(getToken(p, SECRET)) === 300);
      check(`${name}=5: refreshToken`, lifetime(refreshToken(getToken(p))!) === 300);
      check(`${name}=5: form token`, lifetime(formToken()) === 300, String(lifetime(formToken())));
    });
  }
  process.env.TINA4_TOKEN_EXPIRES_IN = "5";
  withEnv("TINA4_TOKEN_LIMIT", "7", () => {
    check("TINA4_TOKEN_EXPIRES_IN wins over TINA4_TOKEN_LIMIT", lifetime(getToken({ sub: "u1" })) === 300);
  });
  check("an explicit lifetime still wins", lifetime(getToken({ sub: "u1" }, SECRET, 2)) === 120
    && lifetime(getToken({ sub: "u1" }, 2)) === 120 && lifetime(refreshToken(getToken({ sub: "u1" }), 2)!) === 120);
  unset("TINA4_TOKEN_EXPIRES_IN");
  for (const value of ["0", "-5", "abc", "1.5", "5x"]) {
    withEnv("TINA4_TOKEN_LIMIT", value, () => {
      check(`TINA4_TOKEN_LIMIT=${value} falls back to 60 for getToken`, lifetime(getToken({ sub: "u1" })) === 3600);
      const ft = formToken();
      check(`TINA4_TOKEN_LIMIT=${value} falls back to 60 for form tokens`, lifetime(ft) === 3600, String(lifetime(ft)));
    });
  }

  // ── Only a JSON object is a payload ────────────────────────────
  for (const payloadJson of ["[1,2]", "[]", '"x"', "5", "null", "true"]) {
    const t = sign(payloadJson);
    check(`payload ${payloadJson}: validToken refuses it`, validToken(t) === null);
    check(`payload ${payloadJson}: refreshToken refuses it`, refreshToken(t) === null);
    r = await client.get("/tok/secure", { headers: bearer(t) });
    check(`payload ${payloadJson}: gate refuses it`, r.status === 401, `got ${r.status}`);
  }
  check("an object payload still verifies", JSON.stringify(validToken(sign('{"sub":"u1"}'))) === '{"sub":"u1"}');

  // ── FreshToken never outlives the presented token ──────────────
  let t = getToken({ sub: "u1", role: "admin" }, SECRET, 1);
  const originalExp = claims(t).exp;
  for (const i of [1, 2, 3]) {
    r = await client.post("/tok/write", { json: { formToken: t } });
    const fresh = r.headers["FreshToken"] ?? r.headers["freshtoken"];
    check(`POST ${i} with a body token is 200 with a FreshToken`, r.status === 200 && Boolean(fresh), `got ${r.status}`);
    if (!fresh) break;
    t = String(fresh);
    check(`POST ${i}: FreshToken does not outlive the presented token`, claims(t).exp <= originalExp,
      `exp ${claims(t).exp} > ${originalExp}`);
  }

  // ── Bearer scheme ──────────────────────────────────────────────
  r = await client.get("/tok/mw");
  check("authMiddleware refuses a request with no token (control)", r.status === 401, `got ${r.status}`);
  for (const scheme of ["Bearer ", "bearer ", "BEARER ", "Bearer  ", "bearer\t"]) {
    const header = { Authorization: scheme + token + " " };
    r = await client.get("/tok/secure", { headers: header });
    check(`scheme ${JSON.stringify(scheme)}: gate accepts a valid token`, r.status === 200, `got ${r.status}`);
    check(`scheme ${JSON.stringify(scheme)}: authenticateRequest accepts it`, authenticateRequest({ authorization: scheme + token }) !== null);
    r = await client.get("/tok/mw", { headers: header });
    check(`scheme ${JSON.stringify(scheme)}: authMiddleware accepts it`,
      r.status === 200 && (r.json() as any).auth?.sub === "u1", `got ${r.status}`);
  }

  // ── Malformed stored password hash ─────────────────────────────
  const salt = "aabbccddeeff00112233445566778899";
  const good = hashPassword("secret123", salt, 1000);
  const tail = good.split("$")[3];
  check("a well-formed hash still verifies", checkPassword("secret123", good));
  for (const it of ["0", "-5", "abc", "", "1000x", " 1000", "+1000", "1e3"]) {
    check(`iterations ${JSON.stringify(it)} is refused`, checkPassword("secret123", `pbkdf2_sha256$${it}$${salt}$${tail}`) === false);
  }

  console.log(`\nToken handling: ${passed} passed, ${failed} failed\n`);
  defaultRouter.clear();
  exitOnceDrained(failed > 0 ? 1 : 0);
}

run().catch((err) => {
  console.error(err);
  exitOnceDrained(1);
});
