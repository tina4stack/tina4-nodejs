/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * Behavioural tests for CsrfMiddleware (class-based before/after convention).
 * Run with: npx tsx test/csrfMiddleware.test.ts
 *
 * Port of tina4-python/tests/test_csrf_middleware.py. NO TEST DOUBLES: every
 * case is a real request through the real front controller (TestClient, and a
 * live server on a loopback socket for HEAD and OPTIONS), with CsrfMiddleware
 * attached to the real global-middleware registry, real routes carrying real
 * .noAuth()/.noCsrf() flags, real file sessions carried by a real cookie, real
 * HS256 tokens and real Frond token generation. Every env var the file sets is
 * restored at the end.
 *
 * Tina4 CSRF convention (feature 37):
 *   - GET/HEAD/OPTIONS are skipped (safe methods)
 *   - POST/PUT/PATCH/DELETE require a valid formToken whose type claim is "form"
 *   - Token accepted in request.body.formToken or X-Form-Token header
 *   - Token rejected if sent in query params
 *   - Routes marked noCsrf skip CSRF (webhook opt-out)
 *   - noAuth does NOT skip CSRF (#265 / CSRF-DEC-03): a public form stays gated
 *   - Requests with a valid Authorization: Bearer skip CSRF
 *   - Session binding: token session_id must match request session
 *   - Fails CLOSED: TINA4_SECRET unset (blank secret) => every write 403
 *   - TINA4_CSRF=false/0/no disables all checks (kill switch once attached)
 *   - Every rejection is 403 { error:true, code:"CSRF_INVALID", message, status:403 }
 *
 * The write routes under test are .noAuth(): CSRF runs as a global middleware
 * BEFORE the auth gate (ADR-0012), so a 403 here is CsrfMiddleware's answer and
 * a 200 means it let the write through. /secure-write keeps the auth gate on
 * for the Bearer cases.
 */
import {
  CsrfMiddleware,
  MiddlewareRunner,
  attachCsrfFromEnv,
  TestClient,
  defaultRouter,
  get,
  post,
  put,
  patch,
  del,
  getToken,
  startServer,
} from "../packages/core/src/index.ts";
import type { Tina4Request, Tina4Response, TestResponse } from "../packages/core/src/index.ts";
import { expiredToken } from "./_expiredToken.ts";
import { freePort } from "./freePort.ts";
import { Frond } from "../packages/frond/src/engine.ts";
import { createHmac } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exitOnceDrained } from "../packages/core/src/server.ts";

let passed = 0;
let failed = 0;

function assert(label: string, condition: boolean, detail = "") {
  if (condition) {
    passed++;
    console.log(`  \x1b[32mPASS\x1b[0m ${label}`);
  } else {
    failed++;
    console.log(`  \x1b[31mFAIL\x1b[0m ${label} ${detail}`);
  }
}

const SECRET = "csrf-test-secret-0123456789abcde";
const ENV_KEYS = ["TINA4_CSRF", "TINA4_SECRET", "TINA4_SESSION_PATH", "TINA4_SESSION_BACKEND"] as const;
const savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
const tmpDir = mkdtempSync(join(tmpdir(), "tina4-csrf-mw-"));

process.env.TINA4_CSRF = "true";
process.env.TINA4_SECRET = SECRET;
process.env.TINA4_SESSION_PATH = join(tmpDir, "sessions");

/**
 * Sign an HS256 JWT with a raw HMAC, as a forger would. getToken refuses to SIGN
 * with a blank or short key (ADR-0079 s2), so a token made with the retired
 * public "tina4-default-secret" or the blank key is built by hand here: the
 * point is that the middleware REJECTS it.
 */
