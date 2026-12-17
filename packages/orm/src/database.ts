/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

import { AsyncLocalStorage } from "node:async_hooks";
import type { ConnectHook, DatabaseAdapter, DatabaseResult as DatabaseWriteResult, ColumnInfo, FieldDefinition } from "./types.js";
import { runConnectHooks } from "./reconnect.js";
import { DatabaseResult } from "./databaseResult.js";
import { DatabaseUrl, checkOptions, postgresOptions } from "./databaseUrl.js";
import { canonicalConnectionUrl, splitConnectionUrl } from "../../core/src/connectionUrl.js";
import { CachedDatabaseAdapter, type CachedAdapterOptions } from "./cachedDatabase.js";
import { QueryCache, SQLTranslator } from "./sqlTranslator.js";
import { quoteIdentifierAnsi, assertColumnNames, ddlColumns } from "./adapters/sqlDialect.js";
import { Readiness } from "../../core/src/readiness.js";
import { withReadinessDeadline } from "./connectTimeout.js";

/**
 * v3.13.12 — strip trailing `;` and whitespace from user-supplied SQL
 * before the framework wraps it with COUNT(*) subqueries or appends
 * LIMIT/OFFSET clauses. Without this, `"SELECT * FROM t;"` becomes
 * `"SELECT * FROM t; LIMIT 100 OFFSET 0"` — a syntax error on every
 * engine. Internal semicolons (in string literals, between meaningful
 * statements) are left alone; drivers reject those if the engine
 * doesn't support multi-statement.
 *
 * Exported so adapters and external tooling can compose it.
 */
export function stripTrailingSemicolons(sql: string): string {
  if (!sql) return sql;
  let stripped = sql.trimEnd();
  while (stripped.endsWith(";")) {
    stripped = stripped.slice(0, -1).replace(/\s+$/, "");
  }
  return stripped;
}

/**
 * Adapter bridge helpers (v3.14.0, Option A).
 *
 * The public Database/BaseModel/QueryBuilder API is async so it works on the
 * async adapters (PostgreSQL/MySQL/MSSQL/Firebird/Mongo). SQLite implements
 * only the synchronous methods (`node:sqlite` is sync); the async adapters
 * implement only the `*Async` variants and make the sync methods throw.
 *
 * Each helper prefers the adapter's `*Async` method when present and awaits it,
 * otherwise falls back to the sync method. For SQLite the fallback resolves
 * instantly; for async adapters the awaited promise does the real work. This is
 * the single chokepoint every public read/write flows through.
 */
/**
 * The Database that lends each of its connections (ADR-0074, #231).
 *
 * The ORM reaches the database through these helpers with the BOUND adapter
 * (`getAdapter()`), not through the Database facade. Without this registry an
 * ORM call skipped the facade's lending entirely: a model.save() in one request
 * ran its BEGIN/INSERT/COMMIT on the connection another request's transaction
 * held, and committed it. Every helper now asks the lender first, so an ORM
 * call borrows a connection exactly the way a facade call does.
 */
const lenders = new WeakMap<DatabaseAdapter, Database>();

/** Run `direct` on the connection this context holds, else on one borrowed for the call. */
async function lent<T>(adapter: DatabaseAdapter, direct: (connection: DatabaseAdapter) => Promise<T>): Promise<T> {
  const lender = lenders.get(adapter);
  return lender ? lender._onConnection(direct) : direct(adapter);
}

/**
 * The connection this async context holds on `adapter`'s lender (its open
 * transaction or current operation), else `adapter` itself - for synchronous
 * follow-ups such as `lastInsertId()` that must read the connection the
 * statement ran on.
 */
export function connectionFor(adapter: DatabaseAdapter): DatabaseAdapter {
  return lenders.get(adapter)?._ownedAdapter() ?? adapter;
}

export async function adapterFetch<T = Record<string, unknown>>(
  adapter: DatabaseAdapter, sql: string, params?: unknown[], limit?: number, skip?: number, noCache?: boolean,
): Promise<T[]> {
  return lent(adapter, (c) => directFetch<T>(c, sql, params, limit, skip, noCache));
}

async function directFetch<T = Record<string, unknown>>(
  adapter: DatabaseAdapter, sql: string, params?: unknown[], limit?: number, skip?: number, noCache?: boolean,
): Promise<T[]> {
  // `noCache` is forwarded to the CachedDatabaseAdapter so a single read can
  // bypass the query cache; raw adapters have no query cache and no `noCache`
  // parameter, so it is simply not passed to the raw `fetch` path.
  return (adapter as any).fetchAsync
    ? await (adapter as any).fetchAsync(sql, params, limit, skip, noCache)
    : adapter.fetch<T>(sql, params, limit, skip);
}

/**
 * Quote a table/column name the ORM emits, in the bound adapter's dialect
 * (MySQL backticks, Firebird upper-cased, `"name"` elsewhere). Python master:
 * `Database.quote_identifier`. Only for framework-emitted identifiers - a
 * user's raw SQL is never rewritten.
 */
export function quoteIdentifier(adapter: DatabaseAdapter | null | undefined, name: string): string {
  return adapter?.quoteIdentifier ? adapter.quoteIdentifier(name) : quoteIdentifierAnsi(name);
}

export async function adapterQuery<T = Record<string, unknown>>(
  adapter: DatabaseAdapter, sql: string, params?: unknown[],
): Promise<T[]> {
  return lent(adapter, (c) => directQuery<T>(c, sql, params));
}

async function directQuery<T = Record<string, unknown>>(
  adapter: DatabaseAdapter, sql: string, params?: unknown[],
): Promise<T[]> {
  return (adapter as any).queryAsync
    ? await (adapter as any).queryAsync(sql, params)
    : adapter.query<T>(sql, params);
}

export async function adapterFetchOne<T = Record<string, unknown>>(
  adapter: DatabaseAdapter, sql: string, params?: unknown[],
): Promise<T | null> {
  return lent(adapter, (c) => directFetchOne<T>(c, sql, params));
}

async function directFetchOne<T = Record<string, unknown>>(
  adapter: DatabaseAdapter, sql: string, params?: unknown[],
): Promise<T | null> {
  return (adapter as any).fetchOneAsync
    ? await (adapter as any).fetchOneAsync(sql, params)
    : adapter.fetchOne<T>(sql, params);
}

/**
 * Run a row-producing statement through an adapter's own row-returning execute
 * (SQLite's executeRows, Firebird's executeRowsAsync, or the cache wrapper
 * forwarding either). `undefined` means the adapter has none and NOTHING ran.
 */
/**
 * GEN_ID(gen, 1) on Firebird, creating the generator seeded from MAX(pk) on
 * first use (see createSeededFirebirdGenerator). Parity with the Python master.
 */
async function firebirdNextId(adapter: DatabaseAdapter, genName: string, table: string, pkColumn: string): Promise<number> {
  const exists = await adapterFetchOne<Record<string, unknown>>(adapter,
    "SELECT COUNT(*) AS n FROM RDB$GENERATORS WHERE RDB$GENERATOR_NAME = ?",
    [genName.toUpperCase()],
  );
  if (!Number(exists ? Object.values(exists)[0] : 0)) {
    await createSeededFirebirdGenerator(adapter, genName, table, pkColumn);
  }
  const row = await adapterFetchOne<Record<string, unknown>>(adapter, `SELECT GEN_ID(${genName}, 1) AS NEXT_ID FROM RDB$DATABASE`);
  return Number(row?.NEXT_ID ?? row?.next_id ?? 1);
}

/**
 * Create the generator so its first value is MAX(pk) + 1. It used to be created
 * at 0, so on a table that already held rows (raw SQL, a migration, an import)
 * the first id (1) collided with an existing row. Firebird 4+ hands out the
 * START WITH value first. No rollback on either failure: a failed statement does
 * not poison a Firebird transaction, and rolling back would discard a caller's
 * open transaction.
 */
async function createSeededFirebirdGenerator(adapter: DatabaseAdapter, genName: string, table: string, pkColumn: string): Promise<void> {
  let start = 1; // no such table: a free-standing named sequence
  try {
    const maxRow = await adapterFetchOne<Record<string, unknown>>(adapter,
      `SELECT COALESCE(MAX(${pkColumn}), 0) AS max_id FROM ${table}`,
    );
    start = Number(maxRow ? Object.values(maxRow)[0] ?? 0 : 0) + 1;
  } catch {
    // The table does not exist: keep start = 1.
  }
  try {
    await adapterExecute(adapter, `CREATE SEQUENCE ${genName} START WITH ${start}`);
  } catch {
    // A concurrent first caller created it - draw from theirs.
  }
}

export async function adapterExecuteRows(
  adapter: DatabaseAdapter, sql: string, params?: unknown[],
): Promise<unknown[] | undefined> {
  return lent(adapter, (c) => directExecuteRows(c, sql, params));
}

async function directExecuteRows(
  adapter: DatabaseAdapter, sql: string, params?: unknown[],
): Promise<unknown[] | undefined> {
  const a = adapter as unknown as {
    executeRowsAsync?: (s: string, p?: unknown[]) => Promise<unknown[] | undefined>;
    executeRows?: (s: string, p?: unknown[]) => unknown[] | undefined;
  };
  if (typeof a.executeRowsAsync === "function") return a.executeRowsAsync(sql, params);
  if (typeof a.executeRows === "function") return a.executeRows(sql, params);
  return undefined;
}

/**
 * The rows inside a driver's execute() result: pg and tedious carry `.rows`,
 * mysql2 and odbc return the row array itself, and a MySQL CALL returns
 * `[[rows], OkPacket]`. `undefined` when the result carries no row list.
 */
export function rowsFromExecuteResult(result: unknown): unknown[] | undefined {
  if (Array.isArray(result)) {
    if (result.length > 0 && Array.isArray(result[0])) return result[0] as unknown[];
    return Array.from(result).filter((r) => r !== null && typeof r === "object");
  }
  const rows = (result as { rows?: unknown } | null | undefined)?.rows;
  return Array.isArray(rows) ? rows : undefined;
}

export async function adapterExecute(
  adapter: DatabaseAdapter, sql: string, params?: unknown[],
): Promise<unknown> {
  return lent(adapter, (c) => directExecute(c, sql, params));
}

async function directExecute(
  adapter: DatabaseAdapter, sql: string, params?: unknown[],
): Promise<unknown> {
  return (adapter as any).executeAsync
    ? await (adapter as any).executeAsync(sql, params)
    : adapter.execute(sql, params);
}

/**
 * ADR-0044: the adapter-level batch primitive, called exactly once by
 * Database#executeMany (never looped) — one aggregate DatabaseResult for the
 * whole batch. Normalises whichever native shape an adapter returns: SQLite's
 * `{success, affectedRows, lastId}` (the shared write shape already used by
 * insert/update/delete) or an async-native adapter's `{totalAffected, lastId}`
 * (pre-ADR-0044 shape, not yet unified per-adapter — normalised HERE at the
 * one chokepoint every public write flows through, so the facade's contract
 * is uniform without touching each of the five adapter files' internals).
 */
export async function adapterExecuteMany(
  adapter: DatabaseAdapter, sql: string, paramsList: unknown[][],
): Promise<import("./types.js").DatabaseResult> {
  return lent(adapter, (c) => directExecuteMany(c, sql, paramsList));
}

async function directExecuteMany(
  adapter: DatabaseAdapter, sql: string, paramsList: unknown[][],
): Promise<import("./types.js").DatabaseResult> {
  const raw = (adapter as any).executeManyAsync
    ? await (adapter as any).executeManyAsync(sql, paramsList)
    : adapter.executeMany(sql, paramsList);
  if (raw && typeof raw === "object" && "success" in raw) {
    return raw as import("./types.js").DatabaseResult;
  }
  const legacy = raw as { totalAffected?: number; lastId?: number | bigint };
  return { success: true, affectedRows: legacy?.totalAffected ?? 0, lastId: legacy?.lastId };
}

/**
 * Insert one row (or a batch) through the adapter's OWN native insert path
 * (each adapter's `buildInsert()`/`Dialect`, feature 3's SQL builder
 * consolidation) instead of hand-built SQL. This is the ONLY correct way to
 * insert into a caller-named table/columns: Firebird's Dialect quotes only
 * when it has to (an unquoted identifier folds to UPPERCASE, so quoting a
 * lower-case name makes it unfindable — SQL error -204 "Table unknown"),
 * while PostgreSQL/MSSQL/SQLite quote unconditionally. A caller that hand-
 * quotes with one fixed style (e.g. always `"col"`) works on three engines
 * and silently breaks on the fourth. seedTable()/seedOrm() route through
 * this so their engine portability matches insert()/insertAsync()'s, which
 * the write-path + provider contract suites already prove on all four real
 * engines (features 9/10/11/12).
 */
export async function adapterInsert(
  adapter: DatabaseAdapter, table: string, data: Record<string, unknown>,
): Promise<unknown> {
  return lent(adapter, (c) => directInsert(c, table, data));
}

async function directInsert(
  adapter: DatabaseAdapter, table: string, data: Record<string, unknown>,
): Promise<unknown> {
  const result: any = (adapter as any).insertAsync
    ? await (adapter as any).insertAsync(table, data)
    : adapter.insert(table, data);
  // FAIL LOUD, matching adapterExecute(): the async adapters (Postgres/MSSQL/
  // Firebird) already throw directly on a bad statement, but SQLiteAdapter's
  // synchronous insert() CATCHES the driver error and returns
  // `{ success: false, error }` instead (its own documented contract, unlike
  // execute()'s always-throw). Without this check a constraint violation on
  // SQLite silently reported success=seeded to seedTable()/seedOrm(), which
  // count failures via a catch block that a non-throwing result never enters.
  if (result && result.success === false) {
    throw new Error(result.error ?? `insert into '${table}' failed`);
  }
  return result;
}

