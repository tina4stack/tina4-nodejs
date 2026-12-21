/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * Tina4 Session — Pluggable session backends, zero core dependencies.
 *
 * File-based sessions by default. Redis backend available via raw TCP (no ioredis needed).
 * Database (SQLite) backend available via Node's built-in node:sqlite.
 *
 *   import { Session, RedisSessionHandler } from "@tina4/core";
 *
 *   // File backend (default)
 *   const session = new Session();
 *
 *   // Redis backend
 *   const session = new Session("redis", {
 *     redisHost: "127.0.0.1",
 *     redisPort: 6379,
 *   });
 *
 *   // Database backend (SQLite via node:sqlite)
 *   const session = new Session("database");
 *   // or: new Session("db");
 *
 *   const id = session.start();
 *   session.set("user", { name: "Alice" });
 *   session.get("user");  // { name: "Alice" }
 *   session.destroy();
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync, unlinkSync, readdirSync, renameSync, openSync, closeSync, statSync } from "node:fs";
import { join } from "node:path";
import { Log } from "./logger.js";
import { isTruthy } from "./dotenv.js";
import { isTrustedProxy } from "./trustedProxy.js";
import { RespSessionHandler } from "./sessionHandlers/respSessionHandler.js";
import { ValkeySessionHandler } from "./sessionHandlers/valkeyHandler.js";
import { MemcachedSessionHandler } from "./sessionHandlers/memcachedHandler.js";
import { MongoSessionHandler } from "./sessionHandlers/mongoHandler.js";
import { DatabaseSessionHandler } from "./sessionHandlers/databaseHandler.js";

// ── Types ─────────────────────────────────────────────────────────

export interface SessionConfig {
  /** Session backend type: "file", "redis", "valkey", "mongo", "memcached", "database" (or "db") */
  backend?: string;
  /** File storage path (default: "data/sessions") */
  path?: string;
  /** Time-to-live in seconds (default: 3600) */
  ttl?: number;
  /** Redis host (default: "127.0.0.1") */
  redisHost?: string;
  /** Redis port (default: 6379) */
  redisPort?: number;
  /** Redis password (optional) */
  redisPassword?: string;
  /** Redis key prefix (default: "tina4:session:") */
  redisPrefix?: string;
  /** Redis database index (default: 0) */
  redisDb?: number;
}

interface SessionData {
  _created: number;
  _accessed: number;
  [key: string]: unknown;
}

// ── Session lifetime ──────────────────────────────────────────────

/** TINA4_SESSION_TTL when it is unset, blank or not usable. */
export const DEFAULT_SESSION_TTL = 3600;

const ttlWarned = new Set<string>();

/**
 * The session lifetime in seconds, from TINA4_SESSION_TTL. The one reader of
 * the setting, so the stored deadline and the cookie never disagree:
 *
 *  - unset or blank: 3600;
 *  - a whole number of zero or more: that many seconds. 0 means the session
 *    never expires: the record keeps no deadline and the cookie carries no
 *    Max-Age, so the browser keeps it until it closes;
 *  - anything else (-1, abc, 1e3, 12.5): 3600, with one warning naming the
 *    setting. parseInt used to turn these into Max-Age=-1, Max-Age=NaN,
 *    Max-Age=1 and Max-Age=12.
 */
export function sessionTtl(): number {
  const raw = process.env.TINA4_SESSION_TTL;
  if (raw === undefined || raw.trim() === "") return DEFAULT_SESSION_TTL;
  const value = raw.trim();
  if (/^\d+$/.test(value)) return Number(value);
  if (!ttlWarned.has(raw)) {
    ttlWarned.add(raw);
    try {
      Log.warning(`TINA4_SESSION_TTL=${JSON.stringify(raw)} is not a whole number of seconds (0 or more); using ${DEFAULT_SESSION_TTL}`);
    } catch {
      // Logging must never break a request.
    }
  }
  return DEFAULT_SESSION_TTL;
}

// ── Session id validation ─────────────────────────────────────────

/**
 * A session id is OPAQUE — an unguessable lookup token and nothing else. It is
 * never a filename, a path, a SQL fragment or a Redis key fragment, so the only
 * characters it may contain are the ones every backend treats as inert.
 *
 * The alphabet is the RFC 4648 base64url set, which is exactly what all four
 * frameworks already mint: Python `secrets.token_urlsafe(32)`, Ruby
 * `SecureRandom.hex(32)`, PHP/Node `hex(16)`. Validation is therefore
 * non-breaking for every id the family has ever issued, while rejecting the
 * `.` and `/` that turn a cookie into a path traversal.
 *
 * The rule is the ALPHABET, not the length. The vulnerability was `.` and `/`
 * turning a cookie into a path; entropy is not something this check can supply,
 * because unguessability comes from the framework's own minting and an app that
 * calls `start("my-session-id")` is a trusted caller managing its own id, not an
 * attacker. So the floor is 1, and only the 128-character ceiling remains — it
 * bounds what an attacker can push through a backend key.
 */
const SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * Is `sessionId` a well-formed opaque session identifier?
 *
 * Callers pass UNTRUSTED input here (the session cookie is attacker-chosen), so
 * anything that is not a string of the opaque alphabet is rejected.
 */
export function isValidSessionId(sessionId: unknown): boolean {
  return typeof sessionId === "string" && SESSION_ID_PATTERN.test(sessionId);
}

// ── Backend name resolution ───────────────────────────────────────

/**
 * Every accepted backend name, aliases included. Byte-identical membership in
 * all four frameworks. Written once here so the switch below and the error
 * message cannot disagree.
 */
export const VALID_SESSION_BACKENDS = [
  "file", "filesystem",
  "redis",
  "valkey",
  "mongodb", "mongo",
  "memcached", "memcache",
  "database", "db",
] as const;

/** Canonical name of each backend, for the error message (aliases omitted). */
export const CANONICAL_SESSION_BACKENDS = [
  "file", "redis", "valkey", "mongodb", "memcached", "database",
] as const;

/**
 * Names that USED to work, mapped to the message a caller needs to migrate.
 *
 * A retired name must not fall into the generic "unknown backend" message: the
 * operator had a working config, and telling them what replaced it is the whole
 * point. Checked before the membership test so the specific message wins.
 */
const RETIRED_SESSION_BACKENDS: Record<string, string> = {
  "redis-npm":
    'TINA4_SESSION_BACKEND="redis-npm" was removed on 2026-07-31. Use "redis": '
    + "it is the same Redis backend and reads the same TINA4_SESSION_REDIS_* "
    + "settings, over a faster persistent connection.",
};

