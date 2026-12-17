/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * Feature 9: graceful shutdown (signal handling).
 *
 * Every case here spawns a REAL server as a CHILD PROCESS, issues a REAL slow
 * HTTP request over a REAL socket, sends a REAL POSIX signal to that process,
 * and reads the REAL exit code. There is no in-process seam that can honestly
 * test signal handling: calling a "handler" function directly proves only that
 * the function runs, not that the signal reaches it, not that the listener
 * stops accepting, and not what the process exits with. NO MOCKS.
 *
 * Two defects this file locks out, both measured before the fix:
 *
 *  1. A plain `startServer()` app trapped NOTHING. SIGTERM hit Node's default
 *     disposition: process gone in ~150ms, in-flight response dropped
 *     ("connection closed without response"), exit 143.
 *
 *  2. Registering ANY background() task made it WORSE. background.ts bound
 *     process.on("SIGTERM") handlers that only cleared timers and never
 *     exited. Adding a listener REPLACES Node's default disposition, so the
 *     process ignored SIGTERM entirely and ran forever, still answering 200s,
 *     until SIGKILL. Under Kubernetes that burns the whole
 *     terminationGracePeriodSeconds on every rolling deploy.
 *
 * Identical case names in all four frameworks:
 *   tina4-python/tests/test_graceful_shutdown.py
 *   tina4-php/tests/GracefulShutdownTest.php
 *   tina4-ruby/spec/graceful_shutdown_spec.rb
 *
 * PLATFORM: measured on macOS (Darwin). Signal delivery and socket teardown
 * differ on Linux; these assertions are written to be platform-independent
 * (drained / refused / exit code) rather than to pin Darwin timings.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, openSync, closeSync, readFileSync, rmSync, statSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { createConnection, createServer } from "node:net";
import { request } from "node:http";
import { randomBytes } from "node:crypto";
import { pathToFileURL } from "node:url";
import { shutdownTimeoutSeconds, DEFAULT_SHUTDOWN_TIMEOUT_SECONDS, shutdownSignals } from "../packages/core/src/server.ts";
import { moduleUrl, killProcessTree } from "./_portableSpawn.ts";
import { spawnBreakable, type BreakableChild } from "./_ctrlBreak.ts";
import { exitOnceDrained } from "../packages/core/src/server.ts";

const __dirname = import.meta.dirname;
const REPO = resolve(__dirname, "..");
// The child server runs as ONE process: `node --import <tsx loader>`, never the
// `tsx` CLI. The CLI is a wrapper that runs the app as ITS child and relays
// SIGINT/SIGTERM with a fixed 30ms acknowledgement window: when a group signal
// lands on a loaded runner the wrapper misses the ack twice, SIGKILLs the
// server and exits 128+signum itself, even though the server drained and
// exited 0 (the same race failed rawTcpServiceContract on CI run 44081983596
// with "code=143"). Spawning node directly makes the exit code and signal we
// read the SERVER's own, so the shutdown contract is measured, not tsx.
// Resolved to a file URL because the app's temp cwd has no node_modules.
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

/** Every child we start, so a thrown assertion still cannot leak a server. */
const spawned = new Set<ChildProcess>();

