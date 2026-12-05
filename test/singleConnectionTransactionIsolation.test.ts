/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * Single-connection mode lends its one connection exclusively (ADR-0074, #231).
 *
 * THE DEFECT: with TINA4_DB_POOL unset (then the single-connection mode) two
 * concurrent requests shared one connection. Request B's plain write ran inside
 * request A's open transaction, B's auto-commit committed A's work, and A's later
 * rollback() had nothing left to undo. B's reads also saw A's uncommitted rows.
 *
 * THE CONTRACT: a transaction owns the single connection until commit/rollback;
 * a statement from another request waits for it (up to TINA4_DB_POOL_TIMEOUT)
 * and then runs on its own, so a rollback undoes exactly the owner's work and no
 * other request reads or commits inside it. A wait that outlasts the timeout
 * fails with an error naming TINA4_DB_POOL and leaves the owner's transaction
 * untouched.
 *
 * The ORM reaches the database through the bound adapter, not the facade, so the
 * same contract is proven for a model.save() and a model read arriving from the
 * other request, and for a model.save() inside the caller's own transaction
 * (it joins it, as the Python master's ORM does).
 *
 * NO MOCKS: a real startServer() on a loopback port, real concurrent HTTP
 * requests from fetch(), and a real database per engine (file SQLite always;
 * PostgreSQL / MySQL when TINA4_TEST_PG_URL / TINA4_TEST_MYSQL_URL are set).
 *
 * Run with: npx tsx test/singleConnectionTransactionIsolation.test.ts
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { get, startServer } from "../packages/core/src/index.ts";
import { initDatabase, type Database } from "../packages/orm/src/database.ts";
import { BaseModel } from "../packages/orm/src/baseModel.ts";
import { freePort } from "./freePort.ts";
import { exitOnceDrained } from "../packages/core/src/server.ts";

let passed = 0;
let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (ok) { passed++; console.log(`  PASS ${name}`); }
  else { failed++; console.log(`  FAIL ${name} ${detail}`); }
}

delete process.env.TINA4_DB_POOL;           // each run sets the mode it tests
delete process.env.TINA4_DATABASE_URL;      // the server must not boot its own db
process.env.TINA4_NO_BROWSER = "true";
process.env.TINA4_NO_AI_PORT = "true";
process.env.TINA4_RATE_LIMIT = "10000";        // many runs from one client in a minute
if (Buffer.byteLength(process.env.TINA4_SECRET ?? "", "utf8") < 32) {
  process.env.TINA4_SECRET = "tina4-single-connection-isolation-secret-0123456789";
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const root = mkdtempSync(join(tmpdir(), "tina4-single-conn-"));
let db: Database;
let table = "";
// The ORM model for the current engine's table (re-pointed per engine).
class Ledger extends BaseModel {
  static tableName = "";
  static fields = {
    id: { type: "integer" as const, primaryKey: true, autoIncrement: true },
    note: { type: "string" as const },
  };
}

// A: a transaction that writes, holds the connection, then ends.
get("/a/{action}", async (req: any, res: any) => {
  const hold = Number(req.query?.hold ?? 400);
  await db.startTransaction();
  try {
    await db.execute(`INSERT INTO ${table} (note) VALUES (?)`, [`A ${req.params.action}`]);
    await pause(hold);
  } finally {
    if (req.params.action === "commit") await db.commit(); else await db.rollback();
  }
  return res.json({ ok: true });
});
// B: an ordinary write that arrives while A is open.
get("/b", async (_req: any, res: any) => {
  await pause(100);
  try {
    await db.execute(`INSERT INTO ${table} (note) VALUES (?)`, ["B auto-committed"]);
    return res.json({ ok: true });
  } catch (e: any) {
    return res.json({ ok: false, error: String(e?.message ?? e) });
  }
});
// M: an ORM write that arrives while A is open.
get("/m", async (_req: any, res: any) => {
  await pause(100);
  const row = new (Ledger as any)({ note: "M orm-saved" });
  const saved = await row.save();
  return res.json({ ok: !!saved, error: saved ? null : row.getError() });
});
// Q: an ORM read that arrives while A is open.
get("/q", async (_req: any, res: any) => {
  await pause(100);
  return res.json({ n: await Ledger.count() });
});
// C: an ordinary read that arrives while A is open.
get("/c", async (_req: any, res: any) => {
  await pause(100);
  const row = await db.fetchOne<{ n: number | string }>(`SELECT COUNT(*) AS n FROM ${table}`);
  return res.json({ n: Number(row!.n) });
});

const port = await freePort();
const server = await startServer({ port, host: "127.0.0.1", basePath: root } as any);
const base = `http://127.0.0.1:${port}`;

async function notes(): Promise<string[]> {
  return (await db.fetchAll<{ note: string }>(`SELECT note FROM ${table} ORDER BY id`)).map((r) => r.note);
}

/**
 * `pool` is what TINA4_DB_POOL is set to (undefined: unset, the default) and
 * `expected` the pool size that must result: 0 is the single connection.
 */
async function runEngine(label: string, url: string, ddl: string, pool: number | undefined, expected: number): Promise<void> {
  label = `${label} (TINA4_DB_POOL=${pool ?? "unset"})`;
  if (pool !== undefined) process.env.TINA4_DB_POOL = String(pool);
  console.log(`\n${label}`);
  try { db = await initDatabase({ url }); } finally { delete process.env.TINA4_DB_POOL; }
  table = `ledger231_${process.pid}_${Date.now()}`;
  Ledger.tableName = table;
  try {
    check(`${label}: ${expected ? `a pool of ${expected}` : "the single connection"}`, db.poolSize() === expected, `poolSize=${db.poolSize()}`);
    await db.execute(`DROP TABLE IF EXISTS ${table}`);
    await db.execute(ddl.replace("{t}", table));

    // 1. A rolls back while B writes: only B's row survives.
    const [, b1] = await Promise.all([fetch(`${base}/a/rollback`), fetch(`${base}/b`)]);
    const b1Body = await b1.json();
    check(`${label}: concurrent write is not swallowed by another request's transaction`, b1Body.ok === true, JSON.stringify(b1Body));
    const afterRollback = await notes();
    check(`${label}: rollback undoes only the owner's write; the other request's write is kept`,
      JSON.stringify(afterRollback) === JSON.stringify(["B auto-committed"]), JSON.stringify(afterRollback));

    // 2. A commits while B writes: both rows survive, B's after A's.
    await db.execute(`DELETE FROM ${table}`);
    await Promise.all([fetch(`${base}/a/commit`), fetch(`${base}/b`)]);
    const afterCommit = await notes();
    check(`${label}: a committed transaction and a concurrent write both persist`,
      JSON.stringify(afterCommit) === JSON.stringify(["A commit", "B auto-committed"]), JSON.stringify(afterCommit));

    // 3. A concurrent read never sees another request's uncommitted row.
    await db.execute(`DELETE FROM ${table}`);
    const [, c] = await Promise.all([fetch(`${base}/a/rollback`), fetch(`${base}/c`)]);
    const cBody = await c.json();
    check(`${label}: a concurrent read does not see another request's uncommitted row`, cBody.n === 0, JSON.stringify(cBody));

    // 4. A wait longer than TINA4_DB_POOL_TIMEOUT fails closed, naming TINA4_DB_POOL,
    //    and the owner's transaction is untouched (its rollback still undoes it).
    //    (Single connection only: a pool has a free connection for B.)
    await db.execute(`DELETE FROM ${table}`);
    if (!expected) {
      process.env.TINA4_DB_POOL_TIMEOUT = "0.2";
      try {
        const [, b4] = await Promise.all([fetch(`${base}/a/rollback?hold=900`), fetch(`${base}/b`)]);
        const b4Body = await b4.json();
        check(`${label}: a wait past TINA4_DB_POOL_TIMEOUT fails, naming TINA4_DB_POOL`,
          b4Body.ok === false && /TINA4_DB_POOL/.test(b4Body.error ?? ""), JSON.stringify(b4Body));
      } finally { delete process.env.TINA4_DB_POOL_TIMEOUT; }
      const afterTimeout = await notes();
      check(`${label}: a timed-out waiter does not commit the owner's transaction`,
        afterTimeout.length === 0, JSON.stringify(afterTimeout));
    }

    // 5. The ORM path: a model.save() from another request neither joins nor
    //    commits the open transaction, and a model read never sees its rows.
    await db.execute(`DELETE FROM ${table}`);
    const [, m] = await Promise.all([fetch(`${base}/a/rollback`), fetch(`${base}/m`)]);
    const mBody = await m.json();
    const afterOrm = await notes();
    check(`${label}: an ORM save from another request is kept while the owner's transaction rolls back`,
      mBody.ok === true && JSON.stringify(afterOrm) === JSON.stringify(["M orm-saved"]), JSON.stringify({ mBody, afterOrm }));
    await db.execute(`DELETE FROM ${table}`);
    const [, q] = await Promise.all([fetch(`${base}/a/rollback`), fetch(`${base}/q`)]);
    const qBody = await q.json();
    check(`${label}: an ORM read from another request does not see the owner's uncommitted row`, qBody.n === 0, JSON.stringify(qBody));

    // 6. Same context: a model.save() inside the caller's own transaction joins
    //    it, so the caller's rollback undoes it (Python master: the ORM calls
    //    db.start_transaction(), which nests into the open one).
    await db.execute(`DELETE FROM ${table}`);
    await db.startTransaction();
    try {
      await db.execute(`INSERT INTO ${table} (note) VALUES (?)`, ["T facade"]);
      await new (Ledger as any)({ note: "T orm" }).save();
    } finally { await db.rollback(); }
    const afterJoined = await notes();
    check(`${label}: an ORM save inside the caller's transaction is undone by the caller's rollback`,
      afterJoined.length === 0, JSON.stringify(afterJoined));

    // 7. Plain concurrent statements (no transaction) still all complete.
    await db.execute(`DELETE FROM ${table}`);
    const bursts = await Promise.all(Array.from({ length: 6 }, () => fetch(`${base}/b`).then((r) => r.json())));
    check(`${label}: plain concurrent writes all complete`,
      bursts.every((r) => r.ok === true) && (await notes()).length === 6, JSON.stringify(bursts));
  } finally {
    try { await db.execute(`DROP TABLE IF EXISTS ${table}`); } catch { /* best effort */ }
    db.close();
  }
}

try {
  await runEngine("sqlite (file)", `sqlite:///${join(root, "ledger.db").replace(/\\/g, "/")}`,
    "CREATE TABLE {t} (id INTEGER PRIMARY KEY AUTOINCREMENT, note TEXT NOT NULL)", undefined, 0);  // SQLite: always one connection
  const pg = process.env.TINA4_TEST_PG_URL;
  // The pooled runs prove the ORM path borrows the way the facade does: the
  // ORM used to write on the bound connection even while another request's
  // transaction held it.
  if (pg) {
    const ddl = "CREATE TABLE {t} (id SERIAL PRIMARY KEY, note TEXT NOT NULL)";
    await runEngine("postgresql", pg, ddl, 0, 0);
    await runEngine("postgresql", pg, ddl, undefined, 10);
    await runEngine("postgresql", pg, ddl, 2, 2);
  } else console.log("SKIP [needs:postgres] TINA4_TEST_PG_URL is not configured");
  const my = process.env.TINA4_TEST_MYSQL_URL;
  if (my) {
    const ddl = "CREATE TABLE {t} (id INT AUTO_INCREMENT PRIMARY KEY, note VARCHAR(100) NOT NULL) ENGINE=InnoDB";
    await runEngine("mysql", my, ddl, 0, 0);
    await runEngine("mysql", my, ddl, undefined, 10);
    await runEngine("mysql", my, ddl, 2, 2);
  } else console.log("SKIP [needs:mysql] TINA4_TEST_MYSQL_URL is not configured");
} finally {
  server.close();
  try { rmSync(root, { recursive: true, force: true }); } catch { /* windows file lock */ }
}

console.log(`\n${passed} passed, ${failed} failed`);
exitOnceDrained(failed ? 1 : 0);