/**
 * Normalise a backend name and reject anything unrecognised.
 *
 * An UNKNOWN name used to fall through to `default:` in the switch below, which
 * is the file handler. A typo in TINA4_SESSION_BACKEND ("redsi") - or, before
 * this normalisation existed, merely a capital ("Redis") - produced a running
 * app writing sessions to local disk while the operator believed they were in
 * Redis. Nothing logged, nothing failed, and the symptom surfaced much later as
 * users being logged out whenever a request landed on another instance.
 *
 * A BLANK name still means file. An env var set to "" is a SET variable, so it
 * never reaches the `??` default; rejecting blank would break every deployment
 * that clears the var to take the default.
 */
function resolveBackend(name: string): string {
  const normalised = String(name).trim().toLowerCase();
  if (normalised === "") return "file";

  const retired = RETIRED_SESSION_BACKENDS[normalised];
  if (retired) throw new Error(retired);

  if (!(VALID_SESSION_BACKENDS as readonly string[]).includes(normalised)) {
    throw new Error(
      `Unknown session backend "${normalised}". `
      + `Valid backends: ${CANONICAL_SESSION_BACKENDS.join(", ")}. `
      + "Leave TINA4_SESSION_BACKEND unset for the file default.",
    );
  }
  return normalised;
}

// ── Session Handler Interface ─────────────────────────────────────

/**
 * Base interface for session storage backends.
 * Implementations must provide read, write, and destroy.
 */
export interface SessionHandler {
  read(sessionId: string): SessionData | null;
  write(sessionId: string, data: SessionData, ttl?: number): void;
  /**
   * Write a record only if the store still holds it, in one step the store
   * makes atomic. False when it is gone: another request logged out or
   * regenerated, and this write must not bring the session back. Optional: a
   * handler without it is written to with write(), so a logout that lands in the
   * middle of a save can still be undone.
   */
  update?(sessionId: string, data: SessionData, ttl?: number): boolean;
  destroy(sessionId: string): void;
  /** Garbage-collect expired sessions. Optional — Redis/Valkey/Mongo handle TTL natively. */
  gc?(maxLifetime: number): void;
  /**
   * Release a connection the handler opened itself. Optional; idempotent; the
   * next read or write reopens it.
   */
  close?(): void;
}

// ── File Session Handler ──────────────────────────────────────────

/**
 * On Windows a record can be briefly unopenable while a save renames its
 * replacement into place. A permission error there is tried again, 10 ms
 * apart, for about a second before it is reported. POSIX has no such window.
 */
const WINDOWS_RETRIES = process.platform === "win32" ? 99 : 0;
const RETRY_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);

function retryingOnWindows<T>(action: () => T): T {
  for (let attempt = 0; ; attempt++) {
    try {
      return action();
    } catch (err) {
      if (attempt >= WINDOWS_RETRIES || !RETRY_CODES.has((err as NodeJS.ErrnoException).code ?? "")) throw err;
      const until = Date.now() + 10;
      while (Date.now() < until) { /* synchronous store: wait in place */ }
    }
  }
}

