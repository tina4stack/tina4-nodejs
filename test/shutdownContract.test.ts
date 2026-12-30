/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * Graceful shutdown contract (Feature 39, ADR-0047).
 *
 * The Node runner for tina4-documentation/plan/v3/fixtures/
 * shutdown_contract.json (a byte-identical copy lives in test/fixtures/).
 *
 * NO MOCKS. Every signal case spawns a REAL server as a child process, holds a
 * REAL request open over a REAL socket, sends a REAL signal to the exact pid a
 * container runtime signals (the primary, never the process group) and reads
 * the REAL exit status. Process-group kills are used only in unconditional
 * cleanup (Feature 39 H9-11: a group signal hid the cluster defect).
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, openSync, closeSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir, cpus } from "node:os";
import { join, resolve } from "node:path";
import { createConnection, createServer } from "node:net";
import { request } from "node:http";
import { pathToFileURL } from "node:url";
import { moduleUrl, killProcessTree } from "./_portableSpawn.ts";
import { resolveShutdownBudget, drainWholeSeconds, ShutdownCoordinator, ShutdownConfigError } from "../packages/core/src/shutdown.ts";
import { ShutdownLifecycle, SHUTDOWN_STATES } from "../packages/core/src/shutdownLifecycle.ts";

const REPO = resolve(import.meta.dirname, "..");
const TSX_LOADER = pathToFileURL(join(REPO, "node_modules", "tsx", "dist", "loader.mjs")).href;

let pass = 0;
let fail = 0;
function assert(name: string, condition: boolean, detail = ""): void {
  if (condition) {
    console.log(`  \x1b[32mPASS\x1b[0m ${name}`);
    pass++;
  } else {
    console.log(`  \x1b[31mFAIL\x1b[0m ${name} ${detail}`);
    fail++;
  }
}
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

// ── real child servers ─────────────────────────────────────────────────────

const spawned = new Set<ChildProcess>();
const dirs: string[] = [];
function reapAll(): void {
  for (const child of spawned) {
    if (child.pid) {
      try { killProcessTree(child.pid); } catch { /* group already gone */ }
    }
  }
  spawned.clear();
  for (const dir of dirs.splice(0)) {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
  }
}
process.on("exit", reapAll);

function freePort(): Promise<number> {
  return new Promise((res, rej) => {
    const s = createServer();
    s.once("error", rej);
    s.listen(0, "127.0.0.1", () => {
      const addr = s.address();
      const p = typeof addr === "object" && addr ? addr.port : 0;
      s.close(() => res(p));
    });
  });
}

function portAccepts(port: number, timeoutMs = 500): Promise<boolean> {
  return new Promise((res) => {
    const sock = createConnection({ port, host: "127.0.0.1" });
    const done = (v: boolean) => { sock.destroy(); res(v); };
    sock.setTimeout(timeoutMs, () => done(false));
    sock.once("connect", () => done(true));
    sock.once("error", () => done(false));
  });
}

/** How one connect ended: accepted, or the error code it failed with. */
function connectOutcome(port: number, timeoutMs = 3000): Promise<string> {
  return new Promise((res) => {
    const sock = createConnection({ port, host: "127.0.0.1" });
    const done = (v: string) => { sock.destroy(); res(v); };
    sock.setTimeout(timeoutMs, () => done("timeout"));
    sock.once("connect", () => done("accepted"));
    sock.once("error", (e: NodeJS.ErrnoException) => done(e.code ?? String(e)));
  });
}

/**
 * Connect until a connect is refused or budgetMs runs out (the Python master's
 * _connect_refused). Refusal needs the primary to run its handler, every worker
 * to close its listener and the primary to see them go, so WHEN it begins is up
 * to the scheduler: one probe after a fixed sleep guessed that moment and could
 * lose on a loaded runner. An accepted connection is closed unused and the port
 * tried again; a handshake reset is tried again up to three times.
 */
async function awaitRefusal(port: number, budgetMs: number): Promise<{ outcome: string; waitedMs: number }> {
  const started = mono();
  let resets = 0;
  for (;;) {
    const outcome = await connectOutcome(port);
    const waitedMs = Math.round(mono() - started);
    if (outcome === "ECONNRESET" && ++resets <= 3) continue;
    if (outcome !== "accepted") return { outcome, waitedMs };
    if (waitedMs >= budgetMs) return { outcome: "still-accepting", waitedMs };
    await sleep(20);
  }
}

