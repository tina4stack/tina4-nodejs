/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

import cluster from "node:cluster";
import os from "node:os";
import { parseTrustedProxies } from "./trustedProxy.js";
import { redactCredentials } from "./urlRedaction.js";

/*
 * The rate-limit policy (ADR-0049, amended 2026-12-08: OFF by default), read and
 * checked once at startup:
 *
 *   TINA4_RATE_LIMIT      off when unset, empty, 0, false, off or no; true, on
 *                         or yes turn it on at 240 per window; a positive whole
 *                         number turns it on at that limit.
 *   TINA4_RATE_WINDOW     seconds, a decimal greater than zero (default 60).
 *                         Checked even while limiting is off.
 *   TINA4_RATE_LIMIT_URL  memory:// (default, one process) or
 *                         redis://[[user]:password@]host[:port][/db][?prefix=name]
 *                         (valkey:// too) to share one quota between workers.
 *   TINA4_TRUSTED_PROXIES checked here too, since it decides the client key.
 *
 * A value that cannot work stops startup (RateLimitConfigError) naming the
 * setting. The limiter itself is in rateLimiter.ts.
 */

/** The limit TINA4_RATE_LIMIT=true turns on, the same in all four Tina4 frameworks. */
export const DEFAULT_RATE_LIMIT = 240;
export const DEFAULT_RATE_WINDOW = 60;
export const DEFAULT_RATE_LIMIT_URL = "memory://";
export const DEFAULT_RATE_LIMIT_PREFIX = "tina4:rl";
const SAFE_INTEGER_MAX = BigInt(Number.MAX_SAFE_INTEGER);
/** The values that switch limiting off, as for every Tina4 opt-out (ADR-0101). */
const OFF_VALUES = ["false", "0", "no", "off"];
/** The values that switch it on at the default limit. */
const ON_VALUES = ["true", "on", "yes"];

/** A rate-limit or trusted-proxy setting holds a value that cannot work. */
export class RateLimitConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RateLimitConfigError";
  }
}

/** The rate-limit policy, read once at startup. */
export interface RateLimitPolicy {
  /** The server's limiter runs for every request. */
  enabled: boolean;
  /** The operator switched limiting off, so a registered limiter stands down too. */
  off: boolean;
  limit: number;
  windowSeconds: number;
  /** TINA4_RATE_LIMIT_URL as given (memory:// when unset). */
  url: string;
  /** Health and readiness paths, never counted. */
  probePaths: Set<string>;
}

/** TINA4_RATE_LIMIT_URL, parsed. */
export interface RateLimitUrl {
  scheme: "memory" | "redis" | "valkey";
  host: string;
  port: number;
  db: number;
  username: string | null;
  password: string | null;
  prefix: string;
  raw: string;
}

function parseLimit(raw: string): { enabled: boolean; off: boolean; limit: number } {
  const value = raw.trim();
  const lowered = value.toLowerCase();
  if (lowered === "" || OFF_VALUES.includes(lowered)) return { enabled: false, off: lowered !== "", limit: DEFAULT_RATE_LIMIT };
  if (ON_VALUES.includes(lowered)) return { enabled: true, off: false, limit: DEFAULT_RATE_LIMIT };
  if (/^[0-9]+$/.test(value) && BigInt(value) > 0n && BigInt(value) <= SAFE_INTEGER_MAX) {
    return { enabled: true, off: false, limit: Number(value) };
  }
  throw new RateLimitConfigError(
    `TINA4_RATE_LIMIT=${JSON.stringify(raw)} is not valid: set it to a positive whole number of requests `
    + "per window, to true to limit at 240, or to off.",
  );
}

function parseWindow(raw: string): number {
  const value = raw.trim();
  if (value === "") return DEFAULT_RATE_WINDOW;
  const seconds = /^[0-9]+(\.[0-9]+)?$/.test(value) ? Number(value) : NaN;
  if (Number.isFinite(seconds) && seconds > 0) return seconds;
  throw new RateLimitConfigError(
    `TINA4_RATE_WINDOW=${JSON.stringify(raw)} is not valid: set it to a number of seconds greater than `
    + "zero, e.g. 60 or 0.5.",
  );
}

