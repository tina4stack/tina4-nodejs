/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * Unit tests for DevAdmin utility classes (MessageLog, RequestInspector, ErrorTracker).
 * Run with: npx tsx test/devAdmin.test.ts
 */
import {
  MessageLog, RequestInspector, ErrorTracker,
} from "../packages/core/src/index.ts";
import { SQLiteAdapter } from "../packages/orm/src/index.ts";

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

console.log("=== DevAdmin Tests ===\n");

// ── MessageLog ──────────────────────────────────────────────

console.log("--- MessageLog ---");

// Clear any state from previous tests
MessageLog.clear();

MessageLog.log("http", "info", "Request received", { path: "/api/users" });
MessageLog.log("http", "warn", "Slow request", { durationMs: 500 });
MessageLog.log("auth", "error", "Invalid token");

const allLogs = MessageLog.get();
assert("get() returns logged messages", allLogs.length === 3);
assert("messages are in reverse order (newest first)", allLogs[0].message === "Invalid token");
assert("message has id", typeof allLogs[0].id === "string");
assert("message has timestamp", typeof allLogs[0].timestamp === "string");
assert("message has category", allLogs[0].category === "auth");
assert("message has level", allLogs[0].level === "error");
assert("message has data when provided", allLogs[2].data !== undefined);

// --- MessageLog get with category filter ---
console.log("\n--- MessageLog category filter ---");

const httpLogs = MessageLog.get("http");
assert("get(category) filters by category", httpLogs.length === 2);
assert("filtered logs all have correct category", httpLogs.every((l) => l.category === "http"));

const authLogs = MessageLog.get("auth");
assert("auth category has 1 log", authLogs.length === 1);

// --- MessageLog get with limit ---
console.log("\n--- MessageLog limit ---");

const limited = MessageLog.get(undefined, 1);
assert("get with limit returns limited results", limited.length === 1);

// --- MessageLog count ---
console.log("\n--- MessageLog count ---");

const counts = MessageLog.count();
assert("count returns total", counts.total === 3);
assert("count returns http count", counts.http === 2);
assert("count returns auth count", counts.auth === 1);

// --- MessageLog clear with category ---
console.log("\n--- MessageLog clear ---");

MessageLog.clear("http");
const afterClearHttp = MessageLog.get();
assert("clear(category) removes only that category", afterClearHttp.length === 1);
assert("remaining message is auth", afterClearHttp[0].category === "auth");

// --- MessageLog clear all ---
MessageLog.clear();
const afterClearAll = MessageLog.get();
assert("clear() removes all messages", afterClearAll.length === 0);

// ── RequestInspector ────────────────────────────────────────

console.log("\n--- RequestInspector ---");

RequestInspector.clear();

RequestInspector.capture("GET", "/api/users", 200, 12.5);
RequestInspector.capture("POST", "/api/users", 201, 45.3);
RequestInspector.capture("GET", "/api/users/1", 404, 3.7);
RequestInspector.capture("GET", "/api/health", 500, 200.1);

const reqs = RequestInspector.get();
assert("get() returns captured requests", reqs.length === 4);
assert("requests are in reverse order", reqs[0].path === "/api/health");
assert("request has id", typeof reqs[0].id === "string");
assert("request has timestamp", typeof reqs[0].timestamp === "string");
assert("request has method", reqs[0].method === "GET");
assert("request has status", reqs[0].status === 500);
assert("request has durationMs", typeof reqs[0].durationMs === "number");

// --- RequestInspector get with limit ---
console.log("\n--- RequestInspector limit ---");

const limitedReqs = RequestInspector.get(2);
assert("get(limit) limits results", limitedReqs.length === 2);

// --- RequestInspector stats ---
console.log("\n--- RequestInspector stats ---");

const stats = RequestInspector.stats();
assert("stats total is 4", stats.total === 4);
assert("stats has avgMs", typeof stats.avgMs === "number" && stats.avgMs > 0);
assert("stats errors counts 4xx and 5xx", stats.errors === 2);
assert("stats slowestMs is max duration", stats.slowestMs >= 200);

// --- RequestInspector stats empty ---
console.log("\n--- RequestInspector stats empty ---");

RequestInspector.clear();
const emptyStats = RequestInspector.stats();
assert("empty stats total is 0", emptyStats.total === 0);
assert("empty stats avgMs is 0", emptyStats.avgMs === 0);
assert("empty stats errors is 0", emptyStats.errors === 0);
assert("empty stats slowestMs is 0", emptyStats.slowestMs === 0);

// --- RequestInspector clear ---
console.log("\n--- RequestInspector clear ---");

RequestInspector.capture("GET", "/test", 200, 1);
RequestInspector.clear();
assert("clear empties requests", RequestInspector.get().length === 0);

// ── ErrorTracker ────────────────────────────────────────────

console.log("\n--- ErrorTracker ---");

// Clear static state
ErrorTracker.reset();

ErrorTracker.capture("Error", "Something went wrong", "Error\n  at main.ts:10");
ErrorTracker.capture("Error", "Database connection failed");
ErrorTracker.capture("Error", "Timeout exceeded", "Error\n  at db.ts:42");

const errors = ErrorTracker.get();
assert("get() returns tracked errors", errors.length === 3);
assert("errors are in reverse order", errors[0].message === "Timeout exceeded");
assert("error has id", typeof errors[0].id === "string");
assert("error has timestamp", typeof errors[0].timestamp === "string");
assert("error has message", errors[0].message === "Timeout exceeded");
assert("error has stack when provided", typeof errors[0].stack === "string");
assert("error has resolved=false", errors[0].resolved === false);
assert("error without stack has undefined stack", errors[1].stack === undefined);

// --- ErrorTracker capture dedup ---
console.log("\n--- ErrorTracker capture dedup ---");

ErrorTracker.reset();
ErrorTracker.capture("ValueError", "bad input", "", "app.ts", 10);
ErrorTracker.capture("ValueError", "bad input", "", "app.ts", 10);
const dedupErrors = ErrorTracker.get();
assert("dedup: same error produces 1 entry", dedupErrors.length === 1);
assert("dedup: count increments to 2", (dedupErrors[0] as any).count === 2);