function reapAll(): void {
  for (const child of spawned) {
    if (!child.pid) continue;
    // Kill the process GROUP (negative pid) UNCONDITIONALLY, even when the
    // child handle already looks dead.
    //
    // The child is now the server itself (node --import tsx), but anything it
    // spawns shares its group. Back when the `tsx` CLI wrapper sat in front,
    // a signal could take the wrapper down but not the server, leaving
    // exitCode set while the server kept listening - gating this on "handle
    // still alive" skipped the one case that actually leaks. That is exactly
    // how three orphaned servers were left holding ports 49402/49564/49607
    // during this audit's own measurement run.
    //
    // killpg on an already-empty group throws ESRCH, which is why this is
    // wrapped rather than guarded.
    try { killProcessTree(child.pid); } catch { /* group already gone */ }
    try { child.kill("SIGKILL"); } catch { /* already gone */ }
  }
  spawned.clear();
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

/**
 * Poll until the port refuses a connection, or until `inFlight` settles.
 *
 * The contract is "stop accepting, THEN drain": the listener must be gone while
 * the in-flight request is still running. A single sample at a fixed delay
 * (the old check, 200ms) also measured how fast a loaded machine delivers a
 * signal, and once failed on a busy Linux CI runner for that reason alone.
 * Returns whether the port refused before the in-flight request finished.
 */
async function refusesBeforeDrainEnds(port: number, inFlight: Promise<unknown>): Promise<boolean> {
  let drained = false;
  void inFlight.then(() => { drained = true; });
  while (!drained) {
    if (!(await portAccepts(port))) return !drained;
    await sleep(20);
  }
  return false;
}

interface HttpOutcome { status?: number; body?: string; error?: string; elapsedMs: number }

function httpGet(port: number, path: string, timeoutMs = 30000): Promise<HttpOutcome> {
  const started = Date.now();
  return new Promise((res) => {
    const req = request(
      { host: "127.0.0.1", port, path, method: "GET", timeout: timeoutMs },
      (r) => {
        let body = "";
        r.on("data", (c) => (body += c));
        r.on("end", () => res({ status: r.statusCode, body, elapsedMs: Date.now() - started }));
      },
    );
    req.once("error", (e) => res({ error: e.message, elapsedMs: Date.now() - started }));
    req.once("timeout", () => { req.destroy(); res({ error: "timeout", elapsedMs: Date.now() - started }); });
    req.end();
  });
}

interface Booted { child: ChildProcess; port: number; logPath: string }

interface AppOptions { withBackgroundTask?: boolean; slowSeconds?: number; env?: Record<string, string>; bootLog?: boolean; selfFetches?: number }

/** A real Tina4 app on disk, ready to launch: its port, cwd, log and env. */
interface App { port: number; root: string; logPath: string; env: NodeJS.ProcessEnv }

/**
 * Write a real Tina4 app (file-based routes, exactly how a deployment declares
 * them) into a fresh temp directory.
 */
async function writeApp(opts: AppOptions = {}): Promise<App> {
  const port = await freePort();
  const root = mkdtempSync(join(tmpdir(), "tina4-shutdown-"));
  const routes = join(root, "src", "routes");
  mkdirSync(join(routes, "fast"), { recursive: true });
  mkdirSync(join(routes, "slow"), { recursive: true });

  writeFileSync(join(root, "package.json"), '{"name":"shutdown-probe","type":"module","private":true}\n');
  writeFileSync(
    join(routes, "fast", "get.ts"),
    "export default async function (_req: any, res: any) { return res('FAST', 200); }\n",
  );
  // setTimeout is not signal-interruptible, so this handler genuinely occupies
  // the full duration. (A blocking sleep would return early on EINTR and make
  // a merely-interrupted handler look like a successful drain - that false
  // positive actually occurred while measuring PHP.)
  writeFileSync(
    join(routes, "slow", "get.ts"),
    "export default async function (_req: any, res: any) {\n" +
      `  await new Promise((r) => setTimeout(r, ${Math.round((opts.slowSeconds ?? 2) * 1000)}));\n` +
      "  return res('SLOW-DONE', 200);\n" +
      "}\n",
  );

  const bg = opts.withBackgroundTask
    ? `import { background } from ${JSON.stringify(moduleUrl(join(REPO, "packages/core/src/background.ts")))};\nbackground(() => {}, 5);\n`
    : "";
  // A real boot-time Log call: it opens the configured file sink (WRITABLE)
  // before serving, so a later chmod of that file makes only the TEARDOWN write
  // fail - exactly the "opens at boot, write fails during shutdown" shape, with
  // no in-test double. Lazy config resolution means this reads the same
  // TINA4_LOG_* env the server does.
  const boot = opts.bootLog
    ? `import { Log } from ${JSON.stringify(moduleUrl(join(REPO, "packages/core/src/index.ts")))};\nLog.info('boot: open log sink');\n`
    : "";
  writeFileSync(
    join(root, "app.ts"),
    `import { startServer } from ${JSON.stringify(moduleUrl(join(REPO, "packages/core/src/index.ts")))};\n` +
      boot +
      bg +
      `await startServer({ port: ${port}, routesDir: ${JSON.stringify(routes)} } as never);\n` +
      // Outbound fetch() calls made by the app itself, then a marker the test
      // waits for: enough requests to get undici's WebAssembly parser hot.
      (opts.selfFetches
        ? `for (let i = 0; i < ${opts.selfFetches}; i++) await (await fetch("http://127.0.0.1:${port}/fast")).text();\n` +
          `console.log("SELF-FETCH-DONE");\n`
        : ""),
  );

  return {
    port,
    root,
    logPath: join(root, "server.log"),
    env: {
      ...process.env,
      TINA4_OVERRIDE_CLIENT: "true",
      TINA4_NO_BROWSER: "true",
      TINA4_SUPPRESS: "true",
      TINA4_NO_AI_PORT: "true",
      TINA4_DEBUG: "false",
      PORT: String(port),
      ...(opts.env ?? {}),
    },
  };
}

/** Poll until the app's port accepts, failing fast if the server died during boot. */
/**
 * Poll until the app ANSWERS, failing fast if the server died during boot.
 *
 * An accepted TCP connection is not readiness: before the server listens,
 * startServer()'s port-takeover probe (a child that binds the port for a
 * moment) accepts too. A case that signalled on that accept caught the server
 * mid-boot - the intermittent "a teardown throw during shutdown still exits 0
 * (code=null signal=SIGTERM)" CI failure - so readiness is a real 200.
 */
async function waitReady(app: App, died: () => boolean): Promise<void> {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    if ((await httpGet(app.port, "/fast", 2000)).status === 200) return;
    if (died()) {
      throw new Error(`child died during boot:\n${readFileSync(app.logPath, "utf8").slice(-2000)}`);
    }
    await sleep(50);
  }
  throw new Error(`server never became ready on ${app.port}:\n${readFileSync(app.logPath, "utf8").slice(-2000)}`);
}

