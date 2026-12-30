/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * Tina4 Database Session Handler — sessions in a `tina4_session` table on ANY
 * engine the ORM Database layer supports: sqlite, postgres, mysql, mssql,
 * firebird.
 *
 * WHAT THIS USED TO BE, and why it changed. This handler was SQLite-only by
 * construction: resolveDbPath() THREW on any non-sqlite TINA4_DATABASE_URL. So
 * an app developed on SQLite and deployed on PostgreSQL did not start at all -
 * the founding scenario of ADR-0024, landing in the one subsystem that decides
 * whether anybody is logged in. A backend that advertises support for an engine
 * has to work on that engine.
 *
 * The refusal was defended on the grounds that the session API is SYNCHRONOUS
 * and a PostgreSQL driver is async, so multi-engine "would need a synchronous
 * Postgres bridge". That premise was wrong: the bridge already existed
 * (syncBridge.ts) with four consumers - RESP for Redis/Valkey, memcached and
 * MongoDB. sqlClient.ts makes this the fifth.
 *
 * SQLITE STAYS ON `node:sqlite`, DIRECTLY. It is already synchronous, so
 * putting it on the bridge would add a thread hop and a JSON round-trip to the
 * one engine that needs neither.
 *
 * WHAT DID NOT CHANGE: an unsupported engine still REFUSES, loudly, by name. It
 * must never fall back to a local SQLite file - that hands every horizontally
 * scaled instance its own private session store, so a user is logged out on
 * every request that lands elsewhere. An outage that looks exactly like success
 * is worse than a refusal, which is why the refusal is kept even though the
 * supported set is now five engines instead of one.
 *
 * Configure via environment variables:
 *   TINA4_DATABASE_URL       (default: a local SQLite file, "data/tina4_sessions.db")
 *   TINA4_DATABASE_USERNAME  (used when the URL carries no credentials)
 *   TINA4_DATABASE_PASSWORD  (same)
 */
import { DatabaseSync } from "node:sqlite";
import type { SessionHandler } from "../session.js";
// The ORM's connection-string parser, NOT a second copy of it. The invariant is
// "the session backend works on every engine the Database layer supports", so
// it has to agree with that layer about what a connection string MEANS -
// aliases (postgresql/pgsql/sqlserver), default ports, credential fallbacks and
// the explicitly-blank-password rule included. A private parser here would be
// free to drift from the corpus fixture that keeps all four frameworks honest.
// databaseUrl.ts imports nothing but node:util, so this adds one pure module to
// the graph and no package cycle.
import { DatabaseUrl, singleOptions } from "../../../orm/src/databaseUrl.js";
import { mssqlTlsDefaults, mssqlTlsFromOptions } from "../../../orm/src/adapters/mssqlTls.js";
import { SQL_SESSION_ENGINES, sqlCommandSync } from "./sqlClient.js";
import type { BridgedEngine, SqlTarget } from "./sqlClient.js";

interface SessionData {
  _created: number;
  _accessed: number;
  [key: string]: unknown;
}

export interface DatabaseSessionConfig {
  /** SQLite database file path. Explicit config wins over TINA4_DATABASE_URL. */
  dbPath?: string;
  // Unified SessionConfig fields are tolerated (and ignored) so the central
  // Session can forward its config object without a structural mismatch.
  backend?: string;
  path?: string;
  ttl?: number;
  redisHost?: string;
  redisPort?: number;
  redisPassword?: string;
  redisPrefix?: string;
  redisDb?: number;
}

/**
 * CREATE TABLE per engine. The only genuinely per-engine SQL in this file -
 * every other statement is written once with `?` placeholders and rewritten for
 * the driver by sqlClient.
 *
 * The COLUMNS are identical everywhere (session_id, data, expires_at) because
 * the table is a cross-framework contract: a tina4_session table written by
 * tina4-python must be readable by tina4-nodejs. Only the type spellings and
 * the "create it only if absent" idiom differ.
 */
