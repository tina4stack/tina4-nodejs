/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * The six TINA4_CORS_* settings, read and validated once at startup (ADR-0048).
 *
 * An unset key, or one whose value is empty, takes its default. A list takes a
 * comma-separated string or a JSON array of strings; every entry is trimmed and
 * an empty entry is an error, never dropped. Origins are stored as
 * scheme://host[:port] lower-cased with the default port dropped. A value that
 * cannot work throws CorsConfigError naming the setting; '*' with credentials
 * names both settings.
 */

/** A TINA4_CORS_* setting holds a value that cannot work (ADR-0048). */
export class CorsConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CorsConfigError";
  }
}

/** The validated settings, in the shape CorsPolicy takes. */
export interface ResolvedCorsConfig {
  origins: string[];
  methods: string;
  headers: string;
  exposeHeaders: string;
  credentials: boolean;
  maxAge: number;
}

const TRUE_VALUES = ["true", "1", "yes", "on"];
const FALSE_VALUES = ["false", "0", "no", "off"];
// RFC 9110 s5.6.2: a method or a field name is a token.
const TOKEN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
// An http(s) origin: a host with no userinfo or wildcard, an optional port,
// and nothing after it but an optional '/'.
const ORIGIN = /^(https?):\/\/([^/:?#@*\s[\]]+|\[[^\]]+\])(?::(\d{1,5}))?\/?$/i;

function raw(env: NodeJS.ProcessEnv, key: string): string | undefined {
  const value = env[key];
  return value === undefined || value.trim() === "" ? undefined : value;
}

function jsonList(key: string, value: string): string[] {
  let items: unknown;
  try {
    items = JSON.parse(value.trim());
  } catch {
    items = undefined;
  }
  if (!Array.isArray(items) || !items.every((item) => typeof item === "string")) {
    throw new CorsConfigError(`${key}='${value}' is not valid: a list in [...] must be a JSON array of strings.`);
  }
  return items as string[];
}

function settingList(key: string, value: string): string[] {
  const items = value.trim().startsWith("[") ? jsonList(key, value) : value.trim().split(",");
  const trimmed = items.map((item) => item.trim());
  if (trimmed.includes("")) {
    throw new CorsConfigError(`${key}='${value}' is not valid: it has an empty entry. Remove the extra comma.`);
  }
  return trimmed;
}

/** scheme://host[:port] for a configured origin, "*" or "null", or undefined when it is not one. */
function configuredOrigin(entry: string): string | undefined {
  if (entry === "*" || entry === "null") return entry;
  if (!ORIGIN.test(entry)) return undefined;
  try {
    return new URL(entry).origin;
  } catch {
    return undefined;
  }
}

function origins(env: NodeJS.ProcessEnv): string[] {
  const value = raw(env, "TINA4_CORS_ORIGINS");
  if (value === undefined) return [];
  const resolved = new Set<string>();
  for (const entry of settingList("TINA4_CORS_ORIGINS", value)) {
    const origin = configuredOrigin(entry);
    if (origin === undefined) {
      throw new CorsConfigError(
        `TINA4_CORS_ORIGINS entry '${entry}' is not an origin: write it as scheme://host[:port] `
        + "(http or https, no path, query or wildcard host), or null, or '*' on its own.");
    }
    resolved.add(origin);
  }
  if (resolved.has("*") && resolved.size > 1) {
    throw new CorsConfigError(
      `TINA4_CORS_ORIGINS='${value}' is not valid: '*' allows every origin and must be the only entry. `
      + "List the origins, or use '*' alone.");
  }
  return [...resolved];
}

function tokens(env: NodeJS.ProcessEnv, key: string, fallback: string, what: string): string {
  const value = raw(env, key);
  if (value === undefined) return fallback;
  const unique = new Map<string, string>();
  for (const item of settingList(key, value)) {
    if (!TOKEN.test(item) || (key === "TINA4_CORS_EXPOSE_HEADERS" && item === "*")) {
      throw new CorsConfigError(`${key} entry '${item}' is not ${what}.`);
    }
    if (!unique.has(item.toLowerCase())) unique.set(item.toLowerCase(), item);
  }
  return [...unique.values()].join(", ");
}

function credentials(env: NodeJS.ProcessEnv): boolean {
  const value = raw(env, "TINA4_CORS_CREDENTIALS");
  if (value === undefined) return false;
  const flag = value.trim().toLowerCase();
  if (!TRUE_VALUES.includes(flag) && !FALSE_VALUES.includes(flag)) {
    throw new CorsConfigError(`TINA4_CORS_CREDENTIALS='${value}' is not valid: set it to true or false.`);
  }
  return TRUE_VALUES.includes(flag);
}

function maxAge(env: NodeJS.ProcessEnv): number {
  const value = raw(env, "TINA4_CORS_MAX_AGE");
  if (value === undefined) return 86400;
  const digits = value.trim();
  if (!/^[0-9]+$/.test(digits) || !Number.isSafeInteger(Number(digits))) {
    throw new CorsConfigError(
      `TINA4_CORS_MAX_AGE='${value}' is not valid: set it to a whole number of seconds, 0 or more.`);
  }
  return Number(digits);
}

/** Read and validate the six settings. Throws CorsConfigError naming the setting. */
export function readCorsConfig(env: NodeJS.ProcessEnv = process.env): ResolvedCorsConfig {
  const resolvedOrigins = origins(env);
  const withCredentials = credentials(env);
  if (withCredentials && resolvedOrigins.length === 1 && resolvedOrigins[0] === "*") {
    throw new CorsConfigError(
      "TINA4_CORS_ORIGINS='*' with TINA4_CORS_CREDENTIALS=true cannot work: the Fetch Standard refuses "
      + "Access-Control-Allow-Origin: * on a credentialed request. List the exact origins instead, e.g. "
      + "TINA4_CORS_ORIGINS=https://app.example.com, or set TINA4_CORS_CREDENTIALS=false.");
  }
  return {
    origins: resolvedOrigins,
    methods: tokens(env, "TINA4_CORS_METHODS", "GET, POST, PUT, DELETE, PATCH, OPTIONS", "an HTTP method name"),
    headers: tokens(env, "TINA4_CORS_HEADERS", "Content-Type,Authorization,X-Request-ID", "a header name"),
    exposeHeaders: tokens(env, "TINA4_CORS_EXPOSE_HEADERS", "X-Request-ID", "a header name ('*' is not accepted here)"),
    credentials: withCredentials,
    maxAge: maxAge(env),
  };
}