/**
 * Boot a real Tina4 app as a detached child.
 *
 * The child's stdout/stderr go to a FILE, never inherited. An inherited fd
 * keeps the runner's pipe open and wedges a piped `npm test` forever even
 * after the runner itself has finished.
 */
async function bootServer(opts: AppOptions = {}): Promise<Booted> {
  const app = await writeApp(opts);
  const logFd = openSync(app.logPath, "w");
  const child = spawn(process.execPath, ["--import", TSX_LOADER, "app.ts"], {
    cwd: app.root,
    detached: true, // own process group, so we can signal the GROUP on cleanup
    stdio: ["ignore", logFd, logFd],
    env: app.env,
  });
  spawned.add(child);
  closeSync(logFd);

  await waitReady(app, () => child.exitCode !== null);
  return { child, port: app.port, logPath: app.logPath };
}

/** Every Windows console-group server we start, reaped on exit like `spawned`. */
const breakables = new Set<BreakableChild>();
process.on("exit", () => {
  for (const b of breakables) b.kill();
});

/**
 * Windows only: boot the same app in its OWN console process group (see
 * _ctrlBreak.ts), so a real CTRL_BREAK_EVENT can reach the server and nothing
 * else - never this runner, never run-all.
 */
async function bootBreakableServer(opts: AppOptions = {}): Promise<{ server: BreakableChild; port: number; logPath: string }> {
  const app = await writeApp(opts);
  const server = await spawnBreakable([process.execPath, "--import", TSX_LOADER, "app.ts"], {
    cwd: app.root,
    logPath: app.logPath,
    env: app.env,
  });
  breakables.add(server);
  try {
    await waitReady(app, () => server.exited());
  } catch (err) {
    server.kill();
    throw err;
  }
  return { server, port: app.port, logPath: app.logPath };
}

/**
 * A booted server plus "its shutdown signal": SIGTERM to the process group on
 * POSIX, a real CTRL_BREAK_EVENT to its own console group on Windows (where
 * SIGTERM cannot be caught, and SIGBREAK runs the SAME gracefulShutdown()). The
 * drain contracts below hold for both, so they run on both.
 */
interface Running {
  port: number;
  logPath: string;
  signal(): Promise<void>;
  exit(timeoutMs: number): Promise<{ code: number | null; signal: string | null; timedOut: boolean }>;
  stop(): Promise<void>;
}

async function bootRunning(opts: AppOptions = {}): Promise<Running> {
  if (process.platform === "win32") {
    const b = await bootBreakableServer(opts);
    return {
      port: b.port,
      logPath: b.logPath,
      signal: async () => { await b.server.sendBreak(); },
      exit: async (ms) => {
        const code = await Promise.race([b.server.exit, sleep(ms).then(() => null)]);
        return code === null ? { code: null, signal: null, timedOut: true } : { code, signal: null, timedOut: false };
      },
      stop: async () => {
        b.server.kill();
        breakables.delete(b.server);
        await Promise.race([b.server.exit, sleep(5000)]);
        try { rmSync(dirname(b.logPath), { recursive: true, force: true }); } catch { /* best effort */ }
      },
    };
  }
  const b = await bootServer(opts);
  return {
    port: b.port,
    logPath: b.logPath,
    signal: async () => kill(b.child, "SIGTERM"),
    exit: (ms) => waitForExit(b.child, ms),
    stop: () => cleanup(b),
  };
}

/** Resolves with how the child ended: a clean code, or the signal that killed it. */
function waitForExit(child: ChildProcess, timeoutMs: number): Promise<{ code: number | null; signal: string | null; timedOut: boolean }> {
  return new Promise((res) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      res({ code: child.exitCode, signal: child.signalCode, timedOut: false });
      return;
    }
    const timer = setTimeout(() => res({ code: null, signal: null, timedOut: true }), timeoutMs);
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      res({ code, signal, timedOut: false });
    });
  });
}

