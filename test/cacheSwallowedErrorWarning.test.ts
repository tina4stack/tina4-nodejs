/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * CACHE CONTRACT - a swallowed backend error is logged, not silent.
 *
 * cache_contract.json invariant `a-swallowed-backend-error-is-logged`
 * (ADR-0024 amendment 2026-12-17, per-operation warning, throttled):
 *
 *   A Redis/Valkey cache operation that swallows a backend error to stay
 *   fail-open (get -> miss, set -> no-op, delete -> false, clear -> partial,
 *   stats -> size 0) logs a WARNING naming the operation - get, set, delete,
 *   clear or stats, never the wire command - so a degrading cache is visible.
 *   At most one warning per operation per 60 seconds; the next one carries how
 *   many were held back. Fail-open is unchanged: the operation never throws, and
 *   a genuine miss logs nothing. Building a backend that cannot be reached logs
 *   the factory's fallback line only, never a "serving fail-open" line.
 *
 * Every error here is real and comes from a real server or a real closed port:
 *
 * - WRONGTYPE: a list planted at the cache's own key; the string GET draws it.
 * - NOPERM: the backend signs in as its own ACL user; the test then takes every
 *   command but SELECT away from that user (`ACL SETUSER <user> -@all +select`).
 *   Redis applies it to the open connection, so every operation gets a real
 *   NOPERM reply. This is how set, delete, clear and stats are made to fail on
 *   a live server: none of them has a data-dependent error.
 * - A dropped connection: `ACL DELUSER` makes the server close the user's
 *   connection, and the reconnect's AUTH is refused.
 * - An unreachable port: a port bound, read and released, so connect() fails at
 *   the OS level.
 *
 * Node has one transport, the zero-dependency RespClient, so each case runs on
 * it. The warning is read back from the real log FILE Tina4's Log writes, so
 * nothing in this file replaces console output.
 *
 * Run with: npx tsx test/cacheSwallowedErrorWarning.test.ts
 */
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { createBackend, _resetBackend, _RedisBackend, RespClient } from "../packages/core/src/cache.ts";
import { Log } from "../packages/core/src/logger.ts";
import { REDIS_URL } from "./_cacheProviders.ts";
import { requireServices } from "./_serviceGate.ts";
import { exitOnceDrained } from "../packages/core/src/server.ts";

const PREFIX = "tina4:cache:";
const OPS = ["get", "set", "delete", "clear", "stats"];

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

// ── The real log file ───────────────────────────────────────────────────

const LOG_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "tina4-swallow-"));
const LOG_FILE = path.join(LOG_DIR, "swallow.log");
let logMark = 0;

/** Everything Log wrote to the file since the previous call. */
function logged(): string {
  const text = fs.existsSync(LOG_FILE) ? fs.readFileSync(LOG_FILE, "utf-8") : "";
  const fresh = text.slice(logMark);
  logMark = text.length;
  return fresh;
}

function lines(out: string, op: string): string[] {
  return out.split("\n").filter((line) => line.includes(`Cache ${op} failed`));
}

function oneLinePerOp(out: string): string {
  for (const op of OPS) {
    const n = lines(out, op).length;
    if (n !== 1) return `expected exactly one '${op}' warning, got ${n}: ${out}`;
  }
  for (const wire of ["setex", "del ", "scan", "ping"]) {
    if (out.toLowerCase().includes(`cache ${wire}`)) return `a wire command named the op: ${out}`;
  }
  return "";
}

// ── Real services ───────────────────────────────────────────────────────

function redisParts(): { host: string; port: number; db: number; username: string | null; password: string | null } {
  const u = new URL(REDIS_URL);
  const db = Number(u.pathname.replace(/^\//, "")) || 0;
  return {
    host: u.hostname || "127.0.0.1",
    port: Number(u.port) || 6379,
    db,
    username: u.username ? decodeURIComponent(u.username) : null,
    password: u.password ? decodeURIComponent(u.password) : null,
  };
}

function reachable(): Promise<boolean> {
  const { host, port } = redisParts();
  return new Promise((resolve) => {
    const sock = net.createConnection({ host, port });
    const done = (ok: boolean) => { sock.destroy(); resolve(ok); };
    sock.once("connect", () => done(true));
    sock.once("error", () => done(false));
    sock.setTimeout(2000, () => done(false));
  });
}

/**
 * Run one command as the test's own administrator, on the URL's database and
 * with its password. An error reply throws.
 */
async function admin(...args: string[]): Promise<unknown> {
  const client = new RespClient({ ...redisParts(), timeoutMs: 5000 });
  try {
    const reply = await client.command(...args);
    if (reply instanceof Error) throw reply;
    return reply;
  } finally {
    client.close();
  }
}

function closedPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as net.AddressInfo).port;
      server.close(() => resolve(port));
    });
  });
}

async function liveBackend(url = REDIS_URL): Promise<InstanceType<typeof _RedisBackend>> {
  const backend = new _RedisBackend(url);
  if (!(await backend.isAvailable())) throw new Error(`the cache could not reach ${url}`);
  return backend;
}