// --- ErrorTracker resolve ---
console.log("\n--- ErrorTracker resolve ---");

ErrorTracker.reset();
ErrorTracker.capture("Error", "Timeout exceeded", "Error\n  at db.ts:42");
ErrorTracker.capture("Error", "Database connection failed");
const errorsForResolve = ErrorTracker.get();
const errId = errorsForResolve[0].id;
const resolved = ErrorTracker.resolve(errId);
assert("resolve returns true for existing error", resolved === true);

const updatedErrors = ErrorTracker.get();
const resolvedErr = updatedErrors.find((e) => e.id === errId);
assert("resolved error has resolved=true", resolvedErr?.resolved === true);

const resolveFalse = ErrorTracker.resolve("nonexistent-id");
assert("resolve returns false for unknown id", resolveFalse === false);

// --- ErrorTracker clearResolved ---
console.log("\n--- ErrorTracker clearResolved ---");

ErrorTracker.clearResolved();
const afterClearResolved = ErrorTracker.get();
assert("clearResolved removes resolved errors", afterClearResolved.length === 1);
assert("unresolved errors remain", afterClearResolved.every((e) => e.resolved === false));

// --- ErrorTracker health ---
console.log("\n--- ErrorTracker health ---");

ErrorTracker.reset();
ErrorTracker.capture("Error", "one", "", "a.ts", 1);
ErrorTracker.capture("Error", "two", "", "b.ts", 2);
const healthId = ErrorTracker.get()[0].id;
ErrorTracker.resolve(healthId);
const health = ErrorTracker.health();
assert("health total is 2", health.total === 2);
assert("health unresolved is 1", health.unresolved === 1);
assert("health resolved is 1", health.resolved === 1);
assert("health healthy is false", health.healthy === false);

// --- ErrorTracker health empty ---
ErrorTracker.reset();
const emptyHealth = ErrorTracker.health();
assert("empty health is healthy", emptyHealth.healthy === true);
assert("empty health total is 0", emptyHealth.total === 0);

// --- ErrorTracker unresolvedCount ---
console.log("\n--- ErrorTracker unresolvedCount ---");

ErrorTracker.reset();
ErrorTracker.capture("Error", "one", "", "a.ts", 1);
ErrorTracker.capture("Error", "two", "", "b.ts", 2);
const ucId = ErrorTracker.get()[0].id;
ErrorTracker.resolve(ucId);
assert("unresolvedCount returns 1", ErrorTracker.unresolvedCount() === 1);

// --- ErrorTracker clearAll ---
console.log("\n--- ErrorTracker clearAll ---");

ErrorTracker.capture("Error", "three", "", "c.ts", 3);
ErrorTracker.clearAll();
assert("clearAll removes all errors", ErrorTracker.get().length === 0);

// --- ErrorTracker reset ---
console.log("\n--- ErrorTracker reset ---");

ErrorTracker.capture("Error", "after-clear");
ErrorTracker.reset();
assert("reset removes all errors", ErrorTracker.get().length === 0);

// --- ErrorTracker track (legacy alias) ---
console.log("\n--- ErrorTracker track (legacy) ---");

ErrorTracker.reset();
ErrorTracker.track("Legacy message", "stack trace");
const legacyErrors = ErrorTracker.get();
assert("track still works as legacy alias", legacyErrors.length === 1);
assert("track message stored", legacyErrors[0].message === "Legacy message");

// ── Multi-statement SQL execution ──────────────────────────

console.log("\n--- Multi-statement SQL execution ---");

const multiDb = new SQLiteAdapter(":memory:");

// Execute multi-statement batch: CREATE TABLE + INSERTs (mirrors handleQuery logic)
multiDb.startTransaction();
multiDb.execute("CREATE TABLE test_multi (id INTEGER PRIMARY KEY, name TEXT)");
multiDb.execute("INSERT INTO test_multi (id, name) VALUES (1, 'Alice')");
multiDb.execute("INSERT INTO test_multi (id, name) VALUES (2, 'Bob')");
multiDb.commit();

const multiRows = multiDb.fetch<{ id: number; name: string }>("SELECT * FROM test_multi");
assert("multi-statement: table created and rows inserted", multiRows.length === 2);
assert("multi-statement: first row is Alice", multiRows[0].name === "Alice");
assert("multi-statement: second row is Bob", multiRows[1].name === "Bob");
multiDb.close();

// ── Multi-statement rollback ───────────────────────────────

console.log("\n--- Multi-statement rollback ---");

const rbDb = new SQLiteAdapter(":memory:");
// CREATE TABLE runs outside a transaction (auto-commit)
rbDb.execute("CREATE TABLE test_rb (id INTEGER PRIMARY KEY, name TEXT)");

// Start transaction, insert a row, then try bad statement
rbDb.startTransaction();
rbDb.execute("INSERT INTO test_rb (id, name) VALUES (1, 'Alice')");
let rollbackError = false;
try {
  rbDb.execute("INSERT INTO nonexistent_table (x) VALUES (1)");
} catch {
  rollbackError = true;
  rbDb.rollback();
}
assert("multi-statement rollback: bad statement throws error", rollbackError === true);

// After rollback, the valid INSERT should also be rolled back
const rbRows = rbDb.fetch<{ id: number }>("SELECT * FROM test_rb");
assert("multi-statement rollback: no rows after rollback", rbRows.length === 0);
rbDb.close();

// ── SQLite LIMIT dedup ─────────────────────────────────────

console.log("\n--- SQLite LIMIT dedup ---");

const limDb = new SQLiteAdapter(":memory:");
limDb.execute("CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT)");
limDb.startTransaction();
for (let i = 0; i < 10; i++) {
  limDb.execute(`INSERT INTO items (id, name) VALUES (${i}, 'item${i}')`);
}
limDb.commit();

// SQL already has LIMIT — should NOT double it
const withLimit = limDb.fetch<{ id: number }>("SELECT * FROM items LIMIT 3", undefined, 20);
assert("fetch with existing LIMIT: returns 3 rows (not 20)", withLimit.length === 3);

// SQL without LIMIT — adapter adds the requested limit
const withoutLimit = limDb.fetch<{ id: number }>("SELECT * FROM items", undefined, 5);
assert("fetch without LIMIT: adapter adds limit, returns 5 rows", withoutLimit.length === 5);

