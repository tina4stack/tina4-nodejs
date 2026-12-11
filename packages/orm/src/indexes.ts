/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * Foreign key column indexes, the same way on every engine (tina4: ADR-0122).
 *
 * `createTable()` indexes every foreign key column, and generated migrations
 * write `CREATE INDEX IF NOT EXISTS` for it. PostgreSQL and SQLite understand
 * `IF NOT EXISTS` on an index; MySQL, MSSQL and Firebird don't, so there the
 * catalogue is read first and an index that already exists is left alone.
 * Port of tina4_python/database/indexes.py.
 */
import type { DatabaseAdapter } from "./types.js";
import { adapterExecute, adapterQuery, quoteIdentifier } from "./database.js";
import { fkIndexName } from "./fkIndexName.js";

export { fkIndexName };

/** Engines that accept CREATE INDEX IF NOT EXISTS. The rest get a catalogue check. */
const NATIVE_IF_NOT_EXISTS = new Set(["sqlite", "postgres", "postgresql"]);

/** `CREATE [UNIQUE] INDEX IF NOT EXISTS <name> ON <table> (...)` - the migration form. */
const CREATE_INDEX_IF_NOT_EXISTS_RE =
  /^\s*CREATE\s+(?:UNIQUE\s+)?INDEX\s+IF\s+NOT\s+EXISTS\s+(?:"([^"]+)"|\[([^\]]+)\]|`([^`]+)`|(\w+))\s+ON\s+(?:"([^"]+)"|\[([^\]]+)\]|`([^`]+)`|([\w.]+))/i;

function engineOf(db: DatabaseAdapter): string {
  return (db.getDatabaseType?.() ?? "sqlite").toLowerCase();
}

/** True when the engine's catalogue already holds `index` on `table`. */
export async function indexExists(db: DatabaseAdapter, table: string, index: string): Promise<boolean> {
  const engine = engineOf(db);
  const bare = table.split(".").pop() ?? table;
  let sql: string;
  let params: unknown[];
  if (engine === "mysql") {
    sql = "SELECT COUNT(*) AS n FROM information_schema.statistics " +
      "WHERE table_schema = DATABASE() AND table_name = ? AND index_name = ?";
    params = [bare, index];
  } else if (engine === "mssql") {
    sql = "SELECT COUNT(*) AS n FROM sys.indexes WHERE object_id = OBJECT_ID(?) AND name = ?";
    params = [table, index];
  } else if (engine === "firebird") {
    sql = "SELECT COUNT(*) AS n FROM RDB$INDICES WHERE RDB$INDEX_NAME = ?";
    params = [index.toUpperCase()];
  } else if (engine === "postgres" || engine === "postgresql") {
    sql = "SELECT COUNT(*) AS n FROM pg_indexes WHERE indexname = ?";
    params = [index.toLowerCase()];
  } else if (engine === "sqlite") {
    sql = "SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'index' AND name = ?";
    params = [index];
  } else {
    return false;   // no catalogue Tina4 can read portably (ODBC): let the engine answer
  }
  const rows = await adapterQuery<Record<string, unknown>>(db, sql, params);
  const row = rows[0];
  if (!row) return false;
  return Number(Object.values(row)[0] ?? 0) > 0;
}

/** The CREATE INDEX statement for the adapter's engine (IF NOT EXISTS where it parses). */
export function createIndexSql(db: DatabaseAdapter, index: string, table: string, column: string): string {
  const guard = NATIVE_IF_NOT_EXISTS.has(engineOf(db)) ? "IF NOT EXISTS " : "";
  return `CREATE INDEX ${guard}${index} ON ${quoteIdentifier(db, table)} (${quoteIdentifier(db, column)})`;
}

/**
 * Create `index` on `table(column)` unless it is already there.
 * Resolves true when a statement ran, false when the index already existed.
 */
export async function ensureIndex(db: DatabaseAdapter, table: string, column: string, index: string): Promise<boolean> {
  if (!NATIVE_IF_NOT_EXISTS.has(engineOf(db)) && await indexExists(db, table, index)) return false;
  await adapterExecute(db, createIndexSql(db, index, table, column));
  return true;
}

/**
 * A skip reason when a migration's `CREATE INDEX IF NOT EXISTS` names an index
 * that already exists, on an engine without `IF NOT EXISTS` for an index (MySQL,
 * MSSQL, Firebird). Null means run the statement, after `rewriteCreateIndex()`
 * has dropped the `IF NOT EXISTS`.
 */
export async function skipCreateIndex(db: DatabaseAdapter, stmt: string): Promise<string | null> {
  if (NATIVE_IF_NOT_EXISTS.has(engineOf(db))) return null;
  const m = stmt.match(CREATE_INDEX_IF_NOT_EXISTS_RE);
  if (!m) return null;
  const index = m[1] ?? m[2] ?? m[3] ?? m[4];
  const table = m[5] ?? m[6] ?? m[7] ?? m[8];
  if (await indexExists(db, table, index)) {
    return `Index ${index} already exists on ${table}, skipping CREATE INDEX`;
  }
  return null;
}

/** Drop `IF NOT EXISTS` from a CREATE INDEX on an engine that can't parse it. */
export function rewriteCreateIndex(db: DatabaseAdapter, stmt: string): string {
  if (NATIVE_IF_NOT_EXISTS.has(engineOf(db)) || !CREATE_INDEX_IF_NOT_EXISTS_RE.test(stmt)) return stmt;
  return stmt.replace(/\bIF\s+NOT\s+EXISTS\s+/i, "");
}

/** Give every foreign key column in `columns` its idx_<table>_<column> (ADR-0122). */
export async function ensureForeignKeyIndexes(db: DatabaseAdapter, table: string, columns: string[]): Promise<void> {
  for (const column of columns) await ensureIndex(db, table, column, fkIndexName(table, column));
}