interface HttpOutcome { status?: number; body?: string; error?: string; elapsedMs: number }

/** One request on its own TCP connection (cluster schedules connections). */
function httpGet(port: number, path: string, timeoutMs = 60_000): Promise<HttpOutcome> {
  const started = Date.now();
  return new Promise((res) => {
    const req = request({ host: "127.0.0.1", port, path, method: "GET", agent: false, timeout: timeoutMs }, (r) => {
      let body = "";
      r.on("data", (c) => (body += c));
      r.on("end", () => res({ status: r.statusCode, body, elapsedMs: Date.now() - started }));
    });
    req.once("error", (e) => res({ error: e.message, elapsedMs: Date.now() - started }));
    req.once("timeout", () => { req.destroy(); res({ error: "timeout", elapsedMs: Date.now() - started }); });
    req.end();
  });
}

interface Server { child: ChildProcess; port: number; root: string; log(): string }

interface AppOptions { env?: Record<string, string>; appPrelude?: string }

/**
 * A real Tina4 app with file routes: /ping answers its pid, /slow takes 3s on
 * a timer (not signal-interruptible), /very-slow 10s, /busy blocks its event
 * loop for 10s so the process cannot even read an IPC message.
 */
async function bootApp(opts: AppOptions = {}): Promise<Server> {
  const port = await freePort();
  const root = mkdtempSync(join(tmpdir(), "tina4-shutdown-contract-"));
  dirs.push(root);
  const routes = join(root, "src", "routes");
  for (const r of ["ping", "slow", "very-slow", "busy"]) mkdirSync(join(routes, r), { recursive: true });
  writeFileSync(join(root, "package.json"), '{"name":"shutdown-contract","type":"module","private":true}\n');
  writeFileSync(join(routes, "ping", "get.ts"), "export default async (_q: any, s: any) => s(String(process.pid), 200);\n");
  writeFileSync(join(routes, "slow", "get.ts"),
    "export default async (_q: any, s: any) => { await new Promise((r) => setTimeout(r, 3000)); return s('SLOW-DONE', 200); };\n");
  writeFileSync(join(routes, "very-slow", "get.ts"),
    "export default async (_q: any, s: any) => { await new Promise((r) => setTimeout(r, 10000)); return s('VERY-SLOW-DONE', 200); };\n");
  writeFileSync(join(routes, "busy", "get.ts"),
    "export default async (_q: any, s: any) => { const t = Date.now() + 10000; while (Date.now() < t) { /* hold the loop */ } return s('BUSY-DONE', 200); };\n");
  writeFileSync(join(root, "app.ts"),
    (opts.appPrelude ?? "") +
    `import { startServer } from ${JSON.stringify(moduleUrl(join(REPO, "packages/core/src/index.ts")))};\n` +
    `await startServer({ port: ${port}, routesDir: ${JSON.stringify(routes)} } as never);\n`);
  const logPath = join(root, "server.log");
  const fd = openSync(logPath, "w");
  const child = spawn(process.execPath, ["--import", TSX_LOADER, "app.ts"], {
    cwd: root,
    detached: true, // own group, so cleanup can reap workers - never used to deliver the signal under test
    stdio: ["ignore", fd, fd],
    env: {
      ...process.env,
      TINA4_OVERRIDE_CLIENT: "true",
      TINA4_NO_BROWSER: "true",
      TINA4_SUPPRESS: "true",
      TINA4_NO_AI_PORT: "true",
      TINA4_DEBUG: "false",
      TINA4_PORT: String(port),
      PORT: String(port),
      ...(opts.env ?? {}),
    },
  });
  closeSync(fd);
  spawned.add(child);
  const server: Server = { child, port, root, log: () => readFileSync(logPath, "utf8") };
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    const r = await httpGet(port, "/ping", 2000);
    if (r.status === 200) return server;
    if (child.exitCode !== null || child.signalCode !== null) break;
    await sleep(200);
  }
  throw new Error(`server never answered on ${port}:\n${server.log().slice(-3000)}`);
}

