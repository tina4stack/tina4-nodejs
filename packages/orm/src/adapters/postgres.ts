/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * Tina4 PostgreSQL Adapter — uses the `pg` package (optional peer dependency).
 *
 * Install: npm install pg @types/pg
 * URL format: postgresql://user:pass@host:port/database
 */
import { ANSI_DIALECT, POSTGRES_DIALECT, tableConstraints } from "./sqlDialect.js";
import { buildDelete, buildInsertRow, buildInsertRows, buildUpdate } from "./sqlCrud.js";
import type { ConnectHook, DatabaseAdapter, DatabaseResult, ColumnInfo, FieldDefinition } from "../types.js";
import { reconnectRetryEnabled, runConnectHooks } from "../reconnect.js";
import { SQLTranslator } from "../sqlTranslator.js";
import { connectTarget, connectTimeoutMillis, driverConnectTimeoutMillis, withConnectTimeout } from "../connectTimeout.js";

import { createRequire } from "node:module";
import { readFileSync } from "node:fs";

let pg: typeof import("pg") | null = null;
let typeParsersRegistered = false;

function requirePg(): typeof import("pg") {
  if (pg) return pg;
  try {
    const req = createRequire(import.meta.url);
    pg = req("pg");
    registerTypeParsers(pg!);
    return pg!;
  } catch {
    throw new Error(
      'PostgreSQL adapter requires the "pg" package. Install one of:\n' +
        "    npm install pg\n" +
        "    yarn add pg\n" +
        "    pnpm add pg\n" +
        "    bun add pg",
    );
  }
}

/**
 * Register global pg type parsers so int8 and numeric/decimal columns decode to
 * JS numbers instead of strings. node-postgres returns int8 (OID 20) and
 * numeric (OID 1700) as strings by default to preserve full precision; Python,
 * Ruby and PHP all return native numerics for aggregates (SUM, AVG, COUNT, …),
 * so this brings Node to cross-framework parity. count() and getNextId() already
 * coerce via Number(), so this is purely additive for them.
 *
 * PRECISION CAVEAT: values beyond Number.MAX_SAFE_INTEGER (2^53 - 1) lose
 * precision when coerced to a JS double. That is the accepted trade-off for
 * parity — Python and Ruby return native numerics (and lose precision the same
 * way for floats) too. Applications that need exact 64-bit/arbitrary-precision
 * values should select the column with an explicit ::text cast.
 *
 * Idempotent — registration runs once per process.
 */
function registerTypeParsers(pgModule: typeof import("pg")): void {
  if (typeParsersRegistered) return;
  const types = pgModule.types ?? (pgModule as any).default?.types;
  if (!types?.setTypeParser) return;
  // OID 20  = int8 (bigint)  → Number  (NULL passes through untouched by pg)
  types.setTypeParser(20, (v: string) => Number(v));
  // OID 1700 = numeric / decimal → parseFloat
  types.setTypeParser(1700, (v: string) => parseFloat(v));
  typeParsersRegistered = true;
}

export interface PostgresConfig {
  host?: string;
  port?: number;
  user?: string;
  password?: string;
  database?: string;
  connectionString?: string;
  /** node-postgres TLS: false for none, or tls.connect options. */
  ssl?: boolean | { rejectUnauthorized: boolean; ca?: string; checkServerIdentity?: () => undefined };
  application_name?: string;
}

/**
 * The URL query options (ADR-0113) as node-postgres config, with libpq's meaning.
 *
 *   sslmode=disable      no TLS
 *   sslmode=require      TLS, certificate not verified - unless sslrootcert is
 *                        given, when libpq verifies the CA (verify-ca)
 *   sslmode=verify-ca    TLS, certificate chain verified, host name not
 *   sslmode=verify-full  TLS, chain and host name verified
 *   sslrootcert=<file>   the CA bundle for verification
 *   application_name     reported by the server for the session
 *
 * `allow` / `prefer` and every other libpq keyword are refused by
 * postgresOptions() before this runs: pg cannot fall back between TLS and plain
 * text, and it would silently ignore a keyword it does not know.
 */