// SQL without LIMIT and no limit param — returns all rows
const noLimitParam = limDb.fetch<{ id: number }>("SELECT * FROM items");
assert("fetch with no limit param: returns all 10 rows", noLimitParam.length === 10);

limDb.close();

// ── DevAdmin API Endpoint Tests ────────────────────────────
// These tests boot a REAL Tina4 server (startServer, a real listening socket)
// and drive every /__dev/api endpoint over real HTTP from the loopback
// address, asserting the response the dashboard actually receives. No handler
// is called directly and no request/response object is hand-built: the real
// router, the real dev-admin gate (TINA4_DEBUG=true + a loopback peer) and the
// real response serialisation all sit between the test and the handler.

console.log("\n--- DevAdmin API Endpoint Tests ---");

import {
  DevAdmin, startServer,
} from "../packages/core/src/index.ts";
import { Router } from "../packages/core/src/index.ts";
import http from "node:http";
import { freePort } from "./freePort.ts";

// The real env the /__dev gate needs: debug on. The peer is loopback because
// every request below leaves from 127.0.0.1 over a real socket.
process.env.TINA4_DEBUG = "true";
process.env.TINA4_RATE_LIMIT = "100000";
process.env.TINA4_NO_AI_PORT = "true";
// A boot secret of at least 32 bytes, so startServer never has to generate one.
process.env.TINA4_SECRET = "devadmin-test-secret-0123456789abcdef";

// A throwaway project to serve. startServer and the dev-admin file/reload
// endpoints resolve paths from process.cwd(), so serve from inside it (the
// repo checkout is never written to). Restored before exit.
const { mkdtempSync: mkTmp, mkdirSync: mkDir, writeFileSync: writeF, rmSync: rmTree } = await import("node:fs");
const { tmpdir: osTmp } = await import("node:os");
const { join: pjoin } = await import("node:path");
const APP_DIR = mkTmp(pjoin(osTmp(), "tina4-devadmin-http-"));
mkDir(pjoin(APP_DIR, "src", "routes"), { recursive: true });
writeF(pjoin(APP_DIR, "package.json"), '{"type":"module"}');
writeF(
  pjoin(APP_DIR, "src", "routes", "get.ts"),
  "export default async function (_req: any, res: any) { return res.json({ ok: true }); }\n",
);
const ORIG_CWD = process.cwd();
process.chdir(APP_DIR);

// ...and a server booted with TINA4_DEBUG off has no /__dev surface at all.
{
  process.env.TINA4_DEBUG = "false";
  const prodPort = await freePort();
  const prod = await startServer({
    port: prodPort,
    routesDir: pjoin(APP_DIR, "src", "routes"),
    modelsDir: pjoin(APP_DIR, "src", "models"),
    staticDir: pjoin(APP_DIR, "public"),
  });
  await new Promise((r) => setTimeout(r, 40));
  const status = await new Promise<number>((resolve, reject) => {
    http.get({ host: "127.0.0.1", port: prodPort, path: "/__dev/api/system", agent: false }, (r) => {
      r.resume();
      r.on("end", () => resolve(r.statusCode ?? 0));
    }).on("error", reject);
  });
  prod.close();
  await new Promise((r) => setTimeout(r, 30));
  process.env.TINA4_DEBUG = "true";
  assert("a server booted with TINA4_DEBUG off serves no /__dev/api/system (404)",
    status === 404, `status=${status}`);
}

const PORT = await freePort();
const boot = await startServer({
  port: PORT,
  routesDir: pjoin(APP_DIR, "src", "routes"),
  modelsDir: pjoin(APP_DIR, "src", "models"),
  staticDir: pjoin(APP_DIR, "public"),
});
await new Promise((r) => setTimeout(r, 40));
const router = boot.router;

// True when the real server's route table carries method + pattern.
function isRegistered(method: string, pattern: string): boolean {
  return router.getRoutes().some((r) => r.method === method && r.pattern === pattern);
}