/** Monotonic milliseconds: a wall-clock step (NTP, a resumed VM, WSL) must not read as a slow exit. */
const mono = (): number => performance.now();

function waitForExit(child: ChildProcess, timeoutMs: number): Promise<{ code: number | null; signal: string | null; timedOut: boolean; at: number }> {
  return new Promise((res) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      res({ code: child.exitCode, signal: child.signalCode, timedOut: false, at: mono() });
      return;
    }
    const timer = setTimeout(() => res({ code: null, signal: null, timedOut: true, at: mono() }), timeoutMs);
    child.once("exit", (code, signal) => { clearTimeout(timer); res({ code, signal, timedOut: false, at: mono() }); });
  });
}

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

/** The worker pids that answer, sampled over fresh connections. */
async function workerPids(port: number, samples = 40): Promise<Set<number>> {
  const pids = new Set<number>();
  for (let i = 0; i < samples; i++) {
    const r = await httpGet(port, "/ping", 5000);
    if (r.status === 200) pids.add(Number(r.body));
  }
  return pids;
}

console.log("=== Graceful shutdown contract (Feature 39, ADR-0047) ===\n");

const POSIX = process.platform !== "win32";
const CLUSTER = cpus().length > 1;

const FIXTURE = JSON.parse(readFileSync(join(import.meta.dirname, "fixtures", "shutdown_contract.json"), "utf8"));
const CASES: Record<string, any> = Object.fromEntries(
  FIXTURE.invariants.flatMap((inv: any) => inv.cases).map((c: any) => [c.id, c]),
);
const TOL: number = FIXTURE.constants.budget_float_tolerance;

// ── the fixture itself: every applicable case id is carried by this runner ──
{
  const source = readFileSync(import.meta.filename, "utf8");
  const applicable = Object.values(CASES).filter((c: any) => !c.applies_to || c.applies_to.includes("nodejs"));
  const missing = applicable.filter((c: any) => !source.includes(c.id.replace("-", "_"))).map((c: any) => c.id);
  assert("every_fixture_case_is_carried_by_this_runner",
    FIXTURE.version === 1 && Object.keys(CASES).length === 42 && missing.length === 0, `(missing ${missing.join(",")})`);
}

// ── budget-split (a pure resolver, no collaborator) ────────────────────────
function budgetCase(id: string, name: string): void {
  const c = CASES[id];
  const b = resolveShutdownBudget(c.given.raw);
  const t = c.then;
  if ("drain_whole_seconds" in t) {
    assert(name, drainWholeSeconds(b) === t.drain_whole_seconds, `(got ${drainWholeSeconds(b)})`);
    return;
  }
  assert(name,
    Math.abs(b.timeoutSeconds - t.timeout_seconds) < TOL &&
      Math.abs(b.reserveSeconds - t.reserve_seconds) < TOL &&
      Math.abs(b.drainSeconds - t.drain_seconds) < TOL,
    `(got ${JSON.stringify(b)})`);
}
budgetCase("SD-T01", "budget_unset_selects_30_seconds"); // SD_T01
budgetCase("SD-T02", "budget_blank_selects_30_seconds"); // SD_T02
budgetCase("SD-T03", "budget_reserve_is_a_quarter_below_20_seconds"); // SD_T03
budgetCase("SD-T04", "budget_reserve_caps_at_5_seconds"); // SD_T04
budgetCase("SD-T05", "budget_reserve_meets_the_cap_at_20_seconds"); // SD_T05
budgetCase("SD-T06", "budget_accepts_fractional_seconds"); // SD_T06
budgetCase("SD-T07", "budget_trims_surrounding_whitespace"); // SD_T07
budgetCase("SD-T08", "drain_whole_seconds_rounds_up"); // SD_T08
budgetCase("SD-T09", "drain_whole_seconds_never_rounds_to_zero"); // SD_T09
budgetCase("SD-T10", "drain_whole_seconds_of_the_default_is_25"); // SD_T10
{
  // With no argument the resolver reads TINA4_SHUTDOWN_TIMEOUT itself; a real
  // child process, so this runner's own environment is never touched.
  const out = spawnSync(process.execPath, ["--import", TSX_LOADER, "-e",
    `import(${JSON.stringify(moduleUrl(join(REPO, "packages/core/src/shutdown.ts")))}).then((m) => console.log(JSON.stringify(m.resolveShutdownBudget())))`],
    { env: { ...process.env, TINA4_SHUTDOWN_TIMEOUT: "8" }, encoding: "utf8", timeout: 60_000 });
  assert("the resolver reads the environment when given nothing",
    out.stdout.includes('{"timeoutSeconds":8,"reserveSeconds":2,"drainSeconds":6}'), `(${out.stdout} ${out.stderr})`);
}