const CREATE_TABLE: Record<string, string> = {
  // Unchanged from the SQLite-only original, deliberately: an existing
  // deployment's table must keep working untouched.
  sqlite: `
      CREATE TABLE IF NOT EXISTS tina4_session (
          session_id TEXT PRIMARY KEY,
          data TEXT NOT NULL,
          expires_at REAL NOT NULL
      )
    `,
  postgres: `
      CREATE TABLE IF NOT EXISTS tina4_session (
          session_id VARCHAR(255) PRIMARY KEY,
          data TEXT NOT NULL,
          expires_at DOUBLE PRECISION NOT NULL
      )
    `,
  mysql: `
      CREATE TABLE IF NOT EXISTS tina4_session (
          session_id VARCHAR(255) PRIMARY KEY,
          data TEXT NOT NULL,
          expires_at DOUBLE NOT NULL
      )
    `,
  // T-SQL has no CREATE TABLE IF NOT EXISTS; the catalog check is the idiom.
  mssql: `
      IF OBJECT_ID(N'tina4_session', N'U') IS NULL
      CREATE TABLE tina4_session (
          session_id NVARCHAR(255) NOT NULL PRIMARY KEY,
          data NVARCHAR(MAX) NOT NULL,
          expires_at FLOAT NOT NULL
      )
    `,
  // Firebird has neither IF NOT EXISTS nor a TEXT type, so the catalog check
  // goes in an EXECUTE BLOCK and the payload is a VARCHAR.
  //
  // VERIFIED 2026-08-04 against a live Firebird 5.0.4 (the lab's
  // tina4-lab-firebird container). This comment previously said UNVERIFIED and
  // claimed there was no server on the lab; there is, and this SQL was run on
  // it. What was measured, at the isql prompt:
  //
  //   CREATE TABLE IF NOT EXISTS ...  -> SQLSTATE 42000, -104,
  //                                      "Token unknown - line 1, column 17 -NOT"
  //   a column typed TEXT             -> -607, "Specified domain or source
  //                                      column TEXT does not exist"
  //   DOUBLE PRECISION                -> accepted
  //   this EXECUTE BLOCK              -> created the table; confirmed out of band
  //                                      in RDB$RELATIONS
  //   this EXECUTE BLOCK, run AGAIN
  //   with the table present          -> clean, no error: it is IDEMPOTENT
  //
  // So both halves of the first line above are now measurement rather than
  // inference: Firebird really has neither IF NOT EXISTS nor a TEXT type.
  //
  // The idempotence is NOT a race guard. It is check-then-act inside one block,
  // so two connections can still both find the table absent and both create it -
  // measured directly: a bare CREATE TABLE with the table present gives
  // SQLSTATE 42S01 "Table TINA4_SESSION already exists". The caller's
  // create-then-recheck rescue is what closes that window, on every engine.
  //
  // A VARCHAR rather than BLOB SUB_TYPE TEXT on purpose: node-firebird hands a
  // blob back as a reader function rather than a string, which the read path
  // here would not understand. The cost is a session payload ceiling of 8191
  // characters on this engine alone. VERIFIED end to end through the
  // node-firebird DRIVER against the lab's live Firebird 5.0.4: a nested payload
  // written by one handler and read back by a fresh one round-tripped intact
  // through this VARCHAR column - not just the isql-level SQL measured above.
  firebird: `
      EXECUTE BLOCK AS BEGIN
        IF (NOT EXISTS(SELECT 1 FROM RDB$RELATIONS WHERE RDB$RELATION_NAME = 'TINA4_SESSION')) THEN
          EXECUTE STATEMENT 'CREATE TABLE TINA4_SESSION (SESSION_ID VARCHAR(255) NOT NULL PRIMARY KEY, DATA VARCHAR(8191) NOT NULL, EXPIRES_AT DOUBLE PRECISION NOT NULL)';
      END
    `,
};

/** How many times ensureTable() tries the CREATE before a failure is real. */
const CREATE_ATTEMPTS = 5;
/** Base pause between tries; it grows linearly (50, 100, 150, 200 ms). */
const CREATE_RETRY_DELAY_MS = 50;

/** Block this thread for `ms` - the SessionHandler interface is synchronous. */
function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Read a column out of a result row, case-insensitively.
 *
 * PostgreSQL folds unquoted identifiers to lower case and Firebird folds them
 * to UPPER, so the same SELECT legitimately comes back as `expires_at` on four
 * engines and `EXPIRES_AT` on one. Three lines here beats quoting every
 * identifier in every statement.
 */
function column(row: Record<string, unknown>, name: string): unknown {
  if (name in row) return row[name];
  return row[name.toUpperCase()];
}

/**
 * Database session handler.
 *
 * Stores session data as JSON in a `tina4_session` table.
 * Expiry is checked on read; expired rows are cleaned up lazily.
 */
export class DatabaseSessionHandler implements SessionHandler {
  private sqliteHandle: any = null;
  /** Set for SQLite. Null when this handler talks to a networked engine. */
  private dbPath: string | null = null;
  /** Set for a networked engine. Null for SQLite. */
  private target: SqlTarget | null = null;
  private initialized = false;

