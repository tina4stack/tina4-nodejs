/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * A CPU-bound handler stalls every other request, and the server says so.
 *
 * Node serves every request on ONE event loop. That is not a defect to
 * engineer away, it is the runtime. But it is invisible: a developer who
 * writes a busy loop in a handler sees their own request succeed and has no
 * idea the other seven timed out behind it.
 *
 * Measured on this server before the watchdog existed, client in a SEPARATE
 * process so the measurement is not itself sharing the loop under test:
 *
 *     /fast idle                       0.032s
 *     /fast during an AWAITED 2s route 0.030s   <- yields, blocks nobody
 *     /fast during a BUSY-LOOP 2s      1.575s   <- holds the loop
 *
 * So the fix is diagnostic, not architectural: make the block VISIBLE. These
 * tests pin both halves of that. The awaited case is the important one - a
 * watchdog that fired on any slow route would be noise, and would train people
 * to ignore it.
 *
 * Everything here runs against a real server in a real child process over real
 * HTTP, and reads the real log file it writes. No doubles.
 */
import { describe, it, expect, afterEach } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, openSync, closeSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { TSX_CLI, moduleUrl, killProcessTree } from "./_portableSpawn.ts";
import { removeDirRetrying } from "./_tempDir.ts";
const HERE = import.meta.dirname;
const REPO = resolve(HERE, "..");

const spawned = new Set<ChildProcess>();
const dirs: string[] = [];

afterEach(() => {
  // Signal the GROUP, not the pid: tsx runs node as a child, and killing only
  // the wrapper orphans the server holding the port.
  for (const child of spawned) {
    try {
      if (child.pid && child.exitCode === null) killProcessTree(child.pid);
    } catch {
      /* already gone */
    }
  }
  spawned.clear();
  for (const dir of dirs.splice(0)) removeDirRetrying(dir);
});

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/**
 * Readiness is a COMPLETED HTTP round-trip, never a bare TCP connect. A plain
 * connect() can succeed against a listener that is about to vanish - the server
 * uses killPort() to take over an occupied port, so a connect can land on the
 * dying occupant during the kill->rebind gap, and the very next fetch then
 * refuses. (That is exactly the `ECONNREFUSED 127.0.0.1:7842` this test hit on
 * CI: portAccepts said yes, the awaited fetch said no.) A finished GET against a
 * known route can only come from the real, bound, serving process, and once a
 * held unique port answers it keeps answering - so readiness confirmed this way
 * is stable.
 */
async function serverAnswers(port: number): Promise<boolean> {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/fast`);
    await r.text();
    return r.status === 200;
  } catch {
    return false; // connection refused / reset while the child is still coming up
  }
}

/**
 * fetch() the path, retrying briefly on a transient connection failure. The
 * server is confirmed serving before any test runs, so a one-off `fetch failed`
 * here is a momentary socket artifact (a backgrounded accept yet to catch up),
 * not the behaviour under test - retrying within a short bound removes the flake
 * without masking a real failure (a dead server never starts answering, so the
 * window still expires and the error still surfaces).
 */
async function resilientGet(port: number, path: string): Promise<string> {
  const deadline = Date.now() + 3000;
  for (;;) {
    try {
      return await fetch(`http://127.0.0.1:${port}${path}`).then((r) => r.text());
    } catch (error) {
      if (Date.now() >= deadline) throw error;
      await sleep(50);
    }
  }
}

/** Milliseconds a GET took, end to end, over a real socket. */
async function timeGet(port: number, path: string): Promise<number> {
  const started = Date.now();
  await resilientGet(port, path);
  return Date.now() - started;
}

interface Probe {
  port: number;
  logPath: string;
  log: () => string;
}

/**
 * A real Tina4 server with two routes that occupy the same wall-clock time by
 * opposite means: one awaits, one spins.
 */
