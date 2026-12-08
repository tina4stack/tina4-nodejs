/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * Firebird primary-key introspection: getColumns() marks the key and reports
 * each key column's place in the declared key (primaryKeyPosition, ADR-0044
 * amendment); primaryKey() returns the key in declared order.
 *
 * THE DEFECT: columnsAsync() flagged the key columns but reported no
 * primaryKeyPosition, so primaryKey() fell back to table-column order and a
 * composite PRIMARY KEY (b, a) came back as a, b.
 *
 * NO MOCKS: a real Firebird through the Database facade, gated on
 * TINA4_TEST_FIREBIRD_URL. Same cases as the Python, PHP and Ruby suites.
 *
 * Run with: npx tsx test/firebirdPrimaryKey.test.ts
 */
import { Database } from "../packages/orm/src/index.ts";
import { exitOnceDrained } from "../packages/core/src/server.ts";

let pass = 0;
let fail = 0;
let skipped = 0;

function assert(name: string, condition: boolean, detail = ""): void {
  if (condition) {
    console.log(`  \x1b[32mPASS\x1b[0m ${name}`);
    pass++;
  } else {
    console.log(`  \x1b[31mFAIL\x1b[0m ${name} ${detail}`);
    fail++;
  }
}

function skip(name: string, reason: string): void {
  console.log(`  \x1b[33mSKIP\x1b[0m ${name} — ${reason}`);
  skipped++;
}

const TABLES = ["PK_ORDER_PROBE", "PK_SINGLE_PROBE", "PK_TABLE_ORDER_PROBE"];

type Column = { name: string; primaryKey?: boolean; primaryKeyPosition?: number | null };

function byName(columns: Column[]): Map<string, Column> {
  return new Map(columns.map((c) => [c.name.toLowerCase(), c]));
}

const lower = (names: string[]): string[] => names.map((n) => n.toLowerCase());

async function dropProbes(db: Database): Promise<void> {
  for (const table of TABLES) {
    try {
      await db.execute(`DROP TABLE ${table}`);
    } catch {
      // first run has nothing to drop
    }
  }
}

async function main(): Promise<void> {
  console.log("=== Firebird Primary Key Tests ===\n");
  const url = process.env.TINA4_TEST_FIREBIRD_URL;
  if (!url) {
    skip("firebird primary key", "[needs:firebird] TINA4_TEST_FIREBIRD_URL not set (firebird)");
    return;
  }

  const db = await Database.create(url);
  try {
    await dropProbes(db);
    // Key declared (b, a): the reverse of table-column order.
    await db.execute("CREATE TABLE PK_ORDER_PROBE (a INTEGER NOT NULL, b INTEGER NOT NULL, val VARCHAR(20), PRIMARY KEY (b, a))");
    await db.execute("CREATE TABLE PK_SINGLE_PROBE (id INTEGER NOT NULL PRIMARY KEY, name VARCHAR(20))");
    await db.execute("CREATE TABLE PK_TABLE_ORDER_PROBE (x INTEGER NOT NULL, y INTEGER NOT NULL, PRIMARY KEY (x, y))");

    const order = byName(await db.getColumns("pk_order_probe"));
    assert("columns come back in table order a, b, val",
      JSON.stringify([...order.keys()]) === JSON.stringify(["a", "b", "val"]), JSON.stringify([...order.keys()]));
    assert("b is the first key column (position 1)", order.get("b")?.primaryKeyPosition === 1,
      `got ${order.get("b")?.primaryKeyPosition}`);
    assert("a is the second key column (position 2)", order.get("a")?.primaryKeyPosition === 2,
      `got ${order.get("a")?.primaryKeyPosition}`);
    assert("a non-key column has position null", order.get("val")?.primaryKeyPosition === null,
      `got ${order.get("val")?.primaryKeyPosition}`);

    const declared = lower(await db.primaryKey("pk_order_probe"));
    assert("primaryKey() returns a composite key in declared order (b, a)",
      JSON.stringify(declared) === JSON.stringify(["b", "a"]), JSON.stringify(declared));

    const tableOrder = lower(await db.primaryKey("pk_table_order_probe"));
    assert("primaryKey() returns a table-order composite key in that order (x, y)",
      JSON.stringify(tableOrder) === JSON.stringify(["x", "y"]), JSON.stringify(tableOrder));

    const single = byName(await db.getColumns("pk_single_probe"));
    assert("a single-column key is flagged at position 1",
      single.get("id")?.primaryKey === true && single.get("id")?.primaryKeyPosition === 1,
      JSON.stringify(single.get("id")));
    assert("a plain column is not flagged and has position null",
      single.get("name")?.primaryKey === false && single.get("name")?.primaryKeyPosition === null,
      JSON.stringify(single.get("name")));
    const singleKey = lower(await db.primaryKey("pk_single_probe"));
    assert("primaryKey() returns the single-column key",
      JSON.stringify(singleKey) === JSON.stringify(["id"]), JSON.stringify(singleKey));

    await db.insert("pk_order_probe", { a: 1, b: 1, val: "one" });
    await db.insert("pk_order_probe", { a: 1, b: 2, val: "two" });
    await db.insert("pk_order_probe", { a: 2, b: 2, val: "three" });
    const result = await db.update("pk_order_probe", { a: 1, b: 2, val: "changed" });
    const rows = (await db.fetch<Record<string, unknown>>("SELECT a, b, val FROM pk_order_probe ORDER BY b, a", [], 10)).records;
    const seen = rows.map((r) => [r.val, Number(r.a), Number(r.b)]);
    assert("a filterless update changes exactly the keyed row",
      result.affectedRows === 1
        && JSON.stringify(seen) === JSON.stringify([["one", 1, 1], ["changed", 1, 2], ["three", 2, 2]]),
      `affectedRows=${result.affectedRows} rows=${JSON.stringify(seen)}`);
  } finally {
    await dropProbes(db);
    db.close();
  }
}

try {
  await main();
} catch (err) {
  assert("firebird primary key suite ran without error", false, (err as Error).stack ?? String(err));
}

console.log(`\n${"=".repeat(50)}`);
console.log(`  Results: \x1b[32m${pass} passed\x1b[0m, \x1b[31m${fail} failed\x1b[0m, \x1b[33m${skipped} skipped\x1b[0m`);
console.log(`${"=".repeat(50)}\n`);

exitOnceDrained(fail > 0 ? 1 : 0);
