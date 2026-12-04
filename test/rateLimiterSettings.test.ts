/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * The rate limiter's default, its off switch, its settings, its place before
 * the auth gate, and its size. The rules, the same in tina4-python, tina4-php
 * and tina4-ruby:
 *
 *  - The limiter is on by default: 100 requests per 60 seconds per client
 *    address. TINA4_RATE_LIMIT and TINA4_RATE_WINDOW only change the numbers.
 *  - TINA4_RATE_LIMIT=off (or false, or 0) switches it off, logged once as
 *    "rate limiting disabled".
 *  - Any other limit or window that is not a positive whole number is logged
 *    once and replaced by the default. It never refuses every request and never
 *    switches limiting off.
 *  - A limiter attached to one route counts the requests the auth gate refuses.
 *  - The table of client addresses is bounded and drops addresses whose window passed.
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
import { RateLimiter } from "../packages/core/src/rateLimiter.ts";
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

function resetWarnings(): void {
  // Tolerates the ledger's absence so this file runs against code without one.
  (RateLimiter as any).resetWarnings?.();
}

async function statuses(client: TestClient, count: number, path: string, headers?: Record<string, string>) {
  const seen: Record<number, number> = {};
  for (let i = 0; i < count; i++) {
    const r = await client.post(path, { json: { password: String(i) }, headers });
    seen[r.status] = (seen[r.status] ?? 0) + 1;
  }
  return JSON.stringify(seen);
}

function freshRouter(): Router {
  const router = new Router();
  router.post("/rl170/login", async (_req, res) => res.json({ error: "wrong password" }, 401)).noAuth();
  return router;
}

console.log("=== Rate limiter settings ===\n");

// ── values that cannot work fall back to the default, logged once ──────────
console.log("--- bad values ---");
for (const value of ["-1", "abc", "2.5"]) {
  setEnv("TINA4_RATE_LIMIT", value);
  resetWarnings();
  const before = await logCount("TINA4_RATE_LIMIT");
  MiddlewareRunner.reset();
  MiddlewareRunner.use(RateLimiterMiddleware);
  (RateLimiterMiddleware as any).store.clear();
  const client = new TestClient(freshRouter());
  const first = await client.post("/rl170/login", { json: {} });
  assert(`limit ${JSON.stringify(value)}: first request is not refused`, first.status === 401, `got ${first.status}`);
  assert(`limit ${JSON.stringify(value)}: the default 100 applies`, first.headers["x-ratelimit-limit"] === "100",
    `got ${first.headers["x-ratelimit-limit"]}`);
  const seen = await statuses(client, 100, "/rl170/login");
  assert(`limit ${JSON.stringify(value)}: the 101st is refused`, seen === '{"401":99,"429":1}', seen);
  const logged = (await logCount("TINA4_RATE_LIMIT")) - before;
  assert(`limit ${JSON.stringify(value)}: logged exactly once`, logged === 1, `logged ${logged}`);
}
for (const value of ["0", "-1", "abc"]) {
  setEnv("TINA4_RATE_LIMIT", "3");
  setEnv("TINA4_RATE_WINDOW", value);
  resetWarnings();
  const before = await logCount("TINA4_RATE_WINDOW");
  MiddlewareRunner.reset();
  MiddlewareRunner.use(RateLimiterMiddleware);
  (RateLimiterMiddleware as any).store.clear();
  const seen = await statuses(new TestClient(freshRouter()), 5, "/rl170/login");
  assert(`window ${JSON.stringify(value)}: limiting stays on`, seen === '{"401":3,"429":2}', seen);
  const logged = (await logCount("TINA4_RATE_WINDOW")) - before;
  assert(`window ${JSON.stringify(value)}: logged exactly once`, logged === 1, `logged ${logged}`);
}
// The off switch, for the class middleware and the function middleware.
for (const value of ["off", "false", "0", "OFF"]) {
  setEnv("TINA4_RATE_LIMIT", value);
  resetWarnings();
  const before = await logCount("rate limiting disabled");
  MiddlewareRunner.reset();
  MiddlewareRunner.use(RateLimiterMiddleware);
  (RateLimiterMiddleware as any).store.clear();
  const router = freshRouter();
  router.post("/rl170/fn-off", async (_req, res) => res.json({ error: "wrong password" }, 401), [rateLimiter()]).noAuth();
  const client = new TestClient(router);
  const seen = await statuses(client, 150, "/rl170/login");
  assert(`TINA4_RATE_LIMIT=${value}: RateLimiterMiddleware does not limit`, !seen.includes("429"), seen);
  const fnSeen = await statuses(client, 150, "/rl170/fn-off");
  assert(`TINA4_RATE_LIMIT=${value}: rateLimiter() does not limit`, !fnSeen.includes("429"), fnSeen);
  const logged = (await logCount("rate limiting disabled")) - before;
  assert(`TINA4_RATE_LIMIT=${value}: says so once`, logged === 1, `logged ${logged}`);
}
{
  setEnv("TINA4_RATE_LIMIT", "");
  MiddlewareRunner.reset();
  MiddlewareRunner.use(RateLimiterMiddleware);
  (RateLimiterMiddleware as any).store.clear();
  const seen = await statuses(new TestClient(freshRouter()), 105, "/rl170/login");
  assert("an empty limit is the default", seen === '{"401":100,"429":5}', seen);
}
{
  MiddlewareRunner.reset();
  setEnv("TINA4_RATE_LIMIT", "-1");
  setEnv("TINA4_RATE_WINDOW", "-5");
  const limiter = new RateLimiter();
  assert("RateLimiter class applies the same rule", limiter.limit === 100 && limiter.window === 60,
    `got ${limiter.limit}/${limiter.window}`);
  const router = new Router();
  router.post("/rl170/fn", async (_req, res) => res.json({ error: "wrong password" }, 401), [rateLimiter()]).noAuth();
  const first = await new TestClient(router).post("/rl170/fn", { json: {} });
  assert("rateLimiter() applies the same rule", first.status === 401 && first.headers["x-ratelimit-limit"] === "100",
    `got ${first.status} / ${first.headers["x-ratelimit-limit"]}`);
}
MiddlewareRunner.reset();
setEnv("TINA4_RATE_WINDOW", undefined);

