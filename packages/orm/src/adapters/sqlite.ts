/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

import { DatabaseSync } from "node:sqlite";
import { ANSI_DIALECT } from "./sqlDialect.js";
import { buildDelete, buildInsertRow, buildInsertRows, buildUpdate } from "./sqlCrud.js";
import { mkdirSync } from "node:fs";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import type { DatabaseAdapter, DatabaseResult, ColumnInfo, FieldDefinition } from "../types.js";
import { SQLTranslator } from "../sqlTranslator.js";

/** A safe-to-interpolate SQL identifier (no quoting/escaping needed). */
function isIdentifier(str: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(str);
}

/**
 * The value shape `node:sqlite` binds as a statement parameter. Mirrors the
 * module-internal `SQLInputValue` type (which is not exported from
 * `node:sqlite`, so it cannot be imported). The DatabaseAdapter interface
 * carries params as `unknown[]`; this narrows them to the bindable shape at the
 * `.run()`/`.all()`/`.get()` call sites without an `any` cast.
 */
type SqlParam = null | number | bigint | string | NodeJS.ArrayBufferView;

/**
 * Coerce adapter-level `unknown[]` params to node:sqlite's bindable shape.
 *
 * node:sqlite only binds null/number/bigint/string/ArrayBufferView and REJECTS a
 * raw JS boolean ("Provided value cannot be bound to SQLite parameter N"). SQLite
 * stores booleans as INTEGER 0/1 (fieldTypeToSQLite maps "boolean" -> INTEGER, and
 * boolean defaults already emit 1/0), so coerce here at the single bind boundary —
 * every write path (execute/query/fetchOne/insert/update/delete and ORM save())
 * funnels through this. booleans -> 0/1, Date -> ISO-8601 string, undefined -> null.
 */
function toSqlParams(params: readonly unknown[]): SqlParam[] {
  return params.map((p) => {
    if (typeof p === "boolean") return p ? 1 : 0;
    if (p === undefined) return null;
    if (p instanceof Date) return p.toISOString();
    return p as SqlParam;
  });
}

/**
 * Hand a BLOB column back as a Buffer, the byte type the pg, mysql2 and mssql
 * adapters return. node:sqlite gives a bare Uint8Array, whose toString()
 * ignores an encoding ("0,1,255,..."). Zero-copy: the Buffer views the same
 * memory. Rows are rewritten in place.
 */
function blobsAsBuffers<T>(row: T): T {
  if (row === null || typeof row !== "object") return row;
  const record = row as Record<string, unknown>;
  for (const key in record) {
    const value = record[key];
    if (value instanceof Uint8Array && !Buffer.isBuffer(value)) {
      record[key] = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
    }
  }
  return row;
}

/**
 * Whether the linked SQLite library is at least the given version.
 *
 * Used to gate `UPDATE ... RETURNING` (SQLite >= 3.35) in the atomic
 * sequence path. Memoised — the version never changes at runtime.
 */
let _sqliteVersionInfo: [number, number, number] | null = null;
function sqliteVersionAtLeast(major: number, minor: number, patch: number): boolean {
  if (_sqliteVersionInfo === null) {
    try {
      const probe = new DatabaseSync(":memory:");
      const row = probe.prepare("SELECT sqlite_version() AS v").get() as { v?: string };
      probe.close();
      const parts = String(row?.v ?? "0.0.0").split(".").map((n) => parseInt(n, 10) || 0);
      _sqliteVersionInfo = [parts[0] ?? 0, parts[1] ?? 0, parts[2] ?? 0];
    } catch {
      _sqliteVersionInfo = [0, 0, 0];
    }
  }
  const [ma, mi, pa] = _sqliteVersionInfo;
  if (ma !== major) return ma > major;
  if (mi !== minor) return mi > minor;
  return pa >= patch;
}

