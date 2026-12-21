/*
 * Copyright (c) 2026 Code Infinity
 * SPDX-License-Identifier: MPL-2.0
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */

/**
 * A save never brings back a session another process ended.
 *
 * A save read the record and then wrote it. A logout that landed between the two
 * was undone, so a copied cookie outlived the logout for whoever kept requests in
 * flight. NO MOCKS: real processes over every real store
 * (fixtures/session_logout_contract.json, the same file in all four frameworks).
 *
 * Run with: npx tsx test/sessionLogoutContract.test.ts
 */
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, readdirSync, utimesSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { FileSessionHandler, RedisSessionHandler, type SessionHandler } from "../packages/core/src/session.ts";
import { DatabaseSessionHandler } from "../packages/core/src/sessionHandlers/databaseHandler.ts";
import { MemcachedSessionHandler } from "../packages/core/src/sessionHandlers/memcachedHandler.ts";
import { MongoSessionHandler } from "../packages/core/src/sessionHandlers/mongoHandler.ts";
import { ValkeySessionHandler } from "../packages/core/src/sessionHandlers/valkeyHandler.ts";
import { exitOnceDrained } from "../packages/core/src/server.ts";
import { MEMCACHED, MONGO, REDIS, VALKEY, type HostPort } from "./_services.ts";
import { removeTempDir } from "./_tempDir.ts";

const here = fileURLToPath(new URL(".", import.meta.url));
const contract = JSON.parse(readFileSync(join(here, "fixtures/session_logout_contract.json"), "utf-8"));
const worker = join(here, "fixtures/session_logout_worker.ts");
const services: Record<string, HostPort> = { redis: REDIS, valkey: VALKEY, memcached: MEMCACHED, mongodb: MONGO };
const root = mkdtempSync(join(tmpdir(), "tina4-sess-logout-"));

let passed = 0;
let failed = 0;
let skipped = 0;
function assert(name: string, condition: boolean, detail = ""): void {
  if (condition) { passed++; console.log(`  \x1b[32mPASS\x1b[0m ${name}`); } else { failed++; console.log(`  \x1b[31mFAIL\x1b[0m ${name} ${detail}`); }
}
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

function reachable({ host, port }: HostPort): Promise<boolean> {
  return new Promise((done) => {
    const socket = net.connect({ host, port, timeout: 2000 });
    const answer = (up: boolean) => { socket.destroy(); done(up); };
    socket.once("connect", () => answer(true)).once("error", () => answer(false)).once("timeout", () => answer(false));
  });
}

/** What an application would put in .env for this store. */
function settingsFor(store: string): Record<string, string> {
  const settings: Record<string, string> = {
    TINA4_SESSION_BACKEND: store,
    TINA4_SESSION_TTL: "3600",
    TINA4_SESSION_PATH: join(root, "sessions"),
    TINA4_DATABASE_URL: `sqlite:///${join(root, "sessions.db").replaceAll("\\", "/")}`,
  };
  const service = services[store];
  if (service) {
    const name = store === "mongodb" ? "MONGO" : store.toUpperCase();
    settings[`TINA4_SESSION_${name}_HOST`] = service.host;
    settings[`TINA4_SESSION_${name}_PORT`] = String(service.port);
    settings.TINA4_SESSION_MONGO_URI = `mongodb://${service.host}:${service.port}`;
    settings.TINA4_SESSION_MONGO_DB = "tina4_session_logout";
  }
  return settings;
}

interface Running { child: ChildProcess; ready: Promise<void>; result: Promise<unknown> }
function run(settings: Record<string, string>, ...args: string[]): Running {
  const child = spawn(process.execPath, ["--import", "tsx", worker, ...args], { cwd: join(here, ".."), env: { ...process.env, ...settings } });
  let out = "";
  let err = "";
  let isReady: () => void;
  const ready = new Promise<void>((done) => { isReady = done; });
  child.stdout!.on("data", (chunk) => { out += chunk; if (out.includes("READY")) isReady(); });
  child.stderr!.on("data", (chunk) => { err += chunk; });
  const result = new Promise<unknown>((done, reject) => {
    child.once("close", (code) => {
      isReady();
      if (code === 0) done(JSON.parse(out.trim().split("\n").pop()!)); else reject(new Error(`worker ${args[0]} exited ${code}: ${err}${out}`));
    });
  });
  return { child, ready, result };
}