/** The connection's own BEGIN / COMMIT / ROLLBACK - what the Database facade itself runs. */
async function directStartTransaction(adapter: DatabaseAdapter): Promise<void> {
  if ((adapter as any).startTransactionAsync) await (adapter as any).startTransactionAsync();
  else adapter.startTransaction();
}

async function directCommit(adapter: DatabaseAdapter): Promise<void> {
  if ((adapter as any).commitAsync) await (adapter as any).commitAsync();
  else adapter.commit();
}

async function directRollback(adapter: DatabaseAdapter): Promise<void> {
  if ((adapter as any).rollbackAsync) await (adapter as any).rollbackAsync();
  else adapter.rollback();
}

export async function adapterStartTransaction(adapter: DatabaseAdapter): Promise<void> {
  // Outside a facade operation this is an ORM transaction: it borrows and pins
  // a connection exactly like db.startTransaction() (the Python master's ORM
  // calls db.start_transaction() too). Inside one, it is the facade's own BEGIN.
  const lender = lenders.get(adapter);
  if (lender && !lender._inOperation()) return lender.startTransaction();
  return directStartTransaction(adapter);
}

export async function adapterCommit(adapter: DatabaseAdapter): Promise<void> {
  const lender = lenders.get(adapter);
  if (lender && !lender._inOperation()) return lender.commit();
  return directCommit(adapter);
}

export async function adapterRollback(adapter: DatabaseAdapter): Promise<void> {
  const lender = lenders.get(adapter);
  if (lender && !lender._inOperation()) return lender.rollback();
  return directRollback(adapter);
}

export async function adapterTableExists(adapter: DatabaseAdapter, name: string): Promise<boolean> {
  return lent(adapter, (c) => directTableExists(c, name));
}

async function directTableExists(adapter: DatabaseAdapter, name: string): Promise<boolean> {
  return (adapter as any).tableExistsAsync
    ? await (adapter as any).tableExistsAsync(name)
    : adapter.tableExists(name);
}

export async function adapterTables(adapter: DatabaseAdapter): Promise<string[]> {
  return lent(adapter, (c) => directTables(c));
}

async function directTables(adapter: DatabaseAdapter): Promise<string[]> {
  return (adapter as any).tablesAsync
    ? await (adapter as any).tablesAsync()
    : adapter.getTables();
}

export async function adapterColumns(adapter: DatabaseAdapter, table: string): Promise<ColumnInfo[]> {
  return lent(adapter, (c) => directColumns(c, table));
}

async function directColumns(adapter: DatabaseAdapter, table: string): Promise<ColumnInfo[]> {
  return (adapter as any).columnsAsync
    ? await (adapter as any).columnsAsync(table)
    : adapter.getColumns(table);
}

export async function adapterCreateTable(
  adapter: DatabaseAdapter, name: string, columns: Record<string, FieldDefinition>,
  constraints: string[] = [],
): Promise<void> {
  return lent(adapter, (c) => directCreateTable(c, name, columns, constraints));
}

/** `constraints` are table-level clauses appended after the columns (ADR-0122 FOREIGN KEY). */
async function directCreateTable(
  adapter: DatabaseAdapter, name: string, columns: Record<string, FieldDefinition>,
  constraints: string[],
): Promise<void> {
  const cols = ddlColumns(columns);   // a foreignKey column is an INTEGER (ADR-0122)
  if ((adapter as any).createTableAsync) await (adapter as any).createTableAsync(name, cols, constraints);
  else adapter.createTable(name, cols, constraints);
}

/**
 * The true row count for `sql`, ignoring the pagination the caller applied.
 *
 * `count` on a DatabaseResult is the TRUE TOTAL for the filter, not the number
 * of rows the page returned. Node and Ruby used to populate it with
 * `records.length` while Python and PHP populated it from a probe, so
 * `db.fetch(sql).count` answered 20 here and 250 there for one query against one
 * table, and every `toPaginate()` envelope built on it under-reported (ADR-0043).
 * MEASURED 2026-08-05 on a 250-row table read with limit=20: Node reported total
 * 20 over 2 pages against Python's 250 over 13.
 *
 * This is the single source of truth for that probe. Both read paths that build a
 * DatabaseResult — `Database.fetch()` and `QueryBuilder.get()` — call it, so the
 * two can never drift (QueryBuilder.get used to leave `count` at rows-returned,
 * diverging from db.fetch AND from Python/Ruby, whose get() routes through fetch).
 *
 * Only probed when a limit was actually applied. With no limit the rows returned
 * ARE the whole answer for this SQL, so `records.length` is already the true total
 * and a second round-trip would buy nothing — which is also what keeps
 * `fetchAll()` at one query.
 *
 * BEST EFFORT, and it can never mask a real failure: it runs AFTER the main query
 * (which has already thrown on bad SQL) and returns `undefined` on any error.
 * `undefined` — not 0 — is the miss value, so DatabaseResult falls back to
 * records.length, a true lower bound. Reporting 0 next to 100 real records would
 * be the same "states a wrong number authoritatively" defect this exists to remove.
 *
 * The closing paren goes on its OWN LINE: appended inline, a trailing
 * `-- comment` in the caller's SQL comments it out and the probe dies with
 * "incomplete input". Postgres, MySQL and MSSQL additionally require a name for
 * the derived table; SQLite and Firebird do not, and Firebird rejects `AS` there —
 * so the alias comes from the adapter, not an assumption.
 */