/**
 * Resolve a SQLite path argument against the project root (cwd).
 *
 * Matches the tina4-python + tina4-php convention:
 *   ":memory:"         → passthrough
 *   "data/app.db"      → {cwd}/data/app.db  (parent auto-created, mode 0775)
 *   "/abs/app.db"      → /abs/app.db        (NO auto-mkdir; user's responsibility)
 *   "C:/Users/app.db"  → C:/Users/app.db    (recognised as absolute on EVERY OS)
 *   "../../etc/foo.db" → REFUSED loudly (its parent escapes cwd)
 *
 * The canonical contract is ADR-0086. Two things this pins that node:path alone
 * gets wrong: a drive-letter path is absolute on POSIX too (isAbsolute does not
 * recognise it, so it would be re-rooted under cwd), and a relative path whose
 * parent escapes cwd must be REFUSED — never the silent mkdir outside the
 * project that was the root cause of the `EROFS: mkdir '/data'` crash.
 */
export function resolveSqlitePath(dbPath: string): string {
  if (dbPath === ":memory:") return dbPath;

  // A Windows drive-letter path (C:/... or C:\...) is absolute on EVERY OS.
  // node:path.isAbsolute does NOT recognise it on POSIX (it would re-root the
  // path under cwd), so recognise it explicitly for parity (ADR-0086).
  const isWindowsAbs = /^[A-Za-z]:[\\/]/.test(dbPath);
  if (isAbsolute(dbPath) || isWindowsAbs) {
    // Absolute — trust the user; never auto-mkdir (parity with the other three).
    return dbPath;
  }

  // Relative — resolve under cwd; create the parent (mode 0775) ONLY when it
  // stays inside cwd. A relative path whose parent escapes the project is
  // REFUSED loudly — never a silent mkdir outside the project.
  const cwd = resolve(process.cwd());
  const path = join(cwd, dbPath);
  const parent = dirname(path);
  const absParent = resolve(parent);
  if (absParent !== cwd && !absParent.startsWith(cwd + sep)) {
    throw new Error(
      `SQLite path "${dbPath}" resolves outside the project directory: ` +
        `"${absParent}" is not within "${cwd}". Tina4 refuses to create ` +
        `directories outside the project (ADR-0086). Use an absolute path for a ` +
        `database that lives outside the project.`,
    );
  }
  mkdirSync(parent, { recursive: true, mode: 0o775 });
  return path;
}

export class SQLiteAdapter implements DatabaseAdapter {
  private db: DatabaseSync;
  private _lastInsertId: number | bigint | null = null;

  /** ADR-0044: readable/writable native boolean. */
  autocommit = true;

  /**
   * ADR-0044 / DBA-P02: every built-in adapter can guarantee an atomic
   * multi-row batch by default. A test-only deployment representing one that
   * cannot (a standalone MongoDB without a replica set is the motivating real
   * case) sets this false so executeMany rejects BEFORE the first write.
   */
  supportsAtomicBatch = true;

  /** ADR-0044 required adapter capability. */
  getDatabaseType(): string {
    return "sqlite";
  }

  /**
   * ADR-0044 canonical lifecycle name. A genuine no-op: `node:sqlite` opens
   * the file synchronously in the constructor (see the timeout note below),
   * so by the time a caller could reach connect() the adapter is already
   * connected — repeated calls open no additional physical connection.
   */
  connect(): void {
    // Already connected by the constructor.
  }

  /**
   * TINA4_DATABASE_CONNECT_TIMEOUT DOES NOT APPLY HERE, deliberately.
   *
   * There is no connect() to bound: `node:sqlite` opens the file in this
   * SYNCHRONOUS constructor, and a synchronous call cannot be interrupted by a
   * timer on the same thread - the event loop only gets to run the timer after
   * `new DatabaseSync()` has already returned. There is also no host and no port
   * to name in a timeout error. The one case that could still block is a local
   * file on a wedged network mount, which is a kernel-level stall no JS bound
   * can reach. Stated here so the exclusion reads as a decision rather than an
   * adapter somebody forgot.
   */
  constructor(dbPath: string) {
    const resolved = resolveSqlitePath(dbPath);
    this.db = new DatabaseSync(resolved);
    this.db.exec("PRAGMA journal_mode = WAL");
    this.db.exec("PRAGMA foreign_keys = ON");
  }