async function logoutHolds(store: string, settings: Record<string, string>): Promise<void> {
  const ids = await run(settings, "seed", String(contract.sessions)).result as string[];
  const list = ids.join(",");
  assert(`${store}: precondition, every session is signed in`, same(await run(settings, "read", list).result, ids));

  const modes = [...Array(contract.savers).fill("save"), "logout"];
  const workers = modes.map((mode) => run(settings, mode, list, String(contract.slot_seconds)));
  await Promise.all(workers.map((one) => one.ready));
  const start = `${Date.now() / 1000 + 0.1}\n`;
  for (const { child } of workers) child.stdin!.write(start);
  const saves = (await Promise.all(workers.map((one) => one.result))).slice(0, -1) as number[];

  assert(`${store}: every saver saved, so the race really ran`, saves.every((count) => count > 0), JSON.stringify(saves));
  const back = await run(settings, "read", list).result as string[];
  assert(`${store}: a logout holds while other processes keep saving the session`, back.length === 0, `${back.length} of ${ids.length} came back`);
}

function updateIsConditional(store: string, handler: SessionHandler): void {
  const id = randomBytes(16).toString("hex");
  const stored = () => handler.read(id) ?? {};
  const alice = { user: "alice" };
  assert(`${store}: update refuses a session that is not stored`, handler.update?.(id, alice, 60) === false && same(stored(), {}));
  handler.write(id, alice, 60);
  assert(`${store}: update writes a stored session`, handler.update?.(id, { ...alice, n: 1 }, 60) === true && same(stored(), { ...alice, n: 1 }));
  handler.destroy(id);
  assert(`${store}: update writes a stored session and refuses an ended one`, handler.update?.(id, alice, 60) === false && same(stored(), {}));
  handler.write(id, { user: "bob" }, 60);
  assert(`${store}: a plain write still creates a session`, same(stored(), { user: "bob" }));
  handler.destroy(id);
  handler.close?.();
}

const handlers: Record<string, () => SessionHandler> = {
  file: () => new FileSessionHandler(join(root, "handler")),
  redis: () => new RedisSessionHandler({ redisHost: REDIS.host, redisPort: REDIS.port }),
  valkey: () => new ValkeySessionHandler(VALKEY),
  memcached: () => new MemcachedSessionHandler(MEMCACHED),
  mongodb: () => new MongoSessionHandler({ ...MONGO, database: "tina4_session_logout" }),
  database: () => new DatabaseSessionHandler({ dbPath: join(root, "handler.db") }),
};

for (const store of contract.stores as string[]) {
  const service = services[store];
  if (service && !(await reachable(service))) {
    const message = `${store} is not reachable at ${service.host}:${service.port}`;
    if (process.env.TINA4_REQUIRE_SERVICES) assert(`TINA4_REQUIRE_SERVICES is set but ${message}`, false);
    else { skipped++; console.log(`  \x1b[33mSKIP\x1b[0m ${message}`); }
    continue;
  }
  updateIsConditional(store, handlers[store]());
  await logoutHolds(store, settingsFor(store));
}

{
  const dir = join(root, "gc");
  const handler = new FileSessionHandler(dir);
  const markers: string[] = [];
  for (const id of [randomBytes(16).toString("hex"), randomBytes(16).toString("hex")]) {
    const before = existsSync(dir) ? readdirSync(dir) : [];
    handler.write(id, { user: "alice" }, 60);
    handler.destroy(id);
    markers.push(...readdirSync(dir).filter((name) => !before.includes(name)));
  }
  assert("each ended session leaves one marker and no record", markers.length === 2 && markers.every((name) => name.endsWith(".ended")), markers.join());
  const longAgo = Date.now() / 1000 - 7200;
  if (markers[0]) utimesSync(join(dir, markers[0]), longAgo, longAgo);
  handler.gc();
  assert("gc removes the marker of a session that ended long ago", same(readdirSync(dir), [markers[1]]));
}

removeTempDir(root);
console.log(`\n  Results: ${passed} passed, ${failed} failed${skipped ? `, ${skipped} skipped` : ""}\n`);
exitOnceDrained(failed > 0 ? 1 : 0);
