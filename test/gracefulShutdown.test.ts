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
 * Windows' own shutdown signal, SIGBREAK (a real CTRL_BREAK_EVENT), has its own
 * file, test/gracefulShutdownWindows.test.ts, run by the CI `windows` job. The
 * app, the probes and the boot helpers both files use are test/_shutdownHarness.ts.
 *
 * PLATFORM: measured on macOS (Darwin). Signal delivery and socket teardown
 * differ on Linux; these assertions are written to be platform-independent
 * (drained / refused / exit code) rather than to pin Darwin timings.
 */
import { mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createConnection } from "node:net";
import { randomBytes } from "node:crypto";
import { shutdownTimeoutSeconds, DEFAULT_SHUTDOWN_TIMEOUT_SECONDS, shutdownSignals } from "../packages/core/src/server.ts";
import { exitOnceDrained } from "../packages/core/src/server.ts";
import {
  sleep, portAccepts, refusesBeforeDrainEnds, httpGet, bootServer, bootRunning,
  waitForExit, kill, cleanup, reapAll,
} from "./_shutdownHarness.ts";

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
// Windows' own shutdown signal, SIGBREAK, IS catchable and has its own file,
// gracefulShutdownWindows.test.ts, driven by a real CTRL_BREAK_EVENT.
const SIGNALS_DELIVERABLE = process.platform !== "win32";
if (!SIGNALS_DELIVERABLE) {
  // SIGTERM/SIGINT/SIGHUP as such: gracefulShutdownWindows.test.ts runs the same
  // core contract on Windows with SIGBREAK, and every bootRunning() drain contract
  // below runs here via Ctrl+Break.
  for (const section of [
    "SIGTERM: the core contract", "SIGINT: same contract", "SIGHUP: deliberately NOT trapped",
    "a server that used fetch() exits 0 on SIGTERM",
  ]) {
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

// ── A server that has used fetch() still exits 0 ───────────────────────────
// The handler used to end with a bare process.exit(0). In a process that had
// made a few fetch() calls, V8 is tiering up undici's WebAssembly parser on a
// background thread; process.exit() raced that job and Windows' libuv aborted
// with "Assertion failed: !(handle->flags & UV_HANDLE_CLOSING)", exit 127, on
// every handled shutdown. The server now exits once its loop drains
// (exitOnceDrained). The Ctrl+Break twin of this case is in
// gracefulShutdownWindows.test.ts; the contract (handled signal -> exit 0) is the
// same.
if (SIGNALS_DELIVERABLE) {
  const SELF_FETCHES = 8;
  const waitForMarker = async (logPath: string): Promise<boolean> => {
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      if (readFileSync(logPath, "utf8").includes("SELF-FETCH-DONE")) return true;
      await sleep(50);
    }
    return false;
  };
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