async function startProbe(port: number, env: Record<string, string> = {}): Promise<Probe> {
  const root = mkdtempSync(join(tmpdir(), "tina4-loopwatch-"));
  dirs.push(root);
  const routes = join(root, "src", "routes");
  mkdirSync(join(routes, "fast"), { recursive: true });
  mkdirSync(join(routes, "awaited"), { recursive: true });
  mkdirSync(join(routes, "busy"), { recursive: true });

  writeFileSync(join(root, "package.json"), '{"name":"loopwatch-probe","type":"module","private":true}\n');
  writeFileSync(
    join(routes, "fast", "get.ts"),
    "export default async function (_req: any, res: any) { return res('FAST', 200); }\n",
  );
  writeFileSync(
    join(routes, "awaited", "get.ts"),
    "export default async function (_req: any, res: any) {\n" +
      "  await new Promise((r) => setTimeout(r, 1200));\n" +
      "  return res('AWAITED', 200);\n" +
      "}\n",
  );
  // Date.now() in the condition, not a counted loop: an iteration count that
  // takes 1.2s on this machine takes a different time on the lab host, and a
  // duration-based assertion needs a duration-based block.
  writeFileSync(
    join(routes, "busy", "get.ts"),
    "export default async function (_req: any, res: any) {\n" +
      "  const until = Date.now() + 1200;\n" +
      "  while (Date.now() < until) { /* occupy the loop */ }\n" +
      "  return res('BUSY', 200);\n" +
      "}\n",
  );
  writeFileSync(
    join(root, "app.ts"),
    `import { startServer } from ${JSON.stringify(moduleUrl(join(REPO, "packages/core/src/index.ts")))};\n` +
      `await startServer({ port: ${port}, routesDir: ${JSON.stringify(routes)} } as never);\n`,
  );

  const logPath = join(root, "server.log");
  const logFd = openSync(logPath, "w");
  const child = spawn(process.execPath, [TSX_CLI, "app.ts"], {
    cwd: root,
    detached: true,
    stdio: ["ignore", logFd, logFd],
    env: {
      ...process.env,
      TINA4_OVERRIDE_CLIENT: "true",
      TINA4_NO_BROWSER: "true",
      TINA4_NO_AI_PORT: "true",
      TINA4_DEBUG: "false",
      TINA4_PORT: String(port),
      ...env,
    },
  });
  spawned.add(child);
  closeSync(logFd);

  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    if (await serverAnswers(port)) {
      return { port, logPath, log: () => readFileSync(logPath, "utf8") };
    }
    if (child.exitCode !== null) {
      throw new Error(`child died during boot:\n${readFileSync(logPath, "utf8").slice(-2000)}`);
    }
    await sleep(50);
  }
  throw new Error(`server never came up on ${port}:\n${readFileSync(logPath, "utf8").slice(-2000)}`);
}

const blockedLines = (log: string): string[] =>
  log.split("\n").filter((line) => line.includes("Event loop blocked"));

/** The reported stall of a "blocked" line, in ms. */
const blockedMs = (line: string): number => Number(/blocked for (\d+)ms/.exec(line)?.[1] ?? 0);

