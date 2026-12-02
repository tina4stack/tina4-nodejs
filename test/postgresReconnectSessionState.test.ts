/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * ADR-0110 (tina4-python#337): a reconnect no longer drops session state, or
 * half a transaction, silently.
 *
 * Since #244 the PostgreSQL adapter replaces a connection the server dropped
 * and re-runs the failed statement once. The new connection had none of the
 * old one's session state (SET, set_config) and nothing could restore it, so an
 * app whose row-level security reads a session setting saw every tenant's rows.
 * And the retry was decided by the adapter's own _inTransaction flag only:
 * after a raw-SQL BEGIN it re-ran the failed statement alone, in autocommit, on
 * the new connection.
 *
 * Now: Database.addConnectHook() hooks run on every connection and are replayed
 * after a reconnect, before any statement; TINA4_DB_RECONNECT_RETRY=false
 * surfaces the drop; and the retry reads the SERVER's transaction status, so a
 * raw BEGIN is never retried alone.
 *
 * NO MOCKS - a REAL PostgreSQL; the drop is a real pg_terminate_backend from a
 * second connection.
 *
 * Run with: npx tsx test/postgresReconnectSessionState.test.ts
 */
import net from "node:net";

const PG_HOST = process.env.TINA4_TEST_PG_HOST ?? "localhost";
const PG_PORT = parseInt(process.env.TINA4_TEST_PG_PORT ?? "55432", 10);
const PG_USER = process.env.TINA4_TEST_PG_USERNAME ?? "tina4";
const PG_PASS = process.env.TINA4_TEST_PG_PASSWORD ?? "tina4";
const PG_DB = process.env.TINA4_TEST_PG_DB ?? "tina4_node";

let pass = 0;
let fail = 0;
function assert(name: string, condition: boolean, detail = ""): void {
  if (condition) { console.log(`  \x1b[32mPASS\x1b[0m ${name}`); pass++; }
  else { console.log(`  \x1b[31mFAIL\x1b[0m ${name} ${detail}`); fail++; }
}
function summaryAndExit(code = 0): never {
  console.log(`\n  Results: ${pass} passed, ${fail} failed\n`);
  process.exit(code);
}
function pgReachable(): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    const timer = setTimeout(() => { socket.destroy(); resolve(false); }, 1000);
    socket.connect(PG_PORT, PG_HOST, () => { clearTimeout(timer); socket.destroy(); resolve(true); });
    socket.on("error", () => { clearTimeout(timer); resolve(false); });
  });
}

console.log("=== PostgreSQL reconnect keeps session state honest (ADR-0110) ===\n");

{
  // The switch itself, parsed with the framework's truthy rule (default on).
  const { reconnectRetryEnabled } = await import("../packages/orm/src/reconnect.ts");
  const saved = process.env.TINA4_DB_RECONNECT_RETRY;
  delete process.env.TINA4_DB_RECONNECT_RETRY;
  const unset = reconnectRetryEnabled();
  const off = ["false", "0", "no", "off"].map((v) => { process.env.TINA4_DB_RECONNECT_RETRY = v; return reconnectRetryEnabled(); });
  const on = ["true", "1", "yes", "on", " TRUE "].map((v) => { process.env.TINA4_DB_RECONNECT_RETRY = v; return reconnectRetryEnabled(); });
  if (saved === undefined) delete process.env.TINA4_DB_RECONNECT_RETRY; else process.env.TINA4_DB_RECONNECT_RETRY = saved;
  assert("TINA4_DB_RECONNECT_RETRY defaults to on", unset === true);
  assert("TINA4_DB_RECONNECT_RETRY=false|0|no|off turns the retry off", off.every((v) => v === false), JSON.stringify(off));
  assert("TINA4_DB_RECONNECT_RETRY=true|1|yes|on keeps it on", on.every((v) => v === true), JSON.stringify(on));
}

if (!(await pgReachable())) {
  console.log(`  \x1b[33mSKIP\x1b[0m PostgreSQL not reachable at ${PG_HOST}:${PG_PORT} [needs:postgres]`);
  summaryAndExit(0);
}

const { PostgresAdapter } = await import("../packages/orm/src/adapters/postgres.ts");
const { Database } = await import("../packages/orm/src/database.ts");
const URL = `postgres://${PG_USER}:${PG_PASS}@${PG_HOST}:${PG_PORT}/${PG_DB}`;
const SETTING = "SELECT current_setting('app.tenant', true) AS v, pg_backend_pid() AS p";