function forgeHs256(claims: Record<string, unknown>, key: string): string {
  const now = Math.floor(Date.now() / 1000);
  const b64 = (data: string) => Buffer.from(data).toString("base64url");
  const head = b64(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const body = b64(JSON.stringify({ ...claims, iat: now, exp: now + 3600 }));
  return `${head}.${body}.${createHmac("sha256", key).update(`${head}.${body}`).digest("base64url")}`;
}

/** A real, correctly-signed form token (type="form", HS256 over TINA4_SECRET). */
function makeFormToken(extraClaims?: Record<string, unknown>): string {
  return getToken({ type: "form", ...(extraClaims ?? {}) }, 60);
}

/** Run fn with env vars set, then put back whatever was there before. */
async function withEnv<T>(vars: Record<string, string | undefined>, fn: () => Promise<T>): Promise<T> {
  const before = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  for (const [k, v] of Object.entries(vars)) {
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(before)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  }
}

/**
 * Run fn with the session layer unavailable: an unknown TINA4_SESSION_BACKEND
 * is refused when the request's Session is built, and the request degrades to
 * no session at all (ADR-0021), exactly as a real backend outage does.
 */
function withoutSessions<T>(fn: () => Promise<T>): Promise<T> {
  return withEnv({ TINA4_SESSION_BACKEND: "unavailable-backend" }, fn);
}

interface Send {
  json?: Record<string, unknown>;
  headers?: Record<string, string>;
}

/** One cookie jar, sent with every request through the real dispatcher. */
class Browser {
  readonly cookies = new Map<string, string>();
  private readonly client = new TestClient();

  private headers(extra?: Record<string, string>): Record<string, string> {
    const headers: Record<string, string> = { accept: "application/json", ...(extra ?? {}) };
    if (this.cookies.size > 0) headers.cookie = [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; ");
    return headers;
  }

  private keep(response: TestResponse): TestResponse {
    for (const value of response.getHeaderList("set-cookie")) {
      const [pair] = value.split(";", 1);
      const at = pair!.indexOf("=");
      this.cookies.set(pair!.slice(0, at), pair!.slice(at + 1));
    }
    return response;
  }

  async send(method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", path: string, options: Send = {}) {
    const request = { json: options.json, headers: this.headers(options.headers) };
    const lower = method.toLowerCase() as "get" | "post" | "put" | "patch" | "delete";
    return this.keep(await this.client[lower](path, request));
  }

  /** This browser's real session id, read back from the session the dispatcher started. */
  async sid(): Promise<string> {
    return String(((await this.send("GET", "/sid")).json() as { sid: string }).sid);
  }

  /** A form token Frond rendered during a request on this browser's session. */
  async formToken(): Promise<string> {
    return (await this.send("GET", "/form")).body.trim();
  }

  /** A browser that already has a session, and a token bound to it. */
  static async withToken(): Promise<{ browser: Browser; token: string; sid: string }> {
    const browser = new Browser();
    const sid = await browser.sid();
    return { browser, token: await browser.formToken(), sid };
  }
}

const body = (res: TestResponse) => (res.json() ?? {}) as Record<string, unknown>;

console.log("=== CSRF Middleware Tests ===\n");

async function main() {
  defaultRouter.clear();
  const savedMiddleware = MiddlewareRunner.getGlobal();
  MiddlewareRunner.reset();
  MiddlewareRunner.use(CsrfMiddleware);

  const ok = async (_req: Tina4Request, res: Tina4Response) => res.json({ ok: true });
  get("/sid", async (req: Tina4Request, res: Tina4Response) => {
    const session = (req as any).session;
    session.set("seen", true);
    return res.json({ sid: session.getSessionId() });
  });
  get("/plant", async (req: Tina4Request, res: Tina4Response) => {
    (req as any).session.set("session_id", "planted-id");
    return res.json({ planted: true });
  });
  get("/form", async (req: Tina4Request, res: Tina4Response) => {
    (req as any).session.set("seen", true);
    return res.html(String(new Frond().renderString("{{ form_token_value() }}", {})));
  });
  get("/write", ok);
  post("/write", ok).noAuth();
  put("/write", ok).noAuth();
  patch("/write", ok).noAuth();
  del("/write", ok).noAuth();
  post("/webhook", ok).noAuth().noCsrf();
  post("/flagged-write", ok).noAuth();
  post("/secure-write", ok);

  const port = await freePort();
  mkdirSync(join(tmpDir, "src", "routes"), { recursive: true });
  const server = await startServer({
    port,
    routesDir: join(tmpDir, "src", "routes"),
    modelsDir: join(tmpDir, "src", "models"),
    staticDir: join(tmpDir, "public"),
  });
  const base = `http://127.0.0.1:${port}`;

  try {
    // ── Safe methods are skipped ────────────────────────────────────

    console.log("-- Safe method skipping --");

    {
      const res = await new Browser().send("GET", "/write");
      assert("GET passes without token", res.status === 200, `got ${res.status}`);
    }

    {
      const res = await fetch(`${base}/write`, { method: "HEAD" });
      assert("HEAD passes without token", res.status === 200, `got ${res.status}`);
    }

    {
      const res = await fetch(`${base}/write`, { method: "OPTIONS" });
      assert("OPTIONS passes without token", res.status !== 403 && res.status < 400, `got ${res.status}`);
    }

    // ── POST/PUT/DELETE without token are blocked ────────────────────

    console.log("\n-- Token enforcement (no token = 403) --");

    for (const method of ["POST", "PUT", "DELETE"] as const) {
      const res = await new Browser().send(method, "/write");
      assert(`${method} without token returns 403`, res.status === 403, `got ${res.status}`);
    }

    // ── Token accepted in body ───────────────────────────────────────

    console.log("\n-- Body token --");

    for (const method of ["POST", "PUT"] as const) {
      const { browser, token } = await Browser.withToken();
      const res = await browser.send(method, "/write", { json: { formToken: token } });
      assert(`${method} with valid body token passes`, res.status === 200, `got ${res.status}`);
    }

    // ── Token accepted in X-Form-Token header ────────────────────────

    console.log("\n-- Header token --");

    {
      const { browser, token } = await Browser.withToken();
      const res = await browser.send("POST", "/write", { headers: { "x-form-token": token } });
      assert("POST with valid header token passes", res.status === 200, `got ${res.status}`);
    }

    {
      const { browser, token } = await Browser.withToken();
      const res = await browser.send("POST", "/write", { json: {}, headers: { "x-form-token": token } });
      assert("Header takes precedence when body has no formToken", res.status === 200, `got ${res.status}`);
    }

    // ── Header precedence over body ──────────────────────────────────

    console.log("\n-- Header precedence over body --");

    {
      // Body token is checked first; an invalid body token is used and fails
      // (403) even though the header carries a good one.
      const { browser, token } = await Browser.withToken();
      const res = await browser.send("POST", "/write", {
        json: { formToken: "not.a.valid.token" },
        headers: { "x-form-token": token },
      });
      assert("Body formToken checked before header (body invalid = 403)", res.status === 403, `got ${res.status}`);
    }

    {
      const { browser, token } = await Browser.withToken();
      const res = await browser.send("POST", "/write", { json: { formToken: token }, headers: { "x-form-token": token } });
      assert("Both body and header valid passes", res.status === 200, `got ${res.status}`);
    }

    // ── Token rejected in query params ───────────────────────────────

    console.log("\n-- Query param rejection --");

    {
      const { browser, token } = await Browser.withToken();
      const res = await browser.send("POST", `/write?formToken=${encodeURIComponent(token)}`);
      assert("POST with query param token returns 403", res.status === 403, `got ${res.status}`);
      const msg = String(body(res).message ?? "").toLowerCase();
      assert("Query param rejection message mentions query string", msg.includes("query string"), msg);
    }

    // ── Malformed / expired / wrong-secret tokens ────────────────────

    console.log("\n-- Invalid tokens --");

    {
      const { browser } = await Browser.withToken();
      const res = await browser.send("POST", "/write", { json: { formToken: "not.a.valid.token" } });
      assert("Malformed token returns 403", res.status === 403, `got ${res.status}`);
    }

    {
      // Bound to this browser's session, so only its expiry can refuse it.
      const { browser, sid } = await Browser.withToken();
      const stale = expiredToken({ type: "form", session_id: sid });
      const res = await browser.send("POST", "/write", { json: { formToken: stale } });
      assert("Expired token returns 403", res.status === 403, `got ${res.status}`);
    }

    {
      const { browser, sid } = await Browser.withToken();
      const wrongSecretToken = await withEnv({ TINA4_SECRET: "wrong-secret-0123456789abcdef012" },
        async () => makeFormToken({ session_id: sid }));
      const res = await browser.send("POST", "/write", { json: { formToken: wrongSecretToken } });
      assert("Wrong-secret token returns 403", res.status === 403, `got ${res.status}`);
    }

    // ── noAuth stays CSRF-gated; noCsrf is the opt-out (#265) ─────────

    console.log("\n-- noCsrf route flag (#265) --");

    {
      // The #265 regression: a noAuth POST with no token used to pass (CSRF
      // skipped); it must now be blocked 403 like any other write.
      const res = await new Browser().send("POST", "/write");
      assert("noAuth write route without a token is rejected (403)", res.status === 403, `got ${res.status}`);
    }

    {
      // The public-form happy path: noAuth + a real form token → 200.
      const { browser, token } = await Browser.withToken();
      const res = await browser.send("POST", "/write", { json: { formToken: token } });
      assert("noAuth write route with a valid form token passes (200)", res.status === 200, `got ${res.status}`);
    }

    {
      // The webhook opt-out: noCsrf skips CSRF even with no token.
      const res = await new Browser().send("POST", "/webhook");
      assert("noCsrf handler skips CSRF", res.status === 200, `got ${res.status}`);
    }

    {
      const res = await new Browser().send("POST", "/flagged-write");
      assert("Handler without noCsrf requires CSRF (403)", res.status === 403, `got ${res.status}`);
    }

    // ── Valid Bearer JWT skips CSRF ───────────────────────────────────

    console.log("\n-- Bearer auth skip --");

    {
      const bearerToken = getToken({ userId: 1 }, 60);
      const res = await new Browser().send("POST", "/secure-write", { headers: { authorization: `Bearer ${bearerToken}` } });
      assert("Valid Bearer JWT skips CSRF", res.status === 200, `got ${res.status}`);
    }

    {
      // CSRF answers before the auth gate, so the 403 (not the gate's 401) is
      // the proof that an invalid Bearer did not excuse the form-token check.
      const res = await new Browser().send("POST", "/secure-write", { headers: { authorization: "Bearer invalid-token" } });
      assert("Invalid Bearer does not skip CSRF (403)", res.status === 403, `got ${res.status}`);
    }

    // ── Session ID matching ──────────────────────────────────────────

    console.log("\n-- Session binding --");

    {
      const { token } = await Browser.withToken();
      const other = new Browser();
      await other.sid();
      const res = await other.send("POST", "/write", { json: { formToken: token } });
      assert("Token with wrong session_id returns 403", res.status === 403, `got ${res.status}`);
    }

    {
      const browser = new Browser();
      const token = makeFormToken({ session_id: await browser.sid() });
      const res = await browser.send("POST", "/write", { json: { formToken: token } });
      assert("Token with matching session_id passes", res.status === 200, `got ${res.status}`);
    }

    {
      // The session id is read through getSessionId(), never a data key: a
      // "session_id" VALUE stored in the session must not stand in for its id.
      const browser = new Browser();
      await browser.send("GET", "/plant");
      const res = await browser.send("POST", "/write", { json: { formToken: makeFormToken({ session_id: "planted-id" }) } });
      assert("A session_id data key does not stand in for the session id (403)", res.status === 403, `got ${res.status}`);
    }

    {
      // A bound token on a request with no session cannot be checked: refused.
      const { token } = await Browser.withToken();
      const res = await withoutSessions(() => new Browser().send("POST", "/write", { json: { formToken: token } }));
      assert("Token with session_id and no request session returns 403", res.status === 403, `got ${res.status}`);
    }

    {
      // An unbound token on a request that has a session is refused: every token
      // Frond renders during a request is bound to that request's session.
      const browser = new Browser();
      await browser.sid();
      const res = await browser.send("POST", "/write", { json: { formToken: makeFormToken() } });
      assert("Token without session_id claim on a request with a session returns 403", res.status === 403, `got ${res.status}`);
    }

    {
      // No session at all (the session layer is down): nothing to bind to, and
      // Frond renders unbound tokens in exactly that case, so it passes.
      const res = await withoutSessions(() => new Browser().send("POST", "/write", { json: { formToken: makeFormToken() } }));
      assert("Token without session_id claim and no request session passes", res.status === 200, `got ${res.status}`);
    }

    // ── CSRF disabled via env vars ───────────────────────────────────

    console.log("\n-- CSRF env toggle --");

    for (const value of ["false", "0", "no"]) {
      const res = await withEnv({ TINA4_CSRF: value }, () => new Browser().send("POST", "/write"));
      assert(`TINA4_CSRF=${value} disables CSRF (POST passes without token)`, res.status === 200, `got ${res.status}`);
    }

    {
      const res = await withEnv({ TINA4_CSRF: "true" }, () => new Browser().send("POST", "/write"));
      assert("TINA4_CSRF=true keeps CSRF active (POST without token = 403)", res.status === 403, `got ${res.status}`);
    }

    {
      // Attached but TINA4_CSRF unset: the attach is the opt-in, so it enforces.
      const res = await withEnv({ TINA4_CSRF: undefined }, () => new Browser().send("POST", "/write"));
      assert("Without TINA4_CSRF env, CSRF defaults to active (403)", res.status === 403, `got ${res.status}`);
    }

    // ── Error response envelope (4-key CSRF_INVALID shape) ────────────

    console.log("\n-- Error response structure --");

    {
      const res = await new Browser().send("POST", "/write");
      const envelope = body(res);
      assert("403 body has error:true", envelope.error === true, res.body);
      assert("403 body has code CSRF_INVALID", envelope.code === "CSRF_INVALID", res.body);
      assert("403 response has message field", typeof envelope.message === "string", res.body);
      assert("403 body carries status 403 and response status 403", envelope.status === 403 && res.status === 403, res.body);
    }

    // ── Cross-framework conformance: the csrf_contract.json invariants ─────
    //
    // Each assert label below matches a `case` in
    // tina4-documentation/plan/v3/fixtures/csrf_contract.json verbatim, so the
    // shared auditor credits this suite. The SAME case names appear in the
    // Python, PHP and Ruby CSRF suites — Python is the reference.

    console.log("\n-- Conformance (csrf_contract.json) --");

    // csrf-no-default-secret (SEC-01 / CSRF-DEC-01): TINA4_SECRET unset => fail
    // closed. Each forged token is bound to the posting browser's session, so the
    // missing secret is the only thing that can refuse it.
    for (const [label, key] of [
      ["forged default secret token is rejected", "tina4-default-secret"],
      ["forged blank secret token is rejected", ""],
    ] as const) {
      const browser = new Browser();
      const sid = await browser.sid();
      const forged = forgeHs256({ type: "form", session_id: sid }, key);
      const res = await withEnv({ TINA4_SECRET: undefined },
        () => browser.send("POST", "/write", { json: { formToken: forged } }));
      assert(label, res.status === 403, `got ${res.status} ${res.body}`);
    }

    // csrf-frond-token-validates: a REAL Frond-generated token passes (generator
    // and validator resolve the SAME secret).
    {
      const { browser, token } = await Browser.withToken();
      const res = await browser.send("POST", "/write", { json: { formToken: token } });
      assert("a frond emitted form token passes csrf", res.status === 200, `got ${res.status}`);
    }

    // csrf-type-must-be-form: a validly-signed but non-form JWT is rejected.
    {
      const browser = new Browser();
      const authJwt = getToken({ user_id: 1, session_id: await browser.sid() }, 60);
      const res = await browser.send("POST", "/write", { json: { formToken: authJwt } });
      assert("a non form jwt in the form token slot is rejected", res.status === 403, `got ${res.status}`);
    }

    // csrf-session-binding: a token minted for one session cannot be replayed on another.
    {
      const { token } = await Browser.withToken();
      const victim = new Browser();
      await victim.sid();
      const res = await victim.send("POST", "/write", { json: { formToken: token } });
      assert("a token bound to a foreign session is rejected", res.status === 403, `got ${res.status}`);
    }

    // csrf-safe-methods-skipped
    {
      const res = await new Browser().send("GET", "/write");
      assert("a safe get request skips csrf", res.status === 200, `got ${res.status}`);
    }

    // csrf-write-methods-gated
    {
      const res = await new Browser().send("POST", "/write");
      assert("a post without a token is rejected", res.status === 403, `got ${res.status}`);
    }

    // csrf-noauth-still-gated (CSRF-DEC-03, supersedes csrf-noauth-exempt)
    {
      const res = await new Browser().send("POST", "/write");
      assert("a noauth write route without a token is rejected", res.status === 403, `got ${res.status}`);
    }

    {
      const { browser, token } = await Browser.withToken();
      const res = await browser.send("PATCH", "/write", { json: { formToken: token } });
      assert("a noauth write route with a valid form token passes", res.status === 200, `got ${res.status}`);
    }

    // csrf-no-csrf-exempt (CSRF-DEC-03)
    {
      const res = await new Browser().send("POST", "/webhook");
      assert("a no csrf write route skips csrf", res.status === 200, `got ${res.status}`);
    }

    // csrf-bearer-exempt
    {
      const bearer = getToken({ user_id: 1 }, 60);
      const res = await new Browser().send("POST", "/secure-write", { headers: { authorization: `Bearer ${bearer}` } });
      assert("a valid bearer token skips csrf", res.status === 200, `got ${res.status}`);
    }

    // csrf-query-token-rejected
    {
      const { browser, token } = await Browser.withToken();
      const res = await browser.send("POST", `/write?formToken=${encodeURIComponent(token)}`);
      assert("a form token in the query string is rejected", res.status === 403, `got ${res.status}`);
    }

    // csrf-403-envelope
    {
      const res = await new Browser().send("POST", "/write");
      const envelope = body(res);
      assert(
        "the rejection body is the csrf invalid envelope",
        res.status === 403 && envelope.error === true && envelope.code === "CSRF_INVALID" && envelope.status === 403,
        res.body,
      );
    }
  } finally {
    server.close();
    defaultRouter.clear();
    MiddlewareRunner.reset();
    for (const m of savedMiddleware) MiddlewareRunner.use(m);
  }

  // csrf-env-attach: OFF by default; TINA4_CSRF=true attaches at boot. Runs on
  // the real global registry with CsrfMiddleware taken out first, then restored.
  const withSavedRegistry = (fn: () => void) => {
    const saved = MiddlewareRunner.getGlobal();
    try {
      MiddlewareRunner.reset();
      for (const m of saved) if (m !== CsrfMiddleware) MiddlewareRunner.use(m);
      fn();
    } finally {
      MiddlewareRunner.reset();
      for (const m of saved) MiddlewareRunner.use(m);
    }
  };

  await withEnv({ TINA4_CSRF: undefined }, async () => withSavedRegistry(() => {
    const attached = attachCsrfFromEnv();
    assert("csrf is off by default", attached === false && !MiddlewareRunner.getGlobal().includes(CsrfMiddleware));
  }));

  await withEnv({ TINA4_CSRF: "true" }, async () => withSavedRegistry(() => {
    const attached = attachCsrfFromEnv();
    assert("csrf true attaches the middleware", attached === true && MiddlewareRunner.getGlobal().includes(CsrfMiddleware));
  }));
}

main()
  .catch((error) => {
    failed++;
    console.log(`  \x1b[31mFAIL\x1b[0m the suite threw: ${error?.stack ?? error}`);
  })
  .finally(() => {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
    rmSync(tmpDir, { recursive: true, force: true });

    console.log(`\n${"=".repeat(50)}`);
    console.log(`  Results: \x1b[32m${passed} passed\x1b[0m, \x1b[31m${failed} failed\x1b[0m`);
    console.log(`${"=".repeat(50)}\n`);

    exitOnceDrained(failed > 0 ? 1 : 0);
  });
