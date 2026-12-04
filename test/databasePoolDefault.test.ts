/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * The default pool (ADR-0074): TINA4_DB_POOL, else 10, opened as needed.
 *
 * Node used to default to ONE connection, so every concurrent request queued
 * behind it; ADR-0074 sets the default to 10 in every framework. The pool must
 * still cost nothing idle - one connection is opened up front and the rest only
 * when every open one is busy - and SQLite stays ONE connection: node:sqlite is
 * synchronous, so a second connection that meets the first one's write lock
 * fails ("database is locked") or blocks the event loop the lock holder needs.
 *
 * NO MOCKS: real PostgreSQL / MySQL (TINA4_TEST_PG_URL / TINA4_TEST_MYSQL_URL),
 * real SQLite files, and real concurrent statements that hold a connection
 * (pg_sleep / SLEEP) so a second connection is genuinely needed.
 *
 * Run with: npx tsx test/databasePoolDefault.test.ts
 */
import { AsyncResource } from "node:async_hooks";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database, initDatabase, resolveDbPool } from "../packages/orm/src/database.ts";
import { exitOnceDrained } from "../packages/core/src/server.ts";

let passed = 0;
let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (ok) { passed++; console.log(`  PASS ${name}`); }
  else { failed++; console.log(`  FAIL ${name} ${detail}`); }
}
function withPoolEnv<T>(value: string | undefined, fn: () => Promise<T>): Promise<T> {
  const before = process.env.TINA4_DB_POOL;
  if (value === undefined) delete process.env.TINA4_DB_POOL; else process.env.TINA4_DB_POOL = value;
  return fn().finally(() => { if (before === undefined) delete process.env.TINA4_DB_POOL; else process.env.TINA4_DB_POOL = before; });
}

async function networkEngine(label: string, url: string, sleep: (s: number) => string): Promise<void> {
  console.log(`\n${label}`);
  // Default: 10, one connection open at rest.
  const db = await withPoolEnv(undefined, () => Database.create(url));
  try {
    check(`${label}: the default pool is 10`, db.poolSize() === 10, `poolSize=${db.poolSize()}`);
    check(`${label}: an idle default pool holds one connection`, db.activeCount() === 1, `activeCount=${db.activeCount()}`);
    // Three statements that each hold a connection, at once: three connections.
    const started = Date.now();
    await Promise.all([db.fetchOne(sleep(0.3)), db.fetchOne(sleep(0.3)), db.fetchOne(sleep(0.3))]);
    const took = Date.now() - started;
    check(`${label}: concurrent statements each get their own connection (no queueing)`, took < 550, `took ${took}ms`);
    check(`${label}: connections open only as concurrency needs them`, db.activeCount() === 3, `activeCount=${db.activeCount()}`);
    for (let i = 0; i < 20; i++) await db.fetchOne("SELECT 1 AS n");
    check(`${label}: sequential statements reuse an open connection`, db.activeCount() === 3, `activeCount=${db.activeCount()}`);
  } finally { db.close(); }

  // TINA4_DB_POOL=0: the single connection, concurrent statements queue on it.
  const single = await withPoolEnv("0", () => Database.create(url));
  try {
    check(`${label}: TINA4_DB_POOL=0 keeps the single connection`, single.poolSize() === 0 && single.activeCount() === 1);
    const started = Date.now();
    await Promise.all([single.fetchOne(sleep(0.2)), single.fetchOne(sleep(0.2))]);
    check(`${label}: on the single connection concurrent statements take turns`, Date.now() - started >= 380, `took ${Date.now() - started}ms`);
  } finally { single.close(); }

  // A connect hook (ADR-0110) reaches the connections the pool opens LATER, as
  // concurrency needs them - not only the one open when the hook was added.
  if (label === "postgresql") {
    const hooked = await withPoolEnv(undefined, () => Database.create(url));
    try {
      await hooked.addConnectHook(async (adapter: any) => {
        await (adapter.executeAsync ? adapter.executeAsync("SET application_name = 'tina4-hooked'") : adapter.execute("SET application_name = 'tina4-hooked'"));
      });
      const names = await Promise.all([1, 2, 3].map(() =>
        hooked.fetchOne<{ name: string }>("SELECT current_setting('application_name') AS name, pg_sleep(0.2) AS s")));
      check(`${label}: a connect hook runs on connections the pool opens later`,
        hooked.activeCount() === 3 && names.every((row) => row?.name === "tina4-hooked"),
        `activeCount=${hooked.activeCount()} names=${JSON.stringify(names.map((row) => row?.name))}`);
    } finally { hooked.close(); }
  }

  // initDatabase() (what the server boots with) follows the same default.
  const booted = await withPoolEnv(undefined, () => initDatabase({ url }));
  try {
    check(`${label}: initDatabase() defaults to a pool of 10`, booted.poolSize() === 10, `poolSize=${booted.poolSize()}`);
  } finally { booted.close(); }
}