function kill(child: ChildProcess, signal: NodeJS.Signals): void {
  // Signal the process GROUP, as an orchestrator or a terminal's Ctrl+C does.
  // The child is the server itself (one process), so the exit code and signal
  // waitForExit() reports are the server's own, never a wrapper's.
  if (child.pid) process.kill(-child.pid, signal);
}

async function cleanup(b: Booted): Promise<void> {
  // Unconditional group kill - see reapAll(). A dead handle is not proof that
  // nothing else in the group is still holding the port.
  if (b.child.pid) {
    try { killProcessTree(b.child.pid); } catch { /* group already gone */ }
    await waitForExit(b.child, 5000);
  }
  spawned.delete(b.child);
  try { rmSync(dirname(b.logPath), { recursive: true, force: true }); } catch { /* best effort */ }
}

console.log("=== Graceful Shutdown (real process, real signal) ===\n");

// ── The budget resolver ────────────────────────────────────────────────────
// A pure function over one env var: no dependency, no double. A typo must not
// silently become a zero-second budget, which would turn every shutdown into
// an immediate force-kill and look exactly like having no drain at all.
{
  const saved = process.env.TINA4_SHUTDOWN_TIMEOUT;
  const set = (v: string | undefined) => {
    if (v === undefined) delete process.env.TINA4_SHUTDOWN_TIMEOUT;
    else process.env.TINA4_SHUTDOWN_TIMEOUT = v;
  };
  try {
    set(undefined);
    assert("TINA4_SHUTDOWN_TIMEOUT defaults to 30 seconds",
      shutdownTimeoutSeconds() === 30 && DEFAULT_SHUTDOWN_TIMEOUT_SECONDS === 30,
      `(got ${shutdownTimeoutSeconds()})`);

    set("5");
    assert("TINA4_SHUTDOWN_TIMEOUT is honoured when numeric",
      shutdownTimeoutSeconds() === 5, `(got ${shutdownTimeoutSeconds()})`);

    for (const blank of ["", "   "]) {
      set(blank);
      assert(`TINA4_SHUTDOWN_TIMEOUT=${JSON.stringify(blank)} selects 30`,
        shutdownTimeoutSeconds() === 30, `(got ${shutdownTimeoutSeconds()})`);
    }

    // ADR-0047: 0 no longer means "close immediately", and a bad value is a
    // configuration error, not a silent 30 (test/shutdownContract.test.ts SD-V*).
    for (const bad of ["0", "abc", "-5"]) {
      set(bad);
      let threw = "";
      try { shutdownTimeoutSeconds(); } catch (err) { threw = (err as Error).message; }
      assert(`TINA4_SHUTDOWN_TIMEOUT=${JSON.stringify(bad)} is a configuration error naming the variable`,
        threw.includes("TINA4_SHUTDOWN_TIMEOUT"), `(got ${threw || "no error"})`);
    }
  } finally {
    set(saved);
  }
}

// ── Which signals are trapped, per platform ────────────────────────────────
// A pure function over the platform name, so both answers are checked on every
// OS. Windows must add SIGBREAK (Ctrl+Break / CTRL_BREAK_EVENT); POSIX must stay
// exactly SIGTERM + SIGINT - SIGHUP is deliberately NOT trapped (see below).
{
  const posix = shutdownSignals("linux").join(",");
  assert("POSIX traps exactly SIGTERM and SIGINT", posix === "SIGTERM,SIGINT", `(got ${posix})`);
  const darwin = shutdownSignals("darwin").join(",");
  assert("macOS traps exactly SIGTERM and SIGINT", darwin === "SIGTERM,SIGINT", `(got ${darwin})`);
  const windows = shutdownSignals("win32").join(",");
  assert("Windows also traps SIGBREAK", windows === "SIGTERM,SIGINT,SIGBREAK", `(got ${windows})`);
}

// Windows delivers no POSIX signals: process.kill(pid, "SIGTERM"/"SIGINT") there
// is an unconditional TerminateProcess that no handler sees, and there is no
// process group to signal. Every case below is a signal-drain case, so it is
// reported as a SKIP there; the resolver cases above run on every platform.
// Windows' own shutdown signal, SIGBREAK, IS catchable and has its own section
// below, driven by a real CTRL_BREAK_EVENT.
const SIGNALS_DELIVERABLE = process.platform !== "win32";
if (!SIGNALS_DELIVERABLE) {
  // SIGTERM/SIGINT/SIGHUP as such: the SIGBREAK section runs the same core
  // contract on Windows, and every drain contract below runs there via Ctrl+Break.
  for (const section of ["SIGTERM: the core contract", "SIGINT: same contract", "SIGHUP: deliberately NOT trapped"]) {
    console.log(`  SKIP ${section} - [needs:posix-signals] Windows has no catchable SIGTERM/SIGINT/SIGHUP; CI Linux runs it`);
  }
}