describe("event loop block watchdog", () => {
  it("warns, and names the duration, when a handler occupies the loop", async () => {
    const probe = await startProbe(7841, { TINA4_LOOP_LAG_WARN_MS: "250" });

    await resilientGet(probe.port, "/busy");
    await sleep(400); // let the watchdog tick land in the log

    const lines = blockedLines(probe.log());
    expect(lines.length).toBeGreaterThan(0);
    // The number has to be real: a warning that says "blocked" without saying
    // for how long cannot tell a 300ms hiccup from a 12s stall. Judged on the
    // LONGEST stall reported, not the first line: on a loaded host the first
    // request's one-off route compile can stall past the 250ms threshold too
    // (measured 270-334ms on Windows, on plain v3 as well), and lands first.
    const busiest = lines.reduce((a, b) => (blockedMs(b) > blockedMs(a) ? b : a));
    expect(blockedMs(busiest)).toBeGreaterThan(900);
    expect(busiest).toContain("queue");
  }, 90_000);

  it("stays silent for a handler that awaits for just as long", async () => {
    const probe = await startProbe(7842, { TINA4_LOOP_LAG_WARN_MS: "250" });

    // Warm the route once: its first request compiles the handler module,
    // a one-off that can itself stall past 250ms on a loaded host. The
    // contract is about the HANDLER awaiting, so judge the second request.
    await resilientGet(probe.port, "/awaited");
    await sleep(400);
    const before = blockedLines(probe.log()).length;

    await resilientGet(probe.port, "/awaited");
    await sleep(400);

    expect(blockedLines(probe.log()).slice(before)).toEqual([]);
  }, 90_000);

  it("blocks other requests only in the busy case, and that is what it reports", async () => {
    const probe = await startProbe(7843, { TINA4_LOOP_LAG_WARN_MS: "250" });

    await timeGet(probe.port, "/fast"); // warm the route cache

    const awaitedInFlight = resilientGet(probe.port, "/awaited");
    await sleep(150);
    const duringAwaited = await timeGet(probe.port, "/fast");
    await awaitedInFlight;

    const busyInFlight = resilientGet(probe.port, "/busy");
    await sleep(150);
    const duringBusy = await timeGet(probe.port, "/fast");
    await busyInFlight;

    // The awaited route yields; /fast overtakes it. The busy one does not.
    expect(duringAwaited).toBeLessThan(500);
    expect(duringBusy).toBeGreaterThan(500);
    expect(blockedLines(probe.log()).length).toBeGreaterThan(0);
  }, 90_000);

  it("is silenced by TINA4_LOOP_LAG_WARN_MS=0", async () => {
    const probe = await startProbe(7844, { TINA4_LOOP_LAG_WARN_MS: "0" });

    await resilientGet(probe.port, "/busy");
    await sleep(400);

    expect(blockedLines(probe.log())).toEqual([]);
  }, 90_000);

  it("a started-then-closed server lets the process exit", async () => {
    // A 100ms repeating timer is exactly the shape that silently pins a
    // process open forever. TWO guards stop that here: close() calls
    // loopWatchdog.stop(), and the timer is unref'd. Either alone satisfies
    // this test - removing BOTH hangs it, which is what makes it a gate. The
    // invariant is what matters; carrying both guards is cheap.
    const root = mkdtempSync(join(tmpdir(), "tina4-loopwatch-exit-"));
    dirs.push(root);
    const routes = join(root, "src", "routes");
    mkdirSync(join(routes, "fast"), { recursive: true });
    writeFileSync(join(root, "package.json"), '{"name":"loopwatch-exit","type":"module","private":true}\n');
    writeFileSync(
      join(routes, "fast", "get.ts"),
      "export default async function (_req: any, res: any) { return res('FAST', 200); }\n",
    );
    // No signal, no process.exit: start, close, and let the loop drain on its
    // own. A leftover timer shows up as a process that never ends.
    writeFileSync(
      join(root, "app.ts"),
      `import { startServer } from ${JSON.stringify(moduleUrl(join(REPO, "packages/core/src/index.ts")))};\n` +
        `const h = await startServer({ port: 7845, routesDir: ${JSON.stringify(routes)} } as never);\n` +
        `await fetch('http://127.0.0.1:7845/fast').then((r) => r.text());\n` +
        `h.close();\n`,
    );

    const logPath = join(root, "server.log");
    const logFd = openSync(logPath, "w");
    const child = spawn(process.execPath, [TSX_CLI, "app.ts"], {
      cwd: root,
      detached: true,
      stdio: ["ignore", logFd, logFd],
      env: {
        ...process.env,
        TINA4_OVERRIDE_CLIENT: "true",
        TINA4_NO_BROWSER: "true",
        TINA4_NO_AI_PORT: "true",
        TINA4_DEBUG: "false",
        TINA4_PORT: "7845",
        TINA4_LOOP_LAG_WARN_MS: "250",
      },
    });
    spawned.add(child);
    closeSync(logFd);

    const exited = await Promise.race([
      new Promise<boolean>((r) => child.once("exit", () => r(true))),
      sleep(20_000).then(() => false),
    ]);
    expect(exited, `process never exited:\n${readFileSync(logPath, "utf8").slice(-1500)}`).toBe(true);
  }, 90_000);
});