/** Remove a file; one that is already gone is not an error. */
function removeFile(path: string): void {
  try {
    retryingOnWindows(() => unlinkSync(path));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
}

/**
 * The marker destroy() leaves beside a record. A save that was already renaming
 * its file into place finds it and takes the record away again.
 */
function endedMarker(recordPath: string): string {
  return `${recordPath}.ended`;
}

/** How long gc() leaves that marker: it only has to outlast a save that was already writing. */
const ENDED_MARKER_SECONDS = 3600;

function sweepEndedMarker(path: string): void {
  try {
    if (Date.now() - statSync(path).mtimeMs > ENDED_MARKER_SECONDS * 1000) unlinkSync(path);
  } catch { /* removed meanwhile */ }
}

export class FileSessionHandler implements SessionHandler {
  private storagePath: string;

  constructor(storagePath?: string) {
    this.storagePath = storagePath
      ?? process.env.TINA4_SESSION_PATH
      ?? "data/sessions";
  }

  private ensureDir(): void {
    if (!existsSync(this.storagePath)) {
      mkdirSync(this.storagePath, { recursive: true });
    }
  }

  /**
   * Derive the file backing a session id. TWO independent guards, both required.
   *
   * This is the one place a session id becomes a filesystem path, and it used to
   * interpolate the id RAW: `join(storagePath, "../../OUTSIDE/appconfig.json")`
   * left the session directory entirely, so a cookie could read an existing
   * .json from anywhere on disk into `session.all()` and then OVERWRITE it on
   * save. Reproduced on Node 24.9.0 / macOS.
   *
   *  1. VALIDATE — a malformed id is refused outright. It throws rather than
   *     returning null so a hostile id can never be mistaken for an ordinary
   *     cache miss (the Session layer catches it, logs it, and degrades).
   *  2. HASH — the filename is a SHA-256 of the id, matching the Python master
   *     (`hashlib.sha256(session_id.encode()).hexdigest()`). A hex digest cannot
   *     contain a separator or a dot, so even an id that somehow passed the
   *     validator can only ever name a file inside `storagePath`.
   *
   * DEPLOY NOTE: hashing CHANGES the filename for every id, so existing on-disk
   * sessions are orphaned and every logged-in user is logged out ONCE on the
   * deploy that ships this. That is accepted: under strict session mode an old
   * cookie is discarded on a read miss anyway, so the sessions were going to be
   * dropped regardless.
   */
  private filePath(id: string): string {
    if (!isValidSessionId(id)) {
      throw new Error(
        `Invalid session id ${JSON.stringify(id)} — a session id is opaque and must match `
        + `${SESSION_ID_PATTERN.source}. It is never a path, so it is refused rather than `
        + "resolved to a file.",
      );
    }
    return join(this.storagePath, `${createHash("sha256").update(id).digest("hex")}.json`);
  }

  read(sessionId: string): SessionData | null {
    const filePath = this.filePath(sessionId);
    if (!existsSync(filePath) || existsSync(endedMarker(filePath))) return null;
    let raw: string;
    try {
      raw = retryingOnWindows(() => readFileSync(filePath, "utf-8"));
    } catch (err) {
      // Removed since the check: no such session. Anything else is a record
      // that is there and could not be read: a failed read, so the request
      // neither ends the session nor takes the client's id.
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw err;
    }
    try {
      const wrapper = JSON.parse(raw);
      // Check expiry
      if (wrapper._expires && wrapper._expires > 0 && Date.now() / 1000 > wrapper._expires) {
        try { unlinkSync(filePath); } catch { /* ignore */ }
        return null;
      }
      return (wrapper._data ?? wrapper) as SessionData;
    } catch {
      return null;
    }
  }

  /**
   * The record is written whole to a temporary file beside it and renamed into
   * place, so a request reading the session while another process saves it
   * sees the old record or the new one, never a half-written file. Written in
   * place, a reader could catch the file empty or half-written and take it for
   * no session at all, which ended the session for that request. A record the
   * operator made read-only is still refused, as the in-place write refused
   * it: the rename alone would replace it.
   */
  write(sessionId: string, data: SessionData, ttl: number = 0): void {
    this.ensureDir();
    const target = this.filePath(sessionId);
    removeFile(endedMarker(target));
    this.store(target, data, ttl);
  }

  /**
   * destroy() leaves its marker BEFORE it removes the record. So a rename that
   * landed after the removal always finds the marker here, and one that landed
   * before it was removed with the record.
   */
  update(sessionId: string, data: SessionData, ttl: number = 0): boolean {
    const target = this.filePath(sessionId);
    const marker = endedMarker(target);
    if (existsSync(marker) || !existsSync(target)) return false;
    this.store(target, data, ttl);
    if (!existsSync(marker)) return true;
    removeFile(target);
    return false;
  }

  private store(target: string, data: SessionData, ttl: number): void {
    const expires = ttl > 0 ? Math.floor(Date.now() / 1000) + ttl : 0;
    const wrapper = { _data: data, _expires: expires };
    if (existsSync(target)) closeSync(retryingOnWindows(() => openSync(target, "r+")));
    const tmp = `${target}.${randomBytes(6).toString("hex")}.tmp`;
    writeFileSync(tmp, JSON.stringify(wrapper), "utf-8");
    try {
      retryingOnWindows(() => renameSync(tmp, target));
    } finally {
      try { if (existsSync(tmp)) unlinkSync(tmp); } catch { /* best effort */ }
    }
  }

  destroy(sessionId: string): void {
    const filePath = this.filePath(sessionId);
    if (!existsSync(filePath)) return;
    try {
      writeFileSync(endedMarker(filePath), "");
    } finally {
      removeFile(filePath);
    }
  }

  gc(maxLifetime: number = 0): void {
    if (!existsSync(this.storagePath)) return;
    const now = Math.floor(Date.now() / 1000);
    try {
      const files = readdirSync(this.storagePath);
      for (const file of files) {
        const fullPath = join(this.storagePath, file);
        if (file.endsWith(".json.ended")) sweepEndedMarker(fullPath);
        if (!file.endsWith(".json")) continue;
        try {
          const raw = readFileSync(fullPath, "utf-8");
          const wrapper = JSON.parse(raw);
          if (wrapper._expires > 0 && now > wrapper._expires) {
            unlinkSync(fullPath);
          }
        } catch {
          // Corrupt file — remove it
          try { unlinkSync(fullPath); } catch { /* ignore */ }
        }
      }
    } catch { /* ignore */ }
  }
}

// ── Redis Session Handler (raw TCP, zero dependencies) ────────────

/**
 * Redis session handler using raw TCP (RESP protocol).
 *
 * Uses synchronous socket communication — no external Redis client required.
 * Stores session data as JSON strings with Redis TTL for automatic expiry.
 *
 * Configure via environment variables:
 *   TINA4_SESSION_REDIS_HOST    (default: "127.0.0.1")
 *   TINA4_SESSION_REDIS_PORT    (default: 6379)
 *   TINA4_SESSION_REDIS_PASSWORD (optional)
 *   TINA4_SESSION_REDIS_PREFIX  (default: "tina4:session:")
 *   TINA4_SESSION_REDIS_DB      (default: 0)
 *
 * Or pass via SessionConfig.
 */
export class RedisSessionHandler extends RespSessionHandler {
  constructor(config?: SessionConfig) {
    super(
      {
        host: config?.redisHost
          ?? process.env.TINA4_SESSION_REDIS_HOST
          ?? "127.0.0.1",
        port: config?.redisPort
          ?? (process.env.TINA4_SESSION_REDIS_PORT
            ? parseInt(process.env.TINA4_SESSION_REDIS_PORT, 10)
            : 6379),
        password: config?.redisPassword
          ?? process.env.TINA4_SESSION_REDIS_PASSWORD
          ?? "",
        prefix: config?.redisPrefix
          ?? process.env.TINA4_SESSION_REDIS_PREFIX
          ?? "tina4:session:",
        db: config?.redisDb
          ?? (process.env.TINA4_SESSION_REDIS_DB
            ? parseInt(process.env.TINA4_SESSION_REDIS_DB, 10)
            : 0),
      },
      "Redis",
    );
  }
}

// ── Flash data prefix ─────────────────────────────────────────────

const FLASH_PREFIX = "_flash_";

/**
 * The stored form of a value, for telling whether a request changed it.
 * undefined when it cannot be serialised (a BigInt, a cycle): that always
 * counts as changed, because writing a value again is harmless and missing a
 * change is not.
 */
function fingerprint(value: unknown): string | undefined {
  try {
    return JSON.stringify(value);
  } catch {
    return undefined;
  }
}

function fingerprints(data: SessionData): Map<string, string | undefined> {
  const prints = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(data)) {
    prints.set(key, fingerprint(value));
  }
  return prints;
}

// ── Session Class ─────────────────────────────────────────────────