const killer = new PostgresAdapter(URL);
await killer.connect();

async function drop(pid: number): Promise<void> {
  if (!(pid > 0)) throw new Error("no backend pid to drop");
  const row = (await killer.queryAsync<{ g: boolean }>(`SELECT pg_terminate_backend(${Math.trunc(pid)}) AS g`))[0];
  if (row?.g !== true) throw new Error(`pg_terminate_backend(${pid}) did not drop the connection`);
}

type Db = Awaited<ReturnType<typeof Database.create>>;
async function setting(db: Db | InstanceType<typeof PostgresAdapter>): Promise<{ v: string | null; p: number }> {
  const row = db instanceof PostgresAdapter
    ? (await db.queryAsync<{ v: string | null; p: number }>(SETTING))[0]
    : await (db as Db).fetchOne<{ v: string | null; p: number }>(SETTING, [], { noCache: true });
  return { v: row?.v ? String(row.v) : null, p: Number(row?.p) };
}

async function threw(fn: () => Promise<unknown>): Promise<unknown> {
  try { await fn(); return null; } catch (err) { return err ?? new Error("rejected"); }
}

const opened: Array<{ close(): unknown }> = [];
let unexpected: unknown = null;

try {
  delete process.env.TINA4_DB_RECONNECT_RETRY;

  {
    const db = await Database.create(URL);
    opened.push(db as unknown as { close(): unknown });
    let runs = 0;
    await db.addConnectHook(async (adapter: any) => {
      runs++;
      await adapter.executeAsync("SELECT set_config('app.tenant', 'acme', false)");
    });
    const before = await setting(db);
    assert("a connect hook runs on the open connection", before.v === "acme", JSON.stringify(before));
    const runsBeforeDrop = runs;

    await drop(before.p);

    const after = await setting(db);
    assert("the statement after a drop runs on a new backend", after.p !== before.p);
    assert("the hook's session state survives the reconnect", after.v === "acme", JSON.stringify(after));
    assert("the hook runs exactly once per reconnect", runs === runsBeforeDrop + 1, `runs=${runs}`);
    assert("the state stays on the healed connection", (await setting(db)).v === "acme");
  }

  {
    const db = await Database.create(URL, undefined, undefined, 2);
    opened.push(db as unknown as { close(): unknown });
    await db.addConnectHook(async (adapter: any) => adapter.executeAsync("SELECT set_config('app.tenant', 'acme', false)"));
    const first = await setting(db);
    const second = await setting(db);
    assert("a hook reaches every pooled connection", first.v === "acme" && second.v === "acme",
      JSON.stringify([first, second]));
  }

  {
    // A connection the pool opens LATER (it discards one whose ROLLBACK failed
    // on a dead link, then repairs the slot) runs the hooks when it opens, and
    // replays them after its own reconnect.
    const db = await Database.create(URL, undefined, undefined, 1);
    opened.push(db as unknown as { close(): unknown });
    await db.addConnectHook(async (adapter: any) => adapter.executeAsync("SELECT set_config('app.tenant', 'acme', false)"));
    await db.startTransaction();
    const pinned = await setting(db);
    await drop(pinned.p);
    await threw(() => db.commit());
    await threw(() => db.rollback());
    const repaired = await setting(db);
    assert("a connection the pool opens later runs the hooks", repaired.v === "acme" && repaired.p !== pinned.p,
      JSON.stringify(repaired));
    await drop(repaired.p);
    const healed = await setting(db);
    assert("a later-opened connection replays the hooks after its own reconnect", healed.v === "acme" && healed.p !== repaired.p,
      JSON.stringify(healed));
  }

  {
    process.env.TINA4_DB_RECONNECT_RETRY = "false";
    const adapter = new PostgresAdapter(URL);
    await adapter.connect();
    opened.push(adapter);
    await adapter.executeAsync("SELECT set_config('app.tenant', 'acme', false)");
    const before = await setting(adapter);
    await drop(before.p);
    const err = await threw(() => setting(adapter));
    assert("TINA4_DB_RECONNECT_RETRY=false surfaces the drop", err !== null);
    const healed = await setting(adapter);
    assert("the next statement heals on a new backend", healed.p !== before.p && healed.p > 0);
    assert("per-request state is the caller's to restore", healed.v === null, JSON.stringify(healed));
    delete process.env.TINA4_DB_RECONNECT_RETRY;
  }

  {
    const table = "t4_pg_raw_begin_node";
    const adapter = new PostgresAdapter(URL);
    await adapter.connect();
    opened.push(adapter);
    await adapter.executeAsync(`DROP TABLE IF EXISTS ${table}`);
    await adapter.executeAsync(`CREATE TABLE ${table} (id int)`);
    const pid = (await setting(adapter)).p;
    await adapter.executeAsync("BEGIN");
    await adapter.executeAsync(`INSERT INTO ${table} VALUES (1)`);
    await drop(pid);
    const err = await threw(() => adapter.executeAsync(`INSERT INTO ${table} VALUES (2)`));
    const rows = await killer.queryAsync(`SELECT id FROM ${table}`);
    await killer.executeAsync(`DROP TABLE IF EXISTS ${table}`);
    assert("a drop inside a raw-SQL BEGIN reaches the caller", err !== null);
    assert("half a transaction is never committed on its own", rows.length === 0, JSON.stringify(rows));
  }

  // pg reports a drop on an IDLE link through its 'error' event, before any
  // statement fails. Wait for it, so the next statement takes the pre-heal path.
  const settle = () => new Promise((r) => setTimeout(r, 750));

  {
    process.env.TINA4_DB_RECONNECT_RETRY = "false";
    const adapter = new PostgresAdapter(URL);
    await adapter.connect();
    opened.push(adapter);
    await adapter.executeAsync("SELECT set_config('app.tenant', 'acme', false)");
    const before = await setting(adapter);
    await drop(before.p);
    await settle();
    const err = await threw(() => setting(adapter));
    assert("retry off: a drop seen only through the 'error' event still reaches the caller", err !== null);
    const healed = await setting(adapter);
    assert("retry off: the statement after it runs on a healed connection", healed.p !== before.p && healed.v === null,
      JSON.stringify(healed));
    delete process.env.TINA4_DB_RECONNECT_RETRY;
  }

  {
    const table = "t4_pg_raw_begin_node_evt";
    const adapter = new PostgresAdapter(URL);
    await adapter.connect();
    opened.push(adapter);
    await adapter.executeAsync(`DROP TABLE IF EXISTS ${table}`);
    await adapter.executeAsync(`CREATE TABLE ${table} (id int)`);
    const pid = (await setting(adapter)).p;
    await adapter.executeAsync("BEGIN");
    await adapter.executeAsync(`INSERT INTO ${table} VALUES (1)`);
    await drop(pid);
    await settle();
    const err = await threw(() => adapter.executeAsync(`INSERT INTO ${table} VALUES (2)`));
    const rows = await killer.queryAsync(`SELECT id FROM ${table}`);
    await killer.executeAsync(`DROP TABLE IF EXISTS ${table}`);
    assert("raw BEGIN: a drop seen only through the 'error' event reaches the caller", err !== null);
    assert("raw BEGIN: half a transaction is never committed after the event either", rows.length === 0, JSON.stringify(rows));
  }

  {
    const adapter = new PostgresAdapter(URL);
    await adapter.connect();
    opened.push(adapter);
    const before = await setting(adapter);
    await drop(before.p);
    await settle();
    const after = await setting(adapter);
    assert("retry on (default): a drop seen through the event still heals silently", after.p !== before.p && after.p > 0);
  }

  {
    const db = await Database.create(URL);
    opened.push(db as unknown as { close(): unknown });
    let calls = 0;
    let failOn = -1;
    await db.addConnectHook(async (adapter: any) => {
      calls++;
      if (calls === failOn) throw new Error("tenant lookup failed");
      await adapter.executeAsync("SELECT set_config('app.tenant', 'acme', false)");
    });
    const before = await setting(db);
    failOn = calls + 1;
    await drop(before.p);
    const err = await threw(() => setting(db));
    assert("a hook that fails on the replay reaches the caller", err instanceof Error && /tenant lookup failed/.test(err.message));
    const after = await setting(db);
    assert("no statement runs on a session whose hook failed", after.v === "acme", JSON.stringify(after));
  }
} catch (err) {
  // Never logged here: driver error text can carry the connection URL. It is
  // rethrown after cleanup, so the runtime reports it and the run fails.
  assert("no unexpected error", false);
  unexpected = err ?? new Error("rejected");
} finally {
  for (const item of opened) { try { await item.close(); } catch { /* best effort */ } }
  try { await killer.close(); } catch { /* best effort */ }
}

if (unexpected !== null) throw unexpected;
summaryAndExit(fail > 0 ? 1 : 0);