/** A throwaway ACL user with every right; returns [user, url]. */
async function aclUserUrl(): Promise<[string, string]> {
  const { host, port, db } = redisParts();
  const user = `tina4_swallow_${crypto.randomBytes(4).toString("hex")}`;
  const password = crypto.randomBytes(12).toString("hex");
  await admin("ACL", "SETUSER", user, "on", `>${password}`, "~*", "&*", "+@all");
  return [user, `redis://${user}:${password}@${host}:${port}/${db}`];
}

async function dropUser(user: string): Promise<void> {
  try { await admin("ACL", "DELUSER", user); } catch { /* already gone */ }
}

/** Each operation returns its fail-open value; "" when they all did. */
async function runEveryOp(backend: InstanceType<typeof _RedisBackend>): Promise<string> {
  const got = await backend.get("swallowed");
  if (got !== undefined) return `get returned ${JSON.stringify(got)}`;
  await backend.set("swallowed", { v: 1 }, 60);
  if ((await backend.delete("swallowed")) !== false) return "delete did not return false";
  await backend.clear();
  const size = (await backend.stats()).size;
  if (size !== 0) return `stats size ${size}`;
  return "";
}

// ── Cases ───────────────────────────────────────────────────────────────

async function aSwallowedBackendErrorIsLogged(): Promise<void> {
  const fullKey = PREFIX + "p07_err";
  const backend = await liveBackend();
  try {
    await admin("DEL", fullKey);
    await admin("RPUSH", fullKey, "a", "b");
    logged();
    const value = await backend.get("p07_err");
    const out = logged();
    assert(
      "a swallowed backend error is logged",
      value === undefined && lines(out, "get").length === 1 && out.includes("fail-open") && out.includes("WRONGTYPE"),
      value !== undefined ? "a backend error on get must stay a miss (fail-open)" : `captured: ${out}`,
    );
  } finally {
    await admin("DEL", fullKey);
  }
}

async function aGenuineMissLogsNothing(): Promise<void> {
  const backend = await liveBackend();
  try {
    await admin("DEL", PREFIX + "p07_absent");
    logged();
    const value = await backend.get("p07_absent");
    await backend.set("p07_absent", 1, 60);
    await backend.delete("p07_absent");
    await backend.stats();
    const out = logged();
    assert(
      "a genuine miss logs nothing",
      value === undefined && !out.includes("fail-open"),
      `a healthy cache must log nothing; captured: ${out}`,
    );
  } finally {
  }
}

async function aSwallowedOpNeverRaises(): Promise<void> {
  const fullKey = PREFIX + "p07_noraise";
  const backend = await liveBackend();
  let threw = false;
  let value: unknown = "x";
  try {
    await admin("DEL", fullKey);
    await admin("RPUSH", fullKey, "a", "b");
    try {
      value = await backend.get("p07_noraise");
    } catch {
      threw = true;
    }
    assert(
      "a swallowed op never raises",
      !threw && value === undefined,
      threw ? "get threw instead of staying fail-open" : `unexpected value ${JSON.stringify(value)}`,
    );
  } finally {
    await admin("DEL", fullKey);
  }
}

async function everyOperationLogsItsOwnSwallowedError(): Promise<void> {
  const [user, url] = await aclUserUrl();
  let backend: InstanceType<typeof _RedisBackend> | null = null;
  try {
    backend = await liveBackend(url);
    await backend.set("swallowed", 1, 60); // live and permitted first
    await admin("ACL", "SETUSER", user, "-@all", "+select");
    logged();
    const returned = await runEveryOp(backend);
    const out = logged();
    const problem = returned || oneLinePerOp(out) || (out.includes("NOPERM") ? "" : `the server's error is missing: ${out}`);
    assert("every operation logs its own swallowed error", problem === "", problem);
  } finally {
    await dropUser(user);
  }
}

async function aDroppedConnectionIsLogged(): Promise<void> {
  const [user, url] = await aclUserUrl();
  let backend: InstanceType<typeof _RedisBackend> | null = null;
  try {
    backend = await liveBackend(url);
    const before = await backend.get("dropped"); // a clean miss while live
    await dropUser(user);
    logged();
    const value = await backend.get("dropped");
    const out = logged();
    assert(
      "a dropped connection is logged",
      before === undefined && value === undefined && lines(out, "get").length === 1,
      `a lost connection must log one warning; captured: ${out}`,
    );
  } finally {
    await dropUser(user);
  }
}

async function buildingAnUnreachableBackendLogsNoFailOpenLine(): Promise<void> {
  const url = `redis://127.0.0.1:${await closedPort()}`;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tina4-swallow-file-"));
  logged();
  const backend = new _RedisBackend(url);
  const available = await backend.isAvailable();
  const fallback = await createBackend({ backend: "redis", cacheUrl: url, cacheDir: dir });
  const out = logged();
  assert(
    "building an unreachable backend logs no fail-open line",
    !available && fallback.name() === "file" && !out.includes("fail-open"),
    `available=${available} fallback=${fallback.name()} captured: ${out}`,
  );
}