// ── SIGTERM: the core contract ─────────────────────────────────────────────
if (SIGNALS_DELIVERABLE) {
  const b = await bootServer();
  try {
    const warmup = await httpGet(b.port, "/fast");
    assert("server is serving before the signal", warmup.status === 200 && warmup.body === "FAST",
      `(got ${warmup.status} ${warmup.body ?? warmup.error})`);

    // Fire the slow request, let it get INTO the handler, then signal.
    const inFlight = httpGet(b.port, "/slow");
    await sleep(600);
    const signalledAt = performance.now();
    kill(b.child, "SIGTERM");

    // The listener must be gone while the in-flight request is still running.
    const refusedWhileDraining = await refusesBeforeDrainEnds(b.port, inFlight);
    const afterSignal = await httpGet(b.port, "/fast", 3000);

    const slow = await inFlight;
    const exit = await waitForExit(b.child, 40_000);

    assert("SIGTERM lets the in-flight request finish",
      slow.status === 200 && slow.body === "SLOW-DONE",
      `(got status=${slow.status} body=${slow.body} error=${slow.error} after ${slow.elapsedMs}ms)`);

    assert("SIGTERM stops accepting new connections",
      refusedWhileDraining && afterSignal.status === undefined,
      `(refusedWhileDraining=${refusedWhileDraining} newRequest=${afterSignal.status ?? afterSignal.error})`);

    assert("SIGTERM exits with code 0",
      exit.code === 0 && exit.signal === null,
      `(code=${exit.code} signal=${exit.signal} timedOut=${exit.timedOut})`);

    // The drain must have actually WAITED - an exit faster than the remaining
    // handler time would mean the request was cut off, not drained.
    const drainMs = performance.now() - signalledAt;
    assert("SIGTERM drains rather than exiting immediately", drainMs >= 1000,
      `(exited ${drainMs}ms after the signal; the handler had ~1400ms left)`);

    assert("SIGTERM releases the listening port",
      !(await portAccepts(b.port)), "(port still accepting after exit)");
  } finally {
    await cleanup(b);
  }
}

// ── SIGINT: same contract ──────────────────────────────────────────────────
if (SIGNALS_DELIVERABLE) {
  const b = await bootServer();
  try {
    const inFlight = httpGet(b.port, "/slow");
    await sleep(600);
    kill(b.child, "SIGINT");
    const slow = await inFlight;
    const exit = await waitForExit(b.child, 40_000);

    assert("SIGINT lets the in-flight request finish",
      slow.status === 200 && slow.body === "SLOW-DONE",
      `(got status=${slow.status} body=${slow.body} error=${slow.error})`);
    assert("SIGINT exits with code 0",
      exit.code === 0 && exit.signal === null,
      `(code=${exit.code} signal=${exit.signal} timedOut=${exit.timedOut})`);
  } finally {
    await cleanup(b);
  }
}

// ── SIGBREAK (Windows): same contract, real CTRL_BREAK_EVENT ───────────────
// On Windows, Ctrl+Break and the CTRL_BREAK_EVENT a console or service manager
// sends a process group arrive in Node as SIGBREAK. Before the fix nothing
// listened for it, so Node's default action killed the server on the spot:
// exit 3221225786 (0xC000013A), the in-flight response dropped, no drain.
// The signal here is REAL - GenerateConsoleCtrlEvent against the server's own
// console process group (test/_ctrlBreak.ts) - and reaches nothing else.
// tina4-python traps SIGINT/SIGBREAK/SIGTERM on Windows into the same drain.
if (process.platform !== "win32") {
  console.log("  SKIP SIGBREAK: same contract - [needs:os=win32] SIGBREAK/CTRL_BREAK_EVENT does not exist on POSIX (SIGTERM/SIGINT above cover it)");
} else {
  const b = await bootBreakableServer();
  try {
    const warmup = await httpGet(b.port, "/fast");
    assert("server is serving before CTRL_BREAK", warmup.status === 200 && warmup.body === "FAST",
      `(got ${warmup.status} ${warmup.body ?? warmup.error})`);

    const inFlight = httpGet(b.port, "/slow");
    await sleep(600);
    const signalledAt = performance.now();
    const sent = await b.server.sendBreak();
    assert("CTRL_BREAK_EVENT is delivered to the server's console process group", sent === "SENT 1 0",
      `(helper reported ${JSON.stringify(sent)})`);

    const refusedWhileDraining = await refusesBeforeDrainEnds(b.port, inFlight);

    const slow = await inFlight;
    const code = await Promise.race([b.server.exit, sleep(40_000).then(() => "timeout" as const)]);
    const drainMs = performance.now() - signalledAt;

    assert("SIGBREAK lets the in-flight request finish",
      slow.status === 200 && slow.body === "SLOW-DONE",
      `(got status=${slow.status} body=${slow.body} error=${slow.error} after ${slow.elapsedMs}ms)`);
    assert("SIGBREAK stops accepting new connections", refusedWhileDraining,
      "(port still accepting until the in-flight request finished)");
    assert("SIGBREAK exits with code 0", code === 0,
      `(exit=${code} - 3221225786 is 0xC000013A, the untrapped Ctrl+Break kill)`);
    assert("SIGBREAK drains rather than exiting immediately", drainMs >= 1000,
      `(exited ${drainMs}ms after the break; the handler had ~1400ms left)`);
    assert("SIGBREAK releases the listening port",
      !(await portAccepts(b.port)), "(port still accepting after exit)");
  } finally {
    b.server.kill();
    breakables.delete(b.server);
    await Promise.race([b.server.exit, sleep(5000)]);
    try { rmSync(dirname(b.logPath), { recursive: true, force: true }); } catch { /* best effort */ }
  }
}