  /**
   * NO I/O IN A CONSTRUCTOR (ADR-0021).
   *
   * This used to run `new DatabaseSync(dbPath)` and a `PRAGMA journal_mode =
   * WAL` right here. Both are real work against real storage: opening the
   * database CREATES the file, and switching to WAL creates its `-wal` and
   * `-shm` siblings. Measured from a clean temp cwd, merely constructing this
   * handler left three files on disk before a single session was ever read or
   * written.
   *
   * A constructor sits OUTSIDE the log-loud-and-degrade policy, so nothing it
   * does can be logged, degraded, or re-raised by TINA4_SESSION_STRICT - the one
   * place the policy cannot protect is the first thing that runs.
   *
   * Everything below is pure string work. Resolving the target parses a URL;
   * refusing an unsupported engine is a CONFIGURATION error that must still be
   * loud at construction. The database - file or socket - is opened on first
   * use. Going multi-engine is the change most likely to reintroduce
   * constructor-time I/O, which is why test/sessionHandlerConstruction.test.ts
   * measures a real filesystem and a real listening socket rather than trusting
   * this comment.
   */
  constructor(config?: DatabaseSessionConfig) {
    if (config?.dbPath) {
      // An explicit path is an explicit choice of SQLite, and it wins over the
      // environment exactly as it always has.
      this.dbPath = config.dbPath;
      return;
    }
    this.resolveTarget();
  }

  /** Open the SQLite database on FIRST USE, not at construction. */
  private get sqlite(): any {
    if (this.sqliteHandle === null) {
      this.sqliteHandle = new DatabaseSync(this.dbPath as string);
      // Wait up to 5 s for another process's write lock instead of failing at
      // once with "database is locked" - node:sqlite's default is NO wait, so
      // racing processes collided on the first overlap (five of six died,
      // measured). 5000 ms matches PHP's busyTimeout(5000) and Python's sqlite3
      // default. Set BEFORE the WAL pragma so that write waits too.
      this.sqliteHandle.exec("PRAGMA busy_timeout = 5000");
      this.sqliteHandle.exec("PRAGMA journal_mode = WAL");
    }
    return this.sqliteHandle;
  }

  /**
   * Release the SQLite connection this handler opened, so its file (and the
   * WAL's -wal / -shm side files) is no longer held open: on Windows an open
   * file cannot be deleted or replaced. Idempotent, and the next read or write
   * reopens the connection. A server engine needs nothing here - each call goes
   * through the sync bridge, which holds no connection between calls.
   */
  close(): void {
    if (this.sqliteHandle === null) return;
    try {
      this.sqliteHandle.close();
    } finally {
      this.sqliteHandle = null;
    }
  }

  private get engine(): string {
    return this.target === null ? "sqlite" : this.target.engine;
  }