// A real HTTP request over a real socket to the real server (fresh connection
// each time). Returns the status and the parsed JSON body.
function call(
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; data: any; raw: string }> {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = http.request(
      {
        host: "127.0.0.1", port: PORT, path, method, agent: false,
        headers: {
          ...(payload !== undefined
            ? { "Content-Type": "application/json", "Content-Length": String(Buffer.byteLength(payload)) }
            : {}),
          Connection: "close",
          ...headers,
        },
      },
      (res) => {
        let raw = "";
        res.setEncoding("utf-8");
        res.on("data", (c) => (raw += c));
        res.on("end", () => {
          let data: any;
          try { data = JSON.parse(raw); } catch { data = raw; }
          resolve({ status: res.statusCode ?? 0, data, raw });
        });
      },
    );
    req.on("error", reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}
const get = (path: string) => call("GET", path);

// The gate is real: the debug server admits a loopback peer...
{
  const on = await get("/__dev/api/system");
  assert("the real /__dev gate admits a loopback peer with TINA4_DEBUG on",
    on.status === 200, `status=${on.status}`);
}

// --- Agent chat/execute proxy removed; MCP grounding + editor/metrics kept ---
// The dev-admin agentic chat panel and its two server proxies to the CLI Rust
// agent (POST /__dev/api/chat, POST /__dev/api/execute) were removed in
// 3.13.132. These endpoints must be GONE from the real route table (an actual
// request 404s because no route matches), while the MCP grounding surface AI
// coders rely on and the editor/metrics endpoints that become the landing view
// must REMAIN. Real DevAdmin.register on a real Router — no mocks; the route
// table IS the behavioural truth (the router 404s anything absent from it).
console.log("\n--- agent chat/execute proxy removed ---");
{
  const prevDebug = process.env.TINA4_DEBUG;
  const prevMcp = process.env.TINA4_MCP;
  // Explicit TINA4_MCP enables the (separately gated) /mcp routes on any host,
  // so the KEEP assertions below are deterministic regardless of test host.
  process.env.TINA4_DEBUG = "true";
  process.env.TINA4_MCP = "true";
  const agentRouter = new Router();
  DevAdmin.register(agentRouter);
  const has = (method: string, pattern: string) =>
    agentRouter.getRoutes().some((r) => r.method === method && r.pattern === pattern);

  // REMOVED — the agentic chat panel's server proxies to the Rust agent.
  assert("POST /__dev/api/chat is removed (agent chat endpoint gone)", !has("POST", "/__dev/api/chat"));
  assert("POST /__dev/api/execute is removed (agent execute proxy gone)", !has("POST", "/__dev/api/execute"));

  // KEPT — MCP grounding config + tool bridge AI coders depend on.
  assert("GET /__dev/api/grounding/status kept", has("GET", "/__dev/api/grounding/status"));
  assert("POST /__dev/api/grounding/token kept", has("POST", "/__dev/api/grounding/token"));
  assert("GET /__dev/api/mcp/tools kept", has("GET", "/__dev/api/mcp/tools"));
  assert("POST /__dev/api/mcp/call kept", has("POST", "/__dev/api/mcp/call"));

  // KEPT — editor + metrics endpoints that become the dev-admin landing view.
  assert("GET /__dev/api/file (editor) kept", has("GET", "/__dev/api/file"));
  assert("GET /__dev/api/metrics/full (metrics) kept", has("GET", "/__dev/api/metrics/full"));

  // And on the real server: a request to a removed endpoint matches no route.
  const chat = await call("POST", "/__dev/api/chat", { message: "hi" }, { "Sec-Fetch-Site": "same-origin" });
  assert("a real POST /__dev/api/chat reaches no route (404)", chat.status === 404, `status=${chat.status}`);

  if (prevDebug === undefined) delete process.env.TINA4_DEBUG; else process.env.TINA4_DEBUG = prevDebug;
  if (prevMcp === undefined) delete process.env.TINA4_MCP; else process.env.TINA4_MCP = prevMcp;
}

// --- handleStatus ---
console.log("\n--- handleStatus endpoint ---");

assert("handleStatus handler is registered", isRegistered("GET", "/__dev/api/status"));

{
  // Seed some data so status has content
  MessageLog.clear();
  MessageLog.log("test", "info", "status check");
  RequestInspector.clear();
  RequestInspector.capture("GET", "/test", 200, 5);

  // Register a known user route on the SERVER's router so the reported route
  // count must reflect the real route table (not just be a number).
  router.get("/__status_probe_route", async (_req, res2) => res2.json({ ok: true }));
  const realRouteCount = router.getRoutes().length;

  const res = await get("/__dev/api/status");
  const data = res.data;

  assert("handleStatus answers 200 over HTTP", res.status === 200, `status=${res.status}`);
  assert("handleStatus returns an object", typeof data === "object" && data !== null);
  assert("handleStatus has framework field", typeof data.framework === "string" && data.framework.includes("tina4-nodejs"));
  // routes must equal the live router's real route-table length, and must
  // include the probe route we just registered.
  assert("handleStatus routes reflects the real route table",
    data.routes === realRouteCount,
    `data.routes=${data.routes} expected ${realRouteCount}`);
  assert("handleStatus routes counts our newly-registered probe route",
    data.routes >= 1 && router.getRoutes().some((r) => r.pattern === "/__status_probe_route"));
  const probe = await get("/__status_probe_route");
  assert("the probe route is really served by the same server",
    probe.status === 200 && probe.data?.ok === true, `status=${probe.status}`);
  assert("handleStatus has messages field", data.messages !== undefined);
  assert("handleStatus has requests field", data.requests !== undefined);
  // memory: rss must be a real positive megabyte count from process.memoryUsage().
  const liveRssMb = Math.round(process.memoryUsage().rss / 1048576);
  assert("handleStatus memory.rss is a real positive MB count",
    typeof data.memory === "object" && data.memory.rss > 0 && data.memory.rss <= liveRssMb + 64,
    `data.memory.rss=${data.memory?.rss} liveRssMb=${liveRssMb}`);
  // uptime: the handler returns Math.round(process.uptime()); it must track the
  // real process uptime (non-negative and not beyond it — a sub-second uptime
  // legitimately rounds to 0), not be an arbitrary number.
  assert("handleStatus uptime tracks the real process.uptime()",
    typeof data.uptime === "number" && data.uptime >= 0 && data.uptime <= Math.ceil(process.uptime()) + 1,
    `data.uptime=${data.uptime} process.uptime=${process.uptime()}`);
  // timestamp: a real, parseable, near-now ISO date (within 5s of Date.now()).
  const tsMs = new Date(data.timestamp).getTime();
  assert("handleStatus timestamp is a finite near-now ISO date",
    Number.isFinite(tsMs) && Math.abs(Date.now() - tsMs) < 5000,
    `data.timestamp=${data.timestamp}`);
  // nodeVersion: the actual running Node version.
  assert("handleStatus nodeVersion equals process.version",
    data.nodeVersion === process.version,
    `data.nodeVersion=${data.nodeVersion} process.version=${process.version}`);
  // debug: TINA4_DEBUG was set to "true" above, so it must reflect that.
  assert("handleStatus debug reflects TINA4_DEBUG=true",
    data.debug === process.env.TINA4_DEBUG && data.debug === "true",
    `data.debug=${data.debug}`);
  assert("handleStatus has health field", typeof data.health === "object");
}

// --- handleRoutes ---
console.log("\n--- handleRoutes endpoint ---");

assert("handleRoutes handler is registered", isRegistered("GET", "/__dev/api/routes"));

{
  const res = await get("/__dev/api/routes");
  const data = res.data;

  assert("handleRoutes returns an object", typeof data === "object" && data !== null);
  assert("handleRoutes has routes array", Array.isArray(data.routes));
  assert("handleRoutes has count field", typeof data.count === "number");
  assert("handleRoutes count matches routes length", data.count === data.routes.length);
  // Internal routes (/__dev) should be filtered out
  const hasDevRoute = data.routes.some((r: any) => r.path.startsWith("/__dev"));
  assert("handleRoutes filters out /__dev routes", !hasDevRoute);
  // ...while the app's own routes on the real server are listed.
  assert("handleRoutes lists the server's real user route",
    data.routes.some((r: any) => r.path === "/__status_probe_route"),
    `paths=${data.routes.map((r: any) => r.path).join(",")}`);
}

// --- handleMessages ---
console.log("\n--- handleMessages endpoint ---");

assert("handleMessages handler is registered", isRegistered("GET", "/__dev/api/messages"));

{
  MessageLog.clear();
  MessageLog.log("api", "info", "Test message 1");
  MessageLog.log("api", "warn", "Test message 2");

  const res = await get("/__dev/api/messages");
  const data = res.data;

  assert("handleMessages returns an object", typeof data === "object" && data !== null);
  assert("handleMessages has messages array", Array.isArray(data.messages));
  assert("handleMessages messages has correct count", data.messages.length === 2,
    `got ${data.messages?.length}: ${JSON.stringify(data.messages?.map((m: any) => m.message))}`);
  assert("handleMessages has counts field", typeof data.counts === "object");
  assert("handleMessages counts has total", typeof data.counts.total === "number");

  // Test category filter via query param
  MessageLog.log("other", "info", "Other category");
  const filteredData = (await get("/__dev/api/messages?category=api")).data;
  assert("handleMessages category filter works", filteredData.messages.length === 2);
  assert("handleMessages filtered messages are all 'api'", filteredData.messages.every((m: any) => m.category === "api"));
}

// --- handleSystem ---
console.log("\n--- handleSystem endpoint ---");

assert("handleSystem handler is registered", isRegistered("GET", "/__dev/api/system"));

{
  const os = await import("node:os");
  const data = (await get("/__dev/api/system")).data;

  assert("handleSystem returns an object", typeof data === "object" && data !== null);
  // Each field must equal the real value computed from the live process, not
  // merely be of the right JS type. The server runs in THIS process.
  assert("handleSystem node_version equals process.version",
    data.node_version === process.version, `got ${data.node_version}`);
  assert("handleSystem platform equals process.platform",
    data.platform === process.platform, `got ${data.platform}`);
  assert("handleSystem architecture equals process.arch",
    data.architecture === process.arch, `got ${data.architecture}`);
  assert("handleSystem pid equals process.pid",
    data.pid === process.pid, `got ${data.pid}`);
  assert("handleSystem cpus equals os.cpus().length",
    data.cpus === os.cpus().length, `got ${data.cpus} expected ${os.cpus().length}`);
  assert("handleSystem memory_mb is a real positive MB count",
    typeof data.memory_mb === "number" && data.memory_mb > 0, `got ${data.memory_mb}`);
  assert("handleSystem has memory object", typeof data.memory === "object");
  assert("handleSystem memory has current_mb", typeof data.memory.current_mb === "number");
  assert("handleSystem has framework object", typeof data.framework === "object");
  assert("handleSystem framework has name", data.framework.name === "tina4-nodejs");
  assert("handleSystem has uptime object", typeof data.uptime === "object");
  assert("handleSystem uptime has seconds", typeof data.uptime.seconds === "number");
  assert("handleSystem has node object", typeof data.node === "object");
}

// --- handleSystem memory: current RSS vs peak RSS (parity with tina4-python#316) ---
// memory_mb / memory.current_mb were V8's heapUsed, which leaves out Buffers,
// and memory.peak_mb was the CURRENT rss. Grow the server process by a real
// 150 MB Buffer, free it with a real GC, and compare what the real endpoint
// reports with the kernel's own figures for this (the server's) process.
console.log("\n--- handleSystem memory is current RSS, peak is the real peak ---");

{
  const fs = await import("node:fs");
  const v8 = await import("node:v8");
  const vm = await import("node:vm");
  v8.setFlagsFromString("--expose-gc");
  const gc = vm.runInNewContext("gc") as () => void;

  // The kernel's VmRSS / VmHWM where /proc exists (Linux CI), read
  // independently of Node; elsewhere Node's own rss / ru_maxrss.
  const kernelMb = (key: "VmRSS" | "VmHWM"): number => {
    try {
      const m = fs.readFileSync("/proc/self/status", "utf8").match(new RegExp(`${key}:\\s+(\\d+)`));
      if (m) return Number(m[1]) / 1024;
    } catch { /* no /proc on this platform */ }
    return key === "VmRSS" ? process.memoryUsage().rss / 1048576 : process.resourceUsage().maxRSS / 1024;
  };
  const near = (value: number, real: number) => Math.abs(value - real) <= 25 + 0.1 * real;
  const system = async () => {
    const r = await get("/__dev/api/system");
    if (r.status !== 200) throw new Error(`/__dev/api/system answered ${r.status}`);
    return r.data;
  };

  let blob: Buffer | null = Buffer.alloc(150 * 1024 * 1024, 1); // filled, so every page is resident
  const held = await system();
  const heldRss = kernelMb("VmRSS");
  assert("handleSystem memory_mb counts a held 150 MB Buffer (current RSS, not V8 heapUsed)",
    near(held.memory_mb, heldRss), `memory_mb=${held.memory_mb} MB, kernel current RSS ${heldRss.toFixed(1)} MB`);
  assert("handleSystem memory.current_mb equals memory_mb",
    held.memory.current_mb === held.memory_mb, `current_mb=${held.memory.current_mb} memory_mb=${held.memory_mb}`);
  assert("blob is still alive while measured", blob.length === 150 * 1024 * 1024);

  blob = null;
  gc(); gc();
  await new Promise((r) => setTimeout(r, 100));
  const freed = await system();
  const nowRss = kernelMb("VmRSS");
  const peakRss = kernelMb("VmHWM");
  assert("freeing the Buffer really lowered RSS well below the peak (precondition)",
    peakRss - nowRss > 100, `kernel current ${nowRss.toFixed(1)} MB, peak ${peakRss.toFixed(1)} MB`);
  assert("handleSystem memory.peak_mb is the real peak RSS",
    near(freed.memory.peak_mb, peakRss), `peak_mb=${freed.memory.peak_mb} MB, kernel peak ${peakRss.toFixed(1)} MB`);
  assert("handleSystem memory.peak_mb is not the current RSS",
    freed.memory.peak_mb - nowRss > 100, `peak_mb=${freed.memory.peak_mb} MB, kernel current ${nowRss.toFixed(1)} MB`);
  assert("handleSystem memory_mb is the current RSS after the free, not the peak",
    near(freed.memory_mb, nowRss) && freed.memory.peak_mb - freed.memory_mb > 100,
    `memory_mb=${freed.memory_mb} MB, kernel current ${nowRss.toFixed(1)} MB, peak_mb=${freed.memory.peak_mb} MB`);
}

// --- handleTables ---
console.log("\n--- handleTables endpoint ---");

assert("handleTables handler is registered", isRegistered("GET", "/__dev/api/tables"));

{
  // Without a database connected, it should return empty tables array
  const data = (await get("/__dev/api/tables")).data;

  assert("handleTables returns an object", typeof data === "object" && data !== null);
  assert("handleTables has tables field", Array.isArray(data.tables));
  // When no DB is connected, tables should be empty and may have a message
  assert("handleTables tables is an array (empty without DB)", data.tables.length === 0);
}

// --- handleQueue ---
console.log("\n--- handleQueue endpoint ---");

assert("handleQueue handler is registered", isRegistered("GET", "/__dev/api/queue"));

{
  // Seed the REAL file-backed queue, not the in-memory DevQueue: handleQueue
  // lists pending jobs by reading data/queue/<topic>/*.queue-data directly (see
  // its comment "this is why real persisted jobs now show even though DevQueue
  // is empty"). The test still seeded DevQueue, so the handler correctly
  // reported zero jobs and these assertions had been failing unseen.
  //
  // The store is pinned to a fresh temp directory, so the stats-vs-list
  // assertions below are only meaningful against a directory whose contents
  // are known. It stays a discriminator for the path defect precisely BECAUSE
  // it is not <cwd>/data/queue — the location the endpoint used to hardcode.
  process.env.TINA4_QUEUE_PATH = mkTmp(pjoin(osTmp(), "tina4-devadmin-queue-"));
  process.env.TINA4_QUEUE_BACKEND = "file";
  const { Queue } = await import("../packages/core/src/queue.ts");
  const devQueue = new Queue({ topic: "default" });
  devQueue.push({ job: "send-email", to: "test@example.com" });
  devQueue.push({ job: "process-image", file: "photo.jpg" });

  const data = (await get("/__dev/api/queue")).data;

  assert("handleQueue returns an object", typeof data === "object" && data !== null);
  assert("handleQueue has jobs array", Array.isArray(data.jobs));
  assert("handleQueue has stats object", typeof data.stats === "object");
  // The two jobs we just enqueued are freshly added → pending, so pending must
  // count at least those two real jobs.
  assert("handleQueue stats.pending counts the jobs we enqueued",
    data.stats.pending >= 2,
    `stats.pending=${data.stats.pending}`);
  // The per-status counts must add up to the real number of jobs returned (no
  // status filter on this call), proving stats reflect the actual queue.
  const statusSum = data.stats.pending + data.stats.completed + data.stats.failed + (data.stats.reserved ?? 0);
  assert("handleQueue stats sum equals the total job count",
    statusSum === data.jobs.length,
    `pending+completed+failed+reserved=${statusSum} jobs.length=${data.jobs.length}`);
  assert("handleQueue jobs have expected shape", data.jobs.length >= 2);
  const job = data.jobs[0];
  assert("handleQueue job has id", typeof job.id === "string");
  assert("handleQueue job has topic", typeof job.topic === "string");
  assert("handleQueue job has status", typeof job.status === "string");
  assert("handleQueue job has created_at", typeof job.created_at === "string");

  // Test status filter
  const filteredData = (await get("/__dev/api/queue?status=completed")).data;
  assert("handleQueue status filter returns only matching jobs",
    Array.isArray(filteredData.jobs) &&
    (filteredData.jobs.every((j: any) => j.status === "completed") || filteredData.jobs.length === 0));
}

// --- Hot reload parity ---
// Mirrors tina4-php/tests/DevAdminTest.php, tina4-python/tests/test_dev_admin.py,
// tina4-ruby/spec/dev_admin_spec.rb. The mtime counter must only advance when
// POST /__dev/api/reload is called. No filesystem scan, no sentinel file.
console.log("\n--- hot reload ---");

assert("mtime handler is registered", isRegistered("GET", "/__dev/api/mtime"));
assert("reload handler is registered", isRegistered("POST", "/__dev/api/reload"));

{
  // The dashboard's own same-origin fetch; the real gate requires it for writes.
  const sameOrigin = { "Sec-Fetch-Site": "same-origin" };

  // POST bumps the counter
  const beforeTs = Math.floor(Date.now() / 1000);
  const postRes = await call("POST", "/__dev/api/reload", { file: "src/routes/home.ts", type: "reload" }, sameOrigin);
  const afterTs = Math.floor(Date.now() / 1000);

  assert("reload returns ok", postRes.data?.ok === true, `status=${postRes.status} body=${postRes.raw}`);
  assert("reload echoes type", postRes.data?.type === "reload");

  const d1 = (await get("/__dev/api/mtime")).data;
  assert("mtime in [before, after]", d1.mtime >= beforeTs && d1.mtime <= afterTs);
  assert("mtime file echoes POST body", d1.file === "src/routes/home.ts");

  // No sentinel file is written to disk (the server's cwd is APP_DIR)
  const fs = await import("node:fs");
  const path = await import("node:path");
  const srcSentinel = path.join(process.cwd(), "src", ".reload_sentinel");
  const tinaSentinel = path.join(process.cwd(), ".tina4", ".reload_sentinel");
  assert("no src/.reload_sentinel on disk", !fs.existsSync(srcSentinel));
  assert("no .tina4/.reload_sentinel on disk", !fs.existsSync(tinaSentinel));

  // A cross-origin reload is refused by the real gate and does not move mtime.
  const crossOrigin = await call("POST", "/__dev/api/reload", { file: "evil.ts" },
    { "Sec-Fetch-Site": "cross-site", Origin: "https://evil.example" });
  const dX = (await get("/__dev/api/mtime")).data;
  assert("a cross-origin reload is refused (403) and leaves mtime/file alone",
    crossOrigin.status === 403 && dX.file === "src/routes/home.ts" && dX.mtime === d1.mtime,
    `status=${crossOrigin.status} file=${dX.file}`);

  // Monotonic across successive reloads
  await new Promise((r) => setTimeout(r, 1100));
  await call("POST", "/__dev/api/reload", { file: "b.ts" }, sameOrigin);

  const d2 = (await get("/__dev/api/mtime")).data;
  assert("mtime strictly greater after a later reload", d2.mtime > d1.mtime);
  assert("file updated to latest reload", d2.file === "b.ts");
}

// ── Supervisor proxy (threads) ─────────────────────────────
// Points TINA4_SUPERVISOR_URL at a real local HTTP server on a random port
// (the upstream the proxy forwards to; the Rust agent is not available in a
// test run) and asserts our /__dev/api/threads* endpoints, called over real
// HTTP on the real Tina4 server, forward correctly. Mirrors Python's proxy
// parity (tina4_python.dev_admin._api_threads). The /__dev/api/chat proxy was
// removed in 3.13.132 (dev-admin agent chat panel dropped).
console.log("\n--- supervisor proxy (threads) ---");
{
  const { createServer } = await import("node:http");

  type Captured = {
    method: string;
    url: string;
    body: string;
    contentType: string;
  };

  // Upstream server for the Rust agent. Routes responses based on path:
  //   /threads (GET)   → JSON list
  //   /threads (POST)  → JSON echo
  //   /threads/<id>    → JSON echo (handles PATCH/GET)
  const captured: Captured[] = [];
  const upstream = createServer((req, res) => {
    let body = "";
    req.setEncoding("utf-8");
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      captured.push({
        method: req.method ?? "",
        url: req.url ?? "",
        body,
        contentType: String(req.headers["content-type"] ?? ""),
      });

      const url = new URL(req.url ?? "/", "http://x");
      const path = url.pathname;

      if (path === "/threads" && req.method === "GET") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ threads: [{ id: "abc" }, { id: "def" }] }));
        return;
      }

      if (path === "/threads" && req.method === "POST") {
        res.writeHead(201, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ created: true, echo: body }));
        return;
      }

      if (path.startsWith("/threads/")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ path, method: req.method, echo: body }));
        return;
      }

      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "upstream: not found" }));
    });
  });

  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const upstreamPort = (upstream.address() as import("node:net").AddressInfo).port;
  const prevSupervisor = process.env.TINA4_SUPERVISOR_URL;
  // supervisorBaseUrl() reads process.env on every request.
  process.env.TINA4_SUPERVISOR_URL = `http://127.0.0.1:${upstreamPort}`;
  const sameOrigin = { "Sec-Fetch-Site": "same-origin" };

  assert("threads GET handler registered", isRegistered("GET", "/__dev/api/threads"));
  assert("threads POST handler registered", isRegistered("POST", "/__dev/api/threads"));
  assert("threads PATCH handler registered", isRegistered("PATCH", "/__dev/api/threads/{id}"));
  assert("threads messages GET handler registered", isRegistered("GET", "/__dev/api/threads/{id}/messages"));

  // 1. proxies threads list to the supervisor
  captured.length = 0;
  {
    const res = await get("/__dev/api/threads");
    assert("threads list reached the upstream", captured.some((c) => c.method === "GET" && c.url === "/threads"));
    assert(
      "threads list response forwarded verbatim",
      res.status === 200 && Array.isArray(res.data?.threads) && res.data.threads.length === 2,
      `status=${res.status} body=${res.raw}`,
    );
  }

  // 2. honours TINA4_SUPERVISOR_URL env var
  //    The previous assertion already proves it (the upstream is on a random
  //    port that only TINA4_SUPERVISOR_URL points at) — assert it
  //    explicitly so the intent is documented.
  assert(
    "honours TINA4_SUPERVISOR_URL env var",
    captured.length >= 1 && process.env.TINA4_SUPERVISOR_URL === `http://127.0.0.1:${upstreamPort}`,
  );

  // 3. patches threads on upstream
  captured.length = 0;
  {
    const res = await call("PATCH", "/__dev/api/threads/abc123", { archived: true }, sameOrigin);
    const patchCall = captured.find((c) => c.method === "PATCH" && c.url === "/threads/abc123");
    assert("PATCH threads/{id} reached the upstream", patchCall !== undefined);
    let forwardedBody: any = {};
    try { forwardedBody = JSON.parse(patchCall?.body ?? "{}"); } catch { /* leave default */ }
    assert("PATCH body forwarded verbatim", forwardedBody.archived === true, `forwarded=${patchCall?.body}`);
    assert(
      "PATCH response forwarded verbatim",
      res.data && res.data.path === "/threads/abc123" && res.data.method === "PATCH",
      `status=${res.status} body=${res.raw}`,
    );
  }

  // 4. threads messages history (sub-path forwarding)
  captured.length = 0;
  {
    await get("/__dev/api/threads/abc123/messages");
    const msgCall = captured.find((c) => c.method === "GET" && c.url === "/threads/abc123/messages");
    assert("messages sub-path forwarded verbatim", msgCall !== undefined);
  }

  // 5. The list+create endpoint serves GET/POST only: a real PUT is refused
  //    with 405 and never reaches the upstream.
  captured.length = 0;
  {
    const res = await call("PUT", "/__dev/api/threads", { x: 1 }, sameOrigin);
    assert("threads list/create rejects PUT with 405 (never proxied)",
      res.status === 405 && captured.length === 0,
      `status=${res.status} proxied=${captured.length}`);
  }

  // Cleanup
  await new Promise<void>((resolve) => upstream.close(() => resolve()));
  if (prevSupervisor === undefined) delete process.env.TINA4_SUPERVISOR_URL;
  else process.env.TINA4_SUPERVISOR_URL = prevSupervisor;
}

