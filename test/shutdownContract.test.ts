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
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, openSync, closeSync, readFileSync, rmSync } from "node:fs";
import { tmpdir, cpus } from "node:os";
import { join, resolve } from "node:path";
import { createConnection, createServer } from "node:net";
import { request } from "node:http";
import { pathToFileURL } from "node:url";
import { moduleUrl, killProcessTree } from "./_portableSpawn.ts";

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

function waitForExit(child: ChildProcess, timeoutMs: number): Promise<{ code: number | null; signal: string | null; timedOut: boolean; at: number }> {
  return new Promise((res) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      res({ code: child.exitCode, signal: child.signalCode, timedOut: false, at: Date.now() });
      return;
    }
    const timer = setTimeout(() => res({ code: null, signal: null, timedOut: true, at: Date.now() }), timeoutMs);
    child.once("exit", (code, signal) => { clearTimeout(timer); res({ code, signal, timedOut: false, at: Date.now() }); });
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

// ── worker supervisor: the Node production cluster ─────────────────────────
// TINA4_PRODUCTION=true forks one worker per core. A container runtime sends
// SIGTERM to process 1 - this primary - and to nothing else. Measured on Linux
// before the fix: the primary died 143 within ~10ms and the request a worker
// was serving got "socket hang up". Windows cannot deliver SIGTERM to a single
// process at all (process.kill is TerminateProcess there), so these cases run
// on POSIX; CI Linux runs them.
const POSIX = process.platform !== "win32";
const CLUSTER = cpus().length > 1;
if (!POSIX) {
  console.log("  SKIP worker supervisor (cluster) - [needs:posix-signals] Windows cannot send SIGTERM to one process; CI Linux runs it");
} else if (!CLUSTER) {
  console.log("  SKIP worker supervisor (cluster) - [needs:cpus=2] a single-core host never forks a cluster");
} else {
  // SD-W01..W04: one SIGTERM to the primary drains every worker.
  {
    const s = await bootApp({ env: { TINA4_PRODUCTION: "true" } });
    try {
      const pids = await workerPids(s.port);
      assert("cluster mode answers from more than one worker", pids.size > 1, `(pids ${[...pids].join(",")})`);
      const inFlight = httpGet(s.port, "/slow");
      await sleep(800);
      const signalledAt = Date.now();
      process.kill(s.child.pid!, "SIGTERM"); // the exact primary pid, as a container runtime does
      await sleep(400);
      const lateRefused = !(await portAccepts(s.port));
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
      assert("cluster stops accepting new connections once shutdown starts", lateRefused,
        "(a new connection was still accepted 400ms after the signal)");
      assert("cluster releases the port after exit", !(await portAccepts(s.port)), "(port still accepting)");
    } finally {
      reapAll();
    }
  }

  // SD-W05: a worker that cannot drain (its event loop is blocked, so it never
  // even reads the primary's message) is killed when the budget is spent; the
  // primary still exits 0 inside the budget.
  {
    const s = await bootApp({ env: { TINA4_PRODUCTION: "true", TINA4_SHUTDOWN_TIMEOUT: "2" } });
    try {
      const pids = await workerPids(s.port);
      const busy = httpGet(s.port, "/busy");
      await sleep(800);
      const signalledAt = Date.now();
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
