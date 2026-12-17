/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * Race-safe getNextId() contract — feature 16 (nextid_contract.json), parity
 * with tina4-python/tests/test_nextid_contract.py.
 *
 * Two duplicate-id bugs locked out against REAL databases with REAL concurrency
 * (Promise.all over INDEPENDENT connections — no mocks):
 *
 *   * NEXTID-GENERIC-TOCTOU + NEXTID-PG-FIRSTUSE: the generic sequence fallback
 *     did an UPDATE then a SEPARATE SELECT with an `await` between them (two
 *     concurrent callers read the same post-increment value → DUPLICATE id), and
 *     the PostgreSQL first-use path let two concurrent first-callers each CREATE
 *     a separate sequence so the loser drew a duplicate from a second counter.
 *     Fixed: a single atomic UPDATE ... RETURNING, and CREATE SEQUENCE IF NOT
 *     EXISTS + always-draw-from-nextval so every caller shares ONE counter.
 *
 *   * NEXTID-MONGO-BROKEN: Node had no dedicated Mongo path — getNextId fell to
 *     the relational path, where parseSql's SET-clause parser matched only
 *     `col = ?` and DROPPED the `current_value + 1` (empty $set), so the value
 *     never advanced and every call returned the same id. It now has a DEDICATED
 *     atomic findOneAndUpdate($inc) counter keyed by _id, monotonic and
 *     concurrency-safe.
 *
 * Real services on the .99 lab: PostgreSQL :55432 (tina4/tina4 → tina4_node),
 * MySQL :3306 (tina4/tina4 → tina4_test), MongoDB :27017.
 *
 * Mutation-proof: revert the fallback to UPDATE-then-separate-SELECT and the
 * generic-concurrency case goes RED (a duplicate id); drop the $inc from the
 * Mongo path and the monotonic case goes RED (id2 === id1).
 */
import process from "node:process";
import net from "node:net";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database, createAdapterFromUrl, MongodbAdapter } from "@tina4/orm";
import { exitOnceDrained } from "../packages/core/src/server.ts";

// A higher fan-out than the other frameworks on purpose: Node's single event
// loop schedules each worker's statements close together, so a wider fan-out is
// what reliably interleaves the (mutation-reverted) UPDATE-then-separate-SELECT
// into a duplicate. The atomic UPDATE ... RETURNING fix is distinct at any N.
const CONCURRENCY = 48;

const PG_HOST = process.env.TINA4_TEST_PG_HOST ?? "127.0.0.1";
const PG_PORT = parseInt(process.env.TINA4_TEST_PG_PORT ?? "55432", 10);
const PG_USER = process.env.TINA4_TEST_PG_USERNAME ?? "tina4";
const PG_PASS = process.env.TINA4_TEST_PG_PASSWORD ?? "tina4";
const PG_DB = process.env.TINA4_TEST_PG_DB ?? "tina4_node";

const MYSQL_HOST = process.env.TINA4_TEST_MYSQL_HOST ?? "127.0.0.1";
const MYSQL_PORT = parseInt(process.env.TINA4_TEST_MYSQL_PORT ?? "3306", 10);
const MYSQL_USER = process.env.TINA4_TEST_MYSQL_USERNAME ?? "tina4";
const MYSQL_PASS = process.env.TINA4_TEST_MYSQL_PASSWORD ?? "tina4";
const MYSQL_DB = process.env.TINA4_TEST_MYSQL_DB ?? "tina4_test";

const MONGO_URI = process.env.TINA4_TEST_MONGO_URI ?? "mongodb://127.0.0.1:27017";
const MONGO_DB = "tina4_nextid_node";

let pass = 0;
let fail = 0;
let skipped = 0;
function check(name: string, condition: boolean, detail = ""): void {
  if (condition) {
    pass++;
    console.log(`  \x1b[32mPASS\x1b[0m ${name}`);
  } else {
    fail++;
    console.log(`  \x1b[31mFAIL\x1b[0m ${name} ${detail}`);
  }
}

const requireServices = /^(1|true|yes|on)$/i.test(process.env.TINA4_REQUIRE_SERVICES ?? "");
function skip(msg: string): void {
  // "a run with skips is NOT verification" — under the gate, a service that a
  // provisioned lab must have is a hard FAILURE, not a green skip.
  if (requireServices) {
    console.error(`  \x1b[31mSKIP-AS-FAIL\x1b[0m ${msg}`);
    process.exit(1);
  }
  console.log(`  \x1b[33mSKIP\x1b[0m ${msg}`);
}