export function postgresConfigFromOptions(options: Record<string, string>): Partial<PostgresConfig> {
  const config: Partial<PostgresConfig> = {};
  if (options.application_name !== undefined) config.application_name = options.application_name;
  const ca = options.sslrootcert !== undefined ? readFileSync(options.sslrootcert, "utf-8") : undefined;
  let mode = options.sslmode;
  if (mode === "require" && ca !== undefined) mode = "verify-ca";
  if (mode === "disable") config.ssl = false;
  else if (mode === "require") config.ssl = { rejectUnauthorized: false };
  else if (mode === "verify-ca") config.ssl = { rejectUnauthorized: true, ca, checkServerIdentity: () => undefined };
  else if (mode === "verify-full") config.ssl = { rejectUnauthorized: true, ca };
  return config;
}

export class PostgresAdapter implements DatabaseAdapter {
  /**
   * Postgres, MySQL and MSSQL all REQUIRE a name for a derived table, so
   * the COUNT probe in Database.countProbe wraps as
   * `FROM (sql) AS _count_query`. SQLite and Firebird leave this unset and
   * get no alias - Firebird rejects `AS` in that position.
   */
  readonly countSubqueryAlias = "_count_query";

  private client: InstanceType<typeof import("pg").Client> | null = null;
  // string is included for non-integer primary keys: a UUID PK (the common
  // `id uuid PRIMARY KEY DEFAULT gen_random_uuid()` shape) returns its id as a
  // 36-char string via RETURNING, not a SERIAL integer (#256).
  private _lastInsertId: number | bigint | string | null = null;
  // True between startTransactionAsync() and commit/rollback. executeManyAsync
  // uses it to decide whether IT owns the batch transaction (mirrors the Python
  // master's owns_txn guard) so it never double-BEGINs inside an explicit one.
  private _inTransaction = false;

  constructor(private config: PostgresConfig | string) {}

  /** Connect to PostgreSQL. Must be called before using the adapter. */
  /** ADR-0044 required adapter capability. */
  getDatabaseType(): string {
    return 'postgres';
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
    const pgModule = requirePg();
    const Client = pgModule.Client ?? (pgModule as any).default?.Client;

    // pg's own connectionTimeoutMillis defaults to 0 - no timeout at all - so
    // without this a server that accepts and never completes the startup
    // handshake hangs the boot forever. Omitted entirely when the bound is
    // disabled, which restores exactly the old (unbounded) behaviour.
    const budgetMs = connectTimeoutMillis();
    const driverMs = driverConnectTimeoutMillis(budgetMs);
    const timeoutOption = driverMs === null ? {} : { connectionTimeoutMillis: driverMs };

    const { host, port } = connectTarget(this.config, 5432);
    // Everything that touches pg lives inside the thunk so the Tina4 clock
    // starts before pg arms its own timer (client.js `_connect`, cleared only at
    // ReadyForQuery - so the knob covers the whole handshake, not just the TCP).
    await withConnectTimeout(
      () => {
        this.client = typeof this.config === "string"
          ? new Client({ connectionString: this.config, ...timeoutOption })
          : new Client({ ...this.config, ...timeoutOption });
        // pg emits an async 'error' event when the server drops the link
        // (failover, idle reap, pg_terminate_backend). With no listener Node
        // throws it as an uncaught exception and crashes the process, so absorb
        // it and mark the link dead - the next statement rebuilds it (#236/#242).
        //
        // Bound to THIS client: a late event from a client already replaced must
        // not mark the new one dead. A drop learned here, before any statement
        // failed, has not been reported to the caller (ADR-0110).
        const client = this.client;
        (client as unknown as NodeJS.EventEmitter).on("error", () => {
          if (this.client !== client) return;
          if (!this.connectionIsDead) this.droppedUnreported = true;
          this.connectionIsDead = true;
        });
        return this.client!.connect();
      },
      budgetMs,
      host,
      port,
      // Answered after we gave up: end it so the socket does not outlive the boot.
      () => { void Promise.resolve(this.client?.end()).catch(() => { /* already gone */ }); },
    );
  }