// ── invalid-timeout-fails ──────────────────────────────────────────────────
function rejects(id: string, name: string): void {
  const c = CASES[id];
  let error: unknown;
  try { resolveShutdownBudget(c.given.raw); } catch (err) { error = err; }
  assert(name, error instanceof ShutdownConfigError && (error as Error).message.includes(c.then.message_contains),
    `(got ${error ? (error as Error).message : "no error"})`);
}
rejects("SD-V01", "budget_rejects_zero"); // SD_V01
rejects("SD-V02", "budget_rejects_zero_point_zero"); // SD_V02
rejects("SD-V03", "budget_rejects_a_negative_number"); // SD_V03
rejects("SD-V04", "budget_rejects_words"); // SD_V04
rejects("SD-V05", "budget_rejects_a_unit_suffix"); // SD_V05
rejects("SD-V06", "budget_rejects_exponent_notation"); // SD_V06
rejects("SD-V07", "budget_rejects_infinity"); // SD_V07
rejects("SD-V08", "budget_rejects_nan"); // SD_V08
rejects("SD-V09", "budget_rejects_a_leading_plus"); // SD_V09

// ── one-state-machine + lifo-hooks (a real coordinator, real callbacks) ────
class Recorder {
  lines: string[] = [];
  info(m: string): void { this.lines.push(m); }
  warning(m: string): void { this.lines.push(m); }
  error(m: string): void { this.lines.push(m); }
  text(): string { return this.lines.join("\n"); }
}
const fresh = (): [ShutdownCoordinator, Recorder] => {
  const log = new Recorder();
  return [new ShutdownCoordinator(resolveShutdownBudget("4"), log), log];
};
{ // the coordinator is the shared six-state machine, in the fixture's order
  const [c] = fresh();
  assert("the coordinator is the ShutdownLifecycle state machine",
    c instanceof ShutdownLifecycle && JSON.stringify(SHUTDOWN_STATES) === JSON.stringify(FIXTURE.constants.states));
}
{ // SD_S01
  const [c] = fresh();
  assert("coordinator_starts_in_starting", c.state === "STARTING" && c.shuttingDown() === false);
}
{ // SD_S02
  const [c] = fresh();
  c.markRunning();
  const returned = await c.shutdown("test");
  assert("coordinator_walks_the_six_states_in_order",
    returned === true && JSON.stringify(c.history) === JSON.stringify(CASES["SD-S02"].then.history), `(${c.history})`);
}
{ // SD_S03
  const [c] = fresh();
  c.markRunning();
  const before = c.shuttingDown();
  const seen: boolean[] = [];
  c.onShutdown(() => { seen.push(c.shuttingDown()); });
  await c.shutdown("test");
  assert("shutting_down_is_true_from_quiescing", before === false && seen.join() === "true" && c.shuttingDown());
}
{ // SD_S04
  const [c] = fresh();
  c.markRunning();
  const calls: string[] = [];
  c.onShutdown(() => { calls.push("a"); });
  const first = await c.shutdown("first");
  const history = c.history.join();
  const second = await c.shutdown("second");
  assert("a_second_shutdown_request_is_a_no_op",
    first && !second && calls.join() === "a" && c.history.join() === history && c.state === "STOPPED");
}
{ // SD_H01
  const [c] = fresh();
  const calls: string[] = [];
  for (const n of ["a", "b", "c"]) c.onShutdown(() => { calls.push(n); });
  await c.shutdown();
  assert("hooks_run_in_reverse_registration_order", calls.join() === "c,b,a", `(${calls})`);
}
{ // SD_H02
  const [c] = fresh();
  const calls: string[] = [];
  const ha = c.onShutdown(() => { calls.push("a"); });
  c.onShutdown(() => { calls.push("b"); });
  ha.remove();
  ha.remove();
  await c.shutdown();
  assert("a_removed_hook_does_not_run", calls.join() === "b", `(${calls})`);
}
{ // SD_H03
  const [c] = fresh();
  const calls: string[] = [];
  const a = (): void => { calls.push("a"); };
  c.onShutdown(a);
  c.onShutdown(a);
  await c.shutdown();
  assert("the_same_callback_registered_twice_runs_twice", calls.join() === "a,a", `(${calls})`);
}
{ // SD_H04
  const [c, log] = fresh();
  const calls: string[] = [];
  c.onShutdown(() => { calls.push("a"); });
  c.onShutdown(() => { calls.push("raises"); throw new Error("hook exploded"); });
  await c.shutdown();
  assert("a_failing_hook_does_not_stop_the_next",
    calls.join() === "raises,a" && log.text().includes("shutdown_resource_error") && log.text().includes("hook exploded"),
    `(${calls} | ${log.text()})`);
}
{ // SD_H05
  const [c] = fresh();
  const calls: string[] = [];
  const errors: string[] = [];
  c.onShutdown(() => {
    try { c.onShutdown(() => { calls.push("b"); }); } catch (err) { errors.push((err as Error).message); }
  });
  await c.shutdown();
  assert("registering_after_shutdown_began_fails", calls.length === 0 && errors.length === 1, `(${calls} ${errors})`);
}
{ // SD_H06
  const [c] = fresh();
  const calls: string[] = [];
  c.registerCloseable("log", () => { calls.push("close:log"); }, true);
  c.registerCloseable("db", () => { calls.push("close:db"); });
  c.registerCloseable("queue", () => { calls.push("close:queue"); });
  c.onShutdown(() => { calls.push("a"); });
  c.onShutdown(() => { calls.push("b"); });
  await c.shutdown();
  assert("hooks_run_before_framework_resources_close",
    JSON.stringify(calls) === JSON.stringify(CASES["SD-H06"].then.calls), `(${calls})`);
}
{ // SD_H07
  const [c, log] = fresh();
  const calls: string[] = [];
  c.registerCloseable("db", () => { calls.push("close:db"); });
  c.registerCloseable("broken", () => { calls.push("close:broken"); throw new Error("close failed"); });
  await c.shutdown();
  assert("a_failing_closeable_does_not_skip_the_rest",
    calls.join() === "close:broken,close:db" && log.text().includes("shutdown_resource_error resource=broken"),
    `(${calls} | ${log.text()})`);
}
{ // SD_H08
  const [c] = fresh();
  const calls: string[] = [];
  c.registerCloseable("db", () => { calls.push("close:db"); });
  c.onShutdown(async () => { await sleep(50); calls.push("async"); });
  await c.shutdown();
  assert("an_async_hook_is_awaited_before_resources_close", calls.join() === "async,close:db", `(${calls})`);
}

