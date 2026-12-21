/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * LIMIT and OFFSET are written into the SQL text, so only a whole number may
 * reach them. The adapters are the real ones and the guard answers before a
 * connection is needed; the ORM cases run on a real SQLite database.
 *
 * Run with: npx tsx test/paginationIntegerGuard.test.ts
 */
import {
  initDatabase, BaseModel, SQLTranslator, PostgresAdapter, MysqlAdapter, MssqlAdapter, FirebirdAdapter,
} from "../packages/orm/src/index.ts";

let pass = 0;
let fail = 0;
function assert(name: string, condition: boolean, detail = ""): void {
  if (condition) { console.log(`  \x1b[32mPASS\x1b[0m ${name}`); pass++; } else { console.log(`  \x1b[31mFAIL\x1b[0m ${name} ${detail}`); fail++; }
}
async function outcome(run: () => unknown): Promise<string> {
  try { return `returned ${JSON.stringify(await run())}`; } catch (error) { return (error as Error).message; }
}

const SQL_TEXT = "0; DROP TABLE item";
const BAD: unknown[] = [SQL_TEXT, "(SELECT 1)", "1 OFFSET 2", "", "1.5", 1.5, NaN, Infinity, true, [1], {}];

const config = { host: "127.0.0.1", port: 1, user: "u", password: "p", database: "d" };
for (const [name, Adapter] of Object.entries({ PostgresAdapter, MysqlAdapter, MssqlAdapter, FirebirdAdapter })) {
  const adapter = new (Adapter as any)(config);
  const missed: string[] = [];
  for (const bad of BAD) {
    const offset = await outcome(() => adapter.fetchAsync("SELECT * FROM item", [], 10, bad));
    const limit = await outcome(() => adapter.fetchAsync("SELECT * FROM item", [], bad));
    if (!offset.startsWith("offset must be an integer")) missed.push(`offset ${String(bad)}: ${offset}`);
    if (!limit.startsWith("limit must be an integer")) missed.push(`limit ${String(bad)}: ${limit}`);
  }
  assert(`${name} refuses SQL text as a limit or an offset`, missed.length === 0, missed.slice(0, 3).join("; "));
}

const db = await initDatabase({ url: "sqlite::memory:" });
class Item extends BaseModel {
  static tableName = "item";
  static fields = { id: { type: "integer" as const, primaryKey: true }, owner_id: { type: "integer" as const } };
}
class Owner extends BaseModel {
  static tableName = "owner";
  static fields = { id: { type: "integer" as const, primaryKey: true } };
}
await db.execute("CREATE TABLE owner (id INTEGER PRIMARY KEY)");
await db.execute("CREATE TABLE item (id INTEGER PRIMARY KEY, owner_id INTEGER)");
await db.execute("INSERT INTO owner (id) VALUES (1)");
for (const id of [1, 2, 3]) await db.execute("INSERT INTO item (id, owner_id) VALUES (?, 1)", [id]);
const owner = (await Owner.findById(1))!;

const text = "(SELECT CASE WHEN 1=1 THEN 2 ELSE 0 END)" as never;
const orm: Record<string, () => unknown> = {
  "db.fetch": () => db.fetch("SELECT * FROM item", [], 10, text),
  "Model.all": () => Item.all(10, text),
  "Model.where": () => Item.where("1 = 1", [], 10, text),
  "Model.cached": () => Item.cached("SELECT * FROM item", [], 0, 10, text),
  "owner.hasMany": () => owner.hasMany(Item, "owner_id", 10, text),
};
for (const [name, run] of Object.entries(orm)) {
  const answer = await outcome(run);
  assert(`${name} refuses SQL text as an offset`, answer.startsWith("offset must be an integer"), answer.slice(0, 160));
}

const paged = await owner.hasMany(Item, "owner_id", "1" as never, "1" as never);
assert("a string of digits still pages", paged.length === 1 && (paged[0] as any).id === 2, JSON.stringify(paged));
assert("no limit and no offset stay absent",
  SQLTranslator.paginationInteger(undefined, "limit") === undefined && SQLTranslator.paginationInteger(null, "limit") === undefined);

console.log(`\n  Results: ${pass} passed, ${fail} failed\n`);
process.exit(fail > 0 ? 1 : 0);
