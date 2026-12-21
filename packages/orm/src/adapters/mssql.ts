/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * Tina4 MSSQL Adapter — uses the `tedious` package (optional peer dependency).
 *
 * Install: npm install tedious
 * URL format: mssql://user:pass@host:port/database
 */
import { ANSI_DIALECT, MSSQL_DIALECT, tableConstraints } from "./sqlDialect.js";
import { buildDelete, buildInsertRow, buildInsertRows, buildUpdate } from "./sqlCrud.js";
import type { DatabaseAdapter, DatabaseResult, ColumnInfo, FieldDefinition } from "../types.js";
import { SQLTranslator } from "../sqlTranslator.js";
import { Log } from "../../../core/src/index.js";
import { connectTimeoutMillis, driverConnectTimeoutMillis, withConnectTimeout } from "../connectTimeout.js";
import { createRequire } from "node:module";
import { isIP } from "node:net";

let tedious: any = null;

function requireTedious(): any {
  if (tedious) return tedious;
  try {
    const req = createRequire(import.meta.url);
    tedious = req("tedious");
    return tedious;
  } catch {
    throw new Error(
      'MSSQL adapter requires the "tedious" package. Install one of:\n' +
        "    npm install tedious\n" +
        "    yarn add tedious\n" +
        "    pnpm add tedious\n" +
        "    bun add tedious",
    );
  }
}

export interface MssqlConfig {
  host?: string;
  port?: number;
  user?: string;
  password?: string;
  database?: string;
  connectionString?: string;
  options?: Record<string, unknown>;
}

/**
 * The URL's `encrypt` / `trustServerCertificate` options (ADR-0113, already
 * checked to be `true` or `false`) as tedious options. An absent option leaves
 * the adapter's default in place.
 */
export function mssqlTlsFromOptions(options: Record<string, string>): Record<string, boolean> {
  const tls: Record<string, boolean> = {};
  for (const key of ["encrypt", "trustServerCertificate"]) {
    if (options[key] !== undefined) tls[key] = options[key] === "true";
  }
  return tls;
}

/** Hosts already warned about, so a pool or a reconnect logs one line. */
const uncheckedCertificate = new Set<string>();

/**
 * The TLS options one connection is opened with: encrypted unless the app says
 * `encrypt: false`.
 *
 * The adapter used to pass `encrypt: false`, which tells SQL Server this client
 * cannot encrypt at all, so the login and its password crossed the network in
 * clear text. The certificate is not checked unless the app asks for it: a stock
 * SQL Server presents one it signed itself, so checking by default would refuse
 * most servers. That is said once per host in the log.
 */
export function mssqlTlsDefaults(host: string, given: Record<string, unknown>): Record<string, unknown> {
  const tls: Record<string, unknown> = { encrypt: true, trustServerCertificate: true, ...given };
  if (tls.encrypt === false || tls.trustServerCertificate !== true) return tls;
  if (given.trustServerCertificate === undefined && !uncheckedCertificate.has(host)) {
    uncheckedCertificate.add(host);
    Log.warning(
      `SQL Server connection to ${host} is encrypted, but the server's certificate is not checked. `
      + "Set trustServerCertificate=false to check it, or true to accept it without this warning.",
    );
  }
  // tedious sends the host as the TLS server name, and Node refuses an IP address
  // there. The name is not compared with anything while the certificate is
  // unchecked, so an IP host gets a neutral one.
  if (isIP(host) !== 0 && tls.serverName === undefined) tls.serverName = "sqlserver";
  return tls;
}

export class MssqlAdapter implements DatabaseAdapter {
  /**
   * Postgres, MySQL and MSSQL all REQUIRE a name for a derived table, so
   * the COUNT probe in Database.countProbe wraps as
   * `FROM (sql) AS _count_query`. SQLite and Firebird leave this unset and
   * get no alias - Firebird rejects `AS` in that position.
   */
  readonly countSubqueryAlias = "_count_query";

  private connection: any = null;
  private _lastInsertId: number | bigint | null = null;
  // True between startTransactionAsync() and commit/rollback. executeManyAsync
  // uses it to decide whether IT owns the batch transaction (mirrors the Python
  // master's owns_txn guard) so it never double-BEGINs inside an explicit one.
  private _inTransaction = false;