async function anUnreachableBackendLogsEachOperation(): Promise<void> {
  const backend = new _RedisBackend(`redis://127.0.0.1:${await closedPort()}`);
  await backend.isAvailable();
  logged();
  const returned = await runEveryOp(backend);
  const problem = returned || oneLinePerOp(logged());
  assert("an unreachable backend logs each operation", problem === "", problem);
}

async function theWarningIsThrottledPerOperation(): Promise<void> {
  const backend = new _RedisBackend(`redis://127.0.0.1:${await closedPort()}`);
  await backend.isAvailable();
  logged();
  for (let i = 0; i < 5; i++) await backend.get("outage");
  await backend.set("outage", 1, 60);
  let out = logged();
  let problem = "";
  if (lines(out, "get").length !== 1) problem = `five failed gets inside the window log once: ${out}`;
  else if (lines(out, "set").length !== 1) problem = `the window is per operation: ${out}`;
  else if (out.includes("not logged")) problem = `nothing was held back yet: ${out}`;

  if (!problem) {
    // The window is 60 seconds; shorten it on this instance and wait it out.
    backend.warnInterval = 0.2;
    await new Promise((r) => setTimeout(r, 300));
    await backend.get("outage");
    out = logged();
    const held = lines(out, "get");
    if (held.length !== 1) problem = `the window reopens with one line: ${out}`;
    else if (!held[0].includes("4 more not logged since the last warning")) problem = `the count of held lines: ${out}`;
  }
  if (!problem) {
    // A new window starts at that line, and the count starts again from zero.
    backend.warnInterval = 60;
    await backend.get("outage");
    await backend.get("outage");
    if (lines(logged(), "get").length !== 0) problem = "a new window holds the next failures back";
  }
  assert("the warning is throttled per operation", problem === "", problem);
}

async function aRejectedSelectFallsBackToFile(): Promise<void> {
  const { host, port, username, password } = redisParts();
  const creds = password ? `${username ? encodeURIComponent(username) : ""}:${encodeURIComponent(password)}@` : "";
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tina4-swallow-file-"));
  logged();
  const backend = await createBackend({ backend: "redis", cacheUrl: `redis://${creds}${host}:${port}/99999`, cacheDir: dir });
  const out = logged();
  assert(
    "a rejected select falls back to file",
    backend.name() === "file" && !out.includes("fail-open"),
    `a rejected SELECT must not leave the cache on database 0 (got ${backend.name()}); captured: ${out}`,
  );
}

async function main(): Promise<void> {
  console.log("\nCACHE CONTRACT: a-swallowed-backend-error-is-logged (ADR-0024 amendment)");
  Log.configure({ logFile: LOG_FILE, output: "file", level: "debug", fileLevel: "debug", format: "json" });

  const live: Array<[string, () => Promise<void>]> = [
    ["a swallowed backend error is logged", aSwallowedBackendErrorIsLogged],
    ["a genuine miss logs nothing", aGenuineMissLogsNothing],
    ["a swallowed op never raises", aSwallowedOpNeverRaises],
    ["every operation logs its own swallowed error", everyOperationLogsItsOwnSwallowedError],
    ["a dropped connection is logged", aDroppedConnectionIsLogged],
    ["a rejected select falls back to file", aRejectedSelectFallsBackToFile],
  ];
  const offline: Array<[string, () => Promise<void>]> = [
    ["building an unreachable backend logs no fail-open line", buildingAnUnreachableBackendLogsNoFailOpenLine],
    ["an unreachable backend logs each operation", anUnreachableBackendLogsEachOperation],
    ["the warning is throttled per operation", theWarningIsThrottledPerOperation],
  ];

  const up = await reachable();
  for (const [name, run] of live) {
    if (!up) {
      if (requireServices()) {
        assert(name, false, "[needs:redis] redis not reachable and services required");
      } else {
        skipped++;
        console.log(`  \x1b[33mSKIP\x1b[0m ${name} ([needs:redis] no reachable redis; set TINA4_TEST_REDIS_URL)`);
      }
      continue;
    }
    try { await run(); } catch (err) { assert(name, false, `threw: ${(err as Error).message}`); }
  }
  for (const [name, run] of offline) {
    try { await run(); } catch (err) { assert(name, false, `threw: ${(err as Error).message}`); }
  }
  _resetBackend();
  Log.reset();
  fs.rmSync(LOG_DIR, { recursive: true, force: true });

  console.log(`\n${"=".repeat(50)}`);
  console.log(`  Cases executed: ${cases}`);
  console.log(`  Results: \x1b[32m${pass} passed\x1b[0m, \x1b[31m${fail} failed\x1b[0m, \x1b[33m${skipped} skipped\x1b[0m`);
  console.log(`${"=".repeat(50)}\n`);
  await new Promise<void>((resolve) => process.stdout.write("", () => resolve()));
  exitOnceDrained(fail > 0 ? 1 : 0);
}

main();