// ── process cases: a real server, a real socket, a real signal ─────────────
// The app binds a real SQLite database through the ORM and registers two
// onShutdown hooks. Each records whether the ORM still holds its adapter
// BEFORE querying (closeDatabase() drops it), then queries the table.
function hookPrelude(marker: string): string {
  return (
    `import { appendFileSync } from "node:fs";\n` +
    `import { onShutdown } from ${JSON.stringify(moduleUrl(join(REPO, "packages/core/src/index.ts")))};\n` +
    `import { initDatabase, getAdapter } from ${JSON.stringify(moduleUrl(join(REPO, "packages/orm/src/index.ts")))};\n` +
    `const db = await initDatabase({ url: "sqlite:///probe.db" });\n` +
    `await db.execute("CREATE TABLE IF NOT EXISTS probe (id INTEGER)");\n` +
    `await db.execute("INSERT INTO probe (id) VALUES (7)");\n` +
    `const hook = (name: string) => async () => {\n` +
    `  let state = "open";\n` +
    `  try { getAdapter(); } catch { state = "closed"; }\n` +
    `  let id: unknown = "error";\n` +
    `  try { id = ((await db.fetchOne("SELECT id FROM probe")) as any)?.id; } catch { /* closed */ }\n` +
    `  appendFileSync(${JSON.stringify(marker)}, name + ":" + state + ":" + id + "\\n");\n` +
    `};\n` +
    `onShutdown(hook("first"));\n` +
    `onShutdown(hook("second"));\n`
  );
}
const markerLines = (marker: string): string =>
  existsSync(marker) ? readFileSync(marker, "utf8").trim().split("\n").join(",") : "(no marker)";