// --- file browser (/__dev/api/files) ---
// Locks the SPA contract that broke once: every entry MUST carry `is_dir`
// (boolean) so the dashboard can render folders, plus `has_children`,
// `git_status` and `size`; the payload carries the git `branch`. Mirrors the
// tina4-python / tina4-php / tina4-ruby files endpoint 1:1.
console.log("\n--- file browser ---");

assert("files handler is registered", isRegistered("GET", "/__dev/api/files"));

{
  const data = (await get("/__dev/api/files?path=.")).data;

  assert("files returns path", typeof data?.path === "string");
  assert("files returns branch (string)", typeof data?.branch === "string");
  assert("files returns entries array", Array.isArray(data?.entries) && data.entries.length > 0);

  const entry = data.entries[0];
  assert("entry has is_dir (boolean)", typeof entry?.is_dir === "boolean");
  assert("entry has has_children field", "has_children" in entry);
  assert("entry has git_status (string)", typeof entry?.git_status === "string");
  assert("entry has size field", "size" in entry);
  assert("entry has name + path", typeof entry?.name === "string" && typeof entry?.path === "string");
  // The legacy `type` field is gone — canonical shape is is_dir, not type.
  assert("no legacy `type` field on entries", data.entries.every((e: any) => !("type" in e)));

  const dir = data.entries.find((e: any) => e.is_dir === true);
  const file = data.entries.find((e: any) => e.is_dir === false);
  assert("at least one directory (is_dir true, size null)", dir !== undefined && dir.size === null);
  assert("directory reports has_children boolean", dir === undefined || typeof dir.has_children === "boolean");
  assert("at least one file (is_dir false, has_children null)", file !== undefined && file.has_children === null);
  // The listing is of the served project, not some other directory.
  assert("files lists the served project's own src/ and package.json",
    data.entries.some((e: any) => e.name === "src" && e.is_dir === true) &&
    data.entries.some((e: any) => e.name === "package.json" && e.is_dir === false));

  // Missing / invalid path: empty-but-valid shape, never a throwing 404.
  const missing = await get("/__dev/api/files?path=__does_not_exist__");
  assert("missing path returns entries: []", Array.isArray(missing.data?.entries) && missing.data.entries.length === 0);
  assert("missing path still returns branch", typeof missing.data?.branch === "string");
}