export class Session {
  private handler: SessionHandler;
  private ttl: number;
  private sessionId: string | null = null;
  private data: SessionData | null = null;
  /**
   * Dirty flag — set when data changes, cleared only on a successful write.
   * Retained on a failed write so a later save() retries once the backend
   * recovers (mirrors the Python `_dirty` semantics).
   */
  private dirty = false;
  /**
   * Backend-failure policy: log-loud + degrade (default), or re-raise when
   * TINA4_SESSION_STRICT is truthy. A read failure logs + yields an empty
   * session, a write failure logs + returns false (best-effort, dirty
   * retained), destroy/gc failures log + swallow. Parity across all four
   * frameworks. Strict mode is the escape hatch (same as events/seeding).
   */
  private strict: boolean;
  /**
   * True when the LAST backend read RAISED rather than returning a miss.
   * Lets `start()` tell "no such session" from "the store is unreachable".
   */
  private lastReadFailed = false;
  /**
   * What this request last saw of the stored record, one fingerprint per key:
   * taken by start() and again by every save. save() compares the live data
   * against it to find the keys THIS request changed.
   */
  private loaded = new Map<string, string | undefined>();
  /**
   * True when this request is working on a record the store holds: start()
   * adopted one, or a save has written one since. A save never re-creates such
   * a record once another request has removed it.
   */
  private stored = false;
  /**
   * True when clear() ran since the last save: the save then replaces the
   * stored record instead of merging into it.
   */
  private cleared = false;
  /**
   * True once this request found its session ended by another request (the
   * record it loaded is gone). It stays ended for the rest of the request:
   * regenerate() mints nothing either.
   */
  private ended = false;
  /**
   * True when start() kept the cookie's id because the store did not answer
   * the read (ADR-0021 s6). The store has not confirmed the id, so for the rest
   * of this request nothing is written under it and no cookie is sent: the
   * browser keeps the cookie it holds and resumes once the store answers.
   */
  private unconfirmed = false;
  /** True once destroy() ran in this request: the one case an expired cookie goes out. */
  private destroyed = false;

  constructor(backend?: string, config?: SessionConfig) {
    const backendType = resolveBackend(
      backend
        ?? config?.backend
        ?? process.env.TINA4_SESSION_BACKEND
        ?? "file",
    );

    this.ttl = config?.ttl ?? sessionTtl();

    this.strict = isTruthy(process.env.TINA4_SESSION_STRICT);

    // Select handler based on backend type
    switch (backendType) {
      case "redis":
        this.handler = new RedisSessionHandler(config);
        break;
      // `redis-npm` was RETIRED here on 2026-07-31 (a Node-only backend NAME for
      // the optional `redis` npm driver, still running execFileSync per command).
      // Its rejection now lives in RETIRED_SESSION_BACKENDS above, so the helpful
      // migration message survives the generic unknown-name check rather than
      // being swallowed by it.
      case "valkey": {
        this.handler = new ValkeySessionHandler(config);
        break;
      }
      case "mongo":
      case "mongodb": {
        this.handler = new MongoSessionHandler(config);
        break;
      }
      case "memcached":
      case "memcache": {
        this.handler = new MemcachedSessionHandler(config);
        break;
      }
      case "database":
      case "db": {
        this.handler = new DatabaseSessionHandler(config);
        break;
      }
      case "file":
      case "filesystem":
        this.handler = new FileSessionHandler(config?.path);
        break;
      default:
        // Unreachable for a user's typo - resolveBackend already rejected it.
        // Only a name that IS in VALID_SESSION_BACKENDS but has no case above can
        // land here, which is a bug in this switch rather than a configuration
        // error, so it must not be swallowed into a file handler either.
        throw new Error(
          `Session backend "${backendType}" is listed in VALID_SESSION_BACKENDS `
          + "but has no handler case. This is a framework bug, not a "
          + "configuration error.",
        );
    }
  }

  /**
   * Use a custom session handler (for advanced use cases).
   */
  setHandler(handler: SessionHandler): void {
    this.handler = handler;
  }

  // ── Backend-failure policy: log-loud + degrade ─────────────────────
  //
  // The handlers themselves stay honest — they raise when the backend
  // (Redis/Valkey/Mongo/DB) is unreachable, and return null/empty WITHOUT
  // raising for a genuine "no session yet" miss. The Session layer is the
  // single place that decides the resilience policy so every backend behaves
  // the same: a transient outage logs + degrades rather than 500-ing every
  // request (cascade outage) or vanishing silently (data loss). A genuinely
  // empty result is NOT an error and never reaches these logs.

  private logBackendError(op: string, err: unknown): void {
    const handlerName = (this.handler as object)?.constructor?.name ?? "SessionHandler";
    const message = err instanceof Error ? err.message : String(err);
    Log.error(`Session backend ${op} failed (${handlerName}): ${message}`);
  }

  /**
   * Read through the backend; on FAILURE log + degrade to empty (or re-throw
   * under strict).
   *
   * Sets {@link lastReadFailed} so `start()` can tell "the store answered, and
   * has no such session" from "the store did not answer at all". Strict mode
   * must discard an id only on the first: treating an outage as an unknown id
   * rotates the session id on EVERY request for the whole outage, logging the
   * entire userbase out over one Redis blip and orphaning their stored
   * sessions. The policy is log-loud + degrade, never rotate.
   */
  private safeRead(sessionId: string): SessionData | null {
    this.lastReadFailed = false;
    try {
      return this.handler.read(sessionId);
    } catch (err) {
      this.lastReadFailed = true;
      this.logBackendError("read", err);
      if (this.strict) throw err;
      return null;
    }
  }

  /** Write through the backend; on FAILURE log + return false (or re-throw under strict). */
  private safeWrite(sessionId: string, data: SessionData, ttl: number): boolean {
    try {
      this.handler.write(sessionId, data, ttl);
      return true;
    } catch (err) {
      this.logBackendError("write", err);
      if (this.strict) throw err;
      return false;
    }
  }

  /**
   * Write this session: "gone" when the store held it and another request ended
   * it, false when the backend failed.
   */
  private safeUpdate(sessionId: string, data: SessionData, ttl: number): boolean | "gone" {
    if (!this.stored || !this.handler.update) return this.safeWrite(sessionId, data, ttl);
    try {
      return this.handler.update(sessionId, data, ttl) ? true : "gone";
    } catch (err) {
      this.logBackendError("write", err);
      if (this.strict) throw err;
      return false;
    }
  }

  /** Destroy through the backend; on FAILURE log + swallow (or re-throw under strict). */
  private safeDestroy(sessionId: string): boolean {
    try {
      this.handler.destroy(sessionId);
      return true;
    } catch (err) {
      this.logBackendError("destroy", err);
      if (this.strict) throw err;
      return false;
    }
  }