if (!POSIX) {
  console.log("  SKIP sigterm process cases (SD-P01, SD-P02, SD-R01) - [needs:posix-signals] Windows cannot send SIGTERM to one process; CI Linux runs them");
} else {
  { // SD_P01
    const s = await bootApp({});
    try {
      const inFlight = httpGet(s.port, "/slow");
      await sleep(800);
      process.kill(s.child.pid!, "SIGTERM");
      const reply = await inFlight;
      const exit = await waitForExit(s.child, 30_000);
      const log = s.log();
      const logged = CASES["SD-P01"].then.logged.every((e: string) => log.includes(e));
      assert("sigterm_drains_the_in_flight_request_and_exits_0",
        reply.status === 200 && reply.body === "SLOW-DONE" && exit.code === 0 && logged,
        `(reply=${reply.status} ${reply.body ?? reply.error} code=${exit.code} signal=${exit.signal} logged=${logged})\n${log.slice(-1500)}`);
    } finally {
      reapAll();
    }
  }
  { // SD_P02
    const marker = join(tmpdir(), `tina4-hooks-${process.pid}-p02.txt`);
    const s = await bootApp({ appPrelude: hookPrelude(marker) });
    try {
      process.kill(s.child.pid!, "SIGTERM");
      const exit = await waitForExit(s.child, 30_000);
      assert("sigterm_runs_hooks_lifo_before_the_database_closes",
        exit.code === 0 && markerLines(marker) === "second:open:7,first:open:7",
        `(code=${exit.code} signal=${exit.signal} markers=${markerLines(marker)})\n${s.log().slice(-1500)}`);
    } finally {
      reapAll();
      rmSync(marker, { force: true });
    }
  }
  { // SD_R01
    const c = CASES["SD-R01"];
    const marker = join(tmpdir(), `tina4-hooks-${process.pid}-r01.txt`);
    const s = await bootApp({ env: c.given.env, appPrelude: hookPrelude(marker) });
    try {
      const inFlight = httpGet(s.port, "/very-slow");
      await sleep(500);
      const signalledAt = mono();
      process.kill(s.child.pid!, "SIGTERM");
      const exit = await waitForExit(s.child, 30_000);
      const elapsed = (exit.at - signalledAt) / 1000;
      await inFlight;
      const log = s.log();
      const w = c.then.exit_after_signal_seconds;
      const logged = c.then.logged.every((e: string) => log.includes(e));
      assert("a_slow_drain_cannot_starve_the_hooks",
        exit.code === 0 && elapsed >= w.min && elapsed <= w.max && markerLines(marker) === "second:open:7,first:open:7" && logged,
        `(code=${exit.code} elapsed=${elapsed}s markers=${markerLines(marker)} logged=${logged})\n${log.slice(-1500)}`);
    } finally {
      reapAll();
      rmSync(marker, { force: true });
    }
  }
}