function tcpReachable(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host, port });
    const done = (ok: boolean) => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(2000);
    socket.once("connect", () => done(true));
    socket.once("timeout", () => done(false));
    socket.once("error", () => done(false));
  });
}

async function mongoReachable(): Promise<boolean> {
  try {
    const { MongoClient } = await import("mongodb");
    const client = new MongoClient(MONGO_URI, { serverSelectionTimeoutMS: 3000 });
    await client.connect();
    await client.db("admin").command({ ping: 1 });
    await client.close();
    return true;
  } catch {
    return false;
  }
}

const pgUrl = (): string => `postgres://${PG_USER}:${PG_PASS}@${PG_HOST}:${PG_PORT}/${PG_DB}`;
const mysqlUrl = (): string => `mysql://${MYSQL_USER}:${MYSQL_PASS}@${MYSQL_HOST}:${MYSQL_PORT}/${MYSQL_DB}`;
function mongoUrlWithDb(): string {
  const [scheme, rest] = MONGO_URI.split("://", 2) as [string, string];
  const query = rest.includes("?") ? "?" + rest.split("?", 2)[1] : "";
  const host = rest.split("?", 2)[0]!.split("/", 2)[0];
  return `${scheme}://${host}/${MONGO_DB}${query}`;
}

const hex = (n: number): string => randomBytes(n).toString("hex");

/** Build an independent Database (its own connection) for engine `type`. */
async function independentDb(url: string, type: string): Promise<{ db: Database; adapter: any }> {
  const adapter: any = await createAdapterFromUrl(url);
  const db = new Database(adapter);
  db.setDbType(type);
  return { db, adapter };
}

/**
 * Pre-open n independent connections, fire the op on all of them together
 * (Promise.all — real server-side concurrency), then close them all.
 */
async function hammer(
  n: number,
  url: string,
  type: string,
  op: (db: Database) => Promise<number>,
): Promise<{ ids: number[]; errors: string[] }> {
  const handles = await Promise.all(
    Array.from({ length: n }, () => independentDb(url, type)),
  );
  try {
    const settled = await Promise.allSettled(handles.map(({ db }) => op(db)));
    const ids: number[] = [];
    const errors: string[] = [];
    for (const r of settled) {
      if (r.status === "fulfilled") ids.push(r.value);
      else errors.push(String((r.reason as Error)?.message ?? r.reason));
    }
    return { ids, errors };
  } finally {
    for (const { adapter } of handles) {
      try { await adapter.close(); } catch { /* ignore */ }
    }
  }
}

const distinct = (arr: number[]): number => new Set(arr).size;

// ── Engines for the seed case ──────────────────────────────────────────────
type Engine = "sqlite" | "postgres" | "mysql" | "mssql" | "firebird";
const ALL_ENGINES: Engine[] = ["sqlite", "postgres", "mysql", "mssql", "firebird"];
// --engine=<name> runs ONLY the seed case on that engine: CI's firebird job uses
// --engine=firebird, because Firebird is not provisioned in the main test job,
// and the concurrency cases need PostgreSQL/MySQL/MongoDB, which that job lacks.
const engineArg = process.argv.find((arg) => arg.startsWith("--engine="))?.slice("--engine=".length);
if (engineArg !== undefined && !ALL_ENGINES.includes(engineArg as Engine)) throw new Error(`Unknown engine: ${engineArg}`);
const SEED_ENGINES: Engine[] = engineArg === undefined ? ALL_ENGINES : [engineArg as Engine];
const URL_VARS: Record<Exclude<Engine, "sqlite">, string> = {
  postgres: "TINA4_TEST_PG_URL", mysql: "TINA4_TEST_MYSQL_URL",
  mssql: "TINA4_TEST_MSSQL_URL", firebird: "TINA4_TEST_FIREBIRD_URL",
};

function seedEngineUrl(engine: Engine): string {
  if (engine === "sqlite") return `sqlite:///${join(tmpdir(), `node_nid_seed_${process.pid}.db`).replace(/\\/g, "/")}`;
  return (process.env[URL_VARS[engine]] ?? "").trim();
}

/** Drop the table and whatever counter getNextId() made for it. */
async function dropSeedArtifacts(db: Database, engine: Engine, table: string): Promise<void> {
  const statements = [`DROP TABLE ${table}`];
  if (engine === "firebird") statements.push(`DROP SEQUENCE GEN_${table.toUpperCase()}_ID`);
  else if (engine === "postgres") statements.push(`DROP SEQUENCE IF EXISTS ${table}_id_seq`);
  else statements.push(`DELETE FROM tina4_sequences WHERE seq_name = '${table}.id'`);
  for (const sql of statements) {
    try {
      await db.execute(sql);
      await db.commit();
    } catch {
      try { await db.rollback(); } catch { /* nothing open */ }
    }
  }
}