  /**
   * Start or resume a session.
   *
   * `sessionId` is UNTRUSTED — it arrives from the session cookie, which the
   * client fully controls. An id that is not a well-formed opaque identifier is
   * DISCARDED and a fresh one minted, never adopted: adopting it let a cookie
   * steer a filesystem path (a `tina4_session=../../OUTSIDE/appconfig` cookie
   * read an existing .json from outside the session directory into
   * `session.all()`, then OVERWROTE it on save) and let an attacker pre-plant a
   * session id that survived the victim's login (session fixation).
   *
   * The check runs BEFORE the read, so a hostile id never reaches a handler at
   * all. A legitimate id from any of the four frameworks passes unchanged.
   *
   * STRICT SESSION MODE (deliberate, and Node is the family reference for it):
   * an id that is WELL-FORMED but UNKNOWN to the backend is also discarded and
   * a fresh one minted — the `if (loaded)` below only adopts an id the store
   * actually knows. That is OWASP's strict mode and PHP's own
   * `session.use_strict_mode=1` default, and it is what stops an attacker
   * planting a session id that survives the victim's login. The validation
   * above sits IN FRONT of it; neither replaces the other.
   *
   * @param sessionId - Existing session ID to resume (optional)
   * @returns The session ID
   */
  start(sessionId?: string): string {
    if (sessionId !== undefined && !isValidSessionId(sessionId)) {
      sessionId = undefined;
    }
    this.unconfirmed = false;
    if (sessionId) {
      const loaded = this.safeRead(sessionId);
      if (!loaded && this.lastReadFailed) {
        // The store did not ANSWER. That is not evidence the id is unknown, so
        // keep it and degrade to an empty session rather than rotating
        // (ADR-0021 s6). The id is unconfirmed: nothing is written under it for
        // this request and no cookie goes out. A save would otherwise store an
        // id the client chose, or write a near-empty record over the user's
        // real one.
        this.sessionId = sessionId;
        const now = Math.floor(Date.now() / 1000);
        this.data = { _created: now, _accessed: now };
        this.dirty = false;
        this.stored = false;
        this.unconfirmed = true;
        this.loaded = new Map();
        this.cleared = false;
        this.ended = false;
        return sessionId;
      }
      if (loaded) {
        // Expiry is the HANDLER's job, and it is decided from the record's own
        // absolute deadline. There used to be a SECOND, relative check here —
        // `loaded._accessed && (now - loaded._accessed) > this.ttl` followed by
        // safeDestroy() — running in series with the handler's absolute one.
        //
        // That is the exact shape that made tina4-php's file backend destroy
        // records on read (a missing stamp fed into a subtraction, failure branch
        // deletes). It was defused here only by the leading `loaded._accessed &&`
        // short-circuit, and it was a landmine: two expiry mechanisms on the same
        // data, one of them the broken shape, and this one judged a stored record
        // against whatever ttl the READER happened to carry rather than the
        // deadline the record was written with.
        const now = Math.floor(Date.now() / 1000);
        this.sessionId = sessionId;
        this.data = loaded;
        this.data._accessed = now;
        this.dirty = false;
        // Nothing is written here. A write at the start put back the record as
        // this request loaded it, over whatever another request saved in the
        // meantime. The save at the end of the request re-stamps the deadline
        // with the merged record (ADR-0087).
        this.stored = true;
        this.loaded = fingerprints(this.data);
        this.cleared = false;
        this.ended = false;
        return sessionId;
      }
    }

    // Generate new session. Nothing is written for it yet: a session nobody
    // writes to has nothing to keep, and writing it here stored one record for
    // every request that arrived without a cookie (static files, 404s and
    // /health included). Its first save() after a change writes it whole.
    this.sessionId = randomBytes(16).toString("hex");
    const now = Math.floor(Date.now() / 1000);
    this.data = { _created: now, _accessed: now };
    this.dirty = false;
    this.stored = false;
    this.loaded = new Map();
    this.cleared = false;
    this.ended = false;
    return this.sessionId;
  }

  /**
   * Get a value from the session.
   */
  get(key: string, defaultValue?: unknown): unknown {
    if (!this.data) return defaultValue;
    if (key in this.data) {
      return this.data[key] ?? defaultValue;
    }
    return defaultValue;
  }

  /**
   * Set a value in the session.
   */
  set(key: string, value: unknown): void {
    if (!this.data) return;
    this.data[key] = value;
    this.dirty = true;
    this.save();
  }

  /**
   * Delete a key from the session.
   */
  delete(key: string): void {
    if (!this.data) return;
    delete this.data[key];
    this.dirty = true;
    this.save();
  }

  /**
   * Destroy the entire session.
   *
   * A backend failure is logged (never silent) but does not throw under the
   * default policy — local state is cleared regardless so the request proceeds.
   */
  destroy(): void {
    if (this.sessionId) {
      this.safeDestroy(this.sessionId);
    }
    this.forget();
    this.destroyed = true;
  }

  /**
   * Whether destroy() ran in this request. Only then does the response tell the
   * browser to drop the cookie; a session that save() found ended by another
   * request is forgotten with no cookie at all (ADR-0087).
   */
  isDestroyed(): boolean {
    return this.destroyed;
  }