  constructor(private config: MssqlConfig | string) {}

  /** Connect to MSSQL. Must be called before using the adapter. */
  /** ADR-0044 required adapter capability. */
  getDatabaseType(): string {
    return 'mssql';
  }

  /** ADR-0044: readable/writable native boolean. */
  autocommit = true;

  /**
   * ADR-0044 / DBA-P02: every built-in adapter can guarantee an atomic
   * multi-row batch by default. A test-only deployment representing one
   * that cannot sets this false so executeMany rejects BEFORE the first
   * write rather than risking partial durability.
   */
  supportsAtomicBatch = true;

  async connect(): Promise<void> {
    const tediousModule = requireTedious();
    const Connection = tediousModule.Connection;

    // tedious has its own connectTimeout (15s by default). It is set from the
    // Tina4 budget so ONE variable governs - otherwise a configured 60s would
    // still fail at tedious's 15s, with tedious's message, and the variable
    // would be a lie. Omitted when the bound is disabled, restoring the old 15s.
    const budgetMs = connectTimeoutMillis();
    const driverMs = driverConnectTimeoutMillis(budgetMs);
    const timeoutOption = driverMs === null ? {} : { connectTimeout: driverMs };

    let tediousConfig: any;

    if (typeof this.config === "string") {
      const parsed = this.parseUrl(this.config);
      tediousConfig = {
        server: parsed.host,
        authentication: {
          type: "default",
          options: {
            userName: parsed.user,
            password: parsed.password,
          },
        },
        options: {
          database: parsed.database,
          port: parsed.port ?? 1433,
          ...timeoutOption,
          ...mssqlTlsDefaults(parsed.host, mssqlTlsFromOptions(parsed.options)),
        },
      };
    } else {
      tediousConfig = {
        server: this.config.host ?? "localhost",
        authentication: {
          type: "default",
          options: {
            userName: this.config.user,
            password: this.config.password,
          },
        },
        options: {
          database: this.config.database,
          port: this.config.port ?? 1433,
          ...timeoutOption,
          ...mssqlTlsDefaults(this.config.host ?? "localhost", this.config.options ?? {}),
        },
      };
    }

    // Inside the thunk so the Tina4 clock starts before tedious arms its own
    // connectTimer (connection.js, at the top of its connect flow).
    await withConnectTimeout(
      () => new Promise<void>((resolve, reject) => {
        this.connection = new Connection(tediousConfig);
        this.connection.on("connect", (err: Error | null) => {
          if (err) reject(err);
          else resolve();
        });
        this.connection.connect();
      }),
      budgetMs,
      tediousConfig.server ?? "localhost",
      tediousConfig.options?.port ?? 1433,
      // Answered after we gave up: close it so the socket does not outlive the boot.
      () => { try { this.connection?.close?.(); } catch { /* already gone */ } },
    );
  }

  /**
   * `mssql://user:pass@host:port/database[?encrypt=..&trustServerCertificate=..]`.
   *
   * The query string is the URL's options (ADR-0113), never part of the
   * database name: `/tina4_test?trustServerCertificate=true` used to log in to
   * a database literally named "tina4_test?trustServerCertificate=true", which
   * SQL Server reports as "Login failed for user 'sa'". Userinfo and the
   * database name are percent-decoded, as every other URL path in Tina4 is.
   */
  private parseUrl(url: string): { host: string; port?: number; user?: string; password?: string; database?: string; options: Record<string, string> } {
    const q = url.indexOf("?");
    const base = q === -1 ? url : url.slice(0, q);
    const options: Record<string, string> = {};
    if (q !== -1) {
      for (const [k, v] of new URLSearchParams(url.slice(q + 1))) options[k] = v;
    }
    const match = base.match(/(?:mssql|sqlserver):\/\/(?:([^:]+):([^@]+)@)?([^:/]+)(?::(\d+))?\/(.+)/);
    if (match) {
      return {
        user: match[1] === undefined ? undefined : decodeURIComponent(match[1]),
        password: match[2] === undefined ? undefined : decodeURIComponent(match[2]),
        host: match[3],
        port: match[4] ? parseInt(match[4], 10) : undefined,
        database: decodeURIComponent(match[5]),
        options,
      };
    }
    return { host: "localhost", database: base, options };
  }