// ── A server that has used fetch() still exits 0 ───────────────────────────
// The handler used to end with a bare process.exit(0). In a process that had
// made a few fetch() calls, V8 is tiering up undici's WebAssembly parser on a
// background thread; process.exit() raced that job and Windows' libuv aborted
// with "Assertion failed: !(handle->flags & UV_HANDLE_CLOSING)", exit 127, on
// every handled shutdown. The server now exits once its loop drains
// (exitOnceDrained). Run on every platform - Ctrl+Break on Windows, SIGTERM
// elsewhere - since the contract (handled signal -> exit 0) is the same.
{
  const SELF_FETCHES = 8;
  const waitForMarker = async (logPath: string): Promise<boolean> => {
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      if (readFileSync(logPath, "utf8").includes("SELF-FETCH-DONE")) return true;
      await sleep(50);
    }
    return false;
  };
  if (process.platform === "win32") {
    const b = await bootBreakableServer({ selfFetches: SELF_FETCHES });
    try {
      assert("the app made its own fetch() calls before the signal", await waitForMarker(b.logPath),
        `(no SELF-FETCH-DONE in ${b.logPath})`);
      await b.server.sendBreak();
      const code = await Promise.race([b.server.exit, sleep(40_000).then(() => "timeout" as const)]);
      assert("a server that used fetch() exits 0 on Ctrl+Break", code === 0,
        `(exit=${code} - 127 or 3221226505 (0xC0000409) is the libuv UV_HANDLE_CLOSING abort)\n${readFileSync(b.logPath, "utf8").slice(-600)}`);
    } finally {
      b.server.kill();
      breakables.delete(b.server);
      await Promise.race([b.server.exit, sleep(5000)]);
      try { rmSync(dirname(b.logPath), { recursive: true, force: true }); } catch { /* best effort */ }
    }
  } else {
    const b = await bootServer({ selfFetches: SELF_FETCHES });
    try {
      assert("the app made its own fetch() calls before the signal", await waitForMarker(b.logPath),
        `(no SELF-FETCH-DONE in ${b.logPath})`);
      kill(b.child, "SIGTERM");
      const exit = await waitForExit(b.child, 40_000);
      assert("a server that used fetch() exits 0 on SIGTERM", exit.code === 0 && exit.signal === null,
        `(code=${exit.code} signal=${exit.signal} timedOut=${exit.timedOut})`);
    } finally {
      await cleanup(b);
    }
  }
}

// ── SIGHUP: deliberately NOT trapped ───────────────────────────────────────
// Pinned so nobody "fixes" this by accident. The Rust CLI owns file watching
// and production logs go to stdout, so neither Puma's log-reopen nor
// gunicorn's config-reload use for SIGHUP is a Tina4 need.
if (SIGNALS_DELIVERABLE) {
  const b = await bootServer();
  try {
    await sleep(200);
    kill(b.child, "SIGHUP");
    const exit = await waitForExit(b.child, 20_000);
    assert("SIGHUP is not trapped and terminates the process",
      !exit.timedOut && exit.code !== 0,
      `(code=${exit.code} signal=${exit.signal} timedOut=${exit.timedOut})`);
  } finally {
    await cleanup(b);
  }
}

// ── REGRESSION: the background() hang ──────────────────────────────────────
// background.ts used to bind process.on("SIGTERM", clearTimers) with no exit.
// Registering a listener REPLACES Node's default disposition, so a server with
// one background task ignored SIGTERM and ran forever. This is the exact
// scenario, with a real task registered.
{
  const b = await bootRunning({ withBackgroundTask: true });
  try {
    const inFlight = httpGet(b.port, "/slow");
    await sleep(600);
    await b.signal();
    const slow = await inFlight;
    const exit = await b.exit(40_000);

    assert("a registered background task does not block shutdown",
      !exit.timedOut && exit.code === 0,
      `(code=${exit.code} signal=${exit.signal} timedOut=${exit.timedOut} - a timeout here is the old hang)`);
    assert("a registered background task still drains the in-flight request",
      slow.status === 200 && slow.body === "SLOW-DONE",
      `(got status=${slow.status} body=${slow.body} error=${slow.error})`);
  } finally {
    await b.stop();
  }
}