// A table that already holds rows (loaded by raw SQL, a migration, an import)
// must not hand out an id it already has: the first getNextId() on it returns
// MAX(pk) + 1. Firebird used to create its generator at 0, so the first id was
// 1 and the insert collided with an existing row. Parity with the Python
// master's test_first_next_id_on_a_table_with_rows_continues_after_the_max_id.
async function seedCase(engine: Engine): Promise<void> {
  const name = `first_next_id_on_a_table_with_rows_continues_after_the_max_id [${engine}]`;
  const url = seedEngineUrl(engine);
  if (!url) {
    skipped++;
    console.log(`  \x1b[33mSKIP\x1b[0m ${name} - [needs:${engine}] ${URL_VARS[engine as Exclude<Engine, "sqlite">]} not set`);
    return;
  }
  let db: Database;
  try {
    db = await Database.create(url, undefined, undefined, 1);
  } catch (e) {
    check(`connect [${engine}]`, false, (e as Error).message);
    return;
  }
  const table = `nid_seed_${hex(4)}`;
  try {
    await db.execute(`CREATE TABLE ${table} (id INTEGER NOT NULL PRIMARY KEY, name VARCHAR(20))`);
    await db.commit();
    for (let i = 1; i <= 5; i++) {
      await db.execute(`INSERT INTO ${table} (id, name) VALUES (?, ?)`, [i, `row${i}`]);
    }
    await db.commit();
    const first = await db.getNextId(table);
    const second = await db.getNextId(table);
    if (first !== 6 || second !== 7) {
      check(name, false, `first next id ${first}, then ${second}`);
      return;
    }
    // The id really is free: inserting it succeeds and there are now six rows.
    await db.execute(`INSERT INTO ${table} (id, name) VALUES (?, ?)`, [first, "new"]);
    await db.commit();
    const row = await db.fetchOne<Record<string, unknown>>(`SELECT COUNT(*) AS n FROM ${table}`);
    const count = Number(row ? Object.values(row)[0] : 0);
    check(name, count === 6, `${count} rows after inserting id ${first}`);
  } catch (e) {
    check(name, false, `threw: ${(e as Error).message}`);
  } finally {
    await dropSeedArtifacts(db, engine, table);
    db.close();
  }
}

async function run(): Promise<void> {
  if (engineArg === undefined) await concurrencyCases();
  for (const engine of SEED_ENGINES) await seedCase(engine);

  console.log(`\nnextIdContract: ${pass} passed, ${fail} failed, ${skipped} skipped`);
  exitOnceDrained(fail === 0 ? 0 : 1);
}

