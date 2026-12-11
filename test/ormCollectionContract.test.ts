/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * ORM ModelCollection - the runner for ormcollection_contract.json (ADR-0064).
 *
 * test/fixtures/ormcollection_contract.json is a byte-for-byte copy of
 * tina4-documentation/plan/v3/fixtures/ormcollection_contract.json. The table,
 * the seed and every call come from it; the Python, PHP and Ruby runners read
 * the same bytes and carry the same case names.
 *
 * Every case runs on a real SQLite FILE and on the real PostgreSQL named by
 * TINA4_TEST_PG_URL. The table is filled with plain INSERTs, never through the
 * ORM under test. NO MOCKS.
 *
 * Mutation-proved: making the collection total the page length turns "where
 * total is outside pagination" red; dropping the soft-delete filter from where()
 * turns "the live total excludes soft deleted rows" red.
 *
 * Run with: npx tsx test/ormCollectionContract.test.ts
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BaseModel,
  ModelCollection,
  initDatabase,
  closeDatabase,
  type Database,
} from "../packages/orm/src/index.ts";
import { exitOnceDrained } from "../packages/core/src/server.ts";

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

interface Call {
  name: string;
  method: string;
  filter?: string;
  sql?: string;
  filter_map?: Record<string, unknown>;
  params?: unknown[];
  limit: number;
  offset: number;
  fetch_sql: string;
  expect: Record<string, number>;
}
interface PkCall { name: string; pk: number; expect: { name: string; category: string } | null }

const CONTRACT = JSON.parse(readFileSync(join(import.meta.dirname, "fixtures", "ormcollection_contract.json"), "utf-8"));
const CALLS = new Map<string, Call>(CONTRACT.calls.map((call: Call) => [call.name, call]));
const PK_CALLS = new Map<string, PkCall>(CONTRACT.pk_calls.map((call: PkCall) => [call.name, call]));
const TABLE: string = CONTRACT.table;
const SCALARS = ["page", "per_page", "total_pages", "limit", "offset"];
const sorted = (keys: string[]): string => JSON.stringify([...keys].sort());

class OrmCollItem extends BaseModel {
  static tableName = TABLE;
  static softDelete = true;
  static fields = {
    id: { type: "integer" as const, primaryKey: true },
    name: { type: "string" as const },
    category: { type: "string" as const },
    is_deleted: { type: "integer" as const, default: 0 },
  };
}

const tmp = mkdtempSync(join(tmpdir(), "tina4-ormcoll-"));

async function connect(engine: string): Promise<Database | null> {
  let url: string;
  if (engine === "sqlite") {
    url = `sqlite:///${join(tmp, "ormcollection.db").replace(/\\/g, "/")}`;
  } else {
    url = process.env.TINA4_TEST_PG_URL ?? "";
    if (!url) {
      console.log("  \x1b[33mSKIP\x1b[0m [needs:postgres] TINA4_TEST_PG_URL is not set");
      return null;
    }
  }
  const db = await initDatabase({ url });
  try { await db.execute(`DROP TABLE IF EXISTS ${TABLE}`); } catch { /* a first run has nothing to drop */ }
  await db.execute(CONTRACT.ddl);
  const rows: unknown[][] = [];
  for (const block of CONTRACT.seed) {
    for (let id = block.from; id <= block.to; id++) {
      rows.push([id, `${block.name_prefix}${id}`, block.category, block.is_deleted]);
    }
  }
  await db.executeMany(`INSERT INTO ${TABLE} (id, name, category, is_deleted) VALUES (?, ?, ?, ?)`, rows);
  return db;
}

async function runCall(call: Call): Promise<ModelCollection<OrmCollItem>> {
  switch (call.method) {
    case "where": return OrmCollItem.where(call.filter!, call.params, call.limit, call.offset);
    case "select": return OrmCollItem.select(call.sql!, call.params, call.limit, call.offset);
    case "find_filter": return OrmCollItem.find(call.filter_map!, call.limit, call.offset) as Promise<ModelCollection<OrmCollItem>>;
    case "all": return OrmCollItem.all(call.limit, call.offset);
    case "with_trashed": return OrmCollItem.withTrashed(call.filter!, call.params, call.limit, call.offset);
    default: throw new Error(`unknown method in fixture: ${call.method}`);
  }
}

async function check(engine: string, name: string): Promise<ModelCollection<OrmCollItem> | null> {
  const call = CALLS.get(name)!;
  const want = call.expect;
  const rows = await runCall(call);
  const label = `[${engine}] ${name}`;
  assert(`${label}: a ModelCollection that is still an Array`, rows instanceof ModelCollection && Array.isArray(rows));
  assert(`${label}: page length`, rows.length === want.length, `got ${rows.length}, want ${want.length}`);
  assert(`${label}: getTotalRecords()`, rows.getTotalRecords() === want.total, `got ${rows.getTotalRecords()}, want ${want.total}`);
  const envelope = rows.toPaginate() as unknown as Record<string, unknown>;
  assert(`${label}: exactly the envelope keys`, sorted(Object.keys(envelope)) === sorted(CONTRACT.envelope_keys), sorted(Object.keys(envelope)));
  assert(`${label}: envelope total`, envelope.total === want.total, String(envelope.total));
  for (const key of SCALARS) {
    assert(`${label}: ${key}`, envelope[key] === want[key], `got ${envelope[key]}, want ${want[key]}`);
  }
  const records = envelope.records as Record<string, unknown>[];
  assert(`${label}: one record per model`, records.length === want.length);
  assert(
    `${label}: records are plain objects with the model keys`,
    records.every((r) => r !== null && typeof r === "object" && !(r instanceof BaseModel) && sorted(Object.keys(r)) === sorted(CONTRACT.model_keys)),
    records.length ? sorted(Object.keys(records[0])) : "",
  );
  return rows;
}