// SD-V10..V12: a bad budget stops the start before the port ever accepts.
async function bootRefused(id: string, name: string): Promise<void> {
  const c = CASES[id];
  const port = await freePort();
  const root = mkdtempSync(join(tmpdir(), "tina4-shutdown-refused-"));
  dirs.push(root);
  mkdirSync(join(root, "src", "routes"), { recursive: true });
  writeFileSync(join(root, "package.json"), '{"name":"refused","type":"module","private":true}\n');
  writeFileSync(join(root, "app.ts"),
    `import { startServer } from ${JSON.stringify(moduleUrl(join(REPO, "packages/core/src/index.ts")))};\n` +
    `await startServer({ port: ${port} } as never);\n`);
  const child = spawn(process.execPath, ["--import", TSX_LOADER, "app.ts"], {
    cwd: root, detached: true, stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, TINA4_OVERRIDE_CLIENT: "true", TINA4_NO_BROWSER: "true", TINA4_SUPPRESS: "true",
      TINA4_NO_AI_PORT: "true", TINA4_DEBUG: "false", PORT: String(port), ...c.given.env },
  });
  spawned.add(child);
  let output = "";
  child.stdout!.on("data", (d) => (output += d));
  child.stderr!.on("data", (d) => (output += d));
  let accepted = false;
  const exited = waitForExit(child, 30_000);
  let done = false;
  void exited.then(() => { done = true; });
  while (!done) {
    accepted = accepted || (await portAccepts(port, 200));
    await sleep(50);
  }
  const exit = await exited;
  assert(name, exit.code !== null && exit.code !== 0 && !accepted && output.includes(c.then.output_contains),
    `(code=${exit.code} accepted=${accepted}) ${output.slice(-600)}`);
  if (exit.timedOut && child.pid) {
    try { killProcessTree(child.pid); } catch { /* already gone */ }
  }
  spawned.delete(child);
}
await bootRefused("SD-V10", "boot_stops_on_a_zero_timeout"); // SD_V10
await bootRefused("SD-V11", "boot_stops_on_a_negative_timeout"); // SD_V11
await bootRefused("SD-V12", "boot_stops_on_a_malformed_timeout"); // SD_V12

// ── a signal during start-up is honoured, never the default disposition ───
// The signal handlers are armed before listen(). A SIGTERM delivered the
// instant the port first accepts (before the loopback siblings, the AI port
// and the banner are done) used to take Node's default: exit 143.
if (POSIX) {
  let worst = "";
  for (let round = 0; round < 10; round++) {
    const port = await freePort();
    const root = mkdtempSync(join(tmpdir(), "tina4-shutdown-early-"));
    dirs.push(root);
    mkdirSync(join(root, "src", "routes"), { recursive: true });
    writeFileSync(join(root, "package.json"), '{"name":"early","type":"module","private":true}\n');
    writeFileSync(join(root, "app.ts"),
      `import { startServer } from ${JSON.stringify(moduleUrl(join(REPO, "packages/core/src/index.ts")))};\n` +
      `await startServer({ port: ${port} } as never);\n`);
    const child = spawn(process.execPath, ["--import", TSX_LOADER, "app.ts"], {
      cwd: root, detached: true, stdio: "ignore",
      env: { ...process.env, TINA4_OVERRIDE_CLIENT: "true", TINA4_NO_BROWSER: "true", TINA4_SUPPRESS: "true",
        TINA4_NO_AI_PORT: "true", TINA4_DEBUG: "false", PORT: String(port) },
    });
    spawned.add(child);
    while (child.exitCode === null && !(await portAccepts(port, 100))) { /* poll as fast as a client can */ }
    process.kill(child.pid!, "SIGTERM");
    const exit = await waitForExit(child, 30_000);
    if (exit.code !== 0) worst = `round ${round}: code=${exit.code} signal=${exit.signal}`;
    if (exit.timedOut && child.pid) {
      try { killProcessTree(child.pid); } catch { /* already gone */ }
    }
    spawned.delete(child);
  }
  assert("a SIGTERM the moment the port first accepts still drains and exits 0", worst === "", `(${worst})`);
}