  /**
   * Get all session data (excluding internal keys).
   */
  all(): Record<string, unknown> {
    if (!this.data) return {};
    const result: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(this.data)) {
      if (!k.startsWith("_")) {
        result[k] = v;
      }
    }
    return result;
  }

  /**
   * Clear all session data (but keep the session alive).
   */
  clear(): void {
    if (!this.data) return;
    const now = Math.floor(Date.now() / 1000);
    this.data = { _created: this.data._created, _accessed: now };
    this.dirty = true;
    this.cleared = true;
    this.save();
  }

  /**
   * Check if a key exists in the session.
   */
  has(key: string): boolean {
    if (!this.data) return false;
    return key in this.data;
  }

  /**
   * Regenerate the session ID (keeps data, new ID).
   *
   * Call this right after a successful login or any privilege change to defeat
   * session fixation — the pre-auth ID is destroyed and the data is carried
   * onto a fresh, unguessable ID. A backend destroy/write failure is logged
   * (never silent) but does not throw under the default policy.
   *
   * What is carried is the session as it is stored now with this request's
   * own changes applied, the same merge save() does. If another request ended
   * the session after this one loaded it (a logout, or a regenerate of its
   * own), it stays ended: nothing is carried, no id is minted and null is
   * returned, so no cookie goes out to replace the one that request sent.
   */
  regenerate(): string | null {
    if (this.ended) return null;
    if (this.sessionId && this.stored && this.data) {
      const current = this.safeRead(this.sessionId);
      if (!this.lastReadFailed) {
        if (!current) {
          this.forget();
          this.ended = true;
          return null;
        }
        if (!this.cleared) this.data = this.merged(current);
      }
    }

    const oldId = this.sessionId;
    const oldData = this.data;

    // Remove old session. An id kept through a failed read names a record this
    // request never saw: it is left alone rather than destroyed with nothing
    // carried.
    if (oldId && !this.unconfirmed) {
      this.safeDestroy(oldId);
    }

    // New ID, keep data
    this.sessionId = randomBytes(16).toString("hex");
    this.unconfirmed = false;
    this.data = oldData ?? { _created: Math.floor(Date.now() / 1000), _accessed: Math.floor(Date.now() / 1000) };
    this.data._accessed = Math.floor(Date.now() / 1000);
    this.dirty = true;
    // The new id has no record yet: write everything to it.
    this.stored = false;
    this.save();
    return this.sessionId;
  }

  /**
   * Dual-mode flash: set with value, get+remove without.
   *
   *   session.flash("message", "Saved!")  // set
   *   session.flash("message")            // get + auto-remove → "Saved!"
   *   session.flash("message", null)      // get + auto-remove (null is a GET sentinel)
   *
   * `null` — NOT just `undefined` — is the GET sentinel, so `flash(key, null)`
   * READS and clears rather than STORING null. This matches the Python master
   * (`if value is not None`), PHP (`if ($value !== null)`) and Ruby
   * (`if value.nil?`): passing the language's "no value" literal means GET. A
   * caller wanting to persist an explicit null should store it with `set()`.
   */
  flash(key: string, value?: unknown): unknown {
    const flashKey = `${FLASH_PREFIX}${key}`;
    if (value !== undefined && value !== null) {
      // Set mode
      this.set(flashKey, value);
      return undefined;
    }
    // Get mode — read and remove
    if (!this.data || !(flashKey in this.data)) return undefined;
    const stored = this.data[flashKey];
    delete this.data[flashKey];
    this.dirty = true;
    this.save();
    return stored;
  }

  /**
   * Get flash data by key (alias for flash(key) without value).
   */
  getFlash(key: string, defaultValue?: unknown): unknown {
    const result = this.flash(key);
    return result !== undefined ? result : defaultValue;
  }

  /**
   * Whether this session is only an id: nothing has stored it and it holds no
   * data of its own (its `_created` / `_accessed` bookkeeping does not count).
   * Such a session has no record and needs no cookie, so save() writes nothing
   * for it and the server sends no cookie for it. It stops being fresh when
   * something is stored in it. Calls that mark a session changed without leaving
   * anything in it (deleting a key it never had, clear(), regenerate() on an
   * empty session) leave it fresh: a record with no data is not a session.
   */
  /**
   * Whether start() kept the cookie's id through a failed store read. Such a
   * session is never written and never given a cookie (not even an expiring
   * one) for the rest of the request.
   */
  isUnconfirmed(): boolean {
    return this.unconfirmed;
  }

  isStored(): boolean {
    return this.sessionId !== null && this.stored;
  }

  isFresh(): boolean {
    if (this.stored) return false;
    return !this.data || Object.keys(this.data).every((k) => k === "_created" || k === "_accessed");
  }

  /**
   * Get the current session ID.
   */
  getSessionId(): string | null {
    return this.sessionId;
  }

  /**
   * Return a Set-Cookie header value for this session.
   *
   * Honours these env vars (cross-framework parity):
   *   TINA4_SESSION_NAME      — cookie name (default: "tina4_session")
   *   TINA4_SESSION_SAMESITE  — SameSite attribute (default: "Lax")
   *   TINA4_SESSION_HTTPONLY  — emit HttpOnly (default: true)
   *   TINA4_SESSION_SECURE    — emit Secure (default: false)
   *   TINA4_SESSION_TTL       — Max-Age (default: 3600; 0 sends none)
   */
  cookieHeader(cookieName?: string): string {
    return buildSessionCookie(this.sessionId, this.ttl, cookieName);
  }

  /**
   * Run garbage collection on the session backend.
   * Removes expired file/database sessions. Redis/Valkey/Mongo handle TTL natively.
   *
   * A backend failure is logged (never silent) but does not throw under the
   * default policy (re-raises under TINA4_SESSION_STRICT=true).
   */
  gc(): void {
    if (!this.handler.gc) return;
    try {
      this.handler.gc(this.ttl);
    } catch (err) {
      this.logBackendError("gc", err);
      if (this.strict) throw err;
    }
  }

  /**
   * Persist session data to the backend.
   *
   * Returns true on a successful persist, false if the backend was unreachable
   * (logged). The dirty flag is cleared only on success so a later save()
   * retries once the backend recovers. A call with no session returns true.
   *
   * Other requests on the same session run while this one does, so the save
   * writes only THIS request's changes, onto the record as it is stored now.
   * Writing back the whole snapshot start() loaded undid whatever another
   * request did in between: a logout (destroy, clear, regenerate) or a
   * privilege change made with set(). A record removed since this request
   * loaded it is never re-created: the session has ended, for this request
   * too. A request that has not loaded a stored record (a new session, the new
   * id regenerate() mints) writes its data whole, as before.
   *
   * A session the store already holds is re-written even when this request
   * changed nothing: that write re-stamps the backend deadline to
   * now + TINA4_SESSION_TTL, so a session expires after that span of INACTIVITY
   * rather than that long after its last CHANGE (ADR-0087 — a session's expiry
   * slides on activity). The re-write is the re-read, merged record, so sliding
   * the deadline is concurrent-safe: it never clobbers another request's change,
   * never re-creates an ended record, and TINA4_SESSION_TTL=0 still re-stamps a
   * never-expires deadline (ADR-0027). A request with no stored session and no
   * change writes nothing — there is no deadline to move.
   */
  save(): boolean {
    if (!this.sessionId || !this.data) return true;
    if (this.isFresh()) return true;
    // The id came from the cookie through a failed read (start()): the store
    // has not confirmed it, so nothing is written under it (dirty is kept).
    if (this.unconfirmed) return false;
    const record = this.recordToSave();
    if (record === null) return false;      // nothing written; dirty RETAINED for retry
    // A stored session is written only while the store still holds it, so a
    // logout that landed after the read above is not undone.
    const written = record === "gone" ? record : this.safeUpdate(this.sessionId, record, this.ttl);
    if (written === "gone") return this.endedElsewhere();
    if (written) this.markSaved();
    return written;  // false: the write failed (logged) and dirty is RETAINED for retry
  }

  /**
   * What save() stores: null when the stored record could not be read, "gone"
   * when another request ended the session.
   */
  private recordToSave(): SessionData | "gone" | null {
    const data = this.data as SessionData;
    if (!this.stored) return data;
    const current = this.safeRead(this.sessionId as string);
    if (this.lastReadFailed) return null;
    if (!current) return "gone";
    return this.cleared ? data : this.merged(current);
  }

  private markSaved(): void {
    this.dirty = false;
    this.stored = true;
    this.cleared = false;
    this.loaded = fingerprints(this.data as SessionData);
  }

  /** Another request ended this session: forget it and write nothing. */
  private endedElsewhere(): boolean {
    this.forget();
    this.ended = true;
    return true;
  }

  /**
   * The stored record with this request's changes applied: every key whose
   * value differs from what this request loaded or last saved, and the
   * removal of every key it deleted. Keys it did not touch keep whatever is
   * stored now.
   */
  private merged(current: SessionData): SessionData {
    const data = this.data as SessionData;
    const record: SessionData = { ...current };
    for (const [key, value] of Object.entries(data)) {
      const print = fingerprint(value);
      if (print === undefined || !this.loaded.has(key) || this.loaded.get(key) !== print) {
        record[key] = value;
      }
    }
    for (const key of this.loaded.keys()) {
      if (!Object.prototype.hasOwnProperty.call(data, key)) {
        delete record[key];
      }
    }
    return record;
  }

  /**
   * End the session for this request without touching the store: no id and
   * no data, so nothing more is written and no cookie goes out for it.
   */
  private forget(): void {
    this.sessionId = null;
    this.data = null;
    this.dirty = false;
    this.stored = false;
    this.cleared = false;
    this.loaded = new Map();
  }
}