/** The URL with any password replaced by ***, safe for a log line or an error. */
export function redactRateLimitUrl(raw: string): string {
  // redis://secret@host is the password-only form, so a userinfo with no ":"
  // is a secret too, not a user name.
  return redactCredentials(raw ?? "").replace(/^([A-Za-z][A-Za-z0-9+.-]*:\/\/)([^:/@?#]+)@/, "$1***@");
}

function urlError(text: string, reason: string): RateLimitConfigError {
  return new RateLimitConfigError(
    `TINA4_RATE_LIMIT_URL=${JSON.stringify(redactRateLimitUrl(text))} is not valid: ${reason}. Use memory:// for `
    + "one process, or redis://[[user]:password@]host[:port][/db][?prefix=name] (valkey:// too).",
  );
}

function splitUserinfo(userinfo: string): { username: string | null; password: string | null } {
  if (userinfo === "") return { username: null, password: null };
  const colon = userinfo.indexOf(":");
  // redis://secret@host is the password form many clients accept.
  if (colon === -1) return { username: null, password: decodeURIComponent(userinfo) };
  return { username: decodeURIComponent(userinfo.slice(0, colon)) || null, password: decodeURIComponent(userinfo.slice(colon + 1)) };
}

function splitHostPort(text: string, hostport: string): { host: string; portText: string } {
  if (hostport.startsWith("[")) {
    const close = hostport.indexOf("]");
    if (close === -1) throw urlError(text, "the host is malformed");
    return { host: hostport.slice(1, close), portText: hostport.slice(close + 1).replace(/^:/, "") };
  }
  const colon = hostport.lastIndexOf(":");
  return colon === -1 ? { host: hostport, portText: "" } : { host: hostport.slice(0, colon), portText: hostport.slice(colon + 1) };
}

/** Leading and trailing "/" removed, by index: a regex here backtracks on a long run of slashes. */
function trimSlashes(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && value.charCodeAt(start) === 47) start++;
  while (end > start && value.charCodeAt(end - 1) === 47) end--;
  return value.slice(start, end);
}

/** host:port/db?query -> its parts, the userinfo split off at the last "@". */
function splitProviderRest(rest: string): { userinfo: string; hostport: string; dbText: string; query: string } {
  const queryAt = rest.indexOf("?");
  const beforeQuery = queryAt === -1 ? rest : rest.slice(0, queryAt);
  const slash = beforeQuery.indexOf("/");
  const authority = slash === -1 ? beforeQuery : beforeQuery.slice(0, slash);
  const at = authority.lastIndexOf("@");
  return {
    userinfo: at === -1 ? "" : authority.slice(0, at),
    hostport: at === -1 ? authority : authority.slice(at + 1),
    dbText: slash === -1 ? "" : trimSlashes(beforeQuery.slice(slash + 1)),
    query: queryAt === -1 ? "" : rest.slice(queryAt + 1),
  };
}

function checkPortAndDb(text: string, host: string, portText: string, dbText: string): void {
  if (host === "") throw urlError(text, "it has no host");
  const port = /^[0-9]+$/.test(portText) ? Number(portText) : NaN;
  if (portText !== "" && !(port > 0 && port < 65536)) {
    throw urlError(text, `the port ${JSON.stringify(portText)} is not a number from 1 to 65535`);
  }
  if (dbText !== "" && !/^[0-9]+$/.test(dbText)) throw urlError(text, `the database ${JSON.stringify(dbText)} is not a number`);
}

function providerUrl(text: string, scheme: "redis" | "valkey", rest: string): RateLimitUrl {
  const { userinfo, hostport, dbText, query } = splitProviderRest(rest);
  const { username, password } = splitUserinfo(userinfo);
  const { host, portText } = splitHostPort(text, hostport);
  checkPortAndDb(text, host, portText, dbText);
  const prefix = new URLSearchParams(query).get("prefix") || DEFAULT_RATE_LIMIT_PREFIX;
  return { scheme, host, port: Number(portText || 6379), db: Number(dbText || 0), username, password, prefix, raw: text };
}

/** Parse TINA4_RATE_LIMIT_URL. Throws RateLimitConfigError naming the setting, never the password. */
export function parseRateLimitUrl(raw: string | undefined): RateLimitUrl {
  const text = (raw ?? "").trim();
  if (text === "" || text === DEFAULT_RATE_LIMIT_URL) {
    return { scheme: "memory", host: "", port: 0, db: 0, username: null, password: null, prefix: DEFAULT_RATE_LIMIT_PREFIX, raw: DEFAULT_RATE_LIMIT_URL };
  }
  const match = /^([A-Za-z][A-Za-z0-9+.-]*):\/\/(.*)$/s.exec(text);
  if (!match) throw urlError(text, "it has no scheme");
  const scheme = match[1].toLowerCase();
  if (scheme !== "redis" && scheme !== "valkey") throw urlError(text, `${scheme}:// is not a rate-limit provider`);
  return providerUrl(text, scheme, match[2]);
}

function normalisePath(path: string): string {
  // A loop, not a regex: the path is client input.
  let end = path.length;
  while (end > 0 && path.charCodeAt(end - 1) === 47 /* "/" */) end--;
  return end === 0 ? "/" : path.slice(0, end);
}

function probePaths(env: NodeJS.ProcessEnv): Set<string> {
  const health = (env.TINA4_HEALTH_PATH ?? "").trim() || "/__health";
  const ready = (env.TINA4_READINESS_PATH ?? "").trim() || "/__ready";
  return new Set([health, "/__health", "/health", ready, "/__ready", "/ready"].map(normalisePath));
}

/**
 * Read the policy from the environment. Throws RateLimitConfigError.
 *
 * Every setting is checked whether or not limiting is on, so a typo is found
 * the day it is written, not the day someone switches the limiter on.
 */
export function parseRateLimitPolicy(env: NodeJS.ProcessEnv = process.env): RateLimitPolicy {
  const { enabled, off, limit } = parseLimit(env.TINA4_RATE_LIMIT ?? "");
  const windowSeconds = parseWindow(env.TINA4_RATE_WINDOW ?? "");
  const url = parseRateLimitUrl(env.TINA4_RATE_LIMIT_URL).raw;
  try {
    parseTrustedProxies(env.TINA4_TRUSTED_PROXIES);
  } catch (error) {
    throw new RateLimitConfigError((error as Error).message);
  }
  return { enabled, off, limit, windowSeconds, url, probePaths: probePaths(env) };
}

/**
 * How many serving processes share this policy: the cluster Tina4 starts
 * itself (one worker per CPU under TINA4_PRODUCTION=true), else WEB_CONCURRENCY,
 * the convention an external process manager declares.
 */
export function effectiveRateLimitWorkers(env: NodeJS.ProcessEnv = process.env): number {
  const production = (env.TINA4_PRODUCTION ?? "").toLowerCase() === "true";
  const cpus = os.cpus().length;
  if (cluster.isWorker || (production && cpus > 1)) return Math.max(2, cpus);
  const raw = (env.WEB_CONCURRENCY ?? "").trim();
  return /^[0-9]+$/.test(raw) && Number(raw) > 0 ? Number(raw) : 1;
}

/** Limiting on with memory:// and several workers stops startup (ADR-0049). */
export function validateRateLimitTopology(enabled: boolean, url: string, workers: number): void {
  if (enabled && parseRateLimitUrl(url).scheme === "memory" && workers > 1) {
    throw new RateLimitConfigError(
      `TINA4_RATE_LIMIT_URL=memory:// cannot hold one quota across ${workers} workers: each `
      + "would count on its own and multiply the limit. Set TINA4_RATE_LIMIT_URL to a shared "
      + "redis:// (or valkey://) URL, run one worker, or switch TINA4_RATE_LIMIT off.",
    );
  }
}

let loadedPolicy: RateLimitPolicy | null = null;

/** Keep the policy startup read (rateLimiter.ts loadRateLimitPolicy). */
export function setLoadedRateLimitPolicy(policy: RateLimitPolicy | null): void {
  loadedPolicy = policy;
}

/**
 * The policy read at startup. Before anything has started (a script, or an
 * in-process TestClient with no server) it is read from the environment each
 * time, without being kept.
 */
export function currentRateLimitPolicy(): RateLimitPolicy {
  return loadedPolicy ?? parseRateLimitPolicy();
}

/** A health or readiness probe, which is never counted. Exact paths only. */
export function isRateLimitProbe(path: string | undefined): boolean {
  return currentRateLimitPolicy().probePaths.has(normalisePath((path ?? "").split("?")[0] ?? ""));
}
