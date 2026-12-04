/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * Regression tests for the pool round-robin transaction atomicity bug.
 *
 * Before the adapter-pin fix, every Database method call rotated to a
 * different pooled connection. Result: startTransaction() pinned BEGIN on
 * adapter A, the executes autocommitted on adapters B and C, and the final
 * commit/rollback landed on adapter D — meaningless. Rollbacks were silently
 * no-op'd and writes leaked through.
 *
 * These tests fail (3 rows leaking despite rollback) before the AsyncLocalStorage
 * pin in Database.getNextAdapter() and pass after it.
 *
 * Mirrors the Python regression at tina4-python/tests/test_database.py
 * ::TestPoolTransactionAtomicity.
 *
 * Run with: npx tsx test/poolTransactionAtomicity.test.ts
 */
import { AsyncResource } from "node:async_hooks";
import { Database } from "../packages/orm/src/database.ts";
import { mkdirSync, rmSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { exitOnceDrained } from "../packages/core/src/server.ts";

let pass = 0;
let fail = 0;

function assert(name: string, condition: boolean, detail = "") {
  if (condition) {
    console.log(`  \x1b[32mPASS\x1b[0m ${name}`);
    pass++;
  } else {
    console.log(`  \x1b[31mFAIL\x1b[0m ${name} ${detail}`);
    fail++;
  }
}

console.log("=== Pool Transaction Atomicity Tests ===\n");

const tmpDir = mkdtempSync(join(tmpdir(), "tina4-pool-tx-test-"));
rmSync(tmpDir, { recursive: true, force: true });
mkdirSync(tmpDir, { recursive: true });

/**
 * Whether another request (its own async context) can use the database right
 * now. A pin that outlived its commit/rollback would make it wait; a short
 * TINA4_DB_POOL_TIMEOUT turns that wait into a fast failure.
 */
async function freeForAnotherRequest(db: Database, other: AsyncResource): Promise<boolean> {
  const before = process.env.TINA4_DB_POOL_TIMEOUT;
  process.env.TINA4_DB_POOL_TIMEOUT = "0.2";
  try {
    await other.runInAsyncScope(() => db.fetchOne("SELECT 1 AS n"));
    return true;
  } catch {
    return false;
  } finally {
    if (before === undefined) delete process.env.TINA4_DB_POOL_TIMEOUT; else process.env.TINA4_DB_POOL_TIMEOUT = before;
  }
}

async function makePool(name: string, pool: number): Promise<Database> {
  const path = join(tmpDir, name);
  rmSync(path, { force: true });
  const db = await Database.create(`sqlite:///${path}`, undefined, undefined, pool);
  await db.execute("CREATE TABLE t (id INTEGER PRIMARY KEY, val TEXT)");
  return db;
}

// ── 1. rollback() under pool > 0 actually rolls back ─────────────
{
  console.log("--- rollback() must undo all inserts under pool=4 ---");
  const db = await makePool("rollback.db", 4);

  await db.startTransaction();
  await db.execute("INSERT INTO t (id, val) VALUES (1, 'a')");
  await db.execute("INSERT INTO t (id, val) VALUES (2, 'b')");
  await db.execute("INSERT INTO t (id, val) VALUES (3, 'c')");
  await db.rollback();

  const row = await db.fetchOne<{ n: number }>("SELECT count(*) AS n FROM t");
  const n = Number(row?.n ?? -1);
  assert(
    "rollback() under pool=4 leaks zero rows",
    n === 0,
    `expected 0 rows, got ${n} — adapter pin not honoured`,
  );
  db.close();
}

// ── 2. commit() under pool > 0 actually commits ──────────────────
{
  console.log("\n--- commit() must persist all inserts under pool=4 ---");
  const db = await makePool("commit.db", 4);

  await db.startTransaction();
  await db.execute("INSERT INTO t (id, val) VALUES (10, 'x')");
  await db.execute("INSERT INTO t (id, val) VALUES (20, 'y')");
  await db.execute("INSERT INTO t (id, val) VALUES (30, 'z')");
  await db.commit();

  const row = await db.fetchOne<{ n: number }>("SELECT count(*) AS n FROM t");
  const n = Number(row?.n ?? -1);
  assert(
    "commit() under pool=4 persists all 3 rows",
    n === 3,
    `expected 3 rows, got ${n}`,
  );
  db.close();
}

// ── 3. Pin released after commit — round-robin resumes ───────────
{
  console.log("\n--- pin released after commit (another request can use the connection) ---");
  const db = await makePool("releaseCommit.db", 4);
  // SQLite is one connection in Node whatever the pool says (ADR-0074): the
  // pin is released when another request can borrow that one connection.
  assert("SQLite ignores pool=4 (one connection)", db.poolSize() === 0, `poolSize=${db.poolSize()}`);
  const other = new AsyncResource("another-request");

  await db.startTransaction();
  assert("while the transaction is open another request waits", !(await freeForAnotherRequest(db, other)));
  await db.commit();

  assert(
    "the pin is released after commit (another request gets the connection)",
    await freeForAnotherRequest(db, other),
    "another request still could not borrow the connection - pin still active",
  );
  other.emitDestroy();
  db.close();
}

// ── 4. Pin released after rollback — round-robin resumes ─────────
{
  console.log("\n--- pin released after rollback (another request can use the connection) ---");
  const db = await makePool("releaseRollback.db", 4);
  // SQLite is one connection in Node whatever the pool says (ADR-0074): the
  // pin is released when another request can borrow that one connection.
  assert("SQLite ignores pool=4 (one connection)", db.poolSize() === 0, `poolSize=${db.poolSize()}`);
  const other = new AsyncResource("another-request");

  await db.startTransaction();
  assert("while the transaction is open another request waits", !(await freeForAnotherRequest(db, other)));
  await db.rollback();

  assert(
    "the pin is released after rollback (another request gets the connection)",
    await freeForAnotherRequest(db, other),
    "another request still could not borrow the connection - pin still active",
  );
  other.emitDestroy();
  db.close();
}

// ── 5. pool=0 (single connection) still works ────────────────────
{
  console.log("\n--- pool=0 single-connection mode still works ---");
  const db = await makePool("nopool.db", 0);

  await db.startTransaction();
  await db.execute("INSERT INTO t (id, val) VALUES (1, 'r')");
  await db.rollback();

  const row = await db.fetchOne<{ n: number }>("SELECT count(*) AS n FROM t");
  const n = Number(row?.n ?? -1);
  assert(
    "pool=0 rollback still works (no regression)",
    n === 0,
    `expected 0 rows, got ${n}`,
  );
  db.close();
}

// ── 6. Standalone write auto-commits and is visible across pool ──
{
  console.log("\n--- standalone write auto-commits, visible across pool ---");
  const db = await makePool("standalone.db", 3);

  // No startTransaction() — these are standalone writes that must commit
  // on their own connection so any round-robin connection sees them.
  await db.execute("INSERT INTO t (id, val) VALUES (100, 'p')");
  await db.execute("INSERT INTO t (id, val) VALUES (200, 'q')");

  let allVisible = true;
  for (let i = 0; i < 8; i++) {
    const row = await db.fetchOne<{ n: number }>("SELECT count(*) AS n FROM t");
    if (Number(row?.n ?? -1) !== 2) allVisible = false;
  }
  assert(
    "standalone writes visible across pooled connections (autocommit on)",
    allVisible,
    "a standalone write was not visible from a round-robin connection",
  );
  db.close();
}

// ── Cleanup ──────────────────────────────────────────────────────
rmSync(tmpDir, { recursive: true, force: true });

console.log(`\nResults: ${pass} passed, ${fail} failed\n`);
exitOnceDrained(fail > 0 ? 1 : 0);
