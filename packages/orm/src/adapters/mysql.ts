/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * Tina4 MySQL Adapter — uses the `mysql2` package (optional peer dependency).
 *
 * Install: npm install mysql2
 * URL format: mysql://user:pass@host:port/database
 */
import { MYSQL_DIALECT, quoteIdentifierWith, tableConstraints } from "./sqlDialect.js";
import { buildDelete, buildInsertRow, buildInsertRows, buildUpdate } from "./sqlCrud.js";
import type { DatabaseAdapter, DatabaseResult, ColumnInfo, FieldDefinition } from "../types.js";
import { SQLTranslator } from "../sqlTranslator.js";
import { connectTarget, connectTimeoutMillis, driverConnectTimeoutMillis, withConnectTimeout } from "../connectTimeout.js";
import { createRequire } from "node:module";

let mysql2: any = null;

function requireMysql2(): any {
  if (mysql2) return mysql2;
  try {
    const req = createRequire(import.meta.url);
    mysql2 = req("mysql2");
    return mysql2;
  } catch {
    throw new Error(
      'MySQL adapter requires the "mysql2" package. Install one of:\n' +
        "    npm install mysql2\n" +
        "    yarn add mysql2\n" +
        "    pnpm add mysql2\n" +
        "    bun add mysql2",
    );
  }
}

export interface MysqlConfig {
  host?: string;
  port?: number;
  user?: string;
  password?: string;
  database?: string;
  connectionString?: string;
  /** Connection character set (a URL `?charset=`, ADR-0113). Absent: mysql2's default. */
  charset?: string;
}

export class MysqlAdapter implements DatabaseAdapter {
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

  constructor(private config: MysqlConfig | string) {}

  /** Connect to MySQL. Must be called before using the adapter. */
  /** ADR-0044 required adapter capability. */
  getDatabaseType(): string {
    return 'mysql';
  }

