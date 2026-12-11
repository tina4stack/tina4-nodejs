/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * The rate limiter's off switch, its settings, what it counts, and its size.
 * The rules (ADR-0049, amended 2026-12-08), the same in tina4-python,
 * tina4-php and tina4-ruby:
 *
 *  - Off by default: with TINA4_RATE_LIMIT unset nothing is limited. Node was
 *    the one port on by default (100 per 60 s) and turned off in 3.13.171.
 *  - TINA4_RATE_LIMIT=false, 0, no or off switches every limiter off (ADR-0101's
 *    list), logged once at startup; true turns it on at 240 per 60 seconds.
 *  - A limit or window that cannot work stops startup with a message naming
 *    the setting. The policy is read once, at startup.
 *  - Health and readiness probes are never counted; every other request is,
 *    before route matching (a 404 counts) and before the auth gate (a failed
 *    sign-in counts). One request is counted once, however many global
 *    limiters see it; a route's own limiter keeps its own buckets.
 *  - Refilled buckets are swept at most once a window, and a flood of other
 *    addresses never resets a client's count.
 *
 * Real requests through the real dispatcher (TestClient, startServer + HTTP). No doubles.
 * Run with: npx tsx test/rateLimiterSettings.test.ts
 */
import http from "node:http";
import { mkdirSync, writeFileSync, rmSync, mkdtempSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  startServer, Router, TestClient, RateLimiterMiddleware, rateLimiter, MiddlewareRunner,
} from "../packages/core/src/index.ts";
import { getToken } from "../packages/core/src/auth.ts";
import { RateLimiter, loadRateLimitPolicy, resetRateLimitPolicy } from "../packages/core/src/rateLimiter.ts";
import { parseRateLimitUrl } from "../packages/core/src/rateLimitPolicy.ts";
import { freePort } from "./freePort.ts";

const TEST_DIR = mkdtempSync(join(tmpdir(), "tina4-ratelimit-settings-"));
const LOG_FILE = join(TEST_DIR, "tina4.log");
let pass = 0;
let fail = 0;

function assert(name: string, condition: boolean, detail = "") {
  if (condition) {
    console.log(`  \x1b[32mPASS\x1b[0m ${name}`);
    pass++;
  } else {
    console.log(`  \x1b[31mFAIL\x1b[0m ${name} ${detail}`);
    fail++;
  }
}

process.env.TINA4_SECRET = "rate-limit-settings-secret-0123456789abcdef";
process.env.TINA4_LOG_OUTPUT = "file";
process.env.TINA4_LOG_FILE = LOG_FILE;
process.env.TINA4_DEBUG = "true"; // keeps startServer in one process (no cluster)
delete process.env.TINA4_RATE_LIMIT;
delete process.env.TINA4_RATE_WINDOW;