// ── a route limiter counts the requests the auth gate refuses ──────────────
console.log("\n--- route limiter before the auth gate ---");
{
  setEnv("TINA4_RATE_LIMIT", "5");
  const token = getToken({ sub: "user-1" });
  const cases: Array<[string, () => unknown]> = [
    ["RateLimiterMiddleware", () => RateLimiterMiddleware],
    ["rateLimiter()", () => rateLimiter({ limit: 5, windowSeconds: 60 })],
  ];
  for (const [label, make] of cases) {
    for (const [who, header, expected] of [
      ["a wrong token", "Bearer wrong-token", '{"401":5,"429":3}'],
      ["a valid token", `Bearer ${token}`, '{"200":5,"429":3}'],
    ] as const) {
      (RateLimiterMiddleware as any).store.clear();
      const router = new Router();
      router.post("/rl170/orders", async (_req, res) => res.json({ ok: true }), [make() as never]);
      const seen = await statuses(new TestClient(router), 8, "/rl170/orders", { Authorization: header });
      assert(`${label} on a protected route counts ${who}`, seen === expected, seen);
    }
  }
  setEnv("TINA4_RATE_LIMIT", undefined);
}

// ── the table of addresses is bounded ─────────────────────────────────────
console.log("\n--- bounded table ---");
{
  const limiter = new RateLimiter({ limit: 5, windowSeconds: 1 });
  for (let i = 0; i < 500; i++) limiter.check(`2001:db8::${i.toString(16)}`);
  await new Promise((r) => setTimeout(r, 1300));
  limiter.check("203.0.113.9");
  const size = (limiter as any).store.size;
  assert("addresses whose window has passed are dropped", size === 1, `holding ${size}`);

  const cap = (RateLimiter as any).MAX_TRACKED ?? 10_000;
  const big = new RateLimiter({ limit: 5, windowSeconds: 60 });
  for (let i = 0; i < cap + 50; i++) big.check(`2001:db8::${(i >> 16).toString(16)}:${(i & 0xffff).toString(16)}`);
  const held = (big as any).store.size;
  assert("the table of addresses has an upper bound", held <= cap, `holding ${held}`);
}

// ── the default: a real server boot with TINA4_RATE_LIMIT unset ────────────
console.log("\n--- the switch ---");
{
  mkdirSync(join(TEST_DIR, "src/routes/api/ping"), { recursive: true });
  writeFileSync(join(TEST_DIR, "package.json"), '{"type":"module"}');
  writeFileSync(join(TEST_DIR, "src/routes/api/ping/get.ts"), `
export default async function(req: any, res: any) { res.json({ pong: true }); }
`);
  setEnv("TINA4_RATE_LIMIT", undefined);
  const PORT = await freePort();
  const server = await startServer({
    port: PORT,
    routesDir: join(TEST_DIR, "src/routes"),
    modelsDir: join(TEST_DIR, "src/models"),
    staticDir: join(TEST_DIR, "public"),
  });
  const seen: Record<number, number> = {};
  for (let i = 0; i < 110; i++) {
    const status = await new Promise<number>((resolve, reject) => {
      const req = http.request({ hostname: "127.0.0.1", port: PORT, path: "/api/ping", method: "GET" }, (res) => {
        res.resume();
        res.on("end", () => resolve(res.statusCode!));
      });
      req.on("error", reject);
      req.end();
    });
    seen[status] = (seen[status] ?? 0) + 1;
  }
  assert("with no setting the default limit applies after boot", JSON.stringify(seen) === '{"200":100,"429":10}', JSON.stringify(seen));
  server.close();
}

try { rmSync(TEST_DIR, { recursive: true, force: true }); } catch { /* best effort */ }
console.log(`\n${"=".repeat(50)}`);
console.log(`  Results: \x1b[32m${pass} passed\x1b[0m, \x1b[31m${fail} failed\x1b[0m`);
console.log(`${"=".repeat(50)}\n`);
process.exit(fail > 0 ? 1 : 0);