  /**
   * Decide, from TINA4_DATABASE_URL, which engine this handler talks to.
   *
   * A NON-SQLITE URL NOW WORKS. It used to throw, because the handler drove
   * `node:sqlite` directly and had no way to reach anything else; the async
   * drivers now ride the sync bridge, so the reason for the refusal is gone.
   *
   * AN UNSUPPORTED ENGINE STILL REFUSES, and that half is not negotiable. The
   * original defect was worse than a refusal: an unrecognised URL fell through
   * to the literal default `"data/tina4_sessions.db"`, so
   * `TINA4_DATABASE_URL=postgres://...` with `TINA4_SESSION_BACKEND=database`
   * round-tripped happily while writing SQLite files into the process working
   * directory. Measured from a clean temp cwd: round-trip true, and `data/`
   * contained `tina4_sessions.db`, `-shm` and `-wal`. Every horizontally-scaled
   * instance therefore had its own private session store and a user was logged
   * out on every request that landed elsewhere.
   *
   * This is the same rule `resolveBackend()` applies one layer up, where an
   * unknown backend name raises rather than falling through to disk.
   *
   * @throws Error naming the offending scheme and the engines this backend
   *         speaks. The URL itself is NEVER in the message - it may carry a
   *         password.
   */
  private resolveTarget(): void {
    const url = process.env.TINA4_DATABASE_URL;
    if (!url) {
      this.dbPath = "data/tina4_sessions.db";
      return;
    }

    if (url.startsWith("sqlite:")) {
      // sqlite:///path/to/db  or  sqlite://./relative/path
      //
      // KNOWN DIVERGENCE, deliberately left alone. DatabaseUrl reads the
      // three-slash form as RELATIVE (`sqlite:///data/app.db` -> `data/app.db`)
      // per the documented cross-framework contract, while this strips the
      // prefix and yields `/data/app.db` - an absolute path at the filesystem
      // root. They disagree, and the ORM's reading is the correct one. Changing
      // it here would silently relocate the session store of every deployment
      // using that form, which is precisely the class of failure this invariant
      // is about, so it is reported rather than smuggled into a multi-engine
      // change.
      this.dbPath = url.replace(/^sqlite:(\/\/)?/, "");
      return;
    }

    let parsed: DatabaseUrl;
    try {
      parsed = new DatabaseUrl(
        url,
        process.env.TINA4_DATABASE_USERNAME,
        process.env.TINA4_DATABASE_PASSWORD,
      );
    } catch {
      // DatabaseUrl refuses a scheme it does not know at all. Its own message
      // lists engines this backend cannot use (mongodb, odbc), so the refusal
      // is restated in terms of what the SESSION backend actually speaks.
      throw this.unsupportedEngine(schemeOf(url));
    }

    if (!(SQL_SESSION_ENGINES as readonly string[]).includes(parsed.engine)) {
      // A real engine the Database layer supports, but not a SQL one - mongodb
      // and odbc land here.
      throw this.unsupportedEngine(parsed.engine);
    }

    const host = parsed.host ?? "127.0.0.1";
    this.target = {
      engine: parsed.engine as BridgedEngine,
      host,
      port: parsed.port ?? 0,
      database: parsed.database,
      username: parsed.username,
      password: parsed.password,
      // Encrypted by default, with the URL's encrypt / trustServerCertificate
      // honoured: the same rule as the MSSQL adapter. This used to send
      // encrypt: false, so the session store's login crossed the network in
      // clear text.
      ...(parsed.engine === "mssql"
        ? { tls: mssqlTlsDefaults(host, mssqlTlsFromOptions(singleOptions(parsed.options))) }
        : {}),
    };
  }

  private unsupportedEngine(scheme: string): Error {
    return new Error(
      `The "database" session backend cannot use a "${scheme}" URL. It speaks the SQL `
      + `engines the Database layer supports: ${SQL_SESSION_ENGINES.join(", ")}. Point `
      + `TINA4_DATABASE_URL at one of those, or pass an explicit dbPath in the session `
      + `config, or choose a session backend that speaks ${scheme} (redis, valkey, `
      + `mongodb, memcached). It will NOT fall back to a local SQLite file: that gives `
      + `every instance its own private session store and logs users out at random.`,
    );
  }

  // ── one statement, five engines ───────────────────────────────────
  // The SQL is written ONCE with `?` placeholders - the same statement text as
  // the Python master - and sqlClient rewrites the placeholders per driver.

  /** Run a statement that returns rows. */
  private query(sql: string, params: unknown[]): Record<string, unknown>[] {
    if (this.target === null) {
      return this.sqlite.prepare(sql).all(...params) as Record<string, unknown>[];
    }
    return sqlCommandSync(this.target, sql, params);
  }

  /** Run a statement that returns nothing. */
  private exec(sql: string, params: unknown[]): void {
    if (this.target === null) {
      this.sqlite.prepare(sql).run(...params);
      return;
    }
    sqlCommandSync(this.target, sql, params);
  }

  /**
   * Ensure the session table exists (called once on first use) - safely when
   * several processes race to create it.
   *
   * Every per-engine statement above is check-then-act, so two processes can
   * both find the table absent and both CREATE; the loser errors, and every
   * engine spells that differently (a pg_type unique violation on PostgreSQL,
   * Msg 2714 on SQL Server, an RDB$RELATIONS unique violation on Firebird). So
   * a failure is judged by RE-CHECKING whether the table now exists, never by
   * parsing the message - the rescue the Firebird note above has always
   * assumed, and which was not here. MEASURED on the lab before it: six real
   * processes racing lost one to five of them on PostgreSQL, SQLite and
   * Firebird.
   *
   * The re-check is RETRIED because the loser can fail BEFORE the winner has
   * committed. On MySQL, CREATE TABLE IF NOT EXISTS takes a shared metadata
   * lock, checks, then upgrades it to exclusive; two upgrades deadlock, and when
   * MySQL cannot back the victim off silently it answers 1213 "Deadlock found"
   * while the winner's table is still invisible (tina4-php CI run 35972320442).
   * Bounded, so a genuine failure (no CREATE grant) still throws. Same attempts
   * and delays in all four frameworks.
   */
  private ensureTable(): void {
    if (this.initialized) return;
    const ddl = CREATE_TABLE[this.engine];
    for (let attempt = 1; ; attempt++) {
      try {
        if (this.target === null) this.sqlite.exec(ddl);
        else sqlCommandSync(this.target, ddl, []);
        break;
      } catch (error) {
        if (this.tableExists()) break;
        if (attempt >= CREATE_ATTEMPTS) throw error;
        sleepSync(CREATE_RETRY_DELAY_MS * attempt);
      }
    }
    this.initialized = true;
  }