// ── The shutdown budget is real, not decorative ────────────────────────────
// TINA4_SHUTDOWN_TIMEOUT=1 against a 6s handler: the process must give up and
// exit well before the handler would have finished. The in-flight request IS
// expected to be cut short here - that is the whole point of a bound.
{
  const b = await bootRunning({ slowSeconds: 6, env: { TINA4_SHUTDOWN_TIMEOUT: "1" } });
  try {
    const inFlight = httpGet(b.port, "/slow", 20_000);
    await sleep(400);
    const signalledAt = performance.now();
    await b.signal();
    const exit = await b.exit(20_000);
    const elapsed = performance.now() - signalledAt;
    void inFlight;

    assert("TINA4_SHUTDOWN_TIMEOUT bounds the drain",
      !exit.timedOut && exit.code === 0 && elapsed < 4000,
      `(exited after ${elapsed}ms with code=${exit.code}; the handler needed ~5600ms more, the budget was 1s)`);
  } finally {
    await b.stop();
  }
}

// ── WebSocket peers are told 1001 "going away" ─────────────────────────────
// RFC 6455 s7.4.1 defines 1001 for a server going down. A client told 1001
// reconnects on a schedule; a socket that just vanishes looks like a network
// fault and surfaces as an error. This uses a REAL raw RFC 6455 client over a
// REAL socket and reads the REAL close frame off the wire.
{
  const b = await bootRunning({ env: { TINA4_DEBUG: "true", TINA4_NO_AI_PORT: "true" } });
  try {
    const key = randomBytes(16).toString("base64");
    const closeCode = await new Promise<number | string>((resolveCode) => {
      let handshakeDone = false;
      let buffered = Buffer.alloc(0);
      const settle = (v: number | string) => { try { sock.destroy(); } catch { /* gone */ } resolveCode(v); };
      const timer = setTimeout(() => settle("timeout waiting for a close frame"), 25_000);

      const sock = createConnection({ host: "127.0.0.1", port: b.port }, () => {
        sock.write(
          `GET /__dev_reload HTTP/1.1\r\nHost: 127.0.0.1:${b.port}\r\n` +
            `Upgrade: websocket\r\nConnection: Upgrade\r\n` +
            `Sec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`,
        );
      });

      sock.on("data", (chunk: Buffer) => {
        buffered = Buffer.concat([buffered, chunk]);
        if (!handshakeDone) {
          const headerEnd = buffered.indexOf("\r\n\r\n");
          if (headerEnd === -1) return;
          const head = buffered.subarray(0, headerEnd).toString();
          if (!head.includes("101")) { clearTimeout(timer); settle(`handshake refused: ${head.split("\r\n")[0]}`); return; }
          handshakeDone = true;
          buffered = buffered.subarray(headerEnd + 4);
          // Handshake is up. Now signal the server and wait for its close frame.
          setTimeout(() => void b.signal(), 300);
        }
        // An unmasked server frame: [FIN|opcode][len][payload]. A close frame
        // carries the status code as a big-endian uint16 in its first 2 bytes.
        while (buffered.length >= 2) {
          const opcode = buffered[0] & 0x0f;
          const len = buffered[1] & 0x7f;
          if (len > 125 || buffered.length < 2 + len) break;
          const payload = buffered.subarray(2, 2 + len);
          buffered = buffered.subarray(2 + len);
          if (opcode === 0x8) {
            clearTimeout(timer);
            settle(payload.length >= 2 ? payload.readUInt16BE(0) : "close frame carried no code");
            return;
          }
        }
      });
      sock.on("close", () => { clearTimeout(timer); settle("socket closed with no close frame"); });
      sock.on("error", (e) => { clearTimeout(timer); settle(`socket error: ${e.message}`); });
    });

    assert("shutdown closes live WebSockets with RFC 6455 code 1001",
      closeCode === 1001, `(got ${JSON.stringify(closeCode)})`);

    const exit = await b.exit(40_000);
    assert("a live WebSocket does not block shutdown",
      !exit.timedOut && exit.code === 0,
      `(code=${exit.code} signal=${exit.signal} timedOut=${exit.timedOut})`);
  } finally {
    await b.stop();
  }
}