// --- file read language detection (/__dev/api/file) ---
// Locks the SPA contract that the editor needs to syntax-highlight: the
// file-read endpoint MUST return a `language` string derived from the file
// extension, identical in coverage to the Python master lang_map. This was the
// "ts not highlighting on Node" bug — the endpoint returned no language at all.
console.log("\n--- file read language detection ---");

assert("file read handler is registered", isRegistered("GET", "/__dev/api/file"));

{
  const fsmod = await import("node:fs");
  const pathmod = await import("node:path");
  const root = process.cwd();

  // Write two tiny real files under the served project so the endpoint reads
  // them through its normal safeJoin/readFileSync path (path is project-relative).
  const tsRel = pathmod.join("data", "__lang_probe.ts");
  const rbRel = pathmod.join("data", "__lang_probe.rb");
  const tsAbs = pathmod.join(root, tsRel);
  const rbAbs = pathmod.join(root, rbRel);
  fsmod.mkdirSync(pathmod.dirname(tsAbs), { recursive: true });
  fsmod.writeFileSync(tsAbs, "export const x: number = 1;\n", "utf-8");
  fsmod.writeFileSync(rbAbs, "x = 1\n", "utf-8");

  try {
    const ts = (await get(`/__dev/api/file?path=${encodeURIComponent(tsRel)}`)).data;
    assert("file read returns content", typeof ts?.content === "string");
    assert("file read returns the real file's bytes", ts?.content === "export const x: number = 1;\n");
    assert("file read keeps path/bytes", typeof ts?.path === "string" && typeof ts?.bytes === "number");
    assert(".ts yields language typescript", ts?.language === "typescript", `got ${ts?.language}`);

    const rb = (await get(`/__dev/api/file?path=${encodeURIComponent(rbRel)}`)).data;
    assert(".rb yields language ruby", rb?.language === "ruby", `got ${rb?.language}`);
  } finally {
    try { fsmod.unlinkSync(tsAbs); } catch { /* ignore */ }
    try { fsmod.unlinkSync(rbAbs); } catch { /* ignore */ }
  }
}