  execute(sql: string, params?: unknown[]): unknown {
    const stmt = this.db.prepare(sql);
    const result = params ? stmt.run(...toSqlParams(params)) : stmt.run();
    if (result && typeof result === "object" && "lastInsertRowid" in result) {
      this._lastInsertId = result.lastInsertRowid as number | bigint;
    }
    return result;
  }

  executeMany(sql: string, paramsList: unknown[][]): DatabaseResult {
    // ADR-0044 (DBA-B01): empty input is a successful no-op — it opens no
    // transaction and performs no write.
    if (paramsList.length === 0) {
      return { success: true, affectedRows: 0 };
    }

    // ADR-0044 (DBA-B05): a ragged parameter set must fail BEFORE any durable
    // partial success — checked against the FIRST row's length generically
    // (no per-dialect placeholder parsing needed).
    const expected = paramsList[0].length;
    for (const params of paramsList) {
      if (params.length !== expected) {
        throw new Error(
          `executeMany binding count mismatch - expected ${expected} parameters, got ${params.length}`,
        );
      }
    }

    // ADR-0044 (DBA-P02): reject an unsupported multi-row batch before the
    // first write rather than risking partial durability.
    if (!this.supportsAtomicBatch && paramsList.length > 1) {
      throw new Error(
        `provider "sqlite" cannot guarantee an atomic batch write on this deployment ` +
        `(required deployment capability: a transaction-capable configuration) - ` +
        `rejected before the first write rather than risking partial durability`,
      );
    }

    const stmt = this.db.prepare(sql);
    let totalAffected = 0;
    let lastId: number | bigint | undefined;

    // Own the transaction only when not ALREADY inside one — Database#execute
    // Many (ADR-0044) already brackets ONE call to this method in its own
    // start/commit/rollback when the caller is standalone, so this must join
    // rather than double-BEGIN when called from there. Still safe to call
    // directly/standalone (a caller bypassing the facade): startTransaction()/
    // commit()/rollback() already guard on _inTransaction, exactly mirroring
    // the facade's own owns-guard.
    const owns = !this._inTransaction;
    if (owns) this.startTransaction();
    try {
      for (const params of paramsList) {
        const result = stmt.run(...toSqlParams(params));
        totalAffected += Number(result.changes);
        if (result.lastInsertRowid) {
          lastId = result.lastInsertRowid;
          this._lastInsertId = result.lastInsertRowid;
        }
      }
      if (owns) this.commit();
    } catch (e) {
      if (owns) this.rollback();
      throw e;
    }

    return { success: true, affectedRows: totalAffected, lastId };
  }

  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): T[] {
    const stmt = this.db.prepare(sql);
    const rows = params ? stmt.all(...toSqlParams(params)) : stmt.all();
    for (const row of rows) blobsAsBuffers(row);
    return rows as T[];
  }

  /**
   * Run a row-producing statement ONCE and return its rows, for
   * Database.execute(). execute()'s run() discards rows, so a SELECT or an
   * `INSERT ... RETURNING` through execute() used to lose them. A write still
   * records its last insert id, exactly as execute() does.
   */
  executeRows<T = Record<string, unknown>>(sql: string, params?: unknown[]): T[] {
    const rows = this.query<T>(sql, params);
    if (SQLTranslator.isWriteStatement(sql)) {
      const last = this.db.prepare("SELECT last_insert_rowid() AS id").get() as { id?: number | bigint } | undefined;
      if (last?.id !== undefined) this._lastInsertId = last.id;
    }
    return rows;
  }

  fetch<T = Record<string, unknown>>(sql: string, params?: unknown[], limit?: number, skip?: number): T[] {
    // A write that returns rows (INSERT/UPDATE/DELETE ... RETURNING) runs exactly
    // as written: a LIMIT/OFFSET appended to DML is a syntax error (#133 contract).
    if (SQLTranslator.isWriteStatement(sql)) return this.query<T>(sql, params);
    // SQLTranslator.appendLimit owns BOTH halves of this decision: it scrubs
    // literals and comments before asking "does the caller already have a
    // LIMIT?", and it appends on a new line so the clause can never land inside
    // a trailing `--` comment. The old inline version did neither, so
    // `WHERE label != 'LIMIT'` and a trailing `-- LIMIT 5` each returned the
    // WHOLE TABLE instead of the 100-row cap.
    const effectiveSql = SQLTranslator.appendLimit(sql, limit, skip);
    return this.query<T>(effectiveSql, params);
  }

  fetchOne<T = Record<string, unknown>>(sql: string, params?: unknown[]): T | null {
    const stmt = this.db.prepare(sql);
    const row = params ? stmt.get(...toSqlParams(params)) : stmt.get();
    return (blobsAsBuffers(row) as T) ?? null;
  }

  insert(table: string, data: Record<string, unknown> | Record<string, unknown>[]): DatabaseResult {
    if (Array.isArray(data)) {
      const batch = buildInsertRows(ANSI_DIALECT, table, data);
      if (!batch) return { success: true, affectedRows: 0 };
      const result = this.executeMany(batch.sql, batch.paramsList);
      return { success: true, affectedRows: result.affectedRows, lastId: result.lastId };
    }

    const { sql, values } = buildInsertRow(ANSI_DIALECT, table, data);

    try {
      const result = this.db.prepare(sql).run(...toSqlParams(values));
      this._lastInsertId = result.lastInsertRowid;
      return { success: true, affectedRows: Number(result.changes), lastId: result.lastInsertRowid };
    } catch (e) {
      return { success: false, affectedRows: 0, error: (e as Error).message };
    }
  }

  update(table: string, data: Record<string, unknown>, filter: Record<string, unknown> | string, params?: unknown[]): DatabaseResult {
    // The string-filter vs hash-filter branch and the value assembly live in the
    // shared composer (sqlCrud.ts); SQLite supplies only its driver execution.
    // A raw WHERE fragment carries `?` markers, which SQLite uses natively, so no
    // fragment rewrite is needed.
    const { sql, values } = buildUpdate(ANSI_DIALECT, table, data, filter, params);

    try {
      const result = this.db.prepare(sql).run(...toSqlParams(values));
      return { success: true, affectedRows: Number(result.changes) };
    } catch (e) {
      return { success: false, affectedRows: 0, error: (e as Error).message };
    }
  }

  delete(table: string, filter: Record<string, unknown> | string | Record<string, unknown>[], params?: unknown[]): DatabaseResult {
    if (Array.isArray(filter)) {
      let totalAffected = 0;
      for (const row of filter) {
        const result = this.delete(table, row);
        totalAffected += result.affectedRows;
      }
      return { success: true, affectedRows: totalAffected };
    }

    const { sql, values } = buildDelete(ANSI_DIALECT, table, filter, params);

    try {
      const result = this.db.prepare(sql).run(...toSqlParams(values));
      return { success: true, affectedRows: Number(result.changes) };
    } catch (e) {
      return { success: false, affectedRows: 0, error: (e as Error).message };
    }
  }

  private _inTransaction = false;

  startTransaction(): void {
    if (this._inTransaction) return;
    this.db.exec("BEGIN TRANSACTION");
    this._inTransaction = true;
  }

  commit(): void {
    if (!this._inTransaction) return;
    this.db.exec("COMMIT");
    this._inTransaction = false;
  }

  rollback(): void {
    if (!this._inTransaction) return;
    try {
      this.db.exec("ROLLBACK");
    } catch {
      // Rollback may fail if transaction already ended
    }
    this._inTransaction = false;
  }

  getTables(): string[] {
    const rows = this.query<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    );
    return rows.map((r) => r.name);
  }

  getColumns(table: string): ColumnInfo[] {
    // v3.13.14 (#48): a SQLite "schema" is an ATTACH alias ("extra.widget").
    // PRAGMA accepts a schema prefix when both parts are plain identifiers.
    const [schema, tbl] = SQLTranslator.splitSchema(table);
    const pragma =
      schema && isIdentifier(schema) && isIdentifier(tbl)
        ? `PRAGMA ${schema}.table_info("${tbl}")`
        : `PRAGMA table_info("${table}")`;
    const rows = this.db.prepare(pragma).all() as Array<{
      name: string; type: string; notnull: number; dflt_value: unknown; pk: number;
    }>;
    return rows.map((r) => {
      // PRAGMA table_info reports `pk` as the 1-BASED POSITION within the primary
      // key, not a boolean: a composite key gives pk=1, pk=2, ... Testing `=== 1`
      // reported only the first column of a composite key.
      const pk = Number(r.pk);
      return {
        name: r.name, type: r.type, nullable: r.notnull === 0, default: r.dflt_value, primaryKey: pk > 0,
        // ADR-0044 amendment (Feature 5 Decision 7): null for a non-key
        // column; for a composite key this IS the declared PRIMARY KEY (...)
        // order, not table-column order.
        primaryKeyPosition: pk > 0 ? pk : null,
      };
    });
  }

  lastInsertId(): number | bigint | null { return this._lastInsertId; }
  private _closed = false;

  /** ADR-0044 (DBA-L02): idempotent — node:sqlite's DatabaseSync.close()
   * throws when called on an already-closed database, so a second close()
   * must not reach it. */
  close(): void {
    if (this._closed) return;
    this.db.close();
    this._closed = true;
  }

  /**
   * Atomically increment and return the next value of a tina4_sequences row.
   *
   * DB-contract B (no duplicate primary keys under concurrency): the old
   * read-increment-read path in Database.sequenceNext() yields at every `await`
   * between the read and the write, so two concurrent async callers can read the
   * same `current_value` and return the same id. This method runs the WHOLE
   * operation — ensure-table, seed-if-absent, and the increment-and-return — as
   * ONE synchronous burst on the single shared `node:sqlite` connection. Because
   * `node:sqlite` is synchronous and JavaScript is single-threaded, no other
   * async task can interleave between the statements (there is no `await`
   * inside), so the increment is atomic and every caller gets a distinct id.
   * This is the Node analog of the Python master holding SQLiteAdapter._write_lock
   * across the whole op.
   *
   * On SQLite >= 3.35 a single `UPDATE ... SET current_value = current_value + 1
   * ... RETURNING current_value` is itself atomic and returns the new value in
   * one statement (read via prepare().all() — stmt.run() does not surface
   * RETURNING rows). Older SQLite does `UPDATE ... + 1` then `SELECT`, still
   * race-safe because both run in the same synchronous burst.
   *
   * @throws if the sequence row vanishes mid-increment (never silently returns 1).
   */
  sequenceNextSqlite(seqName: string, seedValue: number): number {
    // Ensure the sequence table exists (idempotent).
    this.db.exec(
      "CREATE TABLE IF NOT EXISTS tina4_sequences (" +
      "seq_name VARCHAR(200) NOT NULL PRIMARY KEY, " +
      "current_value INTEGER NOT NULL DEFAULT 0)",
    );
    // Race-safe seed: INSERT OR IGNORE is a no-op if the row already exists, so
    // there is never a read-then-insert gap.
    this.db.prepare(
      "INSERT OR IGNORE INTO tina4_sequences (seq_name, current_value) VALUES (?, ?)",
    ).run(seqName, seedValue);

    const supportsReturning = sqliteVersionAtLeast(3, 35, 0);
    let row: { current_value?: number | bigint } | undefined;
    if (supportsReturning) {
      // One atomic increment-and-return.
      row = this.db.prepare(
        "UPDATE tina4_sequences SET current_value = current_value + 1 " +
        "WHERE seq_name = ? RETURNING current_value",
      ).get(seqName) as { current_value?: number | bigint } | undefined;
    } else {
      // Older SQLite (< 3.35, no RETURNING): increment then read. Still
      // race-safe because both run in the same synchronous burst (no await).
      this.db.prepare(
        "UPDATE tina4_sequences SET current_value = current_value + 1 WHERE seq_name = ?",
      ).run(seqName);
      row = this.db.prepare(
        "SELECT current_value FROM tina4_sequences WHERE seq_name = ?",
      ).get(seqName) as { current_value?: number | bigint } | undefined;
    }
    if (!row || row.current_value == null) {
      throw new Error(`getNextId: sequence row '${seqName}' vanished mid-increment`);
    }
    return Number(row.current_value);
  }

  tableExists(name: string): boolean {
    // v3.13.14 (#48): a SQLite "schema" is an ATTACH alias ("extra.widget").
    // Query that database's own sqlite_master when the prefix is a plain
    // identifier; otherwise treat the whole string as a bare table name.
    const [schema, tbl] = SQLTranslator.splitSchema(name);
    const master = schema && isIdentifier(schema) ? `${schema}.sqlite_master` : "sqlite_master";
    const result = this.db
      .prepare(`SELECT name FROM ${master} WHERE type='table' AND name=?`)
      .get(tbl);
    return !!result;
  }

  createTable(name: string, columns: Record<string, FieldDefinition>, constraints: string[] = []): void {
    const colDefs: string[] = [];
    // A COMPOSITE key is declared ONCE, at table level (below). An inline
    // PRIMARY KEY per column is invalid DDL - SQLite rejects it outright with
    // "table X has more than one primary key", so a composite-key model could
    // not create its own table at all.
    const pkCols = Object.entries(columns).filter(([, d]) => d.primaryKey).map(([c]) => c);
    const composite = pkCols.length > 1;
    for (const [colName, def] of Object.entries(columns)) {
      const sqlType = fieldTypeToSQLite(def);
      const parts = [`"${colName}" ${sqlType}`];
      if (def.primaryKey && !composite) parts.push("PRIMARY KEY");
      if (def.autoIncrement) parts.push("AUTOINCREMENT");
      if (def.required && !def.primaryKey) parts.push("NOT NULL");
      // A json column carries no DDL DEFAULT (parity with the Python master): an
      // object/array default is applied per instance, not a portable SQL literal.
      if (def.type !== "json" && def.default !== undefined && def.default !== "now") parts.push(`DEFAULT ${sqlDefault(def.default)}`);
      if (def.type !== "json" && def.default === "now") parts.push("DEFAULT CURRENT_TIMESTAMP");
      colDefs.push(parts.join(" "));
    }
    if (composite) {
      colDefs.push(`PRIMARY KEY (${pkCols.map((c) => `"${c}"`).join(", ")})`);
    }
    // Table-level clauses from the model (ADR-0122 FOREIGN KEY ... REFERENCES ...).
    colDefs.push(...constraints);
    this.db.exec(`CREATE TABLE IF NOT EXISTS "${name}" (${colDefs.join(", ")})`);
  }

  getTableColumns(name: string): Array<{ name: string; type: string }> {
    return this.db.prepare(`PRAGMA table_info("${name}")`).all() as Array<{ name: string; type: string }>;
  }

  addColumn(table: string, colName: string, def: FieldDefinition): void {
    const sqlType = fieldTypeToSQLite(def);
    let sql = `ALTER TABLE "${table}" ADD COLUMN "${colName}" ${sqlType}`;
    if (def.default !== undefined && def.default !== "now") sql += ` DEFAULT ${sqlDefault(def.default)}`;
    else if (def.default === "now") sql += " DEFAULT CURRENT_TIMESTAMP";
    this.db.exec(sql);
  }
}

function fieldTypeToSQLite(def: FieldDefinition): string {
  switch (def.type) {
    case "integer": return "INTEGER";
    case "foreignKey": return "INTEGER";   // A foreignKey column holds the referenced integer key (ADR-0122).
    case "number": case "numeric": return "REAL";
    case "decimal": return `DECIMAL(${def.precision ?? 10},${def.scale ?? 2})`;
    case "boolean": return "INTEGER";
    case "datetime": return "TEXT";
    case "text": return "TEXT";
    case "json": return "TEXT";   // no native JSON type; queryable via json1
    case "string": default: return "TEXT";
  }
}

function sqlDefault(value: unknown): string {
  if (typeof value === "string") return `'${value}'`;
  if (typeof value === "boolean") return value ? "1" : "0";
  return String(value);
}