  /**
   * Whether tina4_session exists, asked the one way every engine answers alike:
   * a query against it that returns no rows succeeds only if it is there.
   */
  private tableExists(): boolean {
    try {
      this.query("SELECT 1 FROM tina4_session WHERE 1 = 0", []);
      return true;
    } catch {
      return false;
    }
  }

  read(sessionId: string): SessionData | null {
    this.ensureTable();

    const rows = this.query(
      "SELECT data, expires_at FROM tina4_session WHERE session_id = ?",
      [sessionId],
    );
    const row = rows[0];
    if (!row) return null;

    // Check expiry.
    //
    // An ABSENT or ZERO deadline means "never expires" and is guarded OUT of the
    // comparison. Without the `> 0` test, a row carrying no expiry (0) satisfies
    // `0 < now` against every clock and is DESTROYED on read — the same shape
    // that made tina4-php's file backend delete records. gc() below has always
    // had this guard (`WHERE expires_at > 0 AND expires_at < ?`); this read path
    // did not, so the two disagreed about what a zero meant.
    const now = Date.now() / 1000;
    const expiresAt = Number(column(row, "expires_at") ?? 0);
    if (expiresAt > 0 && expiresAt < now) {
      // Expired — clean up and return null
      this.destroy(sessionId);
      return null;
    }

    try {
      return JSON.parse(String(column(row, "data"))) as SessionData;
    } catch {
      return null;
    }
  }

  write(sessionId: string, data: SessionData, ttl: number): void {
    this.ensureTable();

    // SELECT-then-UPDATE-or-INSERT, matching the Python master. Deliberately NOT
    // an upsert: ON CONFLICT / ON DUPLICATE KEY / MERGE are spelled differently
    // on all five engines, and this shape needs no dialect at all.
    if (this.exists(sessionId)) {
      this.update(sessionId, data, ttl);
      return;
    }
    this.exec(
      "INSERT INTO tina4_session (session_id, data, expires_at) VALUES (?, ?, ?)",
      [sessionId, JSON.stringify(data), this.deadline(ttl)],
    );
  }

  /**
   * An UPDATE never creates a row, so a session deleted meanwhile stays deleted.
   * Whether it was there is read back: the drivers do not all report how many
   * rows a statement touched.
   */
  update(sessionId: string, data: SessionData, ttl: number): boolean {
    this.ensureTable();
    this.exec(
      "UPDATE tina4_session SET data = ?, expires_at = ? WHERE session_id = ?",
      [JSON.stringify(data), this.deadline(ttl), sessionId],
    );
    return this.exists(sessionId);
  }

  /**
   * A ttl of 0 (or less) means NEVER EXPIRES and is stored as the 0 that read()
   * and gc() both guard out. It used to silently substitute 3600, so asking for a
   * non-expiring session quietly got a one-hour one.
   */
  private deadline(ttl: number): number {
    return ttl > 0 ? (Date.now() / 1000) + ttl : 0;
  }

  private exists(sessionId: string): boolean {
    return this.query("SELECT session_id FROM tina4_session WHERE session_id = ?", [sessionId]).length > 0;
  }

  destroy(sessionId: string): void {
    this.ensureTable();
    this.exec("DELETE FROM tina4_session WHERE session_id = ?", [sessionId]);
  }

  gc(_maxLifetime: number): void {
    this.ensureTable();
    const now = Date.now() / 1000;
    this.exec("DELETE FROM tina4_session WHERE expires_at > 0 AND expires_at < ?", [now]);
  }
}

/**
 * The scheme of a connection URL, for an error message.
 *
 * Only the scheme, never the URL: a connection string may carry a password, and
 * an exception message ends up in the boot log, the crash report and CI output.
 */
function schemeOf(url: string): string {
  const match = url.match(/^([a-zA-Z][a-zA-Z0-9+.-]*):/);
  return match ? match[1].toLowerCase() : "unknown";
}