/**
 * Is the client's scheme HTTPS? Proxy-aware.
 *
 * TLS is normally terminated at a proxy (nginx, HAProxy, ALB, Cloudflare, most
 * container deploys) which then forwards plain HTTP to Node — so the native
 * socket is NOT encrypted on exactly the deployments that ARE https, and it
 * cannot be the only signal. `x-forwarded-proto` carries the scheme the client
 * actually used; a chain of proxies appends each hop ("https, http") and the
 * FIRST is the client-facing one, which is the scheme the browser used.
 *
 * Parity with PHP `Request::isSecureScheme` (tina4-php#175). The caller passes
 * `forwardedProto` only when the peer is a proxy listed in
 * TINA4_TRUSTED_PROXIES (see sessionCookieToSend), the same gate request.ts
 * applies for URL construction; a header any other client sent never turns
 * Secure on or off.
 *
 * @param forwardedProto Raw `x-forwarded-proto` value (or a resolved scheme like
 *                       "https"/"http"); "" / undefined means "absent".
 * @param socketEncrypted True when Node terminated TLS itself (direct https, no
 *                        proxy) — the native fallback when no forwarded header.
 */
export function isSecureScheme(forwardedProto?: string, socketEncrypted?: boolean): boolean {
  const forwarded = (forwardedProto ?? "").trim();
  if (forwarded !== "") {
    return forwarded.split(",")[0].trim().toLowerCase() === "https";
  }
  return socketEncrypted === true;
}

/**
 * Resolve the session cookie name — the single source of truth shared by the
 * WRITE side (`buildSessionCookie` / `Session.cookieHeader`) and the READ side
 * (the auto-session cookie parse in `server.ts`), so a cookie written under a
 * renamed name is read back on the next request.
 *
 *   TINA4_SESSION_NAME   Cookie name (default: "tina4_session")
 *
 * Keeping this in one place means the default can never drift between the two
 * sides: an operator who sets `TINA4_SESSION_NAME` renames the cookie on both
 * the emit and the parse paths at once. Parity with Python
 * `session.session_cookie_name()`.
 *
 * A blank value means the default. A value that is not an HTTP token (an "=",
 * ";", space, line break or any other separator) could never be read back, so
 * it is ignored: the error is logged once and "tina4_session" is used instead
 * (ADR-0068's cookie rule).
 */
const COOKIE_NAME_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const loggedCookieNames = new Set<string>();

export function sessionCookieName(): string {
  const name = process.env.TINA4_SESSION_NAME;
  if (name === undefined || name === "") return "tina4_session";
  if (COOKIE_NAME_PATTERN.test(name)) return name;
  if (!loggedCookieNames.has(name)) {
    loggedCookieNames.add(name);
    // JSON.stringify leaves non-ASCII as is; escape it so the name cannot break the log line.
    const quoted = JSON.stringify(name).replace(/[\u007f-\uffff]/g, (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));
    Log.error(
      `Cookie name must be a valid HTTP token [${quoted}]: `
      + "TINA4_SESSION_NAME is ignored and the session cookie is named tina4_session",
    );
  }
  return "tina4_session";
}

/**
 * Is TINA4_SESSION_STRICT on? The single source of truth for the flag.
 *
 * Module level, not a Session field, because the REQUEST PATH has to be able to
 * consult it when a Session could not be constructed at all - a handler whose
 * constructor raises, or a refused TINA4_SESSION_BACKEND, both fail BEFORE
 * there is an object to ask. That gap is why strict mode used to be inert on
 * the request path. Parity with Python `session.session_strict_mode()`.
 *
 *   TINA4_SESSION_STRICT   re-throw instead of degrading (default: false)
 */
export function sessionStrictMode(): boolean {
  return isTruthy(process.env.TINA4_SESSION_STRICT);
}

/**
 * Build the `Set-Cookie` header value for a Tina4 session. Centralised so
 * the auto-cookie path in server.ts and `Session.cookieHeader()` agree on
 * which env vars are honoured and what the defaults are.
 *
 * Env vars (Python parity):
 *   TINA4_SESSION_NAME      — cookie name (default: "tina4_session")
 *   TINA4_SESSION_SAMESITE  — SameSite attribute (default: "Lax")
 *   TINA4_SESSION_HTTPONLY  — emit HttpOnly (default: true)
 *   TINA4_SESSION_SECURE    — emit Secure (default: false; SameSite=None forces it on)
 *
 * `Secure` is emitted when ANY of: TINA4_SESSION_SECURE is truthy; SameSite is
 * `None` (browsers reject a None cookie without Secure); OR the request scheme
 * is https, detected proxy-aware from `forwardedProto` / `socketEncrypted`. The
 * auto-cookie path in server.ts threads the request's scheme in so an HTTPS
 * deploy behind a TLS-terminating proxy ships Secure without the operator
 * having to know about TINA4_SESSION_SECURE (nodejs#34). Plain HTTP with no
 * proxy header and no native TLS stays NOT Secure — an eager Secure would make
 * http://localhost dev cookies undeliverable.
 */