  private ensureConnected(): void {
    if (!this.connection) {
      throw new Error("MSSQL adapter not connected. Call connect() first.");
    }
  }

  /** Translate SQL for MSSQL dialect. */
  translateSql(sql: string): string {
    let translated = SQLTranslator.limitToTop(sql);
    translated = SQLTranslator.concatPipesToFunc(translated);
    translated = SQLTranslator.ilikeToLike(translated);
    // DDL: AUTOINCREMENT -> IDENTITY(1,1), drop IF NOT EXISTS (unsupported), and
    // TIMESTAMP -> DATETIME2 (MSSQL's TIMESTAMP is a rowversion, not a datetime)
    // so ONE portable migration applies here. Both are DDL-only, so DML is
    // untouched. Mirrors the Python master's mssql.py::_translate_sql.
    translated = SQLTranslator.autoIncrementSyntax(translated, "mssql");
    // MSSQL has BIT, not a boolean type, so bare TRUE/FALSE must become 1/0
    // (a TRUE/FALSE inside a string literal is data and is left untouched).
    // Mirrors the Python master's mssql.py::_translate_sql.
    translated = SQLTranslator.booleanToInt(translated);
    translated = SQLTranslator.ddlTypes(translated, "mssql");
    return translated;
  }

  private execSqlPromise(sql: string, params?: unknown[]): Promise<{ rows: Record<string, unknown>[]; rowCount: number }> {
    const tediousModule = requireTedious();
    const Request = tediousModule.Request;
    const TYPES = tediousModule.TYPES;

    return new Promise((resolve, reject) => {
      const rows: Record<string, unknown>[] = [];
      const request = new Request(sql, (err: Error | null, rowCount: number) => {
        if (err) reject(err);
        else resolve({ rows, rowCount });
      });

      // Add parameters
      if (params) {
        params.forEach((p, i) => {
          const paramName = `p${i}`;
          let type = TYPES.NVarChar;
          // MSSQL-BUFFER-NODE: a Buffer is raw bytes -> VarBinary. Checked FIRST so
          // it can never fall through to the NVarChar default, which applied a text
          // encoding to the bytes and corrupted every binary write.
          if (Buffer.isBuffer(p)) type = TYPES.VarBinary;
          else if (typeof p === "number") type = Number.isInteger(p) ? TYPES.Int : TYPES.Float;
          else if (typeof p === "boolean") type = TYPES.Bit;
          else if (p instanceof Date) type = TYPES.DateTime;
          request.addParameter(paramName, type, p);
        });
      }

      request.on("row", (columns: any[]) => {
        const row: Record<string, unknown> = {};
        columns.forEach((col: any) => {
          row[col.metadata.colName] = col.value;
        });
        rows.push(row);
      });

      this.connection.execSql(request);
    });
  }

  /**
   * Convert ? placeholders to @p0, @p1, ... for tedious.
   *
   * `startAt` lets a caller that has already consumed N placeholders (an UPDATE
   * whose SET values are @p0..@p{N-1}) continue the numbering into a raw WHERE
   * fragment instead of restarting at @p0.
   *
   * Only REAL placeholders are rewritten: a `?` inside a string literal, a
   * quoted identifier or a comment is left alone (tina4-python#138).
   */
  private convertPlaceholders(sql: string, startAt = 0): string {
    return SQLTranslator.replacePlaceholders(sql, (index) => `@p${startAt + index}`);
  }

  /**
   * The SQL the driver receives. With NO parameters it is sent EXACTLY as
   * written (the cross-framework contract): there is nothing to bind.
   *
   * tina4: with parameters every `?` outside a literal, quoted identifier or
   * comment is a placeholder.
   */
  private bindable(sql: string, params?: unknown[]): string {
    return params && params.length > 0 ? this.convertPlaceholders(sql) : sql;
  }

  execute(sql: string, params?: unknown[]): unknown {
    throw new Error("Use executeAsync() for MSSQL — async adapter requires async methods.");
  }