// ── TINA4_DEFAULT_WEBSERVER is accepted, and is a no-op here ───────────────
// Python and Ruby hand the socket to uvicorn / Puma in production, so there the
// var really switches servers. Node has only node:http, so there is nothing to
// switch. It still has to be ACCEPTED, because the env surface is uniform
// across the four and an operator setting it must not get an error or a dead
// server. Booting with it set and serving a real request is the whole contract.
{
  const b = await bootRunning({ env: { TINA4_DEFAULT_WEBSERVER: "TRUE" } });
  try {
    const r = await httpGet(b.port, "/fast");
    assert("TINA4_DEFAULT_WEBSERVER is accepted and the server still serves",
      r.status === 200 && r.body === "FAST",
      `(got ${r.status} ${r.body ?? r.error})`);

    await b.signal();
    const exit = await b.exit(40_000);
    assert("TINA4_DEFAULT_WEBSERVER does not change shutdown behaviour",
      !exit.timedOut && exit.code === 0,
      `(code=${exit.code} signal=${exit.signal} timedOut=${exit.timedOut})`);
  } finally {
    await b.stop();
  }
}

// ── A teardown THROW during shutdown still exits 0 (exception-safe teardown) ─
// The contract: a handled SIGTERM must drain and exit 0 even when a teardown
// step throws. The handlers call `void gracefulShutdown(...)` — the promise is
// discarded — so before the guard a teardown throw escaped as an
// unhandledRejection and Node's default disposition exited the process NON-ZERO
// (code 1), turning a handled signal into a crash.
//
// A REAL failing sink, no double: TINA4_LOG_STRICT makes a log-write failure
// throw; TINA4_LOG_OUTPUT=file routes logging to a real file we control; a
// boot-time Log call opens that file WRITABLE at boot, after which we chmod it
// read-only so only the TEARDOWN writes fail (EACCES on append — the sink opened
// fine at boot, it fails to WRITE during shutdown). Every shutdown line (the
// coordinator's shutdown_started / shutdown_completed, then "Server stopped.")
// lands in the failing strict sink, mirroring PHP's GracefulShutdownTest. (An
// invalid TINA4_SHUTDOWN_TIMEOUT used to add a warning write here; since
// ADR-0047 it stops the start instead.) The failing sink is a DIRECTORY at the log path
// (not a 0o444 file): openSync(dir, "a") raises EISDIR for ANY uid, so the gate
// holds even when the suite runs as root (a 0o444 file does NOT deny root —
// CAP_DAC_OVERRIDE — the exact ghost this project's strict-write test had to drop
// uid to avoid). POSIX-only; verified on Linux CI (as the file header states).
{
  const strictDir = mkdtempSync(join(tmpdir(), "tina4-strictlog-"));
  const strictLog = join(strictDir, "tina4.log");
  const b = await bootRunning({
    bootLog: true,
    env: {
      TINA4_LOG_STRICT: "true",
      TINA4_LOG_OUTPUT: "file",
      TINA4_LOG_FILE: strictLog,
    },
  });
  try {
    // Boot opened the sink writable and wrote the boot line. Confirm the sink is
    // real (so a mis-set env can't make this pass by never writing a file), then
    // make it un-writable so the next (teardown) append raises under strict.
    assert("strict log sink opened writable at boot as a FILE", existsSync(strictLog) && statSync(strictLog).isFile(),
      `(no file at ${strictLog} — the boot sink never opened; the write-fail path would be untested)`);
    // Replace the sink file with a DIRECTORY at the same path, so the next
    // (teardown) append does openSync(dir, "a") → EISDIR for ANY uid (root
    // included). This is the robust, uid-independent gate; a 0o444 chmod would be
    // bypassed by root (CAP_DAC_OVERRIDE) and pass for the wrong reason.
    rmSync(strictLog, { force: true });
    mkdirSync(strictLog);
    assert("strict log sink path is now a directory (fails the write even as root)",
      statSync(strictLog).isDirectory(),
      `(expected a directory at ${strictLog} to force EISDIR on the teardown write)`);

    await b.signal();
    const exit = await b.exit(40_000);

    // Post-fix: the guard catches the strict-sink throw, degrades, exits 0.
    // Pre-fix: the throw escapes `void gracefulShutdown()` as an
    // unhandledRejection and Node exits 1 (code 1, signal null).
    assert("a teardown throw during shutdown still exits 0",
      !exit.timedOut && exit.code === 0 && exit.signal === null,
      `(code=${exit.code} signal=${exit.signal} timedOut=${exit.timedOut} — 1 here is the un-guarded unhandledRejection)`);
  } finally {
    await b.stop();
    try { rmSync(strictDir, { recursive: true, force: true }); } catch { /* best effort */ }
  }
}

reapAll();
console.log(`\n=== ${pass} passed, ${fail} failed ===`);
exitOnceDrained(fail > 0 ? 1 : 0);