  // NOTE: a plain runtime guard, not an `asserts this is ...` predicate. A
  // type-narrowing predicate that re-declares the private `client` member
  // intersects the class with a structural literal and collapses `this` to
  // `never` (TS treats the private brand as unsatisfiable). The non-null
  // `this.client!` assertions at the (already-guarded) call sites carry the
  // narrowing instead, so behaviour is unchanged.
  private ensureConnected(): void {
    if (!this.client) {
      throw new Error("PostgreSQL adapter not connected. Call connect() first.");
    }
  }

  // ── Reconnect after a dropped link (parity with the Python master, #236/#242) ──
  // pg's Client does not reconnect itself: once the server drops the link it must
  // be rebuilt. A statement that hits a dropped link reconnects and retries once
  // when nothing uncommitted went down with it; inside an explicit transaction the
  // error surfaces. A reconnect that itself fails leaves the link dead (not null-
  // guarded away), so the NEXT statement retries and recovers once a server returns.
  private connectionIsDead = false;
  /**
   * The server dropped the link and pg reported it through its 'error' event,
   * before any statement failed - so the caller has not heard about it.
   */
  private droppedUnreported = false;

  private isConnectionError(e: unknown): boolean {
    const msg = e instanceof Error ? e.message : String(e);
    return /connection terminated|terminating connection|server closed the connection|encountered a connection error|connection closed|not queryable|ECONNRESET|EPIPE|socket hang up/i.test(msg);
  }

  /** The owning Database's connect hooks, replayed after a reconnect (ADR-0110). */
  private connectHooks: ConnectHook[] = [];
  /** True from a reconnect until its connect hooks ran on the new connection. */
  private hooksOwed = false;

  useConnectHooks(hooks: ConnectHook[]): void {
    this.connectHooks = hooks;
  }

  private async reconnect(): Promise<void> {
    // end() on a dropped socket can HANG, so fire-and-forget it (the same
    // pattern connect() uses for its own timeout cleanup) rather than await it.
    void Promise.resolve(this.client?.end()).catch(() => { /* already gone */ });
    this.client = null;
    this.connectionIsDead = false;
    this.droppedUnreported = false;
    this.hooksOwed = true;
    await this.connect(); // rebuilds this.client from the stored config
    console.warn("  PostgreSQL connection was closed by the server - reconnected.");
    await this.replayConnectHooks();
  }

  /**
   * Run the connect hooks on a connection a reconnect just opened, before any
   * statement runs on it: session state (SET, set_config) does not survive a
   * reconnect otherwise (ADR-0110, tina4-python#337). A hook that fails drops
   * the new connection again, so the next statement reconnects and replays them
   * afresh instead of running on a session without its state.
   */
  private async replayConnectHooks(): Promise<void> {
    if (!this.hooksOwed) return;
    try {
      await runConnectHooks(this, this.connectHooks);
    } catch (err) {
      void Promise.resolve(this.client?.end()).catch(() => { /* already gone */ });
      this.client = null;
      throw err;
    }
    this.hooksOwed = false;
  }

  /**
   * The SERVER's transaction status from the last ReadyForQuery - a local read.
   * A transaction opened with raw SQL ("BEGIN") leaves _inTransaction false but
   * is not idle here, so a drop then is never retried alone (ADR-0110).
   */
  private serverIdle(): boolean {
    const client = this.client as unknown as { getTransactionStatus?: () => string | null; _txStatus?: string | null } | null;
    if (!client) return true;
    const status = typeof client.getTransactionStatus === "function" ? client.getTransactionStatus() : client._txStatus;
    return status === "I" || status === null || status === undefined;
  }