// Stop the real server and leave the throwaway project.
boot.close();
process.chdir(ORIG_CWD);
try { rmTree(APP_DIR, { recursive: true, force: true }); } catch { /* Windows may still hold a handle */ }

// Also exercise the helper directly across the full canonical map coverage,
// including the no-extension Dockerfile detection and the .env / .env.example
// two-part cases.
import { devAdminLanguage } from "../packages/core/src/index.ts";
import { exitOnceDrained } from "../packages/core/src/server.ts";

assert("helper: .ts → typescript", devAdminLanguage("src/routes/get.ts") === "typescript");
assert("helper: .rb → ruby", devAdminLanguage("lib/foo.rb") === "ruby");
assert("helper: .py → python", devAdminLanguage("app.py") === "python");
assert("helper: .tsx → typescript", devAdminLanguage("App.tsx") === "typescript");
assert("helper: .jsx → javascript", devAdminLanguage("App.jsx") === "javascript");
assert("helper: .twig → html", devAdminLanguage("page.twig") === "html");
assert("helper: .xml → html", devAdminLanguage("pom.xml") === "html");
assert("helper: .scss → css", devAdminLanguage("a.scss") === "css");
assert("helper: .yml → yaml", devAdminLanguage("ci.yml") === "yaml");
assert("helper: .gemspec → ruby", devAdminLanguage("foo.gemspec") === "ruby");
assert("helper: .svg → svg", devAdminLanguage("logo.svg") === "svg");
assert("helper: .env → env", devAdminLanguage(".env") === "env");
assert("helper: .env.example → env", devAdminLanguage("config/.env.example") === "env");
assert("helper: Dockerfile → dockerfile", devAdminLanguage("Dockerfile") === "dockerfile");
assert("helper: Dockerfile.dev → dockerfile", devAdminLanguage("Dockerfile.dev") === "dockerfile");
assert("helper: Dockerfile.prod → dockerfile", devAdminLanguage("ops/Dockerfile.prod") === "dockerfile");
assert("helper: unknown ext → text", devAdminLanguage("weird.qzx") === "text");
assert("helper: no extension → text", devAdminLanguage("LICENSE") === "text");

// Summary
console.log(`\n${"=".repeat(50)}`);
console.log(`  Results: \x1b[32m${pass} passed\x1b[0m, \x1b[31m${fail} failed\x1b[0m`);
console.log(`${"=".repeat(50)}\n`);

exitOnceDrained(fail > 0 ? 1 : 0);
