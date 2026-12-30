/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

import { readdirSync, statSync, mkdirSync, writeFileSync, existsSync } from "node:fs";
import { join, relative, basename, extname } from "node:path";
import { pathToFileURL } from "node:url";
import type { RouteDefinition, RouteHandler, RouteMeta } from "./types.js";
import { isTruthy } from "./dotenv.js";
import { isDebugMode } from "./errorOverlay.js";
import { defaultRouter, validMaxBodySize, validShape } from "./router.js";

const VALID_METHODS = new Set(["get", "post", "put", "delete", "patch"]);

/**
 * A file under src/ failed to load during a STRICT discovery pass - the boot
 * pass outside debug (ADR-0112, tina4-python#336). `file` names the file; the
 * original error is `cause`.
 */
export class DiscoveryError extends Error {
  readonly file: string;

  constructor(file: string, error: unknown) {
    const err = error instanceof Error ? error : new Error(String(error));
    super(
      `Refusing to start: ${file} failed to load (${err.name}: ${err.message}). ` +
        `A production boot stops on a file that cannot load, so the app never serves without it. ` +
        `Fix the file, or set TINA4_STRICT_DISCOVER=false to serve without it (ADR-0112).`,
      { cause: err },
    );
    this.name = "DiscoveryError";
    this.file = file;
  }
}

/** Options for a discovery pass. */
export interface DiscoverOptions {
  /** Throw DiscoveryError on the first file that fails to load (the boot pass outside debug). */
  strict?: boolean;
}

/**
 * Whether the BOOT discovery pass stops on the first file that fails to load
 * (ADR-0112): strict outside debug, lenient in debug, and TINA4_STRICT_DISCOVER
 * set to any value overrides that either way.
 */
export function strictDiscover(): boolean {
  const raw = (process.env.TINA4_STRICT_DISCOVER ?? "").trim();
  if (raw !== "") return isTruthy(raw);
  return !isDebugMode();
}

/**
 * Log a file that failed to load and write its marker. In a strict pass also
 * throw DiscoveryError, so the boot stops instead of serving without it.
 */
export function discoveryFailure(kind: string, filePath: string, err: unknown, strict: boolean, label: string = filePath): void {
  console.error(`  Error loading ${kind} ${label}:`, err);
  recordBrokenImport(filePath, err instanceof Error ? err : new Error(String(err)));
  if (strict) throw new DiscoveryError(filePath, err);
}

/**
 * A route file may export a boolean flag (`secure`, `noAuth`, `noCsrf`). Only a
 * real boolean is honoured — anything else (including an accidental truthy
 * string) is ignored and the framework's default applies. Shared so each flag
 * reads the same way (and the discovery loop stays flat).
 */