// ── worker supervisor: the Node production cluster ─────────────────────────
// TINA4_PRODUCTION=true forks one worker per core. A container runtime sends
// SIGTERM to process 1 - this primary - and to nothing else. Measured on Linux
// before the fix: the primary died 143 within ~10ms and the request a worker
// was serving got "socket hang up". Windows cannot deliver SIGTERM to a single
// process at all (process.kill is TerminateProcess there), so these cases run
// on POSIX; CI Linux runs them.
if (!POSIX) {
  console.log("  SKIP worker supervisor (cluster) - [needs:posix-signals] Windows cannot send SIGTERM to one process; CI Linux runs it");
} else if (!CLUSTER) {
  console.log("  SKIP worker supervisor (cluster) - [needs:cpus=2] a single-core host never forks a cluster");
} else {
  // SD_W01, SD_W02, SD_W03, SD_W04: one SIGTERM to the primary drains every worker.
  {
    const s = await bootApp({ env: { TINA4_PRODUCTION: "true" } });
    try {
      const pids = await workerPids(s.port);
      assert("cluster mode answers from more than one worker", pids.size > 1, `(pids ${[...pids].join(",")})`);
      const inFlight = httpGet(s.port, "/slow");
      await sleep(800);
      const signalledAt = mono();
      process.kill(s.child.pid!, "SIGTERM"); // the exact primary pid, as a container runtime does
      // Knock until the door is shut. Half the ~2200ms the request has left is
      // the budget: closing first is refused within a few connects, closing last
      // only when the drain ends, so the two can never be confused.
      const late = await awaitRefusal(s.port, 1100);
      const slow = await inFlight;
      const exit = await waitForExit(s.child, 40_000);
      await sleep(300);
      const survivors = [...pids].filter(alive);

      assert("cluster_sigterm_to_primary_lets_in_flight_request_finish",
        slow.status === 200 && slow.body === "SLOW-DONE",
        `(got status=${slow.status} body=${slow.body} error=${slow.error} after ${slow.elapsedMs}ms)`);
      assert("cluster_sigterm_to_primary_exits_0",
        !exit.timedOut && exit.code === 0 && exit.signal === null,
        `(code=${exit.code} signal=${exit.signal} timedOut=${exit.timedOut}; 143/SIGTERM is the default disposition)`);
      assert("cluster primary waited for the drain rather than exiting at once",
        exit.at - signalledAt >= 1500, `(exited ${exit.at - signalledAt}ms after the signal; the request had ~2200ms left)`);
      assert("cluster_does_not_respawn_workers_during_shutdown",
        !/restarting/.test(s.log()), s.log().split("\n").filter((l) => /restarting/.test(l)).join("\n"));
      assert("cluster_leaves_no_worker_running",
        pids.size > 1 && survivors.length === 0, `(sampled ${pids.size} worker pids, still alive: ${survivors.join(",")})`);
      assert("cluster stops accepting new connections once shutdown starts", late.outcome === "ECONNREFUSED",
        `(a new connection got ${late.outcome} ${late.waitedMs}ms after the signal; it must be refused)`);
      assert("cluster releases the port after exit", !(await portAccepts(s.port)), "(port still accepting)");
    } finally {
      reapAll();
    }
  }

  // SD_W05: a worker that cannot drain (its event loop is blocked, so it never
  // even reads the primary's message) is killed when the budget is spent; the
  // primary still exits 0 inside the budget.
  {
    const s = await bootApp({ env: { TINA4_PRODUCTION: "true", TINA4_SHUTDOWN_TIMEOUT: "2" } });
    try {
      const pids = await workerPids(s.port);
      const busy = httpGet(s.port, "/busy");
      await sleep(800);
      const signalledAt = mono();
      process.kill(s.child.pid!, "SIGTERM");
      const exit = await waitForExit(s.child, 30_000);
      const elapsed = exit.at - signalledAt;
      const outcome = await busy;
      await sleep(300);
      const survivors = [...pids].filter(alive);
      assert("cluster_kills_only_stragglers_at_the_deadline",
        !exit.timedOut && exit.code === 0 && elapsed < 6000 && survivors.length === 0,
        `(code=${exit.code} signal=${exit.signal} elapsed=${elapsed}ms survivors=${survivors.join(",")} busy=${outcome.status ?? outcome.error})`);
      assert("the straggler's request is cut off, not completed", outcome.status !== 200,
        `(got ${outcome.status} ${outcome.body})`);
      assert("a killed straggler is not respawned", !/restarting/.test(s.log()),
        s.log().split("\n").filter((l) => /restarting/.test(l)).join("\n"));
      assert("the primary logs shutdown_timeout for the straggler", /shutdown_timeout role=primary/.test(s.log()),
        s.log().slice(-800));
    } finally {
      reapAll();
    }
  }
}

reapAll();
console.log(`\n=== ${pass} passed, ${fail} failed ===`);
process.exitCode = fail > 0 ? 1 : 0;