  /** MySQL identifiers are backtick-quoted; a double-quoted token is a string. */
  quoteIdentifier(name: string): string {
    return quoteIdentifierWith(name, "`", "`");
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
    const mod = requireMysql2();

    // mysql2 has its own connectTimeout (10s by default). It is set from the
    // Tina4 budget so ONE variable governs, and omitted when the bound is
    // disabled so the driver keeps exactly the behaviour it had before.
    const budgetMs = connectTimeoutMillis();
    const driverMs = driverConnectTimeoutMillis(budgetMs);
    const timeoutOption = driverMs === null ? {} : { connectTimeout: driverMs };

    const { host, port } = connectTarget(this.config, 3306);
    // createConnection() IS the arming point - mysql2 starts its connectTimeout
    // at the END OF ITS CONSTRUCTOR (base/connection.js), not inside connect() -
    // so it has to sit inside the thunk for the Tina4 clock to start first.
    let options: Record<string, unknown>;
    if (typeof this.config === "string") {
      // Parse URL: mysql://user:pass@host:port/database
      const url = new URL(this.config);
      options = {
        host: url.hostname || "localhost",
        port: url.port ? parseInt(url.port, 10) : 3306,
        user: decodeURIComponent(url.username),
        password: decodeURIComponent(url.password),
        database: url.pathname.replace(/^\//, ""),
        ...timeoutOption,
      };
    } else {
      options = {
        host: this.config.host ?? "localhost",
        port: this.config.port ?? 3306,
        user: this.config.user,
        password: this.config.password,
        database: this.config.database,
        ...(this.config.charset !== undefined ? { charset: this.config.charset } : {}),
        ...timeoutOption,
      };
    }

    const open = (tls: boolean): Promise<void> => {
      this.connection = mod.createConnection(tls ? { ...options, ssl: { rejectUnauthorized: false } } : options);
      return new Promise<void>((resolve, reject) => {
        this.connection.connect((err: Error | null) => {
          if (err) reject(err);
          else resolve();
        });
      });
    };

    await withConnectTimeout(
      // TLS whenever the server offers it, plaintext only when it does not: the
      // Python master's behaviour (mysql-connector's default). MySQL 8's
      // caching_sha2_password needs TLS or the server's RSA key for a full
      // login, and mysql2 >= 3.26 refuses to fetch that key over plaintext.
      // Tina4 never opts back in (allowPublicKeyRetrieval): a server with no
      // TLS gets the same refusal Python gives. The certificate is not checked,
      // as in Python; a server MySQL set up itself has a self-signed one.
      async () => {
        try {
          await open(true);
        } catch (err) {
          if ((err as { code?: string })?.code !== "HANDSHAKE_NO_SSL_SUPPORT") throw err;
          try { this.connection?.destroy?.(); } catch { /* already gone */ }
          await open(false);
        }
      },
      budgetMs,
      host,
      port,
      // Answered after we gave up: destroy it so the socket does not outlive the boot.
      () => { try { this.connection?.destroy?.(); } catch { /* already gone */ } },
    );
  }

  private ensureConnected(): void {
    if (!this.connection) {
      throw new Error("MySQL adapter not connected. Call connect() first.");
    }
  }

  private queryPromise(sql: string, params?: unknown[]): Promise<any> {
    return new Promise((resolve, reject) => {
      this.connection.query(sql, params ?? [], (err: Error | null, results: any) => {
        if (err) reject(err);
        else resolve(results);
      });
    });
  }

  /**
   * The readiness probe (ADR-0046): `SELECT 1` with mysql2's per-query
   * `timeout` set to the time left, so a server that never answers releases
   * the probe at the deadline. On failure the connection is destroyed: mysql2
   * cannot reuse a connection whose query timed out.
   */
  async readinessProbe(budgetMs: number): Promise<void> {
    this.ensureConnected();
    try {
      await new Promise<void>((resolve, reject) => {
        this.connection.query({ sql: "SELECT 1", timeout: Math.max(1, Math.ceil(budgetMs)) }, (err: Error | null) => {
          if (err) reject(err);
          else resolve();
        });
      });
    } catch (error) {
      try { this.connection?.destroy?.(); } catch { /* already gone */ }
      throw error;
    }
  }

  /** Translate SQL for MySQL dialect. */
  translateSql(sql: string): string {
    // MySQL uses CONCAT() instead of ||
    let translated = SQLTranslator.concatPipesToFunc(sql);
    // MySQL uses LOWER() LIKE instead of ILIKE
    translated = SQLTranslator.ilikeToLike(translated);
    // DDL: AUTOINCREMENT -> AUTO_INCREMENT and TIMESTAMP -> DATETIME (MySQL's
    // TIMESTAMP carries auto-update / 2038 surprises) so ONE portable migration
    // applies here. Both are DDL-only, so DML is untouched. Mirrors the Python
    // master's mysql.py::_translate_sql.
    translated = SQLTranslator.autoIncrementSyntax(translated, "mysql");
    translated = SQLTranslator.ddlTypes(translated, "mysql");
    return translated;
  }

  execute(sql: string, params?: unknown[]): unknown {
    throw new Error("Use executeAsync() for MySQL — async adapter requires async methods.");
  }

  executeMany(sql: string, paramsList: unknown[][]): { totalAffected: number; lastId?: number | bigint } {
    throw new Error("Use executeManyAsync() for MySQL — async adapter requires async methods.");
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
    let lastId: number | bigint | undefined;
    try {
      for (const params of paramsList) {
        const result = await this.executeAsync(sql, params) as any;
        totalAffected += result?.affectedRows ?? 1;
        if (result?.insertId) lastId = result.insertId;
      }
      if (owns) await this.commitAsync();
    } catch (e) {
      if (owns) {
        try { await this.rollbackAsync(); } catch { /* surface the original error */ }
      }
      throw e;
    }
    return { totalAffected, lastId: lastId };
  }

  async executeAsync(sql: string, params?: unknown[]): Promise<unknown> {
    this.ensureConnected();
    const translated = this.translateSql(sql);
    const result = await this.queryPromise(translated, params);
    if (result?.insertId) {
      this._lastInsertId = result.insertId;
    }
    return result;
  }

  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): T[] {
    throw new Error("Use queryAsync() for MySQL.");
  }

