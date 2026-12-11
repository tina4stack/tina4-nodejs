/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * A Buffer bound into a SQLite BLOB column round-trips byte for byte, and
 * reads back as a Buffer.
 *
 * Guard for the PHP bug where a binary string bound as TEXT came back cut at
 * its first NUL (silent data loss). Node binds a Buffer as a BLOB, so the
 * bytes survive; this file keeps it that way. It also pins the read type:
 * node:sqlite hands a BLOB back as a bare Uint8Array, whose toString()
 * ignores an encoding and prints "0,1,255,...". The contract (Python returns
 * bytes) is the language's byte type, so Node returns a Buffer, as the pg,
 * mysql2 and mssql adapters already do.
 *
 * Node's ORM has no blob field type (Python has BlobField), so the ORM half
 * covers the read path: findById() and load() over a BLOB column.
 *
 * Real SQLite file in a temp dir, no doubles.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { BaseModel, Database, bindDatabase, closeDatabase } from "../packages/orm/src/index.ts";
import { exitOnceDrained } from "../packages/core/src/server.ts";
import { removeTempDir } from "./_tempDir.ts";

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

/** Byte equality on any Uint8Array view, so a lost byte and a wrong type fail separately. */
function sameBytes(value: unknown, expected: Buffer): boolean {
  return value instanceof Uint8Array
    && Buffer.from(value.buffer, value.byteOffset, value.byteLength).equals(expected);
}

console.log("=== SQLite BLOB bytes past a NUL ===\n");

const small = Buffer.from([0x00, 0x01, 0xff, 0x61, 0x62, 0x00, 0x63, 0x64, 0x00]);
const big = randomBytes(65536);
for (let i = 0; i < big.length; i += 7) big[i] = 0;
const payloads: Array<[string, Buffer]> = [["nul-led 9 bytes", small], ["64 KiB with NULs", big]];

class BlobNulItem extends BaseModel {
  static tableName = "blob_nul_item";
  static fields = {
    id: { type: "integer", primaryKey: true },
    data: { type: "string" },
  } as const;
}

const dir = mkdtempSync(join(tmpdir(), "tina4-blobnul-"));
let db: Database | undefined;
try {
  db = await Database.create("sqlite:///" + join(dir, "blobnul.db").split("\\").join("/"));
  await db.execute("CREATE TABLE blobs (id INTEGER PRIMARY KEY, data BLOB)");
  await db.execute("CREATE TABLE blob_nul_item (id INTEGER PRIMARY KEY, data BLOB)");

  let id = 0;
  for (const [label, payload] of payloads) {
    id++;
    console.log(`--- Database execute/fetch: ${label} ---`);
    await db.execute("INSERT INTO blobs (id, data) VALUES (?, ?)", [id, payload]);
    const one = await db.fetchOne<{ data: unknown }>("SELECT data FROM blobs WHERE id = ?", [id]);
    assert(`${label}: fetchOne returns a Buffer`, Buffer.isBuffer(one?.data), `got ${(one?.data as object)?.constructor?.name}`);
    assert(`${label}: fetchOne keeps every byte`, sameBytes(one?.data, payload),
      `length ${(one?.data as Buffer)?.length} vs ${payload.length}`);
    const rows = (await db.fetch("SELECT data FROM blobs WHERE id = ?", [id])).records as Array<{ data: unknown }>;
    assert(`${label}: fetch keeps every byte`, sameBytes(rows[0]?.data, payload));
    assert(`${label}: fetch returns a Buffer`, Buffer.isBuffer(rows[0]?.data));
    const meta = await db.fetchOne<{ t: string; n: number }>("SELECT typeof(data) AS t, length(data) AS n FROM blobs WHERE id = ?", [id]);
    assert(`${label}: stored as storage-class BLOB`, meta?.t === "blob", `got ${meta?.t}`);
    assert(`${label}: stored length is ${payload.length}`, Number(meta?.n) === payload.length, `got ${meta?.n}`);

    console.log(`--- ORM read: ${label} ---`);
    bindDatabase(db.getAdapter());
    await db.execute("INSERT INTO blob_nul_item (id, data) VALUES (?, ?)", [id, payload]);
    const found = await (BlobNulItem as any).findById(id);
    const foundData = (found as { data?: unknown } | null)?.data;
    assert(`${label}: ORM findById keeps every byte`, sameBytes(foundData, payload), `length ${(foundData as Buffer)?.length}`);
    assert(`${label}: ORM findById returns a Buffer`, Buffer.isBuffer(foundData), `got ${(foundData as object)?.constructor?.name}`);
    const loaded = new (BlobNulItem as any)();
    const ok = await loaded.load("id = ?", [id]);
    assert(`${label}: ORM load keeps every byte`, ok === true && sameBytes(loaded.data, payload));
    assert(`${label}: ORM load returns a Buffer`, Buffer.isBuffer(loaded.data));
  }

  console.log("--- Negative: plain text is untouched ---");
  await db.execute("CREATE TABLE names (id INTEGER PRIMARY KEY, name TEXT)");
  await db.execute("INSERT INTO names (id, name) VALUES (?, ?)", [1, "Zoë"]);
  const text = await db.fetchOne<{ name: unknown; t: string }>("SELECT name, typeof(name) AS t FROM names WHERE name = ?", ["Zoë"]);
  assert("text binds as TEXT and reads back as a string", text?.t === "text" && text?.name === "Zoë", JSON.stringify(text));
} catch (error) {
  fail++;
  console.log(`  \x1b[31mFAIL\x1b[0m unexpected error: ${(error as Error).stack ?? error}`);
} finally {
  if (db) await closeDatabase();
  removeTempDir(dir);
}

console.log(`\n${pass} passed, ${fail} failed`);
exitOnceDrained(fail > 0 ? 1 : 0);