function setEnv(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

async function logCount(needle: string): Promise<number> {
  await new Promise((r) => setTimeout(r, 50));
  if (!existsSync(LOG_FILE)) return 0;
  return readFileSync(LOG_FILE, "utf8").split(needle).length - 1;
}

/** The error a call throws (or a promise it returns rejects with), or null. */
async function thrown(fn: () => unknown): Promise<Error | null> {
  try {
    await fn();
    return null;
  } catch (error) {
    return error as Error;
  }
}

function resetPolicy(): void {
  resetRateLimitPolicy();
}

async function statuses(client: TestClient, count: number, path: string, headers?: Record<string, string>, method = "post") {
  const seen: Record<number, number> = {};
  for (let i = 0; i < count; i++) {
    const r = method === "post"
      ? await client.post(path, { json: { password: String(i) }, headers })
      : await client.get(path, { headers });
    seen[r.status] = (seen[r.status] ?? 0) + 1;
  }
  return JSON.stringify(seen);
}

function freshRouter(): Router {
  const router = new Router();
  router.post("/rl170/login", async (_req, res) => res.json({ error: "wrong password" }, 401)).noAuth();
  router.get("/rl170/page", async (_req, res) => res.json({ ok: true }));
  return router;
}

function withGlobalLimiter(): TestClient {
  MiddlewareRunner.reset();
  MiddlewareRunner.use(RateLimiterMiddleware);
  return new TestClient(freshRouter());
}

console.log("=== Rate limiter settings ===\n");

// ── the off switch ─────────────────────────────────────────────────────────
console.log("--- off switch ---");
for (const value of ["false", "0", "no", "off", "OFF", " No "]) {
  setEnv("TINA4_RATE_LIMIT", value);
  resetPolicy();
  const before = await logCount("rate limiting disabled");
  await loadRateLimitPolicy();
  await loadRateLimitPolicy();
  const router = freshRouter();
  router.post("/rl170/fn-off", async (_req, res) => res.json({ error: "wrong password" }, 401), [rateLimiter()]).noAuth();
  MiddlewareRunner.reset();
  MiddlewareRunner.use(RateLimiterMiddleware);
  const client = new TestClient(router);
  const seen = await statuses(client, 150, "/rl170/login");
  assert(`TINA4_RATE_LIMIT=${JSON.stringify(value)}: RateLimiterMiddleware does not limit`, !seen.includes("429"), seen);
  const fnSeen = await statuses(client, 150, "/rl170/fn-off");
  assert(`TINA4_RATE_LIMIT=${JSON.stringify(value)}: rateLimiter() does not limit`, !fnSeen.includes("429"), fnSeen);
  const logged = (await logCount("rate limiting disabled")) - before;
  assert(`TINA4_RATE_LIMIT=${JSON.stringify(value)}: startup says so once`, logged === 1, `logged ${logged}`);
}
MiddlewareRunner.reset();
resetPolicy();

// ── values that cannot work stop startup ───────────────────────────────────
console.log("\n--- bad values ---");
for (const value of ["-1", "abc", "2.5", "5x"]) {
  setEnv("TINA4_RATE_LIMIT", value);
  resetPolicy();
  const startup = await thrown(() => loadRateLimitPolicy());
  assert(`limit ${JSON.stringify(value)}: startup stops naming TINA4_RATE_LIMIT`,
    startup !== null && startup.message.includes("TINA4_RATE_LIMIT"), String(startup));
  const cls = await thrown(() => new RateLimiter());
  assert(`limit ${JSON.stringify(value)}: RateLimiter refuses it`, cls !== null && cls.message.includes("TINA4_RATE_LIMIT"), String(cls));
  const fn = await thrown(() => rateLimiter());
  assert(`limit ${JSON.stringify(value)}: rateLimiter() refuses it`, fn !== null && fn.message.includes("TINA4_RATE_LIMIT"), String(fn));
}
for (const value of ["0", "-1", "abc"]) {
  setEnv("TINA4_RATE_LIMIT", "3");
  setEnv("TINA4_RATE_WINDOW", value);
  resetPolicy();
  const startup = await thrown(() => loadRateLimitPolicy());
  assert(`window ${JSON.stringify(value)}: startup stops naming TINA4_RATE_WINDOW`,
    startup !== null && startup.message.includes("TINA4_RATE_WINDOW"), String(startup));
}
setEnv("TINA4_RATE_WINDOW", undefined);
{
  setEnv("TINA4_RATE_LIMIT", "banana");
  resetPolicy();
  let refused: Error | null = null;
  try {
    const s = await startServer({
      port: await freePort(),
      routesDir: join(TEST_DIR, "none/src/routes"),
      modelsDir: join(TEST_DIR, "none/src/models"),
      staticDir: join(TEST_DIR, "none/public"),
    });
    s.close();
  } catch (error) {
    refused = error as Error;
  }
  assert("startServer refuses TINA4_RATE_LIMIT=banana, naming it",
    refused !== null && refused.message.includes("TINA4_RATE_LIMIT"), String(refused));
}

// ── the policy is read once ────────────────────────────────────────────────
console.log("\n--- read once ---");
{
  setEnv("TINA4_RATE_LIMIT", "5");
  resetPolicy();
  await loadRateLimitPolicy();
  const client = withGlobalLimiter();
  setEnv("TINA4_RATE_LIMIT", "1000"); // not re-read per request
  const seen = await statuses(client, 8, "/rl170/login");
  // The dispatcher's stage AND the registered RateLimiterMiddleware see every
  // request: five get through, so each was counted once, not twice.
  assert("the policy is read once at startup", seen === '{"401":5,"429":3}', seen);
  MiddlewareRunner.reset();
  resetPolicy();
}

// ── what is counted ────────────────────────────────────────────────────────
console.log("\n--- probes ---");
{
  setEnv("TINA4_RATE_LIMIT", "2");
  resetPolicy();
  const client = withGlobalLimiter();
  let bypassed = true;
  for (const path of ["/__health", "/health", "/__health/", "/__ready", "/ready"]) {
    for (let i = 0; i < 4; i++) {
      const r = await client.get(path);
      if (r.status === 429 || r.headers["x-ratelimit-limit"] !== undefined) bypassed = false;
    }
  }
  assert("health and readiness probes are never counted", bypassed);
  const page = await statuses(client, 3, "/rl170/page", undefined, "get");
  assert("the probes left the budget untouched", page === '{"200":2,"429":1}', page);
  MiddlewareRunner.reset();
}

// ── a route limiter on a protected route (valid token) ─────────────────────
console.log("\n--- route limiter ---");
{
  setEnv("TINA4_RATE_LIMIT", "5");
  resetPolicy();
  const token = getToken({ sub: "user-1" });
  for (const [label, make] of [
    ["RateLimiterMiddleware", () => RateLimiterMiddleware],
    ["rateLimiter()", () => rateLimiter({ limit: 5, windowSeconds: 60 })],
  ] as Array<[string, () => unknown]>) {
    resetPolicy();
    const router = new Router();
    router.post("/rl170/orders", async (_req, res) => res.json({ ok: true }), [make() as never]);
    const seen = await statuses(new TestClient(router), 8, "/rl170/orders", { Authorization: `Bearer ${token}` });
    assert(`${label} on a protected route counts a valid token`, seen === '{"200":5,"429":3}', seen);
  }
  setEnv("TINA4_RATE_LIMIT", undefined);
  resetPolicy();
}

// ── the table of addresses ─────────────────────────────────────────────────
console.log("\n--- table ---");
{
  const limiter = new RateLimiter({ limit: 5, windowSeconds: 1 });
  for (let i = 0; i < 500; i++) await limiter.check(`2001:db8::${i.toString(16)}`);
  await new Promise((r) => setTimeout(r, 1300));
  await limiter.check("203.0.113.9");
  const size = (limiter as any).store.size();
  assert("addresses whose bucket has refilled are dropped", size === 1, `holding ${size}`);

  const busy = new RateLimiter({ limit: 3, windowSeconds: 60 });
  for (let i = 0; i < 3; i++) await busy.check("203.0.113.9");
  for (let i = 0; i < 12_000; i++) await busy.check(`2001:db8::${(i >> 16).toString(16)}:${(i & 0xffff).toString(16)}`);
  assert("a flood of other addresses never resets a count", (await busy.check("203.0.113.9")).allowed === false);
}

// ── the default: a real server boot with TINA4_RATE_LIMIT unset ────────────
console.log("\n--- the default ---");
{
  mkdirSync(join(TEST_DIR, "src/routes/api/ping"), { recursive: true });
  writeFileSync(join(TEST_DIR, "package.json"), '{"type":"module"}');
  writeFileSync(join(TEST_DIR, "src/routes/api/ping/get.ts"), `
export default async function(req: any, res: any) { res.json({ pong: true }); }
`);
  mkdirSync(join(TEST_DIR, "src/routes/api/orders"), { recursive: true });
  writeFileSync(join(TEST_DIR, "src/routes/api/orders/post.ts"), `
export default async function(req: any, res: any) { res.json({ ok: true }); }
`);
  setEnv("TINA4_RATE_LIMIT", undefined);
  resetPolicy();
  const PORT = await freePort();
  const server = await startServer({
    port: PORT,
    routesDir: join(TEST_DIR, "src/routes"),
    modelsDir: join(TEST_DIR, "src/models"),
    staticDir: join(TEST_DIR, "public"),
  });
  const get = (path: string) => new Promise<number>((resolve, reject) => {
    const req = http.request({ hostname: "127.0.0.1", port: PORT, path, method: "GET" }, (res) => {
      res.resume();
      res.on("end", () => resolve(res.statusCode!));
    });
    req.on("error", reject);
    req.end();
  });
  const postWrongToken = () => new Promise<number>((resolve, reject) => {
    const req = http.request({
      hostname: "127.0.0.1", port: PORT, path: "/api/orders", method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer wrong-token" },
    }, (res) => {
      res.resume();
      res.on("end", () => resolve(res.statusCode!));
    });
    req.on("error", reject);
    req.end("{}");
  });
  const signIns: number[] = [];
  for (let i = 0; i < 5; i++) signIns.push(await postWrongToken());
  assert("failed sign-ins are refused by the auth gate", signIns.every((s) => s === 401), JSON.stringify(signIns));
  const seen: Record<number, number> = {};
  for (let i = 0; i < 300; i++) {
    const status = await get("/api/ping");
    seen[status] = (seen[status] ?? 0) + 1;
  }
  // ADR-0049 (amended 2026-12-08): off by default. Before 3.13.171 this was
  // {"200":95,"429":10} - Node limited every app at 100 per 60 s.
  assert("with no setting nothing is limited after boot, failed sign-ins included",
    JSON.stringify(seen) === '{"200":300}', JSON.stringify(seen));
  const health = [await get("/__health"), await get("/health")];
  assert("health probes answer 200", health.every((s) => s === 200), JSON.stringify(health));
  const missing = await get("/rl170/nowhere");
  assert("a request with no route is a 404, not a 429", missing === 404, String(missing));
  server.close();
}

// ── a long run of slashes in TINA4_RATE_LIMIT_URL is parsed in linear time ──
{
  // The database part was trimmed with /^\/+|\/+$/g, which backtracks on a
  // long run of "/" (CodeQL js/polynomial-redos): "2", 50 000 slashes, then "x"
  // took 1.7 s that way on V8; trimmed by index it is a few milliseconds.
  const url = "redis://cache:6379/2" + "/".repeat(50_000) + "x";
  const started = performance.now();
  let named = "";
  try { parseRateLimitUrl(url); } catch (error) { named = (error as Error).message; }
  const ms = performance.now() - started;
  assert("a long run of slashes in the URL is refused, naming the setting", named.includes("TINA4_RATE_LIMIT_URL"), named.slice(0, 80));
  assert("a long run of slashes in the URL is parsed in linear time", ms < 250, `${ms.toFixed(0)} ms`);
  assert("slashes around the database number are still trimmed",
    parseRateLimitUrl("redis://cache:6379//2//").db === 2, JSON.stringify(parseRateLimitUrl("redis://cache:6379//2//")));
}

try { rmSync(TEST_DIR, { recursive: true, force: true }); } catch { /* best effort */ }
console.log(`\n${"=".repeat(50)}`);
console.log(`  Results: \x1b[32m${pass} passed\x1b[0m, \x1b[31m${fail} failed\x1b[0m`);
console.log(`${"=".repeat(50)}\n`);
process.exit(fail > 0 ? 1 : 0);
