/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * CACHE CONTRACT - a swallowed backend error is logged, not silent (idea 07).
 *
 * cache_contract.json invariant `a-swallowed-backend-error-is-logged`:
 *
 *   A Redis/Valkey cache operation that swallows a LIVE backend error to stay
 *   fail-open (get -> miss, set -> no-op, delete -> false, clear -> partial)
 *   FIRST logs a warning naming the operation, so a silently-degrading cache is
 *   visible in the logs. Fail-open itself is UNCHANGED (the op never raises),
 *   and a genuine miss (no error) logs nothing.
 *
 *   Owner-approved (idea 07): fail-open is already the behaviour; what was added
 *   is a warning for each swallowed error, so a silently-degrading cache no
 *   longer passes without a word.
 *
 * REAL BACKEND, REAL ERROR. No mocks. A raw RESP write over node:net plants a
 * LIST at the cache's own (prefixed) key; the cache's string GET then draws a
 * genuine WRONGTYPE reply from the live server - a real backend error the cache
 * swallows to a miss. Redis itself raises it; nothing stands in for Redis.
 * Captures the REAL console.warn the REAL code path emits - observation of
 * output, not a stand-in for a dependency.
 */
import * as net from "node:net";
import { createBackend, _resetBackend } from "../packages/core/src/cache.ts";
import { REDIS_URL } from "./_cacheProviders.ts";
import { requireServices } from "./_serviceGate.ts";
import { exitOnceDrained } from "../packages/core/src/server.ts";

const PREFIX = "tina4:cache:";

let cases = 0;
let pass = 0;
let fail = 0;
let skipped = 0;

function assert(name: string, condition: boolean, detail = ""): void {
  cases++;
  if (condition) {
    pass++;
    console.log(`  \x1b[32m✓\x1b[0m ${name}`);
  } else {
    fail++;
    console.log(`  \x1b[31m✗\x1b[0m ${name}${detail ? ` - ${detail}` : ""}`);
  }
}

function hostPort(): [string, number] {
  try {
    const u = new URL(REDIS_URL);
    return [u.hostname || "127.0.0.1", Number(u.port) || 6379];
  } catch {
    return ["127.0.0.1", 6379];
  }
}

function reachable(): Promise<boolean> {
  const [host, port] = hostPort();
  return new Promise((resolve) => {
    const sock = net.createConnection({ host, port });
    const done = (ok: boolean) => { sock.destroy(); resolve(ok); };
    sock.once("connect", () => done(true));
    sock.once("error", () => done(false));
    sock.setTimeout(2000, () => done(false));
  });
}

/**
 * Run one raw RESP command against the live server, only to PLANT test state (a
 * list) and clean it up. A second real client on the wire - nothing stands in
 * for Redis.
 */
function rawCommand(...args: string[]): Promise<void> {
  const [host, port] = hostPort();
  return new Promise((resolve) => {
    const sock = net.createConnection({ host, port });
    let wire = `*${args.length}\r\n`;
    for (const a of args) wire += `$${Buffer.byteLength(a)}\r\n${a}\r\n`;
    sock.once("connect", () => sock.write(wire));
    sock.once("data", () => { sock.destroy(); resolve(); });
    sock.once("error", () => { sock.destroy(); resolve(); });
    sock.setTimeout(2000, () => { sock.destroy(); resolve(); });
  });
}

async function plantList(fullKey: string): Promise<void> {
  await rawCommand("DEL", fullKey);
  await rawCommand("RPUSH", fullKey, "a", "b");
}

async function captureWarn(fn: () => Promise<void>): Promise<string> {
  const captured: string[] = [];
  const original = console.warn;
  console.warn = (...args: unknown[]) => { captured.push(args.map(String).join(" ")); };
  try {
    await fn();
  } finally {
    console.warn = original;
  }
  return captured.join("\n").toLowerCase();
}

async function aSwallowedBackendErrorIsLogged(): Promise<void> {
  const key = "p07_err";
  const fullKey = PREFIX + key;
  await plantList(fullKey);

  const backend = await createBackend({ backend: "redis", cacheUrl: REDIS_URL });
  let value: unknown;
  const logged = await captureWarn(async () => { value = await backend.get(key); });

  assert(
    "a swallowed backend error is logged",
    value === undefined &&
      logged.includes("cache") && logged.includes("get") && logged.includes("fail-open"),
    value !== undefined
      ? "a backend error on get must stay a miss (fail-open)"
      : `the swallow was silent or unnamed: ${logged}`,
  );

  await rawCommand("DEL", fullKey);
}

async function aGenuineMissLogsNothing(): Promise<void> {
  const key = "p07_absent";
  await rawCommand("DEL", PREFIX + key);

  const backend = await createBackend({ backend: "redis", cacheUrl: REDIS_URL });
  let value: unknown = "x";
  const logged = await captureWarn(async () => { value = await backend.get(key); });

  assert(
    "a genuine miss logs nothing",
    value === undefined && !logged.includes("fail-open"),
    `a clean cache miss must log nothing; captured: ${logged}`,
  );
}

async function aSwallowedOpNeverRaises(): Promise<void> {
  const key = "p07_noraise";
  const fullKey = PREFIX + key;
  await plantList(fullKey);

  const backend = await createBackend({ backend: "redis", cacheUrl: REDIS_URL });
  let threw = false;
  let value: unknown = "x";
  try {
    value = await backend.get(key);
  } catch {
    threw = true;
  }
  assert(
    "a swallowed op never raises",
    !threw && value === undefined,
    threw ? "get raised instead of staying fail-open" : `unexpected value ${JSON.stringify(value)}`,
  );

  await rawCommand("DEL", fullKey);
}

async function main(): Promise<void> {
  console.log("\nCACHE CONTRACT: a-swallowed-backend-error-is-logged (idea 07, ADR-0024)");

  const gate = requireServices();
  if (!(await reachable())) {
    if (gate) {
      assert("a swallowed backend error is logged", false, "[needs:redis] redis not reachable and services required");
    } else {
      skipped++;
      console.log("  - skipped (no reachable redis; set TINA4_TEST_REDIS_URL)");
    }
  } else {
    const suite: Array<[string, () => Promise<void>]> = [
      ["a swallowed backend error is logged", aSwallowedBackendErrorIsLogged],
      ["a genuine miss logs nothing", aGenuineMissLogsNothing],
      ["a swallowed op never raises", aSwallowedOpNeverRaises],
    ];
    for (const [name, run] of suite) {
      try {
        await run();
      } catch (err) {
        assert(name, false, `threw: ${(err as Error).message}`);
      }
    }
  }
  _resetBackend();

  console.log(`\n${"=".repeat(50)}`);
  console.log(`  Cases executed: ${cases}`);
  console.log(`  Results: \x1b[32m${pass} passed\x1b[0m, \x1b[31m${fail} failed\x1b[0m, \x1b[33m${skipped} skipped\x1b[0m`);
  console.log(`${"=".repeat(50)}\n`);
  await new Promise<void>((resolve) => process.stdout.write("", () => resolve()));
  exitOnceDrained(fail > 0 ? 1 : 0);
}

main().catch(async (err) => {
  console.error("Test harness error:", err);
  await new Promise<void>((resolve) => process.stdout.write("", () => resolve()));
  exitOnceDrained(1);
});