function boolExport(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

/**
 * A route file's `maxBodySize` export (ADR-0121): absent stays absent, anything
 * else must be a whole number of bytes >= 0 or it throws, so the file fails to load.
 */
function maxBodySizeExport(value: unknown): number | undefined {
  return value === undefined ? undefined : validMaxBodySize(value);
}

/**
 * A route file's `accepts` export (ADR-0124): absent stays absent, anything else
 * must be a Shape class or it throws, so the file fails to load.
 */
function acceptsExport(value: unknown) {
  return value === undefined ? undefined : validShape(value);
}

/**
 * Files already discovered by a prior scan. Lets rediscoverRoutes() pick up
 * only the freshly-added files without double-registering anything that was
 * already loaded.
 */
const _seenFiles = new Set<string>();

/**
 * Last-seen mtime (ms) per route file. A file is (re)imported when it is new
 * OR its mtime has increased since the previous scan — so editing an existing
 * route file hot-reloads its handler instead of serving the stale one. The
 * mtime also drives the import cache-bust query, so unchanged files don't
 * needlessly re-execute.
 */
const _seenMtimes = new Map<string, number>();

/** The last directory passed to discoverRoutes() — used by rediscoverRoutes(). */
let _lastRoutesDir = "";

export async function discoverRoutes(routesDir: string, options: DiscoverOptions = {}): Promise<RouteDefinition[]> {
  _lastRoutesDir = routesDir;
  const definitions: RouteDefinition[] = [];
  const files = walkDir(routesDir);

  let routeFileCount = 0;
  let registeredFromThisScan = 0;

  for (const filePath of files) {
    const ext = extname(filePath);
    if (ext !== ".ts" && ext !== ".js") continue;

    const name = basename(filePath, ext).toLowerCase();
    if (!VALID_METHODS.has(name)) continue;

    routeFileCount++;

    // Skip ONLY if we've already imported this exact file at its current mtime.
    // A new file (not in _seenFiles) or an edited one (mtime increased) falls
    // through and gets re-imported, so a hot-reload picks up the new handler.
    const currentMtime = statSync(filePath).mtimeMs;
    if (_seenFiles.has(filePath) && _seenMtimes.get(filePath) === currentMtime) continue;

    const method = name.toUpperCase();
    const relativePath = relative(routesDir, filePath);
    const pattern = filePathToPattern(relativePath);

    try {
      // Cache-bust for hot-reload, keyed on mtime: identical content reuses the
      // same module URL (no needless re-import), an edit produces a fresh URL.
      // pathToFileURL, not a hand-built file:// string: it percent-encodes #, ? and %, which
      // would otherwise end the path early, and writes a drive letter correctly.
      const moduleUrl = `${pathToFileURL(filePath).href}?t=${currentMtime}`;
      // Routes the file registers on the default router AS IT LOADS
      // (`Router.get()`, `get()`, `Router.group()`) are part of this scan's
      // result, exactly as a decorator in a file Python discovers registers on
      // import and is served. startServer copied the default router before
      // this ran, so without this they landed in a table nobody served from.
      const mark = defaultRouter.registrationMark();
      const mod = await import(moduleUrl);
      const registered = defaultRouter.routesRegisteredSince(mark)
        .map((definition) => ({ ...definition, filePath: definition.filePath ?? filePath }));
      definitions.push(...registered);

      const handler: RouteHandler = mod.default ?? mod.handler;
      if (typeof handler !== "function") {
        registeredFromThisScan += acceptRegistrationsOnly(filePath, relativePath, currentMtime, registered.length);
        continue;
      }

      const meta: RouteMeta | undefined = mod.meta;
      const template: string | undefined = typeof mod.template === "string" ? mod.template : undefined;
      // Flags a route file can export (parity with the imperative modifiers),
      // each honoured only as a real boolean (see boolExport):
      //  - `secure` / `noAuth`: the write-auth opt-out (`.noAuth()` / AutoCrud
      //    `secure: false`). A generated public write file does
      //    `export const secure = false;`; without threading it the router keeps
      //    its secure-by-default write gate and the opt-out is inert.
      //  - `noCsrf`: the CSRF opt-out (`.noCsrf()`) for a server-to-server
      //    webhook. #265: `noAuth` no longer skips CSRF, so a public webhook that
      //    must bypass the form-token check opts out explicitly here.
      const secure = boolExport(mod.secure);
      const noAuth = boolExport(mod.noAuth);
      const noCsrf = boolExport(mod.noCsrf);
      //  - `maxBodySize`: the route's own body cap in bytes (`.maxBodySize(n)`,
      //    ADR-0121). Unlike the flags it is never ignored: a value that is not
      //    a whole number >= 0 throws here, so the file fails to load (a strict
      //    boot stops) instead of the route quietly running under the global cap.
      const maxBodySize = maxBodySizeExport(mod.maxBodySize);
      //  - `accepts`: the route's shape (`.accepts(OrderIn)`, ADR-0124). Like
      //    maxBodySize it is never ignored: anything but a Shape class throws.
      const accepts = acceptsExport(mod.accepts);

      definitions.push({ method, pattern, handler, filePath, meta, template, secure, noAuth, noCsrf, maxBodySize, accepts });
      _seenFiles.add(filePath);
      _seenMtimes.set(filePath, currentMtime);
      registeredFromThisScan++;
    } catch (err) {
      discoveryFailure("route", filePath, err, options.strict === true, relativePath);
    }
  }

  // Zero-routes warning: src/routes/ has method-named files but none of them
  // produced a route this scan. Could mean every file failed to import, or
  // the handler exports are missing — both situations the user wants to know
  // about loudly. Only fires on the first scan when nothing came back.
  if (routeFileCount > 0 && registeredFromThisScan === 0 && _seenFiles.size === 0) {
    console.warn(
      `  Warning: ${routeFileCount} method-named file(s) in ${routesDir} but no routes registered. ` +
      `Each route file must \`export default async function (req, res) { ... }\`.`,
    );
  }

  return definitions;
}

/**
 * A discovered file with no handler export: fine when it registered routes as
 * it loaded (`Router.get()` and friends), which counts it as seen; a warning
 * when it did neither. Returns the routes it contributed.
 */
function acceptRegistrationsOnly(filePath: string, relativePath: string, mtime: number, registered: number): number {
  if (registered === 0) {
    console.warn(`  Warning: ${relativePath} does not export a handler function, skipping`);
    return 0;
  }
  _seenFiles.add(filePath);
  _seenMtimes.set(filePath, mtime);
  return registered;
}

/**
 * Re-run the most recent route scan — called by POST /__dev/api/reload so a
 * newly-added OR edited file in src/routes/ registers without a server restart.
 * A file is re-imported when it's new or its mtime increased; unchanged files
 * are skipped. The router replaces routes by pattern, so a re-imported route
 * overwrites the stale handler. No-op if discoverRoutes() has never been called.
 */
export async function rediscoverRoutes(): Promise<RouteDefinition[]> {
  if (!_lastRoutesDir) return [];
  return discoverRoutes(_lastRoutesDir);
}

/** Test-only: reset the seen-files state so tests can replay the same dir. */
export function _resetRouteDiscovery(): void {
  _seenFiles.clear();
  _seenMtimes.clear();
  _lastRoutesDir = "";
}

/**
 * Write a data/.broken/discover_*.broken marker for a file that failed to load.
 * A diagnostic record only: /health does not read it (ADR-0016), and outside
 * debug the boot pass refuses to start instead (ADR-0112).
 */
function recordBrokenImport(filePath: string, error: Error): void {
  try {
    const brokenDir = join(process.cwd(), "data", ".broken");
    if (!existsSync(brokenDir)) mkdirSync(brokenDir, { recursive: true });
    // `:` too: an absolute Windows path starts with a drive letter, and on NTFS
    // a colon in a file name writes an alternate data stream instead of a file,
    // so no *.broken listing would ever see the marker.
    const slug = filePath.replace(/[/\\:]/g, "_");
    const payload = JSON.stringify({
      type: "auto_discover_failure",
      file: filePath,
      error: `${error.name}: ${error.message}`,
    }, null, 2);
    writeFileSync(join(brokenDir, `discover_${slug}.broken`), payload);
  } catch {
    // .broken write itself failed — the original error is already logged.
  }
}

function filePathToPattern(relativePath: string): string {
  // Remove the filename (get.ts, post.ts, etc.) to get the directory path
  // Normalise backslashes for Windows compatibility
  const parts = relativePath.replace(/\\/g, "/").split("/").slice(0, -1);

  // Convert directory segments to URL pattern
  // File system uses [id] notation, but URL patterns use {id} to match Python
  const urlParts = parts.map((part) => {
    if (part.startsWith("[...") && part.endsWith("]")) {
      // Catch-all: [...slug] -> {...slug}
      const name = part.slice(4, -1);
      return `{...${name}}`;
    }
    if (part.startsWith("[") && part.endsWith("]")) {
      // Dynamic param: [id] -> {id}
      const name = part.slice(1, -1);
      return `{${name}}`;
    }
    return part;
  });

  return "/" + urlParts.join("/");
}

function walkDir(dir: string): string[] {
  const files: string[] = [];

  try {
    const entries = readdirSync(dir);
    for (const entry of entries) {
      const fullPath = join(dir, entry);
      const stat = statSync(fullPath);
      if (stat.isDirectory()) {
        files.push(...walkDir(fullPath));
      } else {
        files.push(fullPath);
      }
    }
  } catch {
    // Directory doesn't exist yet, that's fine
  }

  return files;
}
