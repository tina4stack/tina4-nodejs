/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * A declared boolean field reads back as true/false.
 *
 * SQLite has no boolean type, so a boolean column stores INTEGER 0/1, and every
 * ORM read used to hand that back as 1/0: `if (lamp.lit)` held for a lamp that
 * was off only by luck of JS truthiness, `lamp.lit === true` never held, and
 * toDict()/JSON sent 0/1 where Python sends true/false. Real SQLite, no doubles.
 * Run with: npx tsx test/ormBooleanHydration.test.ts
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BaseModel, initDatabase, closeDatabase, getAdapter } from "../packages/orm/src/index.ts";
import { exitOnceDrained } from "../packages/core/src/server.ts";

let pass = 0;
let fail = 0;
function assert(name: string, condition: boolean, detail = "") {
  if (condition) { console.log(`  \x1b[32mPASS\x1b[0m ${name}`); pass++; }
  else { console.log(`  \x1b[31mFAIL\x1b[0m ${name} ${detail}`); fail++; }
}

class BoolLamp extends BaseModel {
  static tableName = "bool_lamps";
  static fields = {
    id: { type: "integer" as const, primaryKey: true, autoIncrement: true },
    name: { type: "string" as const },
    lit: { type: "boolean" as const },
    watts: { type: "integer" as const },
  };
}

const dir = mkdtempSync(join(tmpdir(), "tina4-bool-"));
try {
  await initDatabase({ type: "sqlite", path: join(dir, "bool.db") });
  await BoolLamp.createTable();
  const on = await new BoolLamp({ name: "on", lit: true, watts: 1 }).save() as any;
  const off = await new BoolLamp({ name: "off", lit: false, watts: 0 }).save() as any;
  const unset = await new BoolLamp({ name: "unset" }).save() as any;

  console.log("=== a boolean field reads back as true or false ===");

  const raw = (await getAdapter().query("SELECT lit FROM bool_lamps WHERE id = ?", [on.id])) as any[];
  assert("SQLite really stores the boolean as 1 (precondition)", raw[0]?.lit === 1, JSON.stringify(raw));

  const foundOn = await BoolLamp.findById(on.id) as any;
  const foundOff = await BoolLamp.findById(off.id) as any;
  assert("findById reads true", foundOn.lit === true, JSON.stringify(foundOn.lit));
  assert("findById reads false", foundOff.lit === false, JSON.stringify(foundOff.lit));

  const rows = await BoolLamp.where("name IN (?, ?)", ["on", "off"], 10, 0, undefined, "id") as any[];
  assert("where reads true, false", JSON.stringify(rows.map((r) => r.lit)) === "[true,false]", JSON.stringify(rows.map((r) => r.lit)));

  const all = await BoolLamp.all(10, 0, undefined, "id") as any[];
  assert("all reads true, false and a NULL as null", JSON.stringify(all.map((r) => r.lit)) === "[true,false,null]", JSON.stringify(all.map((r) => r.lit)));

  const one = await BoolLamp.selectOne("SELECT * FROM bool_lamps WHERE name = ?", ["off"]) as any;
  assert("selectOne reads false", one.lit === false, JSON.stringify(one.lit));

  const dict = foundOff.toDict();
  assert("toDict carries false, not 0", dict.lit === false, JSON.stringify(dict));
  assert("toJson carries false, not 0", JSON.parse(foundOff.toJson()).lit === false, foundOff.toJson());

  const unsetRow = await BoolLamp.findById(unset.id) as any;
  assert("a NULL boolean stays null", unsetRow.lit === null, JSON.stringify(unsetRow.lit));

  assert("an integer field holding 1 stays the number 1", foundOn.watts === 1, JSON.stringify(foundOn.watts));
  assert("an integer field holding 0 stays the number 0", foundOff.watts === 0, JSON.stringify(foundOff.watts));

  const built = new BoolLamp({ lit: 1 }) as any;
  assert("the constructor reads 1 as true, as Python's does", built.lit === true, JSON.stringify(built.lit));

  foundOn.lit = !foundOn.lit;
  assert("a value read back saves", (await foundOn.save()) !== false);
  const reread = await BoolLamp.findById(on.id) as any;
  assert("the saved change reads back false", reread.lit === false, JSON.stringify(reread.lit));
} finally {
  await closeDatabase();
  rmSync(dir, { recursive: true, force: true });
}

console.log(`\n${"=".repeat(50)}`);
console.log(`  Results: \x1b[32m${pass} passed\x1b[0m, \x1b[31m${fail} failed\x1b[0m`);
console.log(`${"=".repeat(50)}\n`);
exitOnceDrained(fail > 0 ? 1 : 0);
