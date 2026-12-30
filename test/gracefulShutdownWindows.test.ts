/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * Feature 9: graceful shutdown on Windows - SIGBREAK, a REAL CTRL_BREAK_EVENT.
 *
 * On Windows, Ctrl+Break and the CTRL_BREAK_EVENT a console or service manager
 * sends a process group arrive in Node as SIGBREAK. Before the fix nothing
 * listened for it, so Node's default action killed the server on the spot:
 * exit 3221225786 (0xC000013A), the in-flight response dropped, no drain.
 * startServer() now traps it into the same drain as SIGTERM/SIGINT, at parity
 * with tina4-python (SIGINT/SIGBREAK/SIGTERM on Windows).
 *
 * The signal is real: GenerateConsoleCtrlEvent against the server's own console
 * process group (test/_ctrlBreak.ts), reaching nothing else. NO MOCKS.
 *
 * Windows only. The CI `windows` job runs this file; the Linux `test` job lists
 * it in TINA4_RELOCATED_TESTS. On any other OS it reports a [needs:os=win32] skip
 * and runs nothing. The POSIX signals are test/gracefulShutdown.test.ts.
 */
import { readFileSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import { exitOnceDrained } from "../packages/core/src/server.ts";
import {
  sleep, portAccepts, refusesBeforeDrainEnds, httpGet, bootBreakableServer, breakables,
  type BreakableBoot,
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

async function stop(b: BreakableBoot): Promise<void> {
  b.server.kill();
  breakables.delete(b.server);
  await Promise.race([b.server.exit, sleep(5000)]);
  try { rmSync(dirname(b.logPath), { recursive: true, force: true }); } catch { /* best effort */ }
}

// ── SIGBREAK: same contract as SIGTERM, real CTRL_BREAK_EVENT ──────────────
async function sigbreakContract(): Promise<void> {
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
    await stop(b);
  }
}

// ── A server that has used fetch() still exits 0 on Ctrl+Break ─────────────
// The handler used to end with a bare process.exit(0). In a process that had
// made a few fetch() calls, V8 is tiering up undici's WebAssembly parser on a
// background thread; process.exit() raced that job and Windows' libuv aborted
// with "Assertion failed: !(handle->flags & UV_HANDLE_CLOSING)", exit 127, on
// every handled shutdown. The server now exits once its loop drains
// (exitOnceDrained). The SIGTERM twin of this case is in gracefulShutdown.test.ts.
async function fetchThenBreak(): Promise<void> {
  const SELF_FETCHES = 8;
  const waitForMarker = async (logPath: string): Promise<boolean> => {
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      if (readFileSync(logPath, "utf8").includes("SELF-FETCH-DONE")) return true;
      await sleep(50);
    }
    return false;
  };
  const b = await bootBreakableServer({ selfFetches: SELF_FETCHES });
  try {
    assert("the app made its own fetch() calls before the signal", await waitForMarker(b.logPath),
      `(no SELF-FETCH-DONE in ${b.logPath})`);
    await b.server.sendBreak();
    const code = await Promise.race([b.server.exit, sleep(40_000).then(() => "timeout" as const)]);
    assert("a server that used fetch() exits 0 on Ctrl+Break", code === 0,
      `(exit=${code} - 127 or 3221226505 (0xC0000409) is the libuv UV_HANDLE_CLOSING abort)\n${readFileSync(b.logPath, "utf8").slice(-600)}`);
  } finally {
    await stop(b);
  }
}

console.log("=== Graceful Shutdown on Windows (real process, real CTRL_BREAK_EVENT) ===\n");

if (process.platform !== "win32") {
  console.log("  SKIP SIGBREAK: same contract - [needs:os=win32] SIGBREAK/CTRL_BREAK_EVENT does not exist on POSIX (gracefulShutdown.test.ts covers SIGTERM/SIGINT)");
  console.log("  SKIP a server that used fetch() exits 0 on Ctrl+Break - [needs:os=win32] CTRL_BREAK_EVENT does not exist on POSIX");
} else {
  await sigbreakContract();
  await fetchThenBreak();
}

console.log(`\n=== ${pass} passed, ${fail} failed ===`);
exitOnceDrained(fail > 0 ? 1 : 0);