  async queryAsync<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]> {
    this.ensureConnected();
    const translated = this.translateSql(sql);
    const results = await this.queryPromise(translated, params);
    return Array.isArray(results) ? results as T[] : [];
  }

  fetch<T = Record<string, unknown>>(sql: string, params?: unknown[], limit?: number, skip?: number): T[] {
    throw new Error("Use fetchAsync() for MySQL.");
  }

  async fetchAsync<T = Record<string, unknown>>(sql: string, params?: unknown[], limit?: number, skip?: number): Promise<T[]> {
    // A write that returns rows (INSERT/UPDATE/DELETE ... RETURNING) runs exactly
    // as written: a LIMIT/OFFSET appended to DML is a syntax error (#133 contract).
    if (SQLTranslator.isWriteStatement(sql)) return this.queryAsync<T>(sql, params);
    limit = SQLTranslator.paginationInteger(limit, "limit");
    skip = SQLTranslator.paginationInteger(skip, "offset");
    let effectiveSql = sql;
    if (limit !== undefined) {
      effectiveSql += ` LIMIT ${limit}`;
      if (skip !== undefined && skip > 0) {
        effectiveSql += ` OFFSET ${skip}`;
      }
    }
    return this.queryAsync<T>(effectiveSql, params);
  }

  fetchOne<T = Record<string, unknown>>(sql: string, params?: unknown[]): T | null {
    throw new Error("Use fetchOneAsync() for MySQL.");
  }

  async fetchOneAsync<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T | null> {
    const rows = await this.queryAsync<T>(sql, params);
    return rows[0] ?? null;
  }

  insert(table: string, data: Record<string, unknown> | Record<string, unknown>[]): DatabaseResult {
    throw new Error("Use insertAsync() for MySQL.");
  }

  async insertAsync(table: string, data: Record<string, unknown> | Record<string, unknown>[]): Promise<DatabaseResult> {
    this.ensureConnected();
    // A list of dicts is a batch insert — one parameterised INSERT run per row via
    // executeManyAsync (ONE connection). See PostgresAdapter for the rationale;
    // without this branch a list crashed/mis-built SQL via Object.keys() on the array.
    if (Array.isArray(data)) {
      const batch = buildInsertRows(MYSQL_DIALECT, table, data);
      if (!batch) return { success: true, affectedRows: 0 };
      try {
        const result = await this.executeManyAsync(batch.sql, batch.paramsList);
        if (result.lastId !== undefined) this._lastInsertId = result.lastId;
        return { success: true, affectedRows: result.totalAffected, lastId: result.lastId };
      } catch (e) {
        return { success: false, affectedRows: 0, error: (e as Error).message };
      }
    }

    const { sql, values } = buildInsertRow(MYSQL_DIALECT, table, data);

    try {
      const result = await this.queryPromise(sql, values);
      this._lastInsertId = result.insertId ?? null;
      return {
        success: true,
        affectedRows: result.affectedRows ?? 1,
        lastId: result.insertId,
      };
    } catch (e) {
      return { success: false, affectedRows: 0, error: (e as Error).message };
    }
  }

  update(table: string, data: Record<string, unknown>, filter: Record<string, unknown>, params?: unknown[]): DatabaseResult {
    throw new Error("Use updateAsync() for MySQL.");
  }

  async updateAsync(table: string, data: Record<string, unknown>, filter: Record<string, unknown> | string, params?: unknown[]): Promise<DatabaseResult> {
    this.ensureConnected();
    // MySQL uses `?` markers natively, so a raw string filter needs no rewrite;
    // the string vs hash branch and value assembly are the shared composer's.
    const { sql, values } = buildUpdate(MYSQL_DIALECT, table, data, filter, params);

    try {
      const result = await this.queryPromise(sql, values);
      return { success: true, affectedRows: result.affectedRows ?? 0 };
    } catch (e) {
      return { success: false, affectedRows: 0, error: (e as Error).message };
    }
  }

  delete(table: string, filter: Record<string, unknown>, params?: unknown[]): DatabaseResult {
    throw new Error("Use deleteAsync() for MySQL.");
  }

  async deleteAsync(table: string, filter: Record<string, unknown> | string, params?: unknown[]): Promise<DatabaseResult> {
    this.ensureConnected();
    const { sql, values } = buildDelete(MYSQL_DIALECT, table, filter, params);

    try {
      const result = await this.queryPromise(sql, values);
      return { success: true, affectedRows: result.affectedRows ?? 0 };
    } catch (e) {
      return { success: false, affectedRows: 0, error: (e as Error).message };
    }
  }

  startTransaction(): void {
    throw new Error("Use startTransactionAsync() for MySQL.");
  }

  async startTransactionAsync(): Promise<void> {
    await this.executeAsync("START TRANSACTION");
    this._inTransaction = true;
  }

  commit(): void {
    throw new Error("Use commitAsync() for MySQL.");
  }

  async commitAsync(): Promise<void> {
    await this.executeAsync("COMMIT");
    this._inTransaction = false;
  }

  rollback(): void {
    throw new Error("Use rollbackAsync() for MySQL.");
  }

  async rollbackAsync(): Promise<void> {
    await this.executeAsync("ROLLBACK");
    this._inTransaction = false;
  }

  getTables(): string[] {
    throw new Error("Use tablesAsync() for MySQL.");
  }

  async tablesAsync(): Promise<string[]> {
    const rows = await this.queryAsync<Record<string, string>>("SHOW TABLES");
    return rows.map((r) => Object.values(r)[0]);
  }

  getColumns(table: string): ColumnInfo[] {
    throw new Error("Use columnsAsync() for MySQL.");
  }

  async columnsAsync(table: string): Promise<ColumnInfo[]> {
    // v3.13.14 (#48): a qualified name ("db.table") must back-quote each part
    // separately, otherwise the dot is read as part of one identifier.
    // MYSQL-DESCRIBE-UNPARAM: DESCRIBE takes an IDENTIFIER, not a bind parameter,
    // so each part is STRICT-quoted with embedded backticks ESCAPED (doubled) -
    // a crafted/odd name becomes ONE escaped identifier (a clean "unknown table",
    // never runnable SQL) instead of a backtick in the name closing the quote.
    const [schema, tbl] = SQLTranslator.splitSchema(table);
    const q = (part: string): string => "`" + String(part).replace(/`/g, "``") + "`";
    const target = schema ? `${q(schema)}.${q(tbl)}` : q(tbl);
    const rows = await this.queryAsync<{
      Field: string;
      Type: string;
      Null: string;
      Default: string | null;
      Key: string;
    }>(`DESCRIBE ${target}`);
    return rows.map((r) => ({
      name: r.Field,
      type: r.Type,
      nullable: r.Null === "YES",
      default: r.Default,
      primaryKey: r.Key === "PRI",
    }));
  }

  lastInsertId(): number | bigint | null {
    return this._lastInsertId;
  }

  close(): void {
    if (this.connection) {
      this.connection.end();
      this.connection = null;
    }
  }

  tableExists(name: string): boolean {
    throw new Error("Use tableExistsAsync() for MySQL.");
  }

  async tableExistsAsync(name: string): Promise<boolean> {
    // v3.13.14 (#48): MySQL's "schema" is the database. A qualified name
    // ("otherdb.table") checks that catalog; a bare name defaults to the
    // connection's current database via DATABASE().
    const [schema, tbl] = SQLTranslator.splitSchema(name);
    const rows = await this.queryAsync<Record<string, unknown>>(
      "SELECT 1 FROM information_schema.tables " +
        "WHERE table_schema = COALESCE(?, DATABASE()) AND table_name = ?",
      [schema, tbl],
    );
    return rows.length > 0;
  }

  createTable(name: string, columns: Record<string, FieldDefinition>): void {
    throw new Error("Use createTableAsync() for MySQL.");
  }

  async createTableAsync(name: string, columns: Record<string, FieldDefinition>, constraints?: string[]): Promise<void> {
    const colDefs: string[] = [];

    for (const [colName, def] of Object.entries(columns)) {
      const sqlType = fieldTypeToMysql(def);
      const parts = [`\`${colName}\` ${sqlType}`];

      if (def.primaryKey && !def.autoIncrement) parts.push("PRIMARY KEY");
      if (def.required && !def.primaryKey) parts.push("NOT NULL");
      // A json column carries no DDL DEFAULT (parity with the Python master; and
      // MySQL's native JSON type rejects a literal DEFAULT anyway). The instance
      // still gets its object/array default at construction.
      if (def.type !== "json" && def.default !== undefined && def.default !== "now") {
        parts.push(`DEFAULT ${sqlDefault(def.default)}`);
      }
      if (def.type !== "json" && def.default === "now") {
        parts.push("DEFAULT CURRENT_TIMESTAMP");
      }

      colDefs.push(parts.join(" "));
    }
    // Table-level clauses from the model (ADR-0122 FOREIGN KEY ... REFERENCES ...).
    colDefs.push(...tableConstraints(constraints));

    const sql = `CREATE TABLE IF NOT EXISTS \`${name}\` (${colDefs.join(", ")}) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`;
    await this.executeAsync(sql);
  }
}

export function fieldTypeToMysql(def: FieldDefinition): string {
  if (def.primaryKey && def.autoIncrement) {
    return "INT AUTO_INCREMENT PRIMARY KEY";
  }
  switch (def.type) {
    case "integer":
      return "INT";
    case "number":
    case "numeric":
      return "DOUBLE";
    case "decimal":
      return `DECIMAL(${def.precision ?? 10},${def.scale ?? 2})`;
    case "boolean":
      return "TINYINT(1)";
    case "datetime":
      return "DATETIME";
    case "text":
      return "TEXT";
    case "json":
      return "JSON";
    case "string":
      return def.maxLength ? `VARCHAR(${def.maxLength})` : "VARCHAR(255)";
    default:
      return "TEXT";
  }
}

function sqlDefault(value: unknown): string {
  if (typeof value === "string") return `'${value}'`;
  if (typeof value === "boolean") return value ? "1" : "0";
  return String(value);
}