console.log("resolveDbPool");
check("unset TINA4_DB_POOL resolves to 10", await withPoolEnv(undefined, async () => resolveDbPool()) === 10);

const root = mkdtempSync(join(tmpdir(), "tina4-pool-default-"));
try {
  console.log("\nsqlite");
  const file = `sqlite:///${join(root, "pool.db").replace(/\\/g, "/")}`;
  const fileDb = await withPoolEnv("4", () => Database.create(file));
  try {
    check("sqlite (file): one connection even with TINA4_DB_POOL=4", fileDb.poolSize() === 0, `poolSize=${fileDb.poolSize()}`);
    await fileDb.execute("CREATE TABLE t (id INTEGER PRIMARY KEY, n TEXT)");
    // A transaction holds the connection while another write arrives: the write
    // waits its turn instead of failing "database is locked".
    const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    // Two independent async contexts, like two requests (each its own resource).
    const [first, second] = [new AsyncResource("writer-a"), new AsyncResource("writer-b")];
    const writer = first.runInAsyncScope(async () => { await fileDb.startTransaction(); await fileDb.execute("INSERT INTO t (n) VALUES ('a')"); await pause(150); await fileDb.commit(); });
    let failure = "";
    await second.runInAsyncScope(async () => {
      await pause(20);
      try { await fileDb.execute("INSERT INTO t (n) VALUES ('b')"); } catch (e: any) { failure = String(e?.message ?? e); }
    });
    await writer;
    first.emitDestroy(); second.emitDestroy();
    const rows = (await fileDb.fetchAll<{ n: string }>("SELECT n FROM t ORDER BY id")).map((r) => r.n).join();
    check("sqlite (file): a write that meets an open transaction waits and lands", !failure && rows === "a,b", failure || rows);
  } finally { fileDb.close(); }
  const memory = await withPoolEnv(undefined, () => Database.create("sqlite::memory:"));
  try {
    check("sqlite (memory): one connection by default", memory.poolSize() === 0, `poolSize=${memory.poolSize()}`);
    await memory.execute("CREATE TABLE m (id INTEGER PRIMARY KEY)");
    const counts = await Promise.all([1, 2, 3].map(() => memory.fetchOne<{ n: number }>("SELECT COUNT(*) AS n FROM m")));
    check("sqlite (memory): every concurrent statement sees the same database", counts.every((row) => row !== null));
  } finally { memory.close(); }

  const pg = process.env.TINA4_TEST_PG_URL;
  if (pg) await networkEngine("postgresql", pg, (s) => `SELECT pg_sleep(${s}) AS s`);
  else console.log("SKIP [needs:postgres] TINA4_TEST_PG_URL is not configured");
  const my = process.env.TINA4_TEST_MYSQL_URL;
  if (my) await networkEngine("mysql", my, (s) => `SELECT SLEEP(${s}) AS s`);
  else console.log("SKIP [needs:mysql] TINA4_TEST_MYSQL_URL is not configured");
} finally {
  try { rmSync(root, { recursive: true, force: true }); } catch { /* windows file lock */ }
}

console.log(`\n${passed} passed, ${failed} failed`);
exitOnceDrained(failed ? 1 : 0);