  private async ensureLiveConnection(): Promise<void> {
    if (!this._inTransaction && (this.client === null || this.connectionIsDead)) {
      // A drop the caller never heard about (pg's 'error' event on an idle
      // link) follows the same rule as one a statement hits (ADR-0110): with
      // uncommitted work on the old link (a raw BEGIN), or with
      // TINA4_DB_RECONNECT_RETRY=false, the link heals but this statement is
      // not run, so it cannot run silently on a session without its state.
      const unreported = this.droppedUnreported;
      const idle = this.serverIdle();
      await this.reconnect();
      if (unreported && (!idle || !reconnectRetryEnabled())) {
        throw new Error(
          "PostgreSQL connection was closed by the server; reconnected, but the statement was not run " +
            (idle ? "(TINA4_DB_RECONNECT_RETRY=false)" : "(a transaction was open on the dropped connection)"),
        );
      }
    }
  }

  private async runQuery(sql: string, params?: unknown[]): Promise<import("pg").QueryResult> {
    await this.ensureLiveConnection();
    this.ensureConnected();
    // Read before the statement: once the link is gone the status is unknown.
    const idle = this.serverIdle();
    try {
      return await this.client!.query(sql, params);
    } catch (e) {
      if (!this.isConnectionError(e)) throw e;   // a genuine SQL error
      this.connectionIsDead = true;              // a later statement rebuilds the link
      this.droppedUnreported = false;            // this error reaches the caller
      if (this._inTransaction) throw e;          // the caller owns the open transaction
      if (!idle || !reconnectRetryEnabled()) {
        // Uncommitted work went down with the old link (a raw BEGIN), or
        // TINA4_DB_RECONNECT_RETRY=false: heal the link now, but the caller
        // sees the error - nothing is re-run on its own (ADR-0110).
        try { await this.reconnect(); } catch { /* the next statement retries the reconnect */ }
        throw e;
      }
      await this.reconnect();                    // nothing uncommitted: heal and retry once
      return await this.client!.query(sql, params);
    }
  }

  /**
   * The readiness probe (ADR-0046): `SELECT 1` with pg's per-query
   * `query_timeout` set to the time left, so a server that accepted the
   * statement and never answers releases the probe AT the deadline. A link the
   * server dropped is rebuilt first, its connect bounded the same way
   * (connectTimeoutMillis reads the readiness deadline). On any failure the
   * link is ended and marked dead: a query pg gave up on may still be answered
   * later, and the next statement must not read that answer as its own.
   */
  async readinessProbe(budgetMs: number): Promise<void> {
    try {
      await this.ensureLiveConnection();
      this.ensureConnected();
      await this.client!.query({ text: "SELECT 1", query_timeout: Math.max(1, Math.ceil(budgetMs)) } as any);
    } catch (error) {
      this.connectionIsDead = true;
      const client = this.client as unknown as { end(): Promise<void>; connection?: { stream?: { destroy?(): void } } } | null;
      if (client) {
        void Promise.resolve(client.end()).catch(() => { /* already gone */ });
        client.connection?.stream?.destroy?.(); // end() waits on a peer that may never answer
      }
      throw error;
    }
  }

  // Transaction control (BEGIN/COMMIT/ROLLBACK) runs RAW - no reconnect, no
  // pre-heal. A failed BEGIN/COMMIT/ROLLBACK must surface so the connection-pool
  // layer can discard the connection and restore capacity; reconnecting or
  // retrying here would mask that failure (databasePoolIsolation contract).
  // Dropped-link recovery stays on the DATA path (runQuery): the next data
  // statement heals the link.
  private async rawQuery(sql: string): Promise<void> {
    this.ensureConnected();
    await this.client!.query(sql);
  }

  /** Convert ? placeholders to $1, $2, ... for pg. */
  /** Ensure bytea columns are Buffer (already the case with pg). No-op guard. */
  private decodeBlobs<T>(row: T): T {
    // pg npm returns bytea as Buffer — already raw bytes. No conversion needed.
    return row;
  }