async function concurrencyCases(): Promise<void> {
  // ── PostgreSQL ────────────────────────────────────────────────────────────
  if (!(await tcpReachable(PG_HOST, PG_PORT))) {
    skip(`no reachable postgres at ${PG_HOST}:${PG_PORT} (set TINA4_TEST_PG_*)`);
  } else {
    // case 1: concurrent get next id on a fresh table yields distinct ids
    {
      const table = `nextid_fresh_${hex(5)}`;
      const { db: admin, adapter } = await independentDb(pgUrl(), "postgres");
      try {
        await admin.execute(`DROP TABLE IF EXISTS ${table}`);
        await admin.execute(`DROP SEQUENCE IF EXISTS ${table}_id_seq`);
        await admin.execute(`CREATE TABLE ${table} (id INTEGER PRIMARY KEY, v VARCHAR(20))`);
        const { ids, errors } = await hammer(CONCURRENCY, pgUrl(), "postgres", (db) => db.getNextId(table));
        check(
          "concurrent get next id on a fresh table yields distinct ids",
          errors.length === 0 && ids.length === CONCURRENCY && distinct(ids) === CONCURRENCY,
          `errors=${errors.slice(0, 3)} ids=${[...ids].sort((a, b) => a - b)}`,
        );
      } finally {
        try { await admin.execute(`DROP TABLE IF EXISTS ${table}`); } catch { /* ignore */ }
        try { await admin.execute(`DROP SEQUENCE IF EXISTS ${table}_id_seq`); } catch { /* ignore */ }
        try { await adapter.close(); } catch { /* ignore */ }
      }
    }

    // case 2: concurrent generic sequence next id yields distinct ids
    {
      const seq = `gen.${hex(5)}`;
      const { db: admin, adapter } = await independentDb(pgUrl(), "postgres");
      try {
        // Seed the tina4_sequences row once so every worker hits the atomic
        // increment. On postgres, sequenceNext() routes to the generic fallback.
        await (admin as any).sequenceNext(seq, undefined, "id");
        const { ids, errors } = await hammer(CONCURRENCY, pgUrl(), "postgres", (db) =>
          (db as any).sequenceNext(seq, undefined, "id"),
        );
        check(
          "concurrent generic sequence next id yields distinct ids",
          errors.length === 0 && ids.length === CONCURRENCY && distinct(ids) === CONCURRENCY,
          `errors=${errors.slice(0, 3)} ids=${[...ids].sort((a, b) => a - b)}`,
        );
      } finally {
        try { await admin.execute("DELETE FROM tina4_sequences WHERE seq_name = ?", [seq]); } catch { /* ignore */ }
        try { await adapter.close(); } catch { /* ignore */ }
      }
    }
  }

  // ── MySQL ───────────────────────────────────────────────────────────────
  if (!(await tcpReachable(MYSQL_HOST, MYSQL_PORT))) {
    skip(`no reachable mysql at ${MYSQL_HOST}:${MYSQL_PORT} (set TINA4_TEST_MYSQL_*)`);
  } else {
    const table = `nextid_my_${hex(4)}`;
    const { db: admin, adapter } = await independentDb(mysqlUrl(), "mysql");
    try {
      await admin.execute(`DROP TABLE IF EXISTS ${table}`);
      await admin.execute(`CREATE TABLE ${table} (id INTEGER PRIMARY KEY, v VARCHAR(20))`);
      await admin.getNextId(table); // pre-create tina4_sequences + the row
      const { ids, errors } = await hammer(CONCURRENCY, mysqlUrl(), "mysql", (db) => db.getNextId(table));
      check(
        "concurrent get next id on mysql yields distinct ids",
        errors.length === 0 && ids.length === CONCURRENCY && distinct(ids) === CONCURRENCY,
        `errors=${errors.slice(0, 3)} ids=${[...ids].sort((a, b) => a - b)}`,
      );
    } finally {
      try { await admin.execute("DELETE FROM tina4_sequences WHERE seq_name = ?", [`${table}.id`]); } catch { /* ignore */ }
      try { await admin.execute(`DROP TABLE IF EXISTS ${table}`); } catch { /* ignore */ }
      try { await adapter.close(); } catch { /* ignore */ }
    }
  }

  // ── MongoDB ─────────────────────────────────────────────────────────────
  if (!(await mongoReachable())) {
    skip(`no reachable mongodb at ${MONGO_URI} (set TINA4_TEST_MONGO_URI)`);
  } else {
    // case 4: mongo next id increments monotonically
    {
      const table = `mono_${hex(5)}`;
      const adapter: any = new MongodbAdapter(mongoUrlWithDb());
      await adapter.connect();
      const db = new Database(adapter);
      db.setDbType("mongodb");
      try {
        const id1 = await db.getNextId(table);
        const id2 = await db.getNextId(table);
        const id3 = await db.getNextId(table);
        check(
          "mongo next id increments monotonically",
          id2 > id1 && id3 > id2 && distinct([id1, id2, id3]) === 3,
          `id1=${id1} id2=${id2} id3=${id3}`,
        );
      } finally {
        try { await adapter.execute(`DROP TABLE ${table}`); } catch { /* ignore */ }
        try { await adapter.close(); } catch { /* ignore */ }
      }
    }

    // case 5: concurrent mongo next id yields distinct ids (one shared client)
    {
      const table = `conc_${hex(5)}`;
      const adapter: any = new MongodbAdapter(mongoUrlWithDb());
      await adapter.connect();
      const db = new Database(adapter);
      db.setDbType("mongodb");
      try {
        await db.getNextId(table); // seed the counter once
        const settled = await Promise.allSettled(
          Array.from({ length: CONCURRENCY }, () => db.getNextId(table)),
        );
        const ids: number[] = [];
        const errors: string[] = [];
        for (const r of settled) {
          if (r.status === "fulfilled") ids.push(r.value);
          else errors.push(String((r.reason as Error)?.message ?? r.reason));
        }
        check(
          "concurrent mongo next id yields distinct ids",
          errors.length === 0 && ids.length === CONCURRENCY && distinct(ids) === CONCURRENCY,
          `errors=${errors.slice(0, 3)} ids=${[...ids].sort((a, b) => a - b)}`,
        );
      } finally {
        try { await adapter.execute(`DROP TABLE ${table}`); } catch { /* ignore */ }
        try { await adapter.close(); } catch { /* ignore */ }
      }
    }
  }
}

run().catch((e) => {
  console.error("Integration test failed:", "service operation failed");
  exitOnceDrained(1);
});