async function findPk(engine: string, name: string): Promise<void> {
  const call = PK_CALLS.get(name)!;
  const found = await OrmCollItem.find(call.pk);
  const label = `[${engine}] ${name}`;
  if (call.expect === null) {
    assert(label, found === null, `got ${JSON.stringify(found)}`);
    return;
  }
  const model = found as OrmCollItem & Record<string, unknown>;
  assert(`${label}: a single model, not a collection`, model instanceof OrmCollItem && !Array.isArray(model));
  assert(`${label}: the right row`, Number(model.id) === call.pk && model.name === call.expect.name && model.category === call.expect.category, JSON.stringify(model?.toDict?.()));
}

async function engineCases(engine: string, db: Database): Promise<void> {
  // ---------------------------------------------- total is outside pagination
  await check(engine, "where total is outside pagination");
  await check(engine, "the last partial page");
  await check(engine, "an empty page still reports the total");
  await check(engine, "zero matches report a zero total");

  // ------------------------------------------- every reader carries the total
  await check(engine, "select carries the total");
  await check(engine, "find with a filter carries the total");
  await check(engine, "all carries the live table total");

  // ----------------------------------------------------------- soft delete
  const live = await check(engine, "the live total excludes soft deleted rows");
  assert(`[${engine}] the live page holds no soft-deleted row`, !!live && live.every((row) => Number((row as unknown as Record<string, unknown>).is_deleted) === 0));
  await check(engine, "with trashed counts soft deleted rows");

  // ------------------------------------- the envelope matches db fetch to paginate
  for (const call of CALLS.values()) {
    const orm = (await runCall(call)).toPaginate() as unknown as Record<string, unknown>;
    const raw = (await db.fetch(call.fetch_sql, call.params ?? [], call.limit, call.offset)).toPaginate() as unknown as Record<string, unknown>;
    const label = `[${engine}] the envelope matches db fetch to paginate: ${call.name}`;
    assert(`${label}: key sets`, sorted(Object.keys(orm)) === sorted(Object.keys(raw)));
    for (const key of ["total", ...SCALARS]) {
      assert(`${label}: ${key}`, orm[key] === raw[key], `orm=${orm[key]} fetch=${raw[key]}`);
    }
    const a = orm.records as Record<string, unknown>[];
    const b = raw.records as Record<string, unknown>[];
    assert(`${label}: record count`, a.length === b.length);
    assert(`${label}: record keys`, a.every((record, i) => sorted(Object.keys(record)) === sorted(Object.keys(b[i]))));
  }

  // --------------------------------------------------- the collection is list compatible
  const rows = await runCall(CALLS.get("where total is outside pagination")!);
  assert(`[${engine}] the collection is list compatible: Array.isArray`, Array.isArray(rows));
  assert(`[${engine}] the collection is list compatible: index and length`, rows.length === 20 && rows[0] instanceof OrmCollItem);
  let seen = 0;
  for (const row of rows) if (row instanceof OrmCollItem) seen++;
  assert(`[${engine}] the collection is list compatible: iterates`, seen === 20);
  const slice = rows.slice(2, 5);
  assert(`[${engine}] the collection is list compatible: slices`, slice.length === 3 && slice[0] instanceof OrmCollItem);
  const decoded = JSON.parse(JSON.stringify(rows.map((row) => row.toDict())));
  assert(`[${engine}] the collection is list compatible: JSON`, decoded.length === 20 && sorted(Object.keys(decoded[0])) === sorted(CONTRACT.model_keys));

  // ---------------------------------------------- find(pk) stays a single model
  await findPk(engine, "find by primary key returns one model");
  await findPk(engine, "find by a missing primary key returns null");
  await findPk(engine, "find by a soft deleted primary key returns null");
}

async function run(): Promise<void> {
  for (const engine of CONTRACT.engines as string[]) {
    console.log(`\n  ORM ModelCollection contract on ${engine}`);
    const db = await connect(engine);
    if (!db) continue;
    try {
      await engineCases(engine, db);
    } finally {
      try { await db.execute(`DROP TABLE IF EXISTS ${TABLE}`); } catch { /* best effort */ }
      try { await closeDatabase(); } catch { /* already closed */ }
    }
  }
}

run()
  .catch((e) => {
    console.error("UNEXPECTED ERROR:", e);
    fail++;
  })
  .finally(() => {
    rmSync(tmp, { recursive: true, force: true });
    console.log(`\n  Results: \x1b[32m${pass} passed\x1b[0m, \x1b[31m${fail} failed\x1b[0m`);
    exitOnceDrained(fail > 0 ? 1 : 0);
  });