  // `startAt` lets a caller that has already consumed N placeholders (an UPDATE
  // whose SET values are $1..$N) continue the numbering into a raw WHERE
  // fragment instead of restarting at $1.
  //
  // Only REAL placeholders are rewritten: a `?` inside a string literal (incl.
  // E'...' and $$...$$), a quoted identifier or a comment is left alone. A plain
  // text replace bound `SELECT 'why?' AS v, ? AS n`'s parameter INTO the
  // literal and left the real marker unbound (tina4-python#138).
  private convertPlaceholders(sql: string, startAt = 1): string {
    return SQLTranslator.replacePlaceholders(sql, (index) => `$${startAt + index}`);
  }

  /**
   * The SQL the driver receives. With NO parameters it is sent EXACTLY as
   * written (the cross-framework contract): there is nothing to bind, and the
   * rewrite would turn PostgreSQL's jsonb operators `?`, `?|` and `?&` into
   * unbound markers.
   *
   * tina4: with parameters every `?` outside a literal, quoted identifier or
   * comment is a placeholder - use jsonb_exists(), jsonb_exists_any() or
   * jsonb_exists_all() instead of the `?`, `?|` or `?&` operators.
   */
  private bindable(sql: string, params?: unknown[]): string {
    const translated = this.translateSql(sql);
    return params && params.length > 0 ? this.convertPlaceholders(translated) : translated;
  }

  /**
   * Normalise an `id` column value (typed `unknown` because pg row values are
   * `unknown`) into the shape `_lastInsertId` / `DatabaseResult.lastId`
   * expect. At runtime PG returns numeric PKs as number/bigint (the int8/numeric
   * type parsers above coerce them to Number); a numeric string is coerced to a
   * number so the SERIAL path always returns the integer id.
   *
   * A non-numeric string id — the UUID PK case (`id uuid PRIMARY KEY DEFAULT
   * gen_random_uuid()`) returned via RETURNING — is preserved as-is so the
   * insert surfaces the actual id instead of null (#256). null/undefined/empty
   * still become null.
   */
  private normalizeId(value: unknown): number | bigint | string | null {
    if (typeof value === "number" || typeof value === "bigint") return value;
    if (typeof value === "string" && value.trim() !== "") {
      return Number.isNaN(Number(value)) ? value : Number(value);
    }
    return null;
  }

  execute(sql: string, params?: unknown[]): unknown {
    const convertedSql = this.convertPlaceholders(sql);
    // pg client methods are async — we store a promise-based wrapper
    // Since the interface is sync, we provide executeAsync for real usage
    throw new Error("Use executeAsync() for PostgreSQL — async adapter requires async methods.");
  }

  executeMany(sql: string, paramsList: unknown[][]): { totalAffected: number; lastId?: number | bigint } {
    throw new Error("Use executeManyAsync() for PostgreSQL — async adapter requires async methods.");
  }

  /** Async executeMany for real usage. */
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
        const result = await this.executeAsync(sql, params);
        totalAffected++;
        if (result && typeof result === "object" && "lastId" in (result as any)) {
          lastId = (result as any).lastId;
        }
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