export async function probeTotal(
  adapter: DatabaseAdapter,
  sql: string,
  params: unknown[] | undefined,
  limit: number | undefined,
): Promise<number | undefined> {
  if (limit === undefined || limit <= 0) return undefined;
  try {
    const alias = (adapter as any).countSubqueryAlias as string | undefined;
    const suffix = alias ? ` AS ${alias}` : "";
    const rows = await adapterFetch(
      adapter,
      // ORDER BY cannot change a COUNT, and SQL Server rejects it inside a
      // derived table, so the probe drops a trailing top-level one.
      `SELECT COUNT(*) AS tina4_total FROM (${SQLTranslator.stripTrailingOrderBy(sql)}\n)${suffix}`,
      params,
      undefined,
      undefined,
      true,
    );
    const row = Array.isArray(rows) ? (rows[0] as Record<string, unknown> | undefined) : undefined;
    if (!row) return undefined;
    const value = row["tina4_total"] ?? row["TINA4_TOTAL"] ?? Object.values(row)[0];
    const n = Number(value);
    return Number.isFinite(n) ? n : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Extract the engine-assigned auto-increment id from an `execute()` result.
 *
 * SQLite returns `{ lastInsertRowid }`. PostgreSQL (pg) returns a result whose
 * `rows[0].id` holds the value when the statement had a `RETURNING` clause
 * (insertAsync adds one). MySQL/MSSQL adapters set the adapter's lastId,
 * so callers fall back to `adapter.lastInsertId()` when the result has neither.
 */
export function extractLastInsertId(result: unknown): number | bigint | null {
  if (result && typeof result === "object") {
    const r = result as any;
    if (r.lastInsertRowid !== undefined && r.lastInsertRowid !== null) return r.lastInsertRowid;
    if (r.rows?.[0]?.id !== undefined && r.rows[0].id !== null) return r.rows[0].id;
    if (r.lastId !== undefined && r.lastId !== null) return r.lastId;
  }
  return null;
}

let activeAdapter: DatabaseAdapter | null = null;
/**
 * The default row cap on every read path that advertises a `limit`.
 *
 * One number for the whole family (Python, PHP, Ruby and Node all default to
 * this). Pagination is a default principle: an un-paginated read of a table
 * that grew to a million rows is a production incident waiting to happen. A
 * caller who wants more passes a bigger limit.
 */
export const DEFAULT_ROW_CAP = 100;

const namedAdapters: Map<string, DatabaseAdapter> = new Map();

/**
 * Wrap a raw adapter with the query cache so BOTH `db.fetch()` (via the
 * Database wrapper) AND ORM reads (via `getAdapter()` / `getNamedAdapter()`)
 * are cached through the same store and counters.
 *
 * Idempotent: an already-wrapped adapter is returned as-is, so re-binding the
 * same adapter (or binding the adapter a Database wrapper already holds) never
 * double-wraps. `options.sharedCache` backs all pooled connections with one
 * store so a write on any connection invalidates reads cached by all of them.
 *
 * Caching is OFF by default — both layers are opt-in. Turn the request-scoped
 * layer on with TINA4_AUTO_CACHING=true (for read-heavy endpoints) and/or the
 * persistent cross-request layer with TINA4_DB_CACHE=true. With both unset the
 * wrapper passes everything straight through (no cached read-after-write footgun).
 */
export function wrapWithCache(adapter: DatabaseAdapter, options?: CachedAdapterOptions): DatabaseAdapter {
  if (adapter instanceof CachedDatabaseAdapter) return adapter;
  return new CachedDatabaseAdapter(adapter, options);
}

/**
 * Resolve the underlying wrapped adapter for a given raw adapter — used so the
 * Database wrapper and `getAdapter()` end up holding the SAME
 * CachedDatabaseAdapter instance (one cache, one set of counters).
 */
export function setAdapter(adapter: DatabaseAdapter): DatabaseAdapter {
  activeAdapter = wrapWithCache(adapter);
  return activeAdapter;
}

/**
 * Publish the live Database wrapper on `globalThis.__tina4_db` so framework
 * tooling that runs outside the request/ORM path can reach it. The built-in
 * MCP dev-tool handlers (database_query/execute/tables/columns, migration_*,
 * seed_table, project_overview in `@tina4/core`'s mcp.ts) read this global; it
 * is the single chokepoint every `initDatabase()` / `Database.create()` return
 * path flows through, so the global is always set once a connection exists.
 *
 * Returns the same instance so it composes cleanly around a `return`.
 */
/**
 * The open Database instances, held weakly, for the framework `database`
 * readiness check (ADR-0046). A Database leaves it when it is closed or
 * collected; a closed connection is never probed.
 */
const liveDatabases = new Set<WeakRef<Database>>();

/** The engine's cheapest non-mutating statement, for the readiness probe. */
export function readinessStatement(engine: string): string {
  return engine === "firebird" ? "SELECT 1 FROM RDB$DATABASE" : "SELECT 1";
}

/**
 * The framework `database` readiness check (ADR-0046 decision D): every open
 * Database in this process is probed, all together, each with the engine's
 * cheapest non-mutating round trip. A Database that is open and cannot answer
 * makes the instance not ready.
 */
async function databaseReadinessCheck(remainingMs: number): Promise<boolean> {
  const deadline = performance.now() + remainingMs;
  const open: Database[] = [];
  for (const ref of [...liveDatabases]) {
    const db = ref.deref();
    if (db) open.push(db);
    else liveDatabases.delete(ref);
  }
  await Promise.all(open.map((db) => db._readinessProbe(deadline)));
  return true;
}

function exposeDb(db: Database): Database {
  (globalThis as any).__tina4_db = db;
  return db;
}

/**
 * Clear the request-scoped query cache on every live connection at the start of
 * each HTTP request, so request-scoped caching never serves rows across
 * requests. Persistent-mode connections (TINA4_DB_CACHE=true) are untouched.
 *
 * The request dispatcher calls this. Mirrors Python's
 * `Database.reset_request_caches()`.
 */
export function resetRequestCaches(): void {
  CachedDatabaseAdapter.resetRequestCaches();
}

/**
 * Public, user-facing API to bind a database connection.
 *
 * - No `name`  → registers `adapter` as the global default connection
 *   (what `getAdapter()` returns and what every model resolves to unless it
 *   declares `static _db`). This is the manual equivalent of the auto-binding
 *   that `initDatabase()` performs from `.env`/`TINA4_DATABASE_URL`.
 * - With `name` → registers `adapter` in the named registry. A model with
 *   `static _db = name` resolves to it via `getNamedAdapter(name)`.
 *
 * Mirrors the Python master `bind_database(db, name=None)`.
 *
 *     import { bindDatabase, createAdapterFromUrl } from "@tina4/orm";
 *
 *     // Default connection
 *     bindDatabase(adapter);
 *
 *     // Named secondary connection built from a URL (kept synchronous —
 *     // build the adapter first, then bind it)
 *     bindDatabase(await createAdapterFromUrl(url, user, pass), "analytics");
 *
 * `bindDatabase` itself is synchronous: it takes an already-constructed
 * adapter. Use `createAdapterFromUrl()` to build a named secondary adapter
 * from a URL without making it the default.
 */
export function bindDatabase(adapter: DatabaseAdapter, name?: string): void {
  if (name === undefined) {
    setAdapter(adapter);
  } else {
    // Named connections are cached too, so ORM models pointed at them with
    // `static _db = name` get the same request-scoped/persistent caching.
    namedAdapters.set(name, wrapWithCache(adapter));
  }
}

export function getAdapter(): DatabaseAdapter {
  if (!activeAdapter) {
    throw new Error("No database adapter configured. Call setAdapter() first.");
  }
  return activeAdapter;
}

/**
 * Register a named adapter for multi-database support.
 * Models reference it via `static _db = 'name'`.
 */
export function setNamedAdapter(name: string, adapter: DatabaseAdapter): void {
  namedAdapters.set(name, wrapWithCache(adapter));
}

/**
 * Get a named adapter previously registered via `bindDatabase(adapter, name)`
 * (or the lower-level `setNamedAdapter(name, adapter)`).
 *
 * Throws a clear error if the name isn't registered — a model that declares
 * `static _db = "name"` resolves through here, so a missing name means the
 * connection was never bound. The message tells the developer exactly how to
 * fix it rather than silently falling back to the default connection (which
 * would hide the mistake and write to the wrong database).
 */
export function getNamedAdapter(name: string): DatabaseAdapter {
  const adapter = namedAdapters.get(name);
  if (adapter) return adapter;
  throw new Error(
    `No database adapter registered under the name "${name}". ` +
    `Call bindDatabase(adapter, "${name}") before using a model with ` +
    `static _db = "${name}" (build a secondary adapter with ` +
    `createAdapterFromUrl(url, user, pass) if you need one from a URL).`,
  );
}

export function closeDatabase(): void {
  if (activeAdapter) {
    activeAdapter.close();
    activeAdapter = null;
  }
  for (const [, adapter] of namedAdapters) {
    adapter.close();
  }
  namedAdapters.clear();
}

export interface DatabaseConfig {
  type?: "sqlite" | "postgres" | "mysql" | "mssql" | "sqlserver" | "firebird" | "mongodb" | "odbc";
  path?: string;
  url?: string;
  host?: string;
  port?: number;
  user?: string;
  username?: string;
  password?: string;
  database?: string;
  /** ODBC-specific: full connection string, e.g. "DSN=MyDSN" or "DRIVER={SQL Server};SERVER=host;DATABASE=db" */
  connectionString?: string;
}

/**
 * Parsed result from a TINA4_DATABASE_URL connection string.
 */
/**
 * Parse a connection URL into a `DatabaseUrl` value.
 *
 * Breaking (feature 5): this returned a `ParsedDatabaseUrl` struct whose fields
 * were `type`, `user` and `path`. It now returns a `DatabaseUrl`, whose fields
 * are `engine`, `username` and `database` - the same names PHP, Python and Ruby
 * use, and the same names as the TINA4_DATABASE_USERNAME env var they come from.
 * `ParsedDatabaseUrl` is gone rather than kept as an alias.
 *
 * The 43-CC body that used to live here - the worst function measured anywhere
 * in the audit - is now one small parser per engine inside the value type.
 */
export function parseDatabaseUrl(url: string, username?: string, password?: string): DatabaseUrl {
  return new DatabaseUrl(url, username, password);
}

/** Default seconds a borrower waits for a connection (ADR-0074, parity with Python). */
export const DEFAULT_POOL_TIMEOUT_SECONDS = 30;

/** Seconds a borrower may wait: TINA4_DB_POOL_TIMEOUT, default 30; 0 or less waits forever (null). */
export function resolvePoolTimeoutSeconds(): number | null {
  const raw = (process.env.TINA4_DB_POOL_TIMEOUT ?? "").trim();
  if (!raw) return DEFAULT_POOL_TIMEOUT_SECONDS;
  const seconds = Number(raw);
  if (!Number.isFinite(seconds)) {
    console.warn(`[tina4] TINA4_DB_POOL_TIMEOUT=${JSON.stringify(raw)} is not a number of seconds - using ${DEFAULT_POOL_TIMEOUT_SECONDS}`);
    return DEFAULT_POOL_TIMEOUT_SECONDS;
  }
  return seconds <= 0 ? null : seconds;
}

/**
 * Every connection stayed lent out for longer than TINA4_DB_POOL_TIMEOUT
 * (ADR-0074). The message names TINA4_DB_POOL, so the fix travels with the failure.
 */
export class DatabasePoolExhausted extends Error {
  constructor(poolSize: number, waitedSeconds: number, timeoutSeconds: number) {
    const connections = Math.max(1, poolSize);
    super(
      `Database pool exhausted: all ${connections} connection(s) stayed in use for ` +
      `${waitedSeconds.toFixed(1)}s (TINA4_DB_POOL=${poolSize}, TINA4_DB_POOL_TIMEOUT=${timeoutSeconds}s). ` +
      `Raise TINA4_DB_POOL, commit or roll back long transactions sooner, or raise TINA4_DB_POOL_TIMEOUT.`,
    );
    this.name = "DatabasePoolExhausted";
  }
}

interface PoolWaiter {
  owner: object;
  resolve: (adapter: DatabaseAdapter) => void;
  reject: (error: unknown) => void;
  timer: ReturnType<typeof setTimeout> | null;
}

/**
 * A wrapper class around a DatabaseAdapter that provides a clean, high-level API.
 *
 * Mirrors the Database class in Python/Ruby Tina4 implementations.
 *
 * Usage:
 *   const db = await Database.create("sqlite:///path/to/db.sqlite");
 *   const rows = db.fetch("SELECT * FROM users WHERE active = ?", [true], 10, 0);
 *   const user = db.fetchOne("SELECT * FROM users WHERE id = ?", [1]);
 *   db.insert("users", { name: "Alice", email: "alice@example.com" });
 *   db.update("users", { name: "Bob" }, { id: 1 });
 *   db.delete("users", { id: 1 });
 *   db.close();
 *
 * Connection pooling:
 *   const db = await Database.create("sqlite:///data/app.db", undefined, undefined, 4);
 *   // 4 connections, round-robin rotation
 */
export class Database {
  private adapter: DatabaseAdapter | null;

  /** Connection pool — array of adapters with lazy creation */
  private pool: (DatabaseAdapter | null)[] = [];

  /** Pool size (0 = single connection) */
  private _poolSize: number = 0;

  /** Round-robin index */
  private poolIndex: number = 0;

  /** Factory for creating new adapters (used by pool) */
  private adapterFactory: (() => Promise<DatabaseAdapter>) | null = null;

  /** table -> primary-key column name (or null), introspected once */
  private _pkCache: Map<string, string[]> = new Map();

  /**
   * Whether a standalone write auto-commits. ON by default — a write made
   * outside an explicit transaction commits on its own connection before
   * returning (so it's durable and visible across pooled connections). Inside
   * startTransaction()/commit()/rollback() the per-statement commit is
   * suppressed, so explicit transactions stay atomic. Set TINA4_AUTOCOMMIT=false
   * for strict manual-commit mode.
   */
  private autoCommit: boolean = ["true", "1", "yes"].includes(
    (process.env.TINA4_AUTOCOMMIT ?? "true").toLowerCase(),
  );
  private lastError: string | null = null;

  /** Database engine type (sqlite, postgres, mysql, mssql, firebird) */
  private dbType: string = "sqlite";

  /**
   * Async-local storage for the adapter pinned to the current transaction.
   *
   * With pooling enabled, ordinary calls round-robin through the pool. Inside
   * a transaction, however, all calls must land on the SAME adapter — otherwise
   * startTransaction(), execute() and commit() each rotate to a different
   * connection and the transaction is meaningless (executes autocommit on
   * whatever adapter they hit; the final commit lands on yet another adapter
   * that has nothing to commit; rollback() is silently no-op'd).
   *
   * AsyncLocalStorage is the Node analog of Python's threading.local. It pins
   * the adapter to the current async task tree so concurrent transactions on
   * the same Database don't clobber each other. startTransaction() sets the
   * pin via .enterWith(); commit()/rollback() clear it.
   */
  private leases = new Map<DatabaseAdapter, object>();
  private discardedSlots = new Set<number>();
  private leaseOwner = new AsyncLocalStorage<object>();
  private waiters: PoolWaiter[] = [];
  private operationStore = new AsyncLocalStorage<{ adapter: DatabaseAdapter; active: boolean }>();

  private txStore: AsyncLocalStorage<{ adapter: DatabaseAdapter | null; depth?: number }> = new AsyncLocalStorage();

  /**
   * Create a Database wrapping an existing adapter.
   * For creating a Database from a URL, use the async static factories:
   *   Database.create(url) or Database.fromEnv()
   */
  constructor(adapter: DatabaseAdapter) {
    this.adapter = adapter;
    if (adapter) lenders.set(adapter, this);
    // An opened connection is an ACTIVATED dependency: it gates readiness by
    // default, unless the application downgraded it with
    // Readiness.unregister("database") (ADR-0046 decision D).
    this.readinessRef = new WeakRef(this);
    liveDatabases.add(this.readinessRef);
    Readiness._registerFramework("database", databaseReadinessCheck);
  }

  /** This Database's entry in the readiness set; removed by close(). */
  private readinessRef: WeakRef<Database> | null = null;

  /**
   * One non-mutating round trip on a borrowed connection; throws when it cannot
   * answer by `deadline` (a performance.now() instant). @internal
   *
   * Bounded at the driver where the driver allows (ADR-0046 decision B): a
   * reconnect's connect timeout is cut to the time left (withReadinessDeadline),
   * and an adapter with a readinessProbe() bounds its own statement. A
   * connection that fails the probe is retired, not lent again, so the next
   * borrower opens a fresh one instead of drawing a dead socket.
   */
  async _readinessProbe(deadline: number): Promise<void> {
    await withReadinessDeadline(deadline, async () => {
      const adapter = await this.acquireAdapter({});
      let failed = false;
      try {
        const raw = adapter instanceof CachedDatabaseAdapter ? adapter.rawAdapter() : adapter;
        const remaining = Math.max(1, Math.ceil(deadline - performance.now()));
        if (typeof raw.readinessProbe === "function") {
          await raw.readinessProbe(remaining);
        } else {
          await directFetchOne(raw, readinessStatement(raw.getDatabaseType()));
        }
      } catch (error) {
        failed = true;
        throw error;
      } finally {
        await this.releaseAdapter(adapter, failed);
      }
    });
  }

  /** @internal The connection this async context holds (transaction or operation), or null. */
  _ownedAdapter(): DatabaseAdapter | null {
    const pinned = this.txStore.getStore()?.adapter;
    if (pinned) return pinned;
    const operation = this.operationStore.getStore();
    return operation?.active ? operation.adapter : null;
  }

  /** @internal True while a facade operation runs in this async context. */
  _inOperation(): boolean {
    return !!this.operationStore.getStore()?.active;
  }

  /** @internal Run `fn` on this context's connection, or on one borrowed for the call. */
  async _onConnection<T>(fn: (connection: DatabaseAdapter) => Promise<T>): Promise<T> {
    const owned = this._ownedAdapter();
    if (owned) return fn(owned);
    return this.withConnectionOperation(() => fn(this.getNextAdapter()));
  }

  /**
   * Set the engine type ("sqlite" | "postgres" | "mysql" | "mssql" |
   * "firebird" | "mongodb"). The static `Database.create` factory assigns the
   * private `dbType` directly; `initDatabase()` (a free function, no private
   * access) routes through this setter so a URL connection is correctly typed.
   * Without it a `postgres://` connection kept the `"sqlite"` default and
   * `getNextId()` took the SQLite branch — hitting the non-existent
   * `tina4_sequences` table on PostgreSQL instead of native sequences (#255).
   */
  setDbType(type: string): void {
    this.dbType = type;
  }

  /**
   * Async factory: creates a Database from a connection URL.
   * Works with all adapter types (sqlite, postgres, mysql, mssql, firebird).
   *
   * @param url - Connection URL
   * @param username - Optional username
   * @param password - Optional password
   * @param pool - Pool size. Omitted: TINA4_DB_POOL, else 10 (ADR-0074). 0 is one
   *   connection; N > 0 is up to N connections, opened as they are needed. SQLite
   *   always uses one connection (see effectivePoolSize).
   */
  static async create(url: string, username?: string, password?: string, pool?: number): Promise<Database> {
    const parsed = parseDatabaseUrl(url, username, password);
    pool = effectivePoolSize(parsed.engine, pool ?? resolveDbPool());
    // One hooks array, shared with every adapter this Database opens (ADR-0110).
    const hooks: ConnectHook[] = [];
    const open = async (): Promise<DatabaseAdapter> => {
      const raw = await createAdapterFromUrl(url, username, password);
      raw.useConnectHooks?.(hooks);
      await runConnectHooks(raw, hooks);
      return raw;
    };

    if (pool > 0) {
      // Pooled mode — one connection now (it names the engine, proves the URL
      // and backs the ORM's bound adapter), the rest opened as they are needed:
      // an idle app holds one connection. Every connection is wrapped with the
      // query cache backed by ONE shared store so a write on any pooled
      // connection invalidates reads cached by all of them.
      const sharedCache = new QueryCache({ maxSize: 10000 });
      const first = wrapWithCache(await open(), { sharedCache });

      // Set the first adapter as the global default (already cache-wrapped).
      activeAdapter = first;

      const db = new Database(first);
      db._poolSize = pool;
      db.pool = [first, ...Array<DatabaseAdapter | null>(pool - 1).fill(null)];
      for (let idx = 1; idx < pool; idx++) db.discardedSlots.add(idx);
      db.poolIndex = 0;
      db.adapter = null;  // Don't use single-adapter path
      db.adapterFactory = async () => wrapWithCache(await open(), { sharedCache });
      db.dbType = parsed.engine;
      db.connectHooks = hooks;
      return exposeDb(db);
    }

    // Single-connection mode — wrap once and share the SAME wrapped adapter
    // between getAdapter() (ORM reads) and the Database wrapper (db.fetch()),
    // so both hit one cache + one set of counters.
    const adapter = await open();
    const wrapped = setAdapter(adapter);
    const db = new Database(wrapped);
    db.dbType = parsed.engine;
    db.connectHooks = hooks;
    return exposeDb(db);
  }

  /**
   * Create a Database from an environment variable.
   * @param envKey - Name of the env var holding the connection URL. Defaults to "TINA4_DATABASE_URL".
   * @param pool - Pool size; omitted means TINA4_DB_POOL, else 10 (ADR-0074).
   */
  static async fromEnv(envKey = "TINA4_DATABASE_URL", pool?: number): Promise<Database> {
    const url = process.env[envKey];
    if (!url) {
      throw new Error(`Environment variable "${envKey}" is not set.`);
    }
    return Database.create(url, undefined, undefined, pool);
  }

  /**
   * The connection slots this Database lends: the pool, or its one connection.
   *
   * ADR-0074: a connection is lent to ONE borrower at a time, and that includes
   * the single-connection mode (pool 0). It used to be shared, so a concurrent
   * request's statement ran inside another request's open transaction and its
   * auto-commit committed that transaction (#231). Pool 0 is now a pool of one.
   */
  private slots(): (DatabaseAdapter | null)[] {
    return this._poolSize > 0 ? this.pool : [this.adapter];
  }

  /** Connect hooks, shared with every adapter this Database opens (ADR-0110). */
  private connectHooks: ConnectHook[] = [];

  /**
   * Run `hook(adapter)` on every open connection, on each new one, and on each
   * connection an adapter re-opens after the server dropped it - before any
   * statement runs on it (ADR-0110, tina4-python#337). Use it to restore session
   * state a reconnect would otherwise lose: SET search_path,
   * set_config(..., false). State that changes per request cannot be a hook:
   * set TINA4_DB_RECONNECT_RETRY=false and restore it yourself. Connections a
   * pool opens later (ADR-0074: only as concurrency needs them) run the hooks
   * as they open.
   */
  async addConnectHook(hook: ConnectHook): Promise<void> {
    this.connectHooks.push(hook);
    for (const adapter of this.slots()) {
      if (!adapter) continue;
      adapter.useConnectHooks?.(this.connectHooks);
      const raw = adapter instanceof CachedDatabaseAdapter ? adapter.rawAdapter() : adapter;
      await hook(raw);
    }
  }

  /** A free connection (round-robin), or null when every one is lent out. */
  private freeAdapter(): DatabaseAdapter | null {
    const slots = this.slots();
    for (let offset = 0; offset < slots.length; offset++) {
      const idx = (this.poolIndex + offset) % slots.length;
      const adapter = slots[idx];
      if (adapter && !this.leases.has(adapter)) {
        this.poolIndex = (idx + 1) % slots.length;
        return adapter;
      }
    }
    return null;
  }

  /**
   * Non-owning peek for synchronous metadata (cache stats, last id). The single
   * connection is always returned; a pool never exposes another context's lease.
   */
  private availableAdapter(): DatabaseAdapter {
    if (this._poolSize === 0) return this.adapter!;
    const adapter = this.freeAdapter();
    if (!adapter) throw new Error(`Database connection pool exhausted (TINA4_DB_POOL=${this._poolSize})`);
    return adapter;
  }

  /** Lend a free connection now, without waiting (the synchronous checkout()). */
  private reserveAdapter(owner: object): DatabaseAdapter {
    const adapter = this.freeAdapter();
    if (!adapter) throw new Error(`Database connection pool exhausted (TINA4_DB_POOL=${this._poolSize})`);
    this.leases.set(adapter, owner);
    return adapter;
  }

  /**
   * Lend a connection, waiting for one to come back when all are lent out
   * (ADR-0074, parity with Python's ConnectionPool.checkout_async). Waiters are
   * served first come, first served; a wait longer than TINA4_DB_POOL_TIMEOUT
   * (30s; 0 or less waits forever) fails with DatabasePoolExhausted naming
   * TINA4_DB_POOL, and never touches the owner's transaction.
   */
  private async acquireAdapter(owner: object): Promise<DatabaseAdapter> {
    if (!this.waiters.length) {
      const adapter = this.freeAdapter();
      if (adapter) { this.leases.set(adapter, owner); return adapter; }
      // Every open connection is busy: open the next one while under the bound.
      const slot = this.unopenedSlot();
      if (slot !== undefined) return this.openSlot(slot, owner);
    }
    const timeout = resolvePoolTimeoutSeconds();
    const started = Date.now();
    return new Promise<DatabaseAdapter>((resolve, reject) => {
      const waiter: PoolWaiter = { owner, resolve, reject, timer: null };
      if (timeout !== null) {
        waiter.timer = setTimeout(() => {
          const at = this.waiters.indexOf(waiter);
          if (at >= 0) this.waiters.splice(at, 1);
          reject(new DatabasePoolExhausted(this._poolSize, (Date.now() - started) / 1000, timeout));
        }, timeout * 1000);
      }
      this.waiters.push(waiter);
      this.dispatchWaiters();
    });
  }

  /** A slot with no open connection (never opened, or discarded), reserved, or undefined. */
  private unopenedSlot(): number | undefined {
    if (!this.adapterFactory) return undefined;
    for (const idx of this.discardedSlots) {
      this.discardedSlots.delete(idx);
      return idx;
    }
    return undefined;
  }

  /** Open the connection for a reserved slot and lend it to `owner`. */
  private async openSlot(idx: number, owner: object): Promise<DatabaseAdapter> {
    let adapter: DatabaseAdapter;
    try { adapter = await this.adapterFactory!(); }
    catch (error) { this.discardedSlots.add(idx); this.dispatchWaiters(); throw error; }
    lenders.set(adapter, this);
    this.pool[idx] = adapter;
    this.leases.set(adapter, owner);
    return adapter;
  }

  /** Hand free connections to waiters in arrival order. */
  private dispatchWaiters(): void {
    while (this.waiters.length) {
      const adapter = this.freeAdapter();
      if (!adapter) {
        const slot = this.unopenedSlot();
        if (slot === undefined) return;
        const waiter = this.waiters.shift()!;
        if (waiter.timer) clearTimeout(waiter.timer);
        this.openSlot(slot, waiter.owner).then(waiter.resolve, waiter.reject);
        continue;
      }
      const waiter = this.waiters.shift()!;
      if (waiter.timer) clearTimeout(waiter.timer);
      this.leases.set(adapter, waiter.owner);
      waiter.resolve(adapter);
    }
  }

  private async releaseAdapter(adapter: DatabaseAdapter, discard = false): Promise<void> {
    try {
      // The single connection has no factory to reopen it, so it is kept.
      if (discard && this._poolSize > 0) {
        const idx = this.pool.indexOf(adapter);
        if (idx >= 0) {
          this.pool[idx] = null;
          this.discardedSlots.add(idx);
          adapter.close();
        }
      }
    } finally {
      this.leases.delete(adapter);
      this.dispatchWaiters();
    }
  }

  private async withConnectionOperation<T>(fn: () => Promise<T>): Promise<T> {
    if (this.txStore.getStore()?.adapter || this.operationStore.getStore()?.active) return fn();
    // Claim the operation context BEFORE awaiting the lease, so the waiting
    // continuation and every nested call inside fn() share the one lease.
    const operation = { adapter: null as unknown as DatabaseAdapter, active: false };
    return this.operationStore.run(operation, async () => {
      const adapter = await this.acquireAdapter({});
      operation.adapter = adapter;
      operation.active = true;
      try { return await fn(); }
      finally {
        operation.active = false;
        if (this.txStore.getStore()?.adapter !== adapter) await this.releaseAdapter(adapter);
      }
    });
  }

  private getNextAdapter(): DatabaseAdapter {
    const pinned = this.txStore.getStore()?.adapter;
    if (pinned) return pinned;
    const operation = this.operationStore.getStore();
    if (operation?.active) return operation.adapter;
    return this.availableAdapter();
  }

  /** Non-owning peek excluding leased connections. Use checkout/checkin for concurrent raw driver work. */
  getAdapter(): DatabaseAdapter {
    return this.getNextAdapter();
  }

  /** Get the pool size (0 = single connection mode). */
  poolSize(): number {
    return this._poolSize;
  }

  /** Alias for poolSize() — returns total pool size (0 = single connection mode). */
  size(): number {
    return this._poolSize;
  }

  /** Get the number of active (created) connections in the pool. */
  activeCount(): number {
    if (this._poolSize === 0) return this.adapter ? 1 : 0;
    return this.pool.filter(a => a !== null).length;
  }

  /**
   * Borrow a connection from the pool (or the single adapter).
   * The caller is responsible for returning it via checkin().
   */
  checkout(): DatabaseAdapter {
    let owner = this.leaseOwner.getStore();
    if (!owner) { owner = {}; this.leaseOwner.enterWith(owner); }
    return this.reserveAdapter(owner);
  }

  /** Only the borrowing async context can release an explicit lease. */
  checkin(adapter: DatabaseAdapter): void {
    if (!this.leases.has(adapter) || this.leases.get(adapter) !== this.leaseOwner.getStore()) {
      throw new Error("Database connection lease owner mismatch");
    }
    this.leases.delete(adapter);
    this.dispatchWaiters();
  }

  /**
   * Close all pooled connections and clear the pool.
   * Equivalent to close() but named for explicit pool teardown.
   */
  closeAll(): void {
    this.close();
  }

  /** Query rows with optional pagination. Returns a DatabaseResult wrapper.
   *
   * Async since v3.14.0 (Option A): the public API awaits the adapter's
   * `*Async` method when present (PostgreSQL/MySQL/MSSQL/Firebird/Mongo) and
   * falls back to the synchronous method for SQLite (`node:sqlite` is sync, so
   * the fallback resolves instantly). This is the breaking change that makes
   * the wrapper work uniformly across every engine.
   */
  /**
   * Fetch rows with pagination, capped at DEFAULT_ROW_CAP (100) when the
   * caller does not pass a limit.
   *
   * The cap is the one row-cap number the whole family shares (Python, PHP and
   * Ruby all default `fetch` to 100). Node was the outlier: `limit` was
   * optional with NO default, so a bare `db.fetch("select * from big_table")`
   * returned every row.
   *
   * `fetchAll` deliberately does NOT inherit the cap — see below.
   */
  async fetch(sql: string, params?: unknown[], limit?: number, offset?: number, opts?: { noCache?: boolean }): Promise<DatabaseResult> {
    return this.withConnectionOperation(async () => {
      return this._fetchWithLimit(sql, params, limit ?? DEFAULT_ROW_CAP, offset, opts);
    });
  }

  /**
   * The shared read body. `limit` is passed through VERBATIM: `undefined`
   * means "no LIMIT clause at all", which is how `fetchAll` stays uncapped.
   *
   * This exists because Node's adapters treat `limit: 0` as `LIMIT 0` (zero
   * rows), not as the "no truncation" sentinel Python and PHP use — so the cap
   * cannot live on the parameter default, or `fetchAll()` would silently
   * inherit it and stop returning every row.
   */
  private async _fetchWithLimit(sql: string, params?: unknown[], limit?: number, offset?: number, opts?: { noCache?: boolean }): Promise<DatabaseResult> {
    return this.withConnectionOperation(async () => {
      // v3.13.12: strip trailing `;` before the adapter wraps with COUNT(*)
      // or appends LIMIT/OFFSET. Without this, `"SELECT * FROM t;"` becomes
      // `"SELECT * FROM t; LIMIT 100 OFFSET 0"` — a syntax error.
      sql = stripTrailingSemicolons(sql);
      const adapter = this.getNextAdapter();
      try {
        // A WRITE that returns rows (INSERT/UPDATE/DELETE ... RETURNING, a
        // data-modifying CTE) runs exactly once: no LIMIT/OFFSET (a syntax error on
        // DML), no COUNT probe (it would re-run the statement), never cached, and
        // committed like execute() (tina4-python#133 contract).
        if (SQLTranslator.isWriteStatement(sql)) {
          const written = await adapterFetch(adapter, sql, params, undefined, undefined, true);
          await this.commitFetchWrite(adapter);
          this.lastError = null;
          return new DatabaseResult(written, undefined, written.length, undefined, undefined, adapter, sql);
        }
        // `opts.noCache` bypasses the query cache for this one call — no lookup,
        // no store, run directly (mirrors the Python master's `no_cache`).
        const rows = await adapterFetch(adapter, sql, params, limit, offset, opts?.noCache);
        this.lastError = null;
        const total = await probeTotal(adapter, sql, params, limit);
        return new DatabaseResult(rows, undefined, total, limit, offset, adapter, sql);
      } catch (e: any) {
        // v3.13.11 #49.2: fetch() records last_error like execute() does.
        this.lastError = e?.message ?? String(e);
        throw e;
      }
    });
  }

  /**
   * Fetch a single row or null.
   *
   * Pass `{ noCache: true }` as the trailing options object to bypass the
   * query cache for this one call — no lookup, no store, run directly
   * (mirrors the Python master's `no_cache`). Default preserves caching.
   */
  async fetchOne<T = Record<string, unknown>>(sql: string, params?: unknown[], opts?: { noCache?: boolean }): Promise<T | null> {
    return this.withConnectionOperation(async () => {
      sql = stripTrailingSemicolons(sql);
      const adapter = this.getNextAdapter();
      try {
        // DB-contract A: route fetchOne through the SAME error-capturing path as
        // fetch()/execute(). Pre-3.13.37 it called the adapter directly, so a SQL
        // error raised (good) but db.getError() stayed null — the public API
        // couldn't read the cause. Now it FAILS LOUD *and* populates lastError.
        // The throw happens before the CachedDatabaseAdapter ever reaches its
        // cache.set(), so a buried failure can never be cached either.
        // A write through fetchOne (the natural home of `INSERT ... RETURNING id`)
        // is never cached and commits like execute() (tina4-python#133 contract).
        const isWrite = SQLTranslator.isWriteStatement(sql);
        const row = (adapter as any).fetchOneAsync
          ? await (adapter as any).fetchOneAsync(sql, params, isWrite || opts?.noCache)
          : adapter.fetchOne<T>(sql, params);
        if (isWrite) await this.commitFetchWrite(adapter);
        this.lastError = null;
        return row;
      } catch (e: any) {
        this.lastError = e?.message ?? String(e);
        throw e;
      }
    });
  }

  /**
   * Fetch rows and return the records array directly.
   *
   * Symmetric with `fetchOne`. For the common case where you just want
   * the rows and don't need the `DatabaseResult` metadata, this is one
   * less attribute access than `fetch(...).records`.
   *
   *     const rows = db.fetchAll("SELECT * FROM users WHERE active = ?", [true]);
   *     for (const row of rows) console.log(row.name);
   *
   * Returns `[]` (not `null`) when no rows match. Cross-framework parity
   * with Python `db.fetch_all()`, PHP `$db->fetchAll()`, and Ruby `db.fetch_all`.
   *
   * Pass `{ noCache: true }` as the trailing options object to bypass the
   * query cache for this one call — no lookup, no store, run directly
   * (mirrors the Python master's `no_cache`). The options object is a
   * SEPARATE trailing argument, never the params array.
   */
  async fetchAll<T = Record<string, unknown>>(sql: string, params?: unknown[], limit?: number, offset?: number, opts?: { noCache?: boolean }): Promise<T[]> {
    return this.withConnectionOperation(async () => {
      // Routes through _fetchWithLimit, NOT fetch(), so `limit` stays verbatim.
      // Going through fetch() would apply the 100-row cap and make a method
      // called "fetchAll" quietly stop returning them all.
      return (await this._fetchWithLimit(sql, params, limit, offset, opts)).records as T[];
    });
  }

  /**
   * Close a write that ran through fetch()/fetchOne() the way execute() closes
   * its own: auto-commit outside an explicit transaction, and leave it to the
   * caller's commit()/rollback() inside one.
   */
  private async commitFetchWrite(adapter: DatabaseAdapter): Promise<void> {
    if (this.autoCommit && !this.inExplicitTransaction()) {
      try { await directCommit(adapter); } catch { /* no active transaction */ }
    }
  }

  /**
   * Execute a write statement.
   *
   * On SUCCESS returns `true` for simple writes, or the result set when the
   * SQL contains RETURNING / CALL / EXEC / SELECT.
   *
   * On a SQL error (bad SQL, constraint violation, dead/aborted connection,
   * missing driver) it FAILS LOUD: it records the cause on `lastError`
   * (readable via `getError()`) and then RE-THROWS — it never swallows the
   * error and returns `false`. This mirrors `fetch()`/`fetchOne()`, which
   * already raise. Callers that need a boolean (e.g. ORM `save()`,
   * `createTable()`, the migration runner, dev-admin/MCP DB tools) must
   * `try/catch` and convert, rather than testing the return value.
   */
  async execute(sql: string, params?: unknown[]): Promise<boolean | unknown> {
    return this.withConnectionOperation(async () => {
      try {
        const adapter = this.getNextAdapter();
        // A statement that PRODUCES ROWS (SELECT, WITH ... SELECT, a write with
        // RETURNING / SQL Server OUTPUT, a CALL/EXEC result set) returns them as
        // the SAME DatabaseResult fetch() returns - run exactly once, with no
        // COUNT probe and no LIMIT/OFFSET (cross-framework contract, matching
        // PHP). It used to hand back the raw driver object (pg Result, tedious
        // {rows}, a mysql2/odbc array), and on SQLite and Firebird the rows were
        // lost entirely because their execute() returns none.
        const kind = SQLTranslator.rowsKind(sql);
        let rows: unknown[] | undefined;
        let result: unknown;
        if (kind) {
          rows = await adapterExecuteRows(adapter, sql, params);
          if (rows === undefined) {
            result = await adapterExecute(adapter, sql, params);
            rows = rowsFromExecuteResult(result);
          }
        } else {
          result = await adapterExecute(adapter, sql, params);
        }
        if (this.autoCommit && !this.inExplicitTransaction()) {
          try { await directCommit(adapter); } catch { /* no active transaction */ }
        }
        this.lastError = null;
        if (kind && rows !== undefined && (kind !== "procedure" || rows.length > 0)) {
          return new DatabaseResult(rows as Record<string, unknown>[], undefined, rows.length, undefined, undefined, adapter, sql);
        }
        if (kind === "procedure") return result ?? true;
        return true;
      } catch (e: any) {
        this.lastError = e?.message ?? String(e);
        throw e;
      }
    });
  }

  /**
   * Insert one row (object) or a batch of rows (array of objects) into a table.
   *
   * FAIL LOUD, matching update()/delete()/truncate(): a real driver failure
   * (e.g. a NOT NULL / UNIQUE constraint violation) throws rather than
   * resolving to `{ success: false, affectedRows: 0 }`. The async adapters
   * (Postgres/MySQL/MSSQL/Firebird) already throw directly from insertAsync();
   * SQLiteAdapter.insert() is the one adapter that CATCHES the driver error
   * and returns a `{ success: false, error }` result instead (its own
   * documented contract for the synchronous path) — assertWrote is what
   * converts that into the same thrown DatabaseException every other engine
   * already produces, exactly as it already does for update/delete/truncate.
   */
  async insert(table: string, data: Record<string, unknown> | Record<string, unknown>[]): Promise<DatabaseWriteResult> {
    return this.withConnectionOperation(async () => {
      const adapter = this.getNextAdapter();
      // ADR-0069 (G3): every row's keys, not only the first row's (the adapters
      // build a batch from row 0).
      for (const row of Array.isArray(data) ? data : [data]) this.assertWriteKeys(row);
      const result = (adapter as any).insertAsync
        ? await (adapter as any).insertAsync(table, data)
        : adapter.insert(table, data);
      if (this.autoCommit && !this.inExplicitTransaction()) {
        try { await directCommit(adapter); } catch { /* no active transaction */ }
      }
      return Database.assertWrote(result, "insert", table);
    });
  }

  /**
   * The table's primary-key column, introspected once and cached.
   *
   * Uses the cross-engine getColumns() contract (v3.13.14, #48), which reports
   * primaryKey per column on every adapter. Resolves to null when the table has
   * no primary key or cannot be introspected.
   */
  async primaryKey(table: string): Promise<string[]> {
    return this.withConnectionOperation(async () => {
      if (!this._pkCache.has(table)) {
        let pk: string[] = [];
        try {
          const columns = await this.getColumns(table);
          // ADR-0044 amendment: sort by primaryKeyPosition so a composite
          // PRIMARY KEY (b, a) returns ["b", "a"] (declared key order), not
          // table-column order. A column with no reported position sorts last.
          const pkColumns = columns.filter((c) => c.primaryKey);
          pkColumns.sort((a, b) => {
            const posA = a.primaryKeyPosition ?? null;
            const posB = b.primaryKeyPosition ?? null;
            if (posA === posB) return 0;
            if (posA === null) return 1;
            if (posB === null) return -1;
            return posA - posB;
          });
          pk = pkColumns.map((c) => c.name);
        } catch {
          pk = [];
        }
        this._pkCache.set(table, pk);
      }
      return this._pkCache.get(table) ?? [];
    });
  }

  /**
   * A failed write must be loud.
   *
   * The adapters catch a SQL error and return { success: false, affectedRows: 0 },
   * so a filterless update produced invalid SQL ("... WHERE ") and reported
   * nothing rather than raising. A caller who does not inspect the result
   * believes the write landed (audit feature 4, P1).
   */
  private static assertWrote(result: DatabaseWriteResult, verb: string, table: string): DatabaseWriteResult {
    if (result && (result as any).success === false) {
      throw new Error(
        `${verb} failed on ${table}: ${(result as any).error ?? "unknown error"}`,
      );
    }
    return result;
  }

  /**
   * Update rows. A write with no filter is an error, not a full-table write.
   *
   * With no explicit filter the primary key is taken out of `data` and used as
   * the WHERE clause. With neither a filter nor a primary key in `data` this
   * throws rather than silently changing nothing (audit feature 4, P1).
   */
  async update(table: string, data: Record<string, unknown>, filter?: Record<string, unknown> | string, params?: unknown[]): Promise<DatabaseWriteResult> {
    return this.withConnectionOperation(async () => {
      this.assertWriteKeys(data, filter);
      let effectiveFilter: Record<string, unknown> | string = filter ?? {};
      let effectiveData = data;

      // A string filter is the OTHER documented form ("id = ?" + params), so it
      // must be tested as a string: Object.keys("id = ?") is ["0",..,"5"], which
      // is non-empty by accident rather than by meaning — and an EMPTY string
      // filter would then be treated as a real filter instead of falling through
      // to the primary key.
      const filterIsEmpty = typeof effectiveFilter === "string"
        ? effectiveFilter.trim() === ""
        : Object.keys(effectiveFilter).length === 0;

      if (filterIsEmpty) {
        const pkColumns = await this.primaryKey(table);
        // Resolve each key column to the caller's OWN key for it, matched
        // case-insensitively.
        //
        // The engines disagree about identifier case BY DESIGN and always will:
        // Firebird folds an unquoted identifier to UPPER, PostgreSQL folds it to
        // LOWER, MySQL and SQLite preserve what was typed. Introspection returns
        // the ENGINE's spelling while `data` carries the caller's, so `c in data`
        // failed on whichever engine folds the other way. A case-sensitivity bug,
        // not a Firebird quirk - Firebird just made it visible first.
        //
        // Deliberately does NOT lower-case introspection output: that would
        // special-case one engine and break a genuinely quoted mixed-case table.
        // The WHERE is built from the ENGINE's column name and the CALLER's value.
        const resolved: Record<string, string> = {};
        const missing: string[] = [];
        for (const col of pkColumns) {
          const folded = String(col).toLowerCase();
          const matches = Object.keys(data).filter((k) => k.toLowerCase() === folded);
          if (matches.length > 1) {
            // Ambiguity is refused, never guessed - choosing wrong here writes the
            // WHERE clause of an UPDATE.
            throw new Error(
              `update was given more than one key for the primary-key column ${col}: ` +
                `[${matches.slice().sort().join(", ")}] (table=${table}). These differ ` +
                `only by case, so which one identifies the row is ambiguous - pass ` +
                `exactly one, or pass an explicit filter.`,
            );
          }
          if (matches.length === 1) resolved[col] = matches[0];
          else missing.push(col);
        }
        if (pkColumns.length === 0 || missing.length > 0) {
          throw new Error(
            `update requires a filter or the complete primary key in the data; pass ` +
              `filter explicitly to update multiple rows (table=${table}, ` +
              `primary key=[${pkColumns.join(", ")}], missing from data=[${missing.join(", ")}]). ` +
              `To empty a table use truncate(${table}).`,
          );
        }
        // EVERY key column goes into the WHERE. A composite key built from only its
        // first column would match every row sharing that value - the data-loss bug
        // this method exists to prevent, reintroduced.
        effectiveData = { ...data };
        const keyed: Record<string, unknown> = {};
        for (const col of pkColumns) {
          const callerKey = resolved[col];
          keyed[col] = effectiveData[callerKey];
          delete effectiveData[callerKey];
        }
        if (Object.keys(effectiveData).length === 0) {
          throw new Error(
            `update was given only the primary key [${pkColumns.join(", ")}] and no ` +
              `columns to set (table=${table})`,
          );
        }
        effectiveFilter = keyed;
      }

      const adapter = this.getNextAdapter();
      const result = (adapter as any).updateAsync
        ? await (adapter as any).updateAsync(table, effectiveData, effectiveFilter, params)
        : adapter.update(table, effectiveData, effectiveFilter, params);
      if (this.autoCommit && !this.inExplicitTransaction()) {
        try { await directCommit(adapter); } catch { /* no active transaction */ }
      }
      return Database.assertWrote(result, "update", table);
    });
  }

  /**
   * ADR-0069 (G3): a data or filter-map key must be a plain identifier - it is
   * emitted as a column name. Checked here, before any adapter work, so every
   * engine raises the same error; the SQL builders (sqlDialect) check again for
   * callers that use an adapter directly. MongoDB builds no SQL and its keys are
   * document paths, so it is left alone.
   */
  private assertWriteKeys(data?: Record<string, unknown>, filter?: unknown): void {
    // The engine, read without advancing the pool's round-robin.
    const anyAdapter = this._poolSize > 0 ? this.pool[0] : this.adapter;
    if (anyAdapter?.getDatabaseType() === "mongodb") return;
    if (data) assertColumnNames(Object.keys(data));
    if (filter && typeof filter === "object" && !Array.isArray(filter)) {
      assertColumnNames(Object.keys(filter as Record<string, unknown>));
    }
  }

  /** Delete rows. A filterless delete throws; use truncate() to empty a table. */
  async delete(table: string, filter?: Record<string, unknown> | string | Record<string, unknown>[], params?: unknown[]): Promise<DatabaseWriteResult> {
    return this.withConnectionOperation(async () => {
      const effectiveFilter = filter ?? {};
      // A BLANK string counts as no filter. The old guard skipped the emptiness
      // test for anything typed string, so `delete(t, "")` fell through to the
      // adapter, which renders an empty WHERE as `DELETE FROM "t"` — a silent
      // whole-table delete through the very method that exists to make that
      // impossible. truncate() is the explicit spelling.
      const filterIsEmpty = Array.isArray(effectiveFilter)
        ? effectiveFilter.length === 0
        : typeof effectiveFilter === "string"
          ? effectiveFilter.trim() === ""
          : Object.keys(effectiveFilter).length === 0;
      if (filterIsEmpty) {
        throw new Error(
          `delete requires a filter (table=${table}). To remove every row use truncate(${table}).`,
        );
      }

      const adapter = this.getNextAdapter();
      for (const each of Array.isArray(effectiveFilter) ? effectiveFilter : [effectiveFilter]) {
        this.assertWriteKeys(undefined, each);
      }
      // A LIST of filter maps deletes each one. Only the SQLite adapter handled
      // the list itself; the others read the array's indices ("0", "1", ...) as
      // column names. Deleting one map at a time gives every engine the same form.
      if (Array.isArray(effectiveFilter)) {
        let affectedRows = 0;
        for (const each of effectiveFilter) {
          const one = (adapter as any).deleteAsync
            ? await (adapter as any).deleteAsync(table, each, params)
            : adapter.delete(table, each, params);
          affectedRows += Number(Database.assertWrote(one, "delete", table)?.affectedRows ?? 0);
        }
        if (this.autoCommit && !this.inExplicitTransaction()) {
          try { await directCommit(adapter); } catch { /* no active transaction */ }
        }
        return { success: true, affectedRows };
      }
      const result = (adapter as any).deleteAsync
        ? await (adapter as any).deleteAsync(table, effectiveFilter, params)
        : adapter.delete(table, effectiveFilter, params);
      if (this.autoCommit && !this.inExplicitTransaction()) {
        try { await directCommit(adapter); } catch { /* no active transaction */ }
      }
      return Database.assertWrote(result, "delete", table);
    });
  }

  /** Remove every row. The explicit spelling of a whole-table delete. */
  async truncate(table: string): Promise<DatabaseWriteResult> {
    return this.withConnectionOperation(async () => {
      const adapter = this.getNextAdapter();
      // The adapters' delete() already accepts a raw string WHERE clause.
      const result = (adapter as any).deleteAsync
        ? await (adapter as any).deleteAsync(table, "1 = 1", [])
        : adapter.delete(table, "1 = 1" as any, []);
      if (this.autoCommit && !this.inExplicitTransaction()) {
        try { await directCommit(adapter); } catch { /* no active transaction */ }
      }
      return Database.assertWrote(result, "truncate", table);
    });
  }

  /** Close all database connections (pool or single). */
  close(): void {
    if (this.readinessRef) liveDatabases.delete(this.readinessRef);
    this.readinessRef = null;
    this.discardedSlots.clear();
    if (this._poolSize > 0) {
      for (let i = 0; i < this.pool.length; i++) {
        if (this.pool[i] !== null) {
          this.pool[i]!.close();
          this.pool[i] = null;
        }
      }
    } else if (this.adapter) {
      this.adapter.close();
    }
  }

  /**
   * True while an explicit transaction is active on the current async context.
   * startTransaction() pins an adapter into txStore; commit()/rollback() clear
   * it. Standalone writes only auto-commit when this is false, so per-statement
   * commits never break the atomicity of an explicit transaction.
   */
  private inExplicitTransaction(): boolean {
    return !!this.txStore.getStore()?.adapter;
  }

  /**
   * Start a transaction. Pins the adapter to the current async context for
   * the whole transaction so executes and the final commit/rollback all run
   * on the same connection (critical when pool > 0).
   *
   * Nested-begin guard (DB-contract C): a second startTransaction() on a
   * context that already has a pinned adapter is a double-begin — the inner
   * BEGIN silently commits or no-ops on most engines, leaving the connection
   * mid-transaction with the caller none the wiser. We keep a depth counter and
   * log a clear warning instead of silently re-beginning; the pin stays on the
   * original adapter so the eventual commit/rollback still land on the right
   * connection, and the matching inner commit just unwinds the depth.
   */
  async startTransaction(): Promise<void> {
    let store = this.txStore.getStore();
    if (store?.adapter) {
      const depth = store.depth ?? 1;
      console.warn(
        "[tina4] startTransaction() called while a transaction is already open " +
        `on this context (depth would become ${depth + 1}). Nested transactions ` +
        "are not supported — the existing transaction stays open on its pinned " +
        "connection and this nested begin is ignored. Commit or rollback the " +
        "outer transaction first.",
      );
      store.depth = depth + 1;
      return;
    }
    // Establish the mutable context before awaiting a reconnect/BEGIN so the
    // caller's continuation retains the pin, including after a discarded slot.
    if (!store) { store = { adapter: null, depth: 0 }; this.txStore.enterWith(store); }
    // Inside an ordinary operation the transaction adopts that operation's lease;
    // otherwise it waits for a connection like any other borrower.
    const operation = this.operationStore.getStore();
    const adapter = operation?.active ? operation.adapter : await this.acquireAdapter({});
    store.adapter = adapter;
    store.depth = 1;
    try { await directStartTransaction(adapter); }
    catch (error) {
      const current = this.txStore.getStore();
      if (current) { current.adapter = null; current.depth = 0; }
      await this.releaseAdapter(adapter, true);
      throw error;
    }
  }

  /**
   * Commit the current transaction.
   *
   * FAIL LOUD (DB-contract C): if the underlying commit raises, capture
   * lastError and RE-THROW — never swallow. On failure the transaction pin is
   * RETAINED so the caller's follow-up rollback() lands on the SAME connection
   * (clearing it would leak a dirty connection back into the pool and route the
   * rollback to a different one). The pin is cleared ONLY on a successful
   * commit. An inner commit of an ignored nested begin (depth > 1) just unwinds
   * the depth — the outer commit is the real one.
   */
  async commit(): Promise<void> {
    return this.withConnectionOperation(async () => {
      const store = this.txStore.getStore();
      const depth = store?.depth ?? 0;
      if (depth > 1) {
        // Inner commit of an ignored nested begin — just unwind the depth.
        if (store) store.depth = depth - 1;
        return;
      }
      const adapter = this.getNextAdapter();
      try {
        await directCommit(adapter);
        this.lastError = null;
      } catch (e: any) {
        // Keep the pin so rollback() reaches this same connection.
        this.lastError = e?.message ?? String(e);
        throw e;
      }
      // Success — release the transaction lease (an ordinary operation owns its own lease).
      if (store) { store.adapter = null; store.depth = 0; }
      if (this.operationStore.getStore()?.adapter !== adapter) await this.releaseAdapter(adapter);
    });
  }

  /**
   * Rollback the current transaction — the terminal cleanup of a transaction,
   * so it ALWAYS clears the pin (and the depth counter), even after a failed
   * commit (it routes to the retained pinned connection and cleans it up). If
   * the underlying rollback itself raises, lastError is captured and the error
   * re-thrown, but the pin is still released so a poisoned connection doesn't
   * stay pinned to this context forever.
   */
  async rollback(): Promise<void> {
    return this.withConnectionOperation(async () => {
      const adapter = this.getNextAdapter();
      const store = this.txStore.getStore();
      let failed = false;
      try {
        await directRollback(adapter);
        this.lastError = null;
      } catch (e: any) {
        this.lastError = e?.message ?? String(e);
        failed = true;
        throw e;
      } finally {
        if (store) { store.adapter = null; store.depth = 0; }
        if (failed || this.operationStore.getStore()?.adapter !== adapter) await this.releaseAdapter(adapter, failed);
      }
    });
  }

  /** Check if a table exists. */
  async tableExists(name: string): Promise<boolean> {
    return this.withConnectionOperation(async () => {
      return adapterTableExists(this.getNextAdapter(), name);
    });
  }

  /** List all tables in the database. */
  async getTables(): Promise<string[]> {
    return this.withConnectionOperation(async () => {
      return adapterTables(this.getNextAdapter());
    });
  }

  /**
   * Get column metadata for a table.
   * Uses the adapter's columns() method which handles engine-specific introspection
   * (PRAGMA table_info for SQLite, information_schema.columns for others).
   *
   * @param tableName - Name of the table to inspect.
   * @returns Array of column info objects: { name, type, nullable, default, primaryKey }.
   */
  async getColumns(tableName: string): Promise<{ name: string; type: string; nullable?: boolean; default?: unknown; primaryKey?: boolean; primaryKeyPosition?: number | null }[]> {
    return this.withConnectionOperation(async () => {
      return adapterColumns(this.getNextAdapter(), tableName);
    });
  }

  /**
   * Execute a SQL statement with multiple parameter sets as ONE aggregate
   * batch (ADR-0044). Wraps the single delegated call in a transaction for
   * atomicity — never loops #execute itself.
   *
   * BREAKING (ADR-0044, pre-3.14.0): used to return one result PER ROW
   * (`unknown[]`, callers indexed into it) built by the FACADE looping
   * execute()/adapterExecute() per chunk or per row. It now delegates to the
   * adapter's OWN executeMany/executeManyAsync exactly once (DBA-D02: facade
   * delegates once, never a facade row loop) and returns the SAME shared
   * DatabaseResult shape insert()/update()/delete() already return
   * ({success, affectedRows, lastId}) — affectedRows is the total ROW count,
   * never the number of chunks/statements. A caller that indexed into the old
   * per-row array must switch to inspecting the aggregate result.
   *
   * @param sql - The SQL statement with parameter placeholders.
   * @param paramSets - Array of parameter arrays, one per row.
   * @returns The aggregate DatabaseResult for the whole batch.
   */
  async executeMany(sql: string, paramSets: unknown[][] = []): Promise<DatabaseWriteResult> {
    return this.withConnectionOperation(async () => {
      // ADR-0044 (DBA-B01): empty input is a successful no-op — it opens no
      // transaction and calls no adapter.
      if (paramSets.length === 0) {
        return { success: true, affectedRows: 0 };
      }

      // Own the batch transaction ONLY when not already inside a caller's explicit
      // transaction. inExplicitTransaction() is true when startTransaction() has
      // pinned an adapter to this async context (getNextAdapter() returns that same
      // pinned connection). If we owned a BEGIN/COMMIT here regardless, the inner
      // COMMIT would commit the caller's OUTER transaction early and their later
      // rollback() would undo nothing (the batch rows survive). So: standalone
      // batch -> own BEGIN/COMMIT (atomic, all-or-nothing); nested batch -> join
      // the caller's transaction and let their commit/rollback decide. Mirrors the
      // sibling execute()/insert()/update()/delete() owns-guard and the Python
      // master (Database.execute_many delegating to adapter.execute_many's
      // owns_txn guard).
      const owns = !this.inExplicitTransaction();
      const adapter = this.getNextAdapter();
      if (owns) await directStartTransaction(adapter);

      let result: DatabaseWriteResult;
      try {
        // ONE delegated call — native batching (one multi-row round-trip instead
        // of one per row: 500 rows measured 9848ms on PostgreSQL row-at-a-time
        // against 15.8ms batched — 625x, MySQL 216x, MSSQL 121x) is the
        // ADAPTER's job, not a facade loop.
        result = await adapterExecuteMany(adapter, sql, paramSets);
        if (owns) await directCommit(adapter);
      } catch (e) {
        if (owns) await directRollback(adapter);
        throw e;
      }

      return result;
    });
  }

  /** Return the last execute() error message, or null. */
  getError(): string | null {
    return this.lastError ?? null;
  }

  /**
   * Return query cache statistics from the REAL cache backing this connection.
   *
   * The bound adapter is a CachedDatabaseAdapter (caching is OFF by default —
   * both layers opt-in: request-scoped via TINA4_AUTO_CACHING=true, persistent
   * via TINA4_DB_CACHE=true), so we read the live counters + size + mode from it.
   * Mirrors Python's `Database.cache_stats()`: `{ enabled, mode, hits, misses, size, ttl }`.
   */
  cacheStats(): { enabled: boolean; mode: "persistent" | "request" | "off"; hits: number; misses: number; size: number; ttl: number; backend?: string } {
    const adapter = this.getNextAdapter();
    if (adapter instanceof CachedDatabaseAdapter) {
      return adapter.cacheStats();
    }
    // Adapter isn't cache-wrapped (shouldn't happen via initDatabase/create) —
    // report a disabled cache truthfully rather than lying about size.
    return { enabled: false, mode: "off", hits: 0, misses: 0, size: 0, ttl: 0 };
  }

  /** Flush the query cache and reset counters (mirrors Python `cache_clear()`). */
  cacheClear(): void {
    const adapter = this.getNextAdapter();
    if (adapter instanceof CachedDatabaseAdapter) {
      adapter.cacheClear();
    }
  }

  /**
   * Clear the request-scoped cache at the START of an HTTP request on this
   * connection (no-op in persistent mode). Mirrors Python's
   * `Database.cache_new_request()`.
   */
  cacheNewRequest(): void {
    const adapter = this.getNextAdapter();
    if (adapter instanceof CachedDatabaseAdapter) {
      adapter.cacheNewRequest();
    }
  }

  /** Get the last auto-increment id. */
  getLastId(): string | number {
    const id = this.getNextAdapter().lastInsertId();
    if (id === null) return 0;
    return typeof id === "bigint" ? id.toString() : id;
  }

  /**
   * Create the tina4_sequences table if it doesn't exist.
   * Used by sequenceNext() for race-safe ID generation on
   * SQLite, MySQL, MSSQL, and as a PostgreSQL fallback.
   */
  private async ensureSequenceTable(): Promise<void> {
    return this.withConnectionOperation(async () => {
      const adapter = this.getNextAdapter();

      if (!(await adapterTableExists(adapter, "tina4_sequences"))) {
        if (this.dbType === "mssql") {
          await adapterExecute(adapter,
            "CREATE TABLE tina4_sequences (" +
            "seq_name VARCHAR(200) NOT NULL PRIMARY KEY, " +
            "current_value INTEGER NOT NULL DEFAULT 0)"
          );
        } else {
          await adapterExecute(adapter,
            "CREATE TABLE IF NOT EXISTS tina4_sequences (" +
            "seq_name VARCHAR(200) NOT NULL PRIMARY KEY, " +
            "current_value INTEGER NOT NULL DEFAULT 0)"
          );
        }
        try { await directCommit(adapter); } catch { /* no active transaction */ }
      }
    });
  }

  /**
   * Best-effort MAX(pk) seed for a new sequence row. 0 if the table is
   * missing/empty. Mirrors Python's `_sequence_seed_value`.
   */
  private async sequenceSeedValue(adapter: DatabaseAdapter, table: string | undefined, pkColumn: string): Promise<number> {
    if (!table) return 0;
    try {
      const maxRow = await adapterFetchOne<Record<string, unknown>>(adapter,
        `SELECT MAX(${pkColumn}) AS max_id FROM ${table}`,
      );
      if (maxRow?.max_id != null) return Number(maxRow.max_id);
    } catch {
      // Table doesn't exist — start at 0.
    }
    return 0;
  }

  /**
   * Atomically increment and return the next value from the sequence table.
   *
   * DB-contract B (no duplicate primary keys under concurrency): the old path
   * was read-increment-read across several `await` points, so two concurrent
   * async callers could read the same `current_value` and return the same id.
   * This now uses a single atomic increment-and-return per engine, pinned to
   * ONE adapter so the two statements (where two are needed) land on the same
   * connection:
   *
   *   * SQLite:  the SQLiteAdapter does ensure-table + seed + the atomic
   *     `UPDATE ... RETURNING current_value` (>= 3.35; else `+1` then `SELECT`)
   *     as ONE synchronous burst — no `await` between read and write, so no
   *     other async task can interleave (Node analog of Python's _write_lock).
   *   * MySQL:  `UPDATE ... SET current_value = LAST_INSERT_ID(current_value + 1)`
   *     then `SELECT LAST_INSERT_ID()` on the SAME pinned connection
   *     (LAST_INSERT_ID is per-connection → race-safe).
   *   * MSSQL:  `UPDATE ... SET current_value = current_value + 1 OUTPUT
   *     inserted.current_value ...` — one atomic statement.
   *
   * Seeding is always a race-safe insert-if-absent (INSERT OR IGNORE /
   * INSERT IGNORE / INSERT ... WHERE NOT EXISTS) seeded from MAX(pk), run
   * BEFORE the increment — never a read-then-insert gap. On error we RAISE
   * (never silently fall back to 1).
   */
  private async sequenceNext(seqName: string, table?: string, pkColumn = "id"): Promise<number> {
    return this.withConnectionOperation(async () => {
      // Pin a single adapter for the whole sequence operation so seed +
      // increment + read all hit the SAME connection. Inside an active
      // transaction the adapter is already pinned; otherwise pin here and
      // release in the finally so the pool can rotate afterwards.
      const store = this.txStore.getStore();
      const alreadyPinned = !!store?.adapter;
      const adapter = this.getNextAdapter();
      if (!alreadyPinned) {
        if (store) store.adapter = adapter;
        else this.txStore.enterWith({ adapter });
      }

      try {
        if (this.dbType === "sqlite") {
          // SQLite: the adapter does ensure-table + seed + atomic increment as one
          // synchronous burst. We compute the seed first (its own read can yield,
          // but that's fine — INSERT OR IGNORE makes the seed idempotent and the
          // increment itself is the atomic step).
          const seed = await this.sequenceSeedValue(adapter, table, pkColumn);
          const raw = (adapter as any).getAdapter ? (adapter as any).getAdapter() : adapter;
          if (typeof raw.sequenceNextSqlite === "function") {
            return raw.sequenceNextSqlite(seqName, seed);
          }
          // Defensive fallback if the underlying adapter lacks the atomic helper.
          return this.sequenceNextGeneric(adapter, seqName, seed);
        }

        await this.ensureSequenceTable();
        if (this.dbType === "mysql") {
          return this.sequenceNextMysql(adapter, seqName, table, pkColumn);
        }
        if (this.dbType === "mssql") {
          return this.sequenceNextMssql(adapter, seqName, table, pkColumn);
        }
        // Any other engine routed here (defensive) — generic atomic-ish path.
        const seed = await this.sequenceSeedValue(adapter, table, pkColumn);
        return this.sequenceNextGeneric(adapter, seqName, seed);
      } finally {
        if (!alreadyPinned) {
          const s = this.txStore.getStore();
          if (s) s.adapter = null;
        }
      }
    });
  }

  /**
   * MySQL atomic sequence step. LAST_INSERT_ID(expr) stashes `expr` in this
   * CONNECTION's session var and returns it, so the read-back is per-connection
   * and race-safe. Runs on the pinned adapter.
   */
  private async sequenceNextMysql(adapter: DatabaseAdapter, seqName: string, table: string | undefined, pkColumn: string): Promise<number> {
    const seed = await this.sequenceSeedValue(adapter, table, pkColumn);
    // Race-safe seed: INSERT IGNORE is a no-op if the row exists.
    await adapterExecute(adapter,
      "INSERT IGNORE INTO tina4_sequences (seq_name, current_value) VALUES (?, ?)",
      [seqName, seed],
    );
    try { await directCommit(adapter); } catch { /* no active transaction */ }
    await adapterExecute(adapter,
      "UPDATE tina4_sequences SET current_value = LAST_INSERT_ID(current_value + 1) WHERE seq_name = ?",
      [seqName],
    );
    try { await directCommit(adapter); } catch { /* no active transaction */ }
    const row = await adapterFetchOne<Record<string, unknown>>(adapter, "SELECT LAST_INSERT_ID() AS next_id");
    if (!row) {
      throw new Error(`getNextId: LAST_INSERT_ID() returned nothing for '${seqName}'`);
    }
    return Number(Object.values(row)[0]);
  }

  /**
   * MSSQL atomic sequence step. A single `UPDATE ... OUTPUT
   * inserted.current_value` increments and returns the new value in one
   * statement. Runs on the pinned adapter.
   */
  private async sequenceNextMssql(adapter: DatabaseAdapter, seqName: string, table: string | undefined, pkColumn: string): Promise<number> {
    const seed = await this.sequenceSeedValue(adapter, table, pkColumn);
    // Race-safe seed: INSERT only when absent (single statement).
    await adapterExecute(adapter,
      "INSERT INTO tina4_sequences (seq_name, current_value) " +
      "SELECT ?, ? WHERE NOT EXISTS (SELECT 1 FROM tina4_sequences WHERE seq_name = ?)",
      [seqName, seed, seqName],
    );
    try { await directCommit(adapter); } catch { /* no active transaction */ }
    // Single atomic statement: increment + return the new value via OUTPUT.
    const result = await adapterExecute(adapter,
      "UPDATE tina4_sequences SET current_value = current_value + 1 " +
      "OUTPUT inserted.current_value AS next_id WHERE seq_name = ?",
      [seqName],
    ) as any;
    const rows = result?.rows ?? result?.records ?? null;
    if (rows && rows.length > 0 && rows[0].next_id != null) {
      return Number(rows[0].next_id);
    }
    throw new Error(`getNextId: OUTPUT produced no row for sequence '${seqName}'`);
  }

  /**
   * Defensive generic atomic-ish path for any engine not otherwise special-cased
   * (and the SQLite fallback if the adapter lacks the synchronous helper). Seeds
   * if absent, then increments and reads on the pinned connection.
   */
  private async sequenceNextGeneric(adapter: DatabaseAdapter, seqName: string, seed: number): Promise<number> {
    try {
      await adapterExecute(adapter,
        "INSERT INTO tina4_sequences (seq_name, current_value) VALUES (?, ?)",
        [seqName, seed],
      );
      try { await directCommit(adapter); } catch { /* no active transaction */ }
    } catch {
      // Row likely already exists (PK conflict) — fine, keep going.
      try { await directRollback(adapter); } catch { /* nothing to roll back */ }
    }
    // Single ATOMIC increment-and-return. The old path did the UPDATE then a
    // SEPARATE SELECT, with an `await` between them: another concurrent caller
    // could increment and commit in that window, so both read the same value and
    // returned a DUPLICATE id (a TOCTOU). PostgreSQL (the engine that reaches
    // this fallback) supports UPDATE ... RETURNING, so the value read is exactly
    // the one this statement wrote.
    const row = await adapterFetchOne<Record<string, unknown>>(adapter,
      "UPDATE tina4_sequences SET current_value = current_value + 1 WHERE seq_name = ? RETURNING current_value",
      [seqName],
    );
    try { await directCommit(adapter); } catch { /* no active transaction */ }
    if (!row || row.current_value == null) {
      throw new Error(`getNextId: sequence row '${seqName}' missing`);
    }
    return Number(row.current_value);
  }

  /**
   * Pre-generate the next available primary key ID using engine-aware strategies.
   *
   * - Firebird: creates the generator on first use seeded from MAX(pk) (an existing one
   *   is left alone), then increments via GEN_ID (atomic).
   * - PostgreSQL: tries nextval() first; if sequence missing, auto-creates it
   *   seeded from MAX; falls through to sequence table on failure.
   * - SQLite/MySQL/MSSQL: uses tina4_sequences table with atomic UPDATE + SELECT
   *   (race-safe, replaces old MAX+1).
   * - Returns 1 if the table is empty or does not exist.
   */
  async getNextId(table: string, pkColumn = "id", generatorName?: string): Promise<number> {
    return this.withConnectionOperation(async () => {
      const adapter = this.getNextAdapter();

      // MongoDB — a DEDICATED atomic counter (findOneAndUpdate($inc) keyed by _id),
      // monotonic and concurrency-safe. NEVER routed through the relational
      // tina4_sequences path: the Mongo SET-clause parser matches only `col = ?`
      // and DROPS the arithmetic `current_value + 1`, so the increment vanished
      // (empty $set) and every call returned the same id — a duplicate generator.
      if (this.dbType === "mongodb") {
        const mongo = adapter as unknown as { getNextId?: (t: string, p: string) => Promise<number> };
        if (typeof mongo.getNextId === "function") {
          return mongo.getNextId(table, pkColumn);
        }
      }

      // Firebird — use generators, created on first use seeded from MAX(pk)
      if (this.dbType === "firebird") {
        return firebirdNextId(adapter, generatorName ?? `GEN_${table.toUpperCase()}_ID`, table, pkColumn);
      }

      // PostgreSQL — try sequence first, auto-create if missing, fall through to sequence table
      if (this.dbType === "postgres") {
        const seqName = generatorName ?? `${table.toLowerCase()}_${pkColumn.toLowerCase()}_seq`;
        // Fast path: the sequence already exists — nextval() is atomic.
        try {
          const row = await adapterFetchOne<Record<string, unknown>>(adapter, `SELECT nextval('${seqName}') AS next_id`);
          if (row?.next_id != null) {
            return Number(row.next_id);
          }
        } catch {
          // Sequence missing — create it idempotently below.
        }

        // First use: create the sequence IDEMPOTENTLY (CREATE SEQUENCE IF NOT
        // EXISTS), seeded from MAX(pk). Two concurrent first-callers therefore
        // share ONE counter — the loser's create is a no-op, not an error, so it
        // never falls to the tina4_sequences table and draws a DUPLICATE id from a
        // second, independent counter (the first-use race).
        try {
          const maxRow = await adapterFetchOne<Record<string, unknown>>(adapter,
            `SELECT COALESCE(MAX(${pkColumn}), 0) AS max_id FROM ${table}`
          );
          const start = maxRow?.max_id != null ? Number(maxRow.max_id) + 1 : 1;
          await adapterExecute(adapter, `CREATE SEQUENCE IF NOT EXISTS ${seqName} START WITH ${start}`);
          try { await directCommit(adapter); } catch { /* no active transaction */ }
        } catch {
          // A concurrent creator won the catalog race — the sequence exists now.
        }

        // ALWAYS draw from the sequence now that it exists. Never fall to the
        // sequence table just because our own CREATE lost the race.
        try {
          const row = await adapterFetchOne<Record<string, unknown>>(adapter, `SELECT nextval('${seqName}') AS next_id`);
          if (row?.next_id != null) {
            return Number(row.next_id);
          }
        } catch {
          // Truly cannot use a sequence — last-resort table below.
        }
      }

      // SQLite / MySQL / MSSQL / PostgreSQL fallback — atomic sequence table
      const seqKey = generatorName ?? `${table}.${pkColumn}`;
      return this.sequenceNext(seqKey, table, pkColumn);
    });
  }
}

/**
 * Build a connected `DatabaseAdapter` from a connection URL.
 *
 * Used internally by `initDatabase()` and `Database.create()`, and exported so
 * users can construct a NAMED secondary adapter without making it the default:
 *
 *     bindDatabase(await createAdapterFromUrl(url, user, pass), "analytics");
 *
 * Unlike `initDatabase()`, this does NOT call `setAdapter()` — it returns a
 * standalone adapter that the caller decides what to do with. For async engines
 * (Postgres/MySQL/MSSQL/Firebird/Mongo) the returned adapter is already
 * connected; SQLite connects lazily.
 */
export async function createAdapterFromUrl(url: string, username?: string, password?: string): Promise<DatabaseAdapter> {
  const adapter = await buildAdapterFromUrl(url, username, password);
  // Tag the adapter with WHICH DATABASE it is connected to. The query cache
  // folds this into every key, so two databases sharing one cache backend
  // cannot serve each other's rows. Set here because this is the single funnel
  // where a URL becomes an adapter.
  adapter.cacheIdentity = QueryCache.cacheIdentity(url);
  return adapter;
}

async function buildAdapterFromUrl(url: string, username?: string, password?: string): Promise<DatabaseAdapter> {
  const parsed = parseDatabaseUrl(url, username, password);

  // The four TCP engines (postgres/mysql/mssql/firebird) take the identical
  // connection shape from the parsed URL; build it once instead of per case.
  const serverConfig = {
    host: parsed.host ?? undefined,
    port: parsed.port ?? undefined,
    user: parsed.username ?? undefined,
    password: parsed.password ?? undefined,
    database: parsed.database || undefined,
  };

  switch (parsed.engine) {
    case "sqlite": {
      const { SQLiteAdapter } = await import("./adapters/sqlite.js");
      return new SQLiteAdapter(parsed.database || "./data/tina4.db");
    }
    // ADR-0113: the query string is connection options. Each engine honours its
    // own keys or the URL is refused HERE, before the driver is imported or a
    // socket opened - an option is never dropped.
    case "postgres": {
      const options = postgresOptions(parsed.options);
      const { PostgresAdapter, postgresConfigFromOptions } = await import("./adapters/postgres.js");
      const adapter = new PostgresAdapter({ ...serverConfig, ...postgresConfigFromOptions(options) });
      await adapter.connect();
      return adapter;
    }
    case "mysql": {
      const { charset } = checkOptions("mysql", parsed.options, { charset: null });
      const { MysqlAdapter } = await import("./adapters/mysql.js");
      const adapter = new MysqlAdapter({ ...serverConfig, charset });
      await adapter.connect();
      return adapter;
    }
    case "mssql": {
      const options = checkOptions("mssql", parsed.options, {
        encrypt: ["true", "false"],
        trustServerCertificate: ["true", "false"],
      });
      const { MssqlAdapter, mssqlTlsFromOptions } = await import("./adapters/mssql.js");
      const adapter = new MssqlAdapter({ ...serverConfig, options: mssqlTlsFromOptions(options) });
      await adapter.connect();
      return adapter;
    }
    case "firebird": {
      // `?charset=` used to reach nothing on this path: the adapter only read it
      // from a URL STRING, and the factory hands it a config object.
      const { charset } = checkOptions("firebird", parsed.options, { charset: null });
      const { FirebirdAdapter } = await import("./adapters/firebird.js");
      const adapter = new FirebirdAdapter({ ...serverConfig, charset });
      await adapter.connect();
      return adapter;
    }
    case "mongodb": {
      const { MongodbAdapter } = await import("./adapters/mongodb.js");
      // The driver runs its OWN URL parser and quotes what it could not parse
      // ("Unable to parse u:Pq1 with URL"), so it gets the credentials
      // percent-encoded - never a raw password holding / ? # @ (GHSA-h2mr-m3v3-cq8c).
      const adapter = new MongodbAdapter(
        canonicalConnectionUrl(splitConnectionUrl(url, { label: "DatabaseUrl", allowHostList: true })),
      );
      await adapter.connect();
      return adapter;
    }
    case "odbc": {
      const { OdbcAdapter } = await import("./adapters/odbc.js");
      const adapter = new OdbcAdapter({
        connectionString: parsed.connectionString ?? "",
        username: parsed.username ?? undefined,
        password: parsed.password ?? undefined,
      });
      await adapter.connect();
      return adapter;
    }
  }
}

/**
 * Initialize the database from a config object or TINA4_DATABASE_URL env var.
 * Now returns a Database wrapper instance.
 *
 * Priority:
 *   1. config.url (explicit URL)
 *   2. process.env.TINA4_DATABASE_URL
 *   3. config.type + config.path (legacy)
 */
/** ADR-0074: the default pool size, the same in every framework. */
export const DEFAULT_POOL_SIZE = 10;

/**
 * Resolve the connection-pool size from `TINA4_DB_POOL` (ADR-0074).
 *
 * Unset: 10 - big enough that ordinary concurrent requests never queue, and
 * connections open as they are needed, so an idle app holds one. `0` keeps a
 * single connection (lent to one request at a time), and so does a negative
 * number. A value that is not a whole number warns and uses the default. Callers can still pass `pool`
 * directly to Database.create().
 */
export function resolveDbPool(): number {
  const raw = (process.env.TINA4_DB_POOL ?? "").trim();
  if (raw === "") return DEFAULT_POOL_SIZE;
  const n = Number(raw);
  if (!Number.isInteger(n)) {
    console.warn(`[tina4] TINA4_DB_POOL=${JSON.stringify(raw)} is not a whole number - using ${DEFAULT_POOL_SIZE}`);
    return DEFAULT_POOL_SIZE;
  }
  return Math.max(0, n);  // below zero is the single connection, as in Python
}

/**
 * The pool size an engine can actually use. SQLite is always ONE connection in
 * Node (ADR-0074 amendment): `node:sqlite` is synchronous and runs on the one
 * event loop, so a second connection that meets the first one's write lock
 * either fails at once ("database is locked") or, with a busy timeout, blocks
 * the very loop the lock holder needs to commit. One connection lent to one
 * request at a time serialises SQLite writes without either. An in-memory
 * database is one connection in every framework: a second would open a
 * different, empty database.
 */
export function effectivePoolSize(engine: string, pool: number): number {
  return engine === "sqlite" ? 0 : pool;
}

/**
 * Open a database connection — convention name matching SQLAlchemy
 * `engine.connect()` and the cross-framework Database.get_connection()
 * surface shipped in 3.13.x.
 *
 * Equivalent to `initDatabase({ url })` but with an opinionated, simpler
 * signature: pass a URL string directly, or omit for env-based defaults
 * (falls back to in-memory SQLite when nothing resolves).
 *
 *     const db = await Database.getConnection();                        // from env
 *     const db = await Database.getConnection("sqlite://./app.db");     // explicit URL
 *     const db = await Database.getConnection("postgres://localhost/x", { username: "u", password: "p" });
 *
 * Cross-framework parity with Python `Database.get_connection()`, PHP
 * `\Tina4\Database::getConnection()`, and Ruby `Tina4::Database.get_connection`.
 */
// eslint-disable-next-line @typescript-eslint/no-namespace
export namespace Database {
  export async function getConnection(
    url?: string,
    opts: { username?: string; password?: string } = {}
  ): Promise<Database> {
    const resolvedUrl = url ?? process.env.TINA4_DATABASE_URL ?? "sqlite::memory:";
    return initDatabase({
      url: resolvedUrl,
      username: opts.username,
      password: opts.password,
    });
  }

  /**
   * Clear the request-scoped query cache on every live connection.
   *
   * Static convenience mirroring Python's `Database.reset_request_caches()`
   * classmethod. The request dispatcher calls this at the start of each HTTP
   * request so request-scoped caching never serves rows across requests.
   * Persistent-mode connections (TINA4_DB_CACHE=true) are left alone.
   */
  export function resetRequestCaches(): void {
    CachedDatabaseAdapter.resetRequestCaches();
  }
}

export async function initDatabase(config?: DatabaseConfig): Promise<Database> {
  // Resolve credentials: config.user > config.username > env TINA4_DATABASE_USERNAME
  const resolvedUser = config?.user ?? config?.username ?? process.env.TINA4_DATABASE_USERNAME;
  const resolvedPassword = config?.password ?? process.env.TINA4_DATABASE_PASSWORD;

  // Resolve from URL if provided
  const url = config?.url ?? process.env.TINA4_DATABASE_URL;

  if (url) {
    const pool = effectivePoolSize(parseDatabaseUrl(url, resolvedUser, resolvedPassword).engine, resolveDbPool());
    if (pool > 0) {
      // Pool-aware path — delegate to Database.create which manages
      // round-robin adapter rotation and async-local-storage transaction pinning.
      // Database.create already sets dbType + exposes the global; exposeDb here
      // is idempotent.
      return exposeDb(await Database.create(url, resolvedUser, resolvedPassword, pool));
    }
    // Single-connection URL path. Parse the URL so the engine type is known and
    // set it on the Database — otherwise dbType keeps its "sqlite" default and a
    // postgres://… connection takes the SQLite getNextId branch, crashing on the
    // missing tina4_sequences table instead of using native sequences (#255).
    const parsed = parseDatabaseUrl(url, resolvedUser, resolvedPassword);
    const adapter = await createAdapterFromUrl(url, resolvedUser, resolvedPassword);
    const db = new Database(setAdapter(adapter));
    db.setDbType(parsed.engine);
    return exposeDb(db);
  }

  // Legacy config path — normalize "sqlserver" to "mssql"
  const rawType = config?.type ?? "sqlite";
  const type = rawType === "sqlserver" ? "mssql" : rawType;

  // Loud warning when we hit the default SQLite path because nothing was
  // configured. Silent fallback was the cause of "my migrations went to the
  // wrong DB" — the developer thought their .env was being honoured.
  // Only warn when the caller passed no config AND no env var was set; an
  // explicit `{ type: "sqlite" }` call is intentional and stays silent.
  if (config === undefined && !process.env.TINA4_DATABASE_URL) {
    const path = "./data/tina4.db";
    console.warn(
      `[tina4] No TINA4_DATABASE_URL set — falling back to SQLite at ${path}. ` +
      `If you meant to use Postgres/MySQL/etc., set TINA4_DATABASE_URL in your .env ` +
      `and re-run. (Was the .env loaded? CLI commands must call loadEnv() first.)`,
    );
  }

  // Legacy config-object path. As with the URL path above, the constructed
  // Database must be told its engine type — otherwise dbType keeps its "sqlite"
  // default and a `{ type: "postgres" }` connection takes the SQLite getNextId
  // branch and crashes on the missing tina4_sequences table (#255).
  const finished = (adapter: DatabaseAdapter): Database => {
    // Same identity tag as the URL path above - a config-object connection is
    // just as capable of sharing a cache backend with another database.
    adapter.cacheIdentity = QueryCache.cacheIdentity(
      `${type}://${config?.host ?? ""}:${config?.port ?? ""}/${config?.database ?? config?.path ?? ""}`,
    );
    const db = new Database(setAdapter(adapter));
    db.setDbType(type);
    return exposeDb(db);
  };

  switch (type) {
    case "sqlite": {
      const { SQLiteAdapter } = await import("./adapters/sqlite.js");
      const adapter = new SQLiteAdapter(config?.path ?? "./data/tina4.db");
      return finished(adapter);
    }
    case "postgres": {
      const { PostgresAdapter } = await import("./adapters/postgres.js");
      const adapter = new PostgresAdapter({
        host: config?.host,
        port: config?.port,
        user: resolvedUser,
        password: resolvedPassword,
        database: config?.database,
      });
      await adapter.connect();
      return finished(adapter);
    }
    case "mysql": {
      const { MysqlAdapter } = await import("./adapters/mysql.js");
      const adapter = new MysqlAdapter({
        host: config?.host,
        port: config?.port,
        user: resolvedUser,
        password: resolvedPassword,
        database: config?.database,
      });
      await adapter.connect();
      return finished(adapter);
    }
    case "mssql": {
      const { MssqlAdapter } = await import("./adapters/mssql.js");
      const adapter = new MssqlAdapter({
        host: config?.host,
        port: config?.port,
        user: resolvedUser,
        password: resolvedPassword,
        database: config?.database,
      });
      await adapter.connect();
      return finished(adapter);
    }
    case "firebird": {
      const { FirebirdAdapter } = await import("./adapters/firebird.js");
      const adapter = new FirebirdAdapter({
        host: config?.host,
        port: config?.port,
        user: resolvedUser,
        password: resolvedPassword,
        database: config?.database,
      });
      await adapter.connect();
      return finished(adapter);
    }
    case "mongodb": {
      const { MongodbAdapter } = await import("./adapters/mongodb.js");
      const creds = resolvedUser && resolvedPassword
        ? `${encodeURIComponent(resolvedUser)}:${encodeURIComponent(resolvedPassword)}@`
        : "";
      const host = config?.host ?? "localhost";
      const port = config?.port ?? 27017;
      const database = config?.database ?? "tina4";
      const connectionString = `mongodb://${creds}${host}:${port}/${database}`;
      const adapter = new MongodbAdapter(connectionString);
      await adapter.connect();
      return finished(adapter);
    }
    case "odbc": {
      const { OdbcAdapter } = await import("./adapters/odbc.js");
      const connStr = config?.connectionString ?? config?.url?.replace(/^odbc:\/\/\//, "") ?? "";
      const adapter = new OdbcAdapter({
        connectionString: connStr,
        username: resolvedUser ?? undefined,
        password: resolvedPassword ?? undefined,
      });
      await adapter.connect();
      return finished(adapter);
    }
    default:
      throw new Error(`Unknown database type: ${type}`);
  }
}