export function buildSessionCookie(
  sessionId: string | null,
  ttl: number,
  cookieName?: string,
  forwardedProto?: string,
  socketEncrypted?: boolean,
): string {
  const name = cookieName ?? sessionCookieName();
  const sameSite = process.env.TINA4_SESSION_SAMESITE ?? "Lax";

  // HttpOnly defaults to TRUE (matches existing behaviour and Python parity).
  // Treat any explicit non-truthy value (false/0/no/off) as opt-out.
  const httpOnlyRaw = process.env.TINA4_SESSION_HTTPONLY;
  const httpOnly = httpOnlyRaw === undefined
    ? true
    : !["false", "0", "no", "off"].includes(httpOnlyRaw.trim().toLowerCase());

  // Secure defaults to FALSE, then turns ON for any of the three signals above.
  const secure = isTruthy(process.env.TINA4_SESSION_SECURE)
    || sameSite.trim().toLowerCase() === "none"
    || isSecureScheme(forwardedProto, socketEncrypted);

  const parts = [`${name}=${sessionId ?? ""}`, "Path=/"];
  if (httpOnly) parts.push("HttpOnly");
  parts.push(`SameSite=${sameSite}`);
  if (secure) parts.push("Secure");
  // A lifetime of 0 never expires: no Max-Age, so the browser keeps the cookie
  // until it closes. Max-Age=0 would delete it at once. A negative ttl asks for
  // the cookie to be dropped (Max-Age=0).
  if (ttl > 0) parts.push(`Max-Age=${ttl}`);
  else if (ttl < 0) parts.push("Max-Age=0");
  return parts.join("; ");
}

/**
 * The Set-Cookie value for this request's session: its cookie when the store
 * holds it, an expired cookie when the request called destroy() on the session
 * its cookie named, or null when none is owed (headers have gone out, or the session is
 * not stored: a cookie for it would name nothing).
 */
export function sessionCookieToSend(
  sess: { isFresh(): boolean; isStored?(): boolean; isUnconfirmed?(): boolean; isDestroyed?(): boolean },
  existingSid: string | undefined,
  rawReq: { headers: Record<string, string | string[] | undefined>; socket?: unknown },
  rawRes: { headersSent: boolean },
): string | null {
  if (rawRes.headersSent) return null;
  const newSid = (sess as any).sessionId ?? (sess as any).getSessionId?.();
  // The client's real scheme, so an HTTPS deploy behind a TLS-terminating
  // proxy ships the session cookie with `Secure` (nodejs#34).
  // `x-forwarded-proto` counts only from a proxy listed in
  // TINA4_TRUSTED_PROXIES, the same gate request.ts applies for URL
  // construction; otherwise the socket decides. Behind a TLS proxy that is not
  // listed, TINA4_SESSION_SECURE=true forces Secure on.
  const socket = rawReq.socket as { encrypted?: boolean; remoteAddress?: string } | undefined;
  const xfProto = rawReq.headers["x-forwarded-proto"];
  const forwardedProto = isTrustedProxy(socket?.remoteAddress ?? "")
    ? (Array.isArray(xfProto) ? xfProto[0] : xfProto)
    : undefined;
  const socketEncrypted = socket?.encrypted === true;
  if (newSid) {
    // Every response for a session the store holds carries its cookie, the
    // same id included: the save just moved the stored deadline forward and
    // the cookie's Max-Age moves with it. Sent only when the id changed, the
    // browser dropped the cookie one TINA4_SESSION_TTL after the first visit
    // while the server still held the session. A session the store does not
    // hold (never written, or its write failed during an outage) gets none.
    const stored = typeof sess.isStored === "function" ? sess.isStored() : !sess.isFresh();
    return stored ? buildSessionCookie(newSid, sessionTtl(), undefined, forwardedProto, socketEncrypted) : null;
  }
  return logoutCookieOwed(sess, existingSid)
    ? buildSessionCookie("", -1, undefined, forwardedProto, socketEncrypted)
    : null;
}

/**
 * Whether the response owes the browser an expired cookie: only when the
 * request called destroy() on the session its cookie named. Not for a session
 * save() found ended by another request (ADR-0087: forgotten, no cookie), nor
 * for one kept through a failed store read (ADR-0021 s6: no cookie at all).
 */
function logoutCookieOwed(
  sess: { isUnconfirmed?(): boolean; isDestroyed?(): boolean },
  existingSid: string | undefined,
): boolean {
  if (!existingSid || typeof sess.isDestroyed !== "function" || !sess.isDestroyed()) return false;
  return !(typeof sess.isUnconfirmed === "function" && sess.isUnconfirmed());
}

// ── Form-token session (CSRF binding) ─────────────────────────────────
/**
 * The session of the request being dispatched, for CSRF form-token binding.
 *
 * Frond's form_token() reads it through the provider core registers
 * (setFormTokenSessionProvider), so a token is bound to the session that
 * rendered it. It lives in an AsyncLocalStorage, like the CSP nonce, so two
 * requests interleaving on the one event loop never bind to each other's session.
 */
interface BindableSession {
  getSessionId(): string | null;
  isFresh(): boolean;
  set(key: string, value: unknown): void;
}

const sessionStore = new AsyncLocalStorage<{ session: BindableSession | null }>();

/** Run `fn` with a request scope the dispatcher publishes its session into. */
export function runWithFormTokenSession<T>(fn: () => T): T {
  return sessionStore.run({ session: null }, fn);
}

/** Publish the current request's session (no-op outside a request scope). */
export function setFormTokenSession(session: BindableSession | null): void {
  const store = sessionStore.getStore();
  if (store) store.session = session;
}

/**
 * The id of the current request's session when the visitor has one, else "".
 *
 * A fresh session (only an id, nothing stored) is not the visitor's session: it
 * is sent no cookie, so the form's own POST would arrive under another id. Such
 * a visitor's token is bound to the signed CSRF cookie instead, and nothing is
 * written to the session store (ADR-0119).
 */
export function currentFormTokenSessionId(): string {
  const session = sessionStore.getStore()?.session;
  const sid = session?.getSessionId();
  if (!session || !sid || session.isFresh()) return "";
  return sid;
}