  /** Async execute for real usage. */
  async executeAsync(sql: string, params?: unknown[]): Promise<unknown> {
    const convertedSql = this.bindable(sql, params);
    const result = await this.runQuery(convertedSql, params);
    if (result.rows?.[0]?.id !== undefined) {
      this._lastInsertId = this.normalizeId(result.rows[0].id);
    }
    return result;
  }

  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): T[] {
    throw new Error("Use queryAsync() for PostgreSQL — async adapter requires async methods.");
  }

  /** Async query for real usage. */
  async queryAsync<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]> {
    const convertedSql = this.bindable(sql, params);
    const result = await this.runQuery(convertedSql, params);
    return (result.rows as T[]).map(row => this.decodeBlobs(row));
  }

  fetch<T = Record<string, unknown>>(sql: string, params?: unknown[], limit?: number, skip?: number): T[] {
    throw new Error("Use fetchAsync() for PostgreSQL.");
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
    throw new Error("Use fetchOneAsync() for PostgreSQL.");
  }

  async fetchOneAsync<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T | null> {
    const rows = await this.queryAsync<T>(sql, params);
    return rows[0] ?? null;
  }

  insert(table: string, data: Record<string, unknown> | Record<string, unknown>[]): DatabaseResult {
    throw new Error("Use insertAsync() for PostgreSQL.");
  }

  async insertAsync(table: string, data: Record<string, unknown> | Record<string, unknown>[]): Promise<DatabaseResult> {
    // A list of dicts is a batch insert — build one parameterised INSERT and run
    // it once per row via executeManyAsync (ONE connection, wrapped in a single
    // transaction). Database.insert / the docs advertise `data: object | object[]`;
    // without this branch a list called Object.keys() on the array — `["0","1",…]`
    // — producing garbage SQL (mirrors the Python `'list' has no attribute keys`
    // crash this fix addresses).
    if (Array.isArray(data)) {
      // The batch path binds through executeManyAsync, which converts "?" itself.
      const batch = buildInsertRows(ANSI_DIALECT, table, data);
      if (!batch) return { success: true, affectedRows: 0 };
      try {
        const result = await this.executeManyAsync(batch.sql, batch.paramsList);
        if (result.lastId !== undefined) this._lastInsertId = result.lastId;
        return { success: true, affectedRows: result.totalAffected, lastId: result.lastId };
      } catch (e) {
        return { success: false, affectedRows: 0, error: (e as Error).message };
      }
    }

    const { sql, values } = buildInsertRow(POSTGRES_DIALECT, table, data, " RETURNING *");

    try {
      const result = await this.runQuery(sql, values);
      const insertedRow = result.rows[0];
      const id = this.normalizeId(insertedRow?.id);
      if (id !== null) this._lastInsertId = id;
      return {
        success: true,
        affectedRows: result.rowCount ?? 1,
        lastId: id ?? undefined,
      };
    } catch (e) {
      return { success: false, affectedRows: 0, error: (e as Error).message };
    }
  }

  update(table: string, data: Record<string, unknown>, filter: Record<string, unknown>, params?: unknown[]): DatabaseResult {
    throw new Error("Use updateAsync() for PostgreSQL.");
  }

  async updateAsync(table: string, data: Record<string, unknown>, filter: Record<string, unknown> | string, params?: unknown[]): Promise<DatabaseResult> {
    // The composer numbers the SET markers from $1 and continues the WHERE
    // markers past them; a raw string filter's `?` are rewritten to $N via
    // convertPlaceholders (identity would leave `?`, which pg rejects).
    const { sql, values } = buildUpdate(POSTGRES_DIALECT, table, data, filter, params, {
      startAt: 1,
      convertFragment: (fragment, startAt) => this.convertPlaceholders(fragment, startAt),
    });

    try {
      const result = await this.runQuery(sql, values);
      return { success: true, affectedRows: result.rowCount ?? 0 };
    } catch (e) {
      return { success: false, affectedRows: 0, error: (e as Error).message };
    }
  }

  delete(table: string, filter: Record<string, unknown>, params?: unknown[]): DatabaseResult {
    throw new Error("Use deleteAsync() for PostgreSQL.");
  }

  async deleteAsync(table: string, filter: Record<string, unknown> | string, params?: unknown[]): Promise<DatabaseResult> {
    // bindable() rewrites a raw fragment's `?` to $N only when params are bound
    // (truncate() passes "1 = 1" with none — no rewrite, no error). A hash filter
    // numbers its `$N` from 1.
    const { sql, values } = buildDelete(POSTGRES_DIALECT, table, filter, params, {
      startAt: 1,
      convertFragment: (fragment) => this.bindable(fragment, params),
    });

    try {
      const result = await this.runQuery(sql, values);
      return { success: true, affectedRows: result.rowCount ?? 0 };
    } catch (e) {
      return { success: false, affectedRows: 0, error: (e as Error).message };
    }
  }

  startTransaction(): void {
    throw new Error("Use startTransactionAsync() for PostgreSQL.");
  }

  async startTransactionAsync(): Promise<void> {
    await this.rawQuery("BEGIN");
    // Mark the connection as inside an explicit transaction so executeManyAsync's
    // owns-guard (owns = !_inTransaction) joins THIS transaction instead of
    // opening its own inner BEGIN/COMMIT (which would commit this outer
    // transaction early and defeat a later rollback). Mirrors the Python master
    // (tina4_python/database/postgres.py start_transaction -> _in_transaction = True).
    this._inTransaction = true;
  }

  commit(): void {
    throw new Error("Use commitAsync() for PostgreSQL.");
  }

  async commitAsync(): Promise<void> {
    // The transaction ends whether or not COMMIT succeeds, so clear the flag in
    // finally - a COMMIT that fails on a dropped link would otherwise leave
    // _inTransaction set and wedge every later reconnect (#244).
    try {
      await this.rawQuery("COMMIT");
    } finally {
      this._inTransaction = false;
    }
  }

  rollback(): void {
    throw new Error("Use rollbackAsync() for PostgreSQL.");
  }

  async rollbackAsync(): Promise<void> {
    // Clear the flag even if ROLLBACK fails on a dropped link - the transaction
    // is over either way, and leaving it set would wedge every later reconnect (#244).
    try {
      await this.rawQuery("ROLLBACK");
    } finally {
      this._inTransaction = false;
    }
  }

  getTables(): string[] {
    throw new Error("Use tablesAsync() for PostgreSQL.");
  }

  async tablesAsync(): Promise<string[]> {
    // v3.13.14 (#48): list every user schema; public tables stay bare, others
    // are returned schema-qualified.
    const rows = await this.queryAsync<{ schemaname: string; tablename: string }>(
      "SELECT schemaname, tablename FROM pg_tables " +
        "WHERE schemaname NOT IN ('pg_catalog', 'information_schema') " +
        "ORDER BY schemaname, tablename",
    );
    return rows.map((r) =>
      r.schemaname === "public" ? r.tablename : `${r.schemaname}.${r.tablename}`,
    );
  }

  getColumns(table: string): ColumnInfo[] {
    throw new Error("Use columnsAsync() for PostgreSQL.");
  }

  async columnsAsync(table: string): Promise<ColumnInfo[]> {
    // v3.13.14 (#48): honour a schema-qualified name; default to public.
    const [schema, tbl] = SQLTranslator.splitSchema(table);
    // primaryKey was hardcoded false, so primaryKey(table) introspected NOTHING
    // on PostgreSQL. The filterless-write guard (feature 4) reads it, so
    // update(table, data) keyed on the primary key in `data` threw "update
    // requires a filter or the complete primary key in the data" against every
    // PostgreSQL table. Port the Python master's LEFT JOIN so the cross-engine
    // columns() contract (#48) actually holds here — the subquery yields every
    // column of the PK, so a COMPOSITE key reports true on each of its columns,
    // not just the first.
    const rows = await this.queryAsync<{
      column_name: string;
      data_type: string;
      is_nullable: string;
      column_default: string | null;
      is_primary: boolean | string;
    }>(
      `SELECT c.column_name, c.data_type, c.is_nullable, c.column_default,
              CASE WHEN pk.column_name IS NOT NULL THEN true ELSE false END AS is_primary
       FROM information_schema.columns c
       LEFT JOIN (
         SELECT ku.column_name
         FROM information_schema.table_constraints tc
         JOIN information_schema.key_column_usage ku
           ON tc.constraint_name = ku.constraint_name
          AND tc.table_schema = ku.table_schema
         WHERE tc.table_name = $1 AND tc.table_schema = $2
           AND tc.constraint_type = 'PRIMARY KEY'
       ) pk ON c.column_name = pk.column_name
       WHERE c.table_name = $3 AND c.table_schema = $4
       ORDER BY c.ordinal_position`,
      [tbl, schema ?? "public", tbl, schema ?? "public"],
    );
    return rows.map((r) => ({
      name: r.column_name,
      type: r.data_type,
      nullable: r.is_nullable === "YES",
      default: r.column_default,
      // node-postgres decodes bool to true/false; stay tolerant of the raw
      // "t" text form in case the type parser is bypassed.
      primaryKey: r.is_primary === true || r.is_primary === "t",
    }));
  }

  lastInsertId(): number | bigint | string | null {
    return this._lastInsertId;
  }

  close(): void {
    if (this.client) {
      this.client.end();
      this.client = null;
    }
  }

  tableExists(name: string): boolean {
    throw new Error("Use tableExistsAsync() for PostgreSQL.");
  }

  async tableExistsAsync(name: string): Promise<boolean> {
    // v3.13.14 (#48): to_regclass resolves a (possibly schema-qualified)
    // relation name and search_path like a FROM clause; null if absent.
    const row = await this.fetchOneAsync<{ oid: string | null }>(
      "SELECT to_regclass($1) AS oid",
      [name],
    );
    return (row?.oid ?? null) !== null;
  }

  createTable(name: string, columns: Record<string, FieldDefinition>): void {
    throw new Error("Use createTableAsync() for PostgreSQL.");
  }

  async createTableAsync(name: string, columns: Record<string, FieldDefinition>, constraints?: string[]): Promise<void> {
    const colDefs: string[] = [];

    for (const [colName, def] of Object.entries(columns)) {
      const sqlType = fieldTypeToPostgres(def);
      const parts = [`"${colName}" ${sqlType}`];

      if (def.primaryKey && !def.autoIncrement) parts.push("PRIMARY KEY");
      if (def.required && !def.primaryKey) parts.push("NOT NULL");
      // A json column carries no DDL DEFAULT (parity with the Python master): an
      // object/array default is applied per instance, not a portable SQL literal.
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

    const sql = `CREATE TABLE IF NOT EXISTS "${name}" (${colDefs.join(", ")})`;
    await this.executeAsync(sql);
  }

  /** Translate SQL for PostgreSQL dialect. */
  translateSql(sql: string): string {
    // PostgreSQL supports ILIKE natively, standard LIMIT/OFFSET — minimal translation needed.
    // DDL only: the SQLite-canonical `INTEGER PRIMARY KEY AUTOINCREMENT` that
    // `generate model` writes becomes SERIAL PRIMARY KEY, so ONE portable
    // migration applies here as it does on MySQL/MSSQL/Firebird. Without it every
    // generated migration failed on PostgreSQL ("syntax error at or near
    // AUTOINCREMENT"). Mirrors the Python master's postgres.py::_translate_sql.
    const head = sql.replace(/^(?:\s*--[^\n]*\n)+/, "");
    if (/\bAUTOINCREMENT\b/i.test(sql) && /^\s*(?:CREATE|ALTER)\s+TABLE\b/i.test(head)) {
      return SQLTranslator.autoIncrementSyntax(sql, "postgresql");
    }
    return sql;
  }
}

export function fieldTypeToPostgres(def: FieldDefinition): string {
  if (def.primaryKey && def.autoIncrement) {
    return "SERIAL PRIMARY KEY";
  }
  switch (def.type) {
    case "integer":
      return "INTEGER";
    case "number":
    case "numeric":
      return "DOUBLE PRECISION";
    case "decimal":
      return `DECIMAL(${def.precision ?? 10},${def.scale ?? 2})`;
    case "boolean":
      return "BOOLEAN";
    case "datetime":
      return "TIMESTAMP";
    case "text":
      return "TEXT";
    case "json":
      return "JSONB";
    case "point":
      return SQLTranslator.pointColumnType("postgres", def.srid ?? 4326);
    case "string":
      return def.maxLength ? `VARCHAR(${def.maxLength})` : "VARCHAR(255)";
    default:
      return "TEXT";
  }
}

function sqlDefault(value: unknown): string {
  if (typeof value === "string") return `'${value}'`;
  if (typeof value === "boolean") return value ? "TRUE" : "FALSE";
  return String(value);
}
