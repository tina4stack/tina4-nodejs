/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * The real-process harness behind the graceful-shutdown suites.
 *
 * Helper, not a suite: the leading underscore keeps run-all.ts from collecting it.
 *
 * gracefulShutdown.test.ts (SIGTERM / SIGINT / SIGHUP and the drain contracts)
 * and gracefulShutdownWindows.test.ts (SIGBREAK, a real CTRL_BREAK_EVENT) boot
 * the same app, issue the same slow request and read the same exit code, so the
 * app writer, the HTTP probes and the boot / signal / reap helpers live here,
 * once. Everything is real: a child process, a socket, a signal. NO MOCKS.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, openSync, closeSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { createConnection, createServer } from "node:net";
import { request } from "node:http";
import { pathToFileURL } from "node:url";
import { moduleUrl, killProcessTree } from "./_portableSpawn.ts";
import { spawnBreakable, type BreakableChild } from "./_ctrlBreak.ts";

const __dirname = import.meta.dirname;
export const REPO = resolve(__dirname, "..");
// The child server runs as ONE process: `node --import <tsx loader>`, never the
// `tsx` CLI. The CLI is a wrapper that runs the app as ITS child and relays
// SIGINT/SIGTERM with a fixed 30ms acknowledgement window: when a group signal
// lands on a loaded runner the wrapper misses the ack twice, SIGKILLs the
// server and exits 128+signum itself, even though the server drained and
// exited 0 (the same race failed rawTcpServiceContract on CI run 44081983596
// with "code=143"). Spawning node directly makes the exit code and signal we
// read the SERVER's own, so the shutdown contract is measured, not tsx.
// Resolved to a file URL because the app's temp cwd has no node_modules.
export const TSX_LOADER = pathToFileURL(join(REPO, "node_modules", "tsx", "dist", "loader.mjs")).href;

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Every child we start, so a thrown assertion still cannot leak a server. */
export const spawned = new Set<ChildProcess>();

export function reapAll(): void {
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

export function freePort(): Promise<number> {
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

export function portAccepts(port: number, timeoutMs = 500): Promise<boolean> {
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
export async function refusesBeforeDrainEnds(port: number, inFlight: Promise<unknown>): Promise<boolean> {
  let drained = false;
  void inFlight.then(() => { drained = true; });
  while (!drained) {
    if (!(await portAccepts(port))) return !drained;
    await sleep(20);
  }
  return false;
}

export interface HttpOutcome { status?: number; body?: string; error?: string; elapsedMs: number }

export function httpGet(port: number, path: string, timeoutMs = 30000): Promise<HttpOutcome> {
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

export interface Booted { child: ChildProcess; port: number; logPath: string }

export interface AppOptions { withBackgroundTask?: boolean; slowSeconds?: number; env?: Record<string, string>; bootLog?: boolean; selfFetches?: number }

/** A real Tina4 app on disk, ready to launch: its port, cwd, log and env. */
export interface App { port: number; root: string; logPath: string; env: NodeJS.ProcessEnv }

/**
 * Write a real Tina4 app (file-based routes, exactly how a deployment declares
 * them) into a fresh temp directory.
 */
export async function writeApp(opts: AppOptions = {}): Promise<App> {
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
export async function waitReady(app: App, died: () => boolean): Promise<void> {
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
export async function bootServer(opts: AppOptions = {}): Promise<Booted> {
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
export const breakables = new Set<BreakableChild>();
process.on("exit", () => {
  for (const b of breakables) b.kill();
});

/**
 * Windows only: boot the same app in its OWN console process group (see
 * _ctrlBreak.ts), so a real CTRL_BREAK_EVENT can reach the server and nothing
 * else - never this runner, never run-all.
 */
export interface BreakableBoot { server: BreakableChild; port: number; logPath: string }

export async function bootBreakableServer(opts: AppOptions = {}): Promise<BreakableBoot> {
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
export interface Running {
  port: number;
  logPath: string;
  signal(): Promise<void>;
  exit(timeoutMs: number): Promise<{ code: number | null; signal: string | null; timedOut: boolean }>;
  stop(): Promise<void>;
}

export async function bootRunning(opts: AppOptions = {}): Promise<Running> {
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
export function waitForExit(child: ChildProcess, timeoutMs: number): Promise<{ code: number | null; signal: string | null; timedOut: boolean }> {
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

export function kill(child: ChildProcess, signal: NodeJS.Signals): void {
  // Signal the process GROUP, as an orchestrator or a terminal's Ctrl+C does.
  // The child is the server itself (one process), so the exit code and signal
  // waitForExit() reports are the server's own, never a wrapper's.
  if (child.pid) process.kill(-child.pid, signal);
}

export async function cleanup(b: Booted): Promise<void> {
  // Unconditional group kill - see reapAll(). A dead handle is not proof that
  // nothing else in the group is still holding the port.
  if (b.child.pid) {
    try { killProcessTree(b.child.pid); } catch { /* group already gone */ }
    await waitForExit(b.child, 5000);
  }
  spawned.delete(b.child);
  try { rmSync(dirname(b.logPath), { recursive: true, force: true }); } catch { /* best effort */ }
}