  executeMany(sql: string, paramsList: unknown[][]): { totalAffected: number; lastId?: number | bigint } {
    throw new Error("Use executeManyAsync() for MSSQL — async adapter requires async methods.");
  }

  async executeManyAsync(sql: string, paramsList: unknown[][]): Promise<{ totalAffected: number; lastId?: number | bigint }> {
    // Run the whole batch in ONE transaction so it is atomic (all-or-nothing) —
    // a bad row mid-batch rolls back the rows already inserted instead of
    // leaving a partial write. Mirrors the documented "wrapped in a transaction"
    // contract, the SQLite adapter, and the Python master's execute_many. Only
    // own the transaction when not already inside an explicit one (owns guard),
    // so a batch insert nested in a caller's startTransaction() just joins it.
    const owns = !this._inTransaction;
    if (owns) await this.startTransactionAsync();
    let totalAffected = 0;
    try {
      for (const params of paramsList) {
        await this.executeAsync(sql, params);
        totalAffected++;
      }
      if (owns) await this.commitAsync();
    } catch (e) {
      if (owns) {
        try { await this.rollbackAsync(); } catch { /* surface the original error */ }
      }
      throw e;
    }
    return { totalAffected };
  }

  async executeAsync(sql: string, params?: unknown[]): Promise<unknown> {
    this.ensureConnected();
    const translated = this.translateSql(sql);
    const converted = this.bindable(translated, params);
    return this.execSqlPromise(converted, params);
  }

  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): T[] {
    throw new Error("Use queryAsync() for MSSQL.");
  }

  async queryAsync<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]> {
    this.ensureConnected();
    const translated = this.translateSql(sql);
    const converted = this.bindable(translated, params);
    const result = await this.execSqlPromise(converted, params);
    return result.rows as T[];
  }

  fetch<T = Record<string, unknown>>(sql: string, params?: unknown[], limit?: number, skip?: number): T[] {
    throw new Error("Use fetchAsync() for MSSQL.");
  }

  async fetchAsync<T = Record<string, unknown>>(sql: string, params?: unknown[], limit?: number, skip?: number): Promise<T[]> {
    // A write that returns rows (INSERT/UPDATE/DELETE ... RETURNING) runs exactly
    // as written: a LIMIT/OFFSET appended to DML is a syntax error (#133 contract).
    if (SQLTranslator.isWriteStatement(sql)) return this.queryAsync<T>(sql, params);
    limit = SQLTranslator.paginationInteger(limit, "limit");
    skip = SQLTranslator.paginationInteger(skip, "offset");
    let effectiveSql = sql;
    if (limit !== undefined && limit > 0) {
      // MSSQL-PAGINATION-DIVERGE: ONE pagination strategy across all four
      // frameworks - OFFSET/FETCH (the modern standard, requiring an ORDER BY),
      // matching Python/PHP/Ruby. Node used to branch to `TOP n` for the first
      // page (skip 0): it returned the same window but diverged the generated SQL
      // and the `^SELECT` regex could not prefix a CTE / leading-comment / nested
      // SELECT. OFFSET/FETCH appended after the ORDER BY is uniform and robust.
      if (!/ORDER BY/i.test(effectiveSql)) {
        effectiveSql += " ORDER BY (SELECT NULL)";
      }
      effectiveSql += ` OFFSET ${skip ?? 0} ROWS FETCH NEXT ${limit} ROWS ONLY`;
    } else if (limit === 0) {
      // limit 0 == "zero rows" (the LIMIT 0 semantics the other Node adapters
      // keep). OFFSET/FETCH cannot express `FETCH NEXT 0`, so TOP 0 remains for
      // this one degenerate case only.
      effectiveSql = effectiveSql.replace(/^(\s*SELECT)\b/i, "$1 TOP 0");
    }
    return this.queryAsync<T>(effectiveSql, params);
  }

  fetchOne<T = Record<string, unknown>>(sql: string, params?: unknown[]): T | null {
    throw new Error("Use fetchOneAsync() for MSSQL.");
  }

  async fetchOneAsync<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T | null> {
    const rows = await this.queryAsync<T>(sql, params);
    return rows[0] ?? null;
  }

  insert(table: string, data: Record<string, unknown> | Record<string, unknown>[]): DatabaseResult {
    throw new Error("Use insertAsync() for MSSQL.");
  }

  async insertAsync(table: string, data: Record<string, unknown> | Record<string, unknown>[]): Promise<DatabaseResult> {
    this.ensureConnected();
    // A list of dicts is a batch insert — one parameterised INSERT run per row via
    // executeManyAsync (ONE connection). The single-row path appends SELECT
    // SCOPE_IDENTITY() to surface the id; the batch path omits it (no per-row id is
    // tracked for a batch — affectedRows == row count is what callers rely on).
    // See PostgresAdapter for the array-crash rationale this branch fixes.
    if (Array.isArray(data)) {
      // `?` placeholders — executeManyAsync -> executeAsync runs convertPlaceholders,
      // which rewrites them to @p0, @p1, ... for tedious. So the batch INSERT is
      // built with MSSQL's bracket quoting but the ANSI `?` marker.
      const batch = buildInsertRows({ quote: MSSQL_DIALECT.quote, marker: ANSI_DIALECT.marker }, table, data);
      if (!batch) return { success: true, affectedRows: 0 };
      try {
        const result = await this.executeManyAsync(batch.sql, batch.paramsList);
        if (result.lastId !== undefined) this._lastInsertId = result.lastId;
        return { success: true, affectedRows: result.totalAffected, lastId: result.lastId };
      } catch (e) {
        return { success: false, affectedRows: 0, error: (e as Error).message };
      }
    }

    // startAt 0: MSSQL BINDS by the marker name, so @p must start where the
    // binding loop starts. Shifting to 1 would name parameters that do not exist.
    const { sql, values } = buildInsertRow(MSSQL_DIALECT, table, data, "; SELECT SCOPE_IDENTITY() AS id", { startAt: 0 });

    try {
      const result = await this.execSqlPromise(sql, values);
      const id = result.rows[0]?.id as number ?? null;
      if (id !== null) this._lastInsertId = id;
      return {
        success: true,
        // A single-object insert affects exactly one row. Do NOT use
        // result.rowCount here: the statement is "INSERT ...; SELECT
        // SCOPE_IDENTITY()", and tedious sums the row counts of BOTH statements
        // (1 for the INSERT + 1 for the SELECT), which reported affectedRows=2.
        affectedRows: 1,
        lastId: id ?? undefined,
      };
    } catch (e) {
      return { success: false, affectedRows: 0, error: (e as Error).message };
    }
  }

  update(table: string, data: Record<string, unknown>, filter: Record<string, unknown>, params?: unknown[]): DatabaseResult {
    throw new Error("Use updateAsync() for MSSQL.");
  }

  async updateAsync(table: string, data: Record<string, unknown>, filter: Record<string, unknown> | string, params?: unknown[]): Promise<DatabaseResult> {
    this.ensureConnected();
    // @pN markers name from 0 (MSSQL binds by name); the WHERE markers continue
    // past the SET values. A raw string filter's `?` are rewritten to @pN via
    // convertPlaceholders at the correct start position.
    const { sql, values } = buildUpdate(MSSQL_DIALECT, table, data, filter, params, {
      startAt: 0,
      convertFragment: (fragment, startAt) => this.convertPlaceholders(fragment, startAt),
    });

    try {
      const result = await this.execSqlPromise(sql, values);
      return { success: true, affectedRows: result.rowCount };
    } catch (e) {
      return { success: false, affectedRows: 0, error: (e as Error).message };
    }
  }

  delete(table: string, filter: Record<string, unknown>, params?: unknown[]): DatabaseResult {
    throw new Error("Use deleteAsync() for MSSQL.");
  }

  async deleteAsync(table: string, filter: Record<string, unknown> | string, params?: unknown[]): Promise<DatabaseResult> {
    this.ensureConnected();
    // bindable() rewrites a raw fragment's `?` to @pN only when params are bound
    // (truncate() passes "1 = 1" with none). A hash filter numbers @pN from 0.
    const { sql, values } = buildDelete(MSSQL_DIALECT, table, filter, params, {
      startAt: 0,
      convertFragment: (fragment) => this.bindable(fragment, params),
    });

    try {
      const result = await this.execSqlPromise(sql, values);
      return { success: true, affectedRows: result.rowCount };
    } catch (e) {
      return { success: false, affectedRows: 0, error: (e as Error).message };
    }
  }

  startTransaction(): void {
    throw new Error("Use startTransactionAsync() for MSSQL.");
  }

  async startTransactionAsync(): Promise<void> {
    // Use tedious's NATIVE transaction API, NOT a raw "BEGIN TRANSACTION" via
    // execSql: every adapter statement runs through sp_executesql (an RPC), and
    // SQL Server forbids changing @@TRANCOUNT inside an sp_executesql call, so a
    // raw BEGIN raised "Transaction count ... mismatching BEGIN and COMMIT".
    // beginTransaction manages the transaction at the TDS protocol level, so the
    // INSERTs inside it commit/rollback atomically.
    await new Promise<void>((resolve, reject) => {
      this.connection.beginTransaction((err: Error | null) => (err ? reject(err) : resolve()));
    });
    this._inTransaction = true;
  }

  commit(): void {
    throw new Error("Use commitAsync() for MSSQL.");
  }

  // With no transaction open, commit and rollback are no-ops: SQL Server refuses
  // a COMMIT with none ("no corresponding BEGIN TRANSACTION"), so the ordinary
  // "write, then db.commit()" sequence threw on MSSQL alone. Every statement
  // outside a transaction already auto-committed; the Python master (pymssql),
  // PHP and Ruby all treat it as nothing to do.
  async commitAsync(): Promise<void> {
    if (!this._inTransaction) return;
    await new Promise<void>((resolve, reject) => {
      this.connection.commitTransaction((err: Error | null) => (err ? reject(err) : resolve()));
    });
    this._inTransaction = false;
  }

  rollback(): void {
    throw new Error("Use rollbackAsync() for MSSQL.");
  }

  async rollbackAsync(): Promise<void> {
    if (!this._inTransaction) return;
    await new Promise<void>((resolve, reject) => {
      this.connection.rollbackTransaction((err: Error | null) => (err ? reject(err) : resolve()));
    });
    this._inTransaction = false;
  }

  getTables(): string[] {
    throw new Error("Use tablesAsync() for MSSQL.");
  }

  async tablesAsync(): Promise<string[]> {
    const rows = await this.queryAsync<{ TABLE_NAME: string }>(
      "SELECT TABLE_NAME FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_TYPE = 'BASE TABLE'",
    );
    return rows.map((r) => r.TABLE_NAME);
  }

  getColumns(table: string): ColumnInfo[] {
    throw new Error("Use columnsAsync() for MSSQL.");
  }

  async columnsAsync(table: string): Promise<ColumnInfo[]> {
    // v3.13.14 (#48): honour a schema-qualified name ("dbo.widget"); a bare
    // name matches in any schema (NULL guard skips the schema filter).
    const [schema, tbl] = SQLTranslator.splitSchema(table);
    const rows = await this.queryAsync<{
      COLUMN_NAME: string;
      DATA_TYPE: string;
      IS_NULLABLE: string;
      COLUMN_DEFAULT: string | null;
      is_primary: number;
    }>(
      `SELECT c.COLUMN_NAME, c.DATA_TYPE, c.IS_NULLABLE, c.COLUMN_DEFAULT,
              CASE WHEN pk.COLUMN_NAME IS NOT NULL THEN 1 ELSE 0 END AS is_primary
       FROM INFORMATION_SCHEMA.COLUMNS c
       LEFT JOIN (
         SELECT ku.COLUMN_NAME
         FROM INFORMATION_SCHEMA.TABLE_CONSTRAINTS tc
         JOIN INFORMATION_SCHEMA.KEY_COLUMN_USAGE ku
           ON tc.CONSTRAINT_NAME = ku.CONSTRAINT_NAME
         WHERE tc.TABLE_NAME = ? AND (? IS NULL OR tc.TABLE_SCHEMA = ?)
           AND tc.CONSTRAINT_TYPE = 'PRIMARY KEY'
       ) pk ON c.COLUMN_NAME = pk.COLUMN_NAME
       WHERE c.TABLE_NAME = ? AND (? IS NULL OR c.TABLE_SCHEMA = ?)
       ORDER BY c.ORDINAL_POSITION`,
      [tbl, schema, schema, tbl, schema, schema],
    );
    return rows.map((r) => ({
      name: r.COLUMN_NAME,
      type: r.DATA_TYPE,
      nullable: r.IS_NULLABLE === "YES",
      default: r.COLUMN_DEFAULT,
      // Same hole PostgreSQL had: hardcoded false meant primaryKey(table)
      // introspected NOTHING on SQL Server, so the feature-4 filterless-write
      // guard rejected every PK-keyed update. Ported from the Python master.
      primaryKey: Number(r.is_primary) === 1,
    }));
  }

  lastInsertId(): number | bigint | null {
    return this._lastInsertId;
  }

  close(): void {
    if (this.connection) {
      this.connection.close();
      this.connection = null;
    }
  }

  tableExists(name: string): boolean {
    throw new Error("Use tableExistsAsync() for MSSQL.");
  }

  async tableExistsAsync(name: string): Promise<boolean> {
    // v3.13.14 (#48): honour a schema-qualified name ("dbo.widget"); a bare
    // name matches in any schema (NULL guard skips the schema filter).
    const [schema, tbl] = SQLTranslator.splitSchema(name);
    const rows = await this.queryAsync<{ cnt: number }>(
      "SELECT COUNT(*) AS cnt FROM INFORMATION_SCHEMA.TABLES " +
        "WHERE TABLE_NAME = ? AND (? IS NULL OR TABLE_SCHEMA = ?)",
      [tbl, schema, schema],
    );
    return (rows[0]?.cnt ?? 0) > 0;
  }

  createTable(name: string, columns: Record<string, FieldDefinition>): void {
    throw new Error("Use createTableAsync() for MSSQL.");
  }

  async createTableAsync(name: string, columns: Record<string, FieldDefinition>, constraints?: string[]): Promise<void> {
    const colDefs: string[] = [];

    for (const [colName, def] of Object.entries(columns)) {
      const sqlType = fieldTypeToMssql(def);
      const parts = [`[${colName}] ${sqlType}`];

      if (def.primaryKey && !def.autoIncrement) parts.push("PRIMARY KEY");
      if (def.required && !def.primaryKey) parts.push("NOT NULL");
      // A json column carries no DDL DEFAULT (parity with the Python master): an
      // object/array default is applied per instance, not a portable SQL literal.
      if (def.type !== "json" && def.default !== undefined && def.default !== "now") {
        parts.push(`DEFAULT ${sqlDefault(def.default)}`);
      }
      if (def.type !== "json" && def.default === "now") {
        parts.push("DEFAULT GETDATE()");
      }

      colDefs.push(parts.join(" "));
    }
    // Table-level clauses from the model (ADR-0122 FOREIGN KEY ... REFERENCES ...).
    colDefs.push(...tableConstraints(constraints));

    // MSSQL doesn't have IF NOT EXISTS — use conditional DDL
    const sql = `IF NOT EXISTS (SELECT * FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_NAME = '${name}') CREATE TABLE [${name}] (${colDefs.join(", ")})`;
    await this.executeAsync(sql);
  }
}

export function fieldTypeToMssql(def: FieldDefinition): string {
  if (def.primaryKey && def.autoIncrement) {
    return "INT IDENTITY(1,1) PRIMARY KEY";
  }
  switch (def.type) {
    case "integer":
      return "INT";
    case "number":
    case "numeric":
      return "FLOAT";
    case "decimal":
      return `DECIMAL(${def.precision ?? 10},${def.scale ?? 2})`;
    case "boolean":
      return "BIT";
    case "datetime":
      return "DATETIME";
    case "text":
      return "NTEXT";
    case "json":
      return "NVARCHAR(MAX)";   // MSSQL stores JSON text; its JSON functions read NVARCHAR
    case "string":
      return def.maxLength ? `NVARCHAR(${def.maxLength})` : "NVARCHAR(255)";
    default:
      return "NVARCHAR(MAX)";
  }
}

function sqlDefault(value: unknown): string {
  if (typeof value === "string") return `'${value}'`;
  if (typeof value === "boolean") return value ? "1" : "0";
  return String(value);
}
