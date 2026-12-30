/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

import type { IncomingMessage, IncomingHttpHeaders } from "node:http";
import { closeSync, constants, fstatSync, ftruncateSync, lstatSync, mkdirSync, openSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Tina4Request, UploadedFile } from "./types.js";
import { resolveClientIp, isTrustedProxy } from "./trustedProxy.js";
import { Log } from "./logger.js";

/**
 * Wrap Node's `IncomingHttpHeaders` in a Proxy so mixed-case lookups
 * (`req.headers["Content-Type"]`) work alongside the canonical lowercase
 * form Node already provides. Parity with PY-10-03 (Python ships a
 * `CaseInsensitiveDict` for the same reason).
 *
 * The raw object is returned as-is by `Object.keys` / iteration — only
 * string property reads/`in` checks are normalised.
 */
export function makeCaseInsensitiveHeaders(
  raw: IncomingHttpHeaders,
): IncomingHttpHeaders {
  return new Proxy(raw, {
    get(target, prop, receiver) {
      if (typeof prop === "string") {
        const lower = prop.toLowerCase();
        if (lower in target) return (target as Record<string, unknown>)[lower];
        return Reflect.get(target, prop, receiver);
      }
      return Reflect.get(target, prop, receiver);
    },
    has(target, prop) {
      if (typeof prop === "string") {
        return prop.toLowerCase() in target || Reflect.has(target, prop);
      }
      return Reflect.has(target, prop);
    },
  }) as IncomingHttpHeaders;
}

/** Strips `readonly` so construction code can write once; callers outside
 * this function still see the real (readonly) `Tina4Request` shape
 * (REQ-IMMUTABILITY-DIVERGE, 3.13.99). */
type Writable<T> = { -readonly [K in keyof T]: T[K] };

// How a request path is decoded before it is matched. It lives beside the
// request so `req.path` and the router (which imports it from here) decode
// with ONE function.

/**
 * The two escapes that stay encoded while a path is matched: an encoded "/"
 * must stay inside its segment (`/f/a%2Fb` is ONE segment, so it can never
 * reach `/f/{x}/{y}`), and an encoded "%" must not become the start of a new
 * escape (`%252F` is the text `%2F`, never a slash).
 */
const KEPT_ESCAPES = /(%2[fF]|%25)/;

/** A run of one or more percent-escapes, decoded together as UTF-8. */
const ESCAPE_RUN = /(?:%[0-9A-Fa-f]{2})+/g;

/**
 * Decode every well-formed percent-escape in `text` as UTF-8. Never throws:
 * an invalid UTF-8 sequence becomes U+FFFD and a malformed escape ("%A",
 * "%zz") stays as written. "+" is a literal plus in a path, never a space.
 * Same result as Python's `unquote` / PHP's `rawurldecode`.
 */
export function decodePercent(text: string): string {
  if (!text.includes("%")) return text;
  return text.replace(ESCAPE_RUN, (run) => Buffer.from(run.replace(/%/g, ""), "hex").toString("utf8"));
}

/**
 * The form of a request path that route patterns are matched against.
 *
 * `path` is the path as the URL parser left it, still percent-encoded. Every
 * escape is decoded EXCEPT %2F and %25, so a literal route reads naturally
 * (`/caf%C3%A9` reaches `/café`, `/two%20words` reaches `/two words`) while an
 * encoded slash can never cross a segment boundary. Each captured parameter
 * is then decoded exactly once by {@link decodePercent}. Same rule as
 * tina4-php and tina4-python.
 *
 * `Tina4Request.path` holds this same value (decoded once from the path as
 * sent), so a middleware that decides by path reads exactly the path the
 * router matches. It is never decoded a second time.
 */
export function matchablePath(path: string): string {
  if (!path.includes("%")) return path;
  return path
    .split(KEPT_ESCAPES)
    .map((piece, i) => (i % 2 ? piece : decodePercent(piece)))
    .join("");
}

/** The scheme and authority of an absolute-form request target. */
const ABSOLUTE_FORM_ORIGIN = /^[a-z][a-z0-9+.-]*:\/\/[^/?#]*/i;

/**
 * Split a request target into its path, query and the request's absolute URL.
 *
 * The path is the path AS SENT, like the other three frameworks: it is never
 * given to URL() to parse, because URL() read a leading "//" as the start of a
 * host ("//admin/report" became host "admin", path "/report") and resolved
 * dot segments ("/x/../users" became "/users", and "%2e%2e" counted as ".."),
 * so a request reached a route its path does not name. The host comes from
 * Host (or a trusted proxy); an absolute-form target keeps its own authority.
 * Throws when the host or the authority cannot be read.
 */
function parseRequestTarget(target: string, proto: string, host: string): {
  pathname: string; search: string; searchParams: URLSearchParams; fullUrl: string;
} {
  const origin = target.match(ABSOLUTE_FORM_ORIGIN);
  const base = new URL(origin ? origin[0] : `${proto}://${host}`).origin;
  const rest = origin ? target.slice(origin[0].length) : target;
  const fragmentAt = rest.indexOf("#");
  const withoutFragment = fragmentAt >= 0 ? rest.slice(0, fragmentAt) : rest;
  const queryAt = withoutFragment.indexOf("?");
  const sentPath = queryAt >= 0 ? withoutFragment.slice(0, queryAt) : withoutFragment;
  const pathname = sentPath.startsWith("/") ? sentPath : `/${sentPath}`;
  const search = queryAt >= 0 ? withoutFragment.slice(queryAt) : "";
  return { pathname, search, searchParams: new URLSearchParams(search), fullUrl: `${base}${pathname}${search}` };
}

/** The path, query and absolute URL of a request, read from its head. */
interface RequestTarget {
  /** The path as sent, still percent-encoded, without the query string. */
  path: string;
  queryString: string;
  fullUrl: string;
}

/**
 * Read a request's target from its head: the ONE place the path the router
 * matches on is taken from the request line. createRequest() builds
 * `req.rawPath` from it, and the transport reads it to find the route whose
 * body limit applies before the body arrives (ADR-0121 s3), so the two can
 * never name different routes.
 */
function requestTarget(req: IncomingMessage): RequestTarget {
  // Resolve scheme + host honouring proxy headers — parity with PHP/Python/Ruby.
  const trustedPeer = isTrustedProxy(req.socket?.remoteAddress ?? "");
  const xfProto = trustedPeer ? req.headers["x-forwarded-proto"] : undefined;
  const proto = (Array.isArray(xfProto) ? xfProto[0] : xfProto)
    ?? ((req.socket as { encrypted?: boolean })?.encrypted ? "https" : "http");
  const xfHost = trustedPeer ? req.headers["x-forwarded-host"] : undefined;
  const host = (Array.isArray(xfHost) ? xfHost[0] : xfHost)
    ?? (req.headers.host ?? "localhost");

  // Parse the request-target into path + query. The WHATWG `URL` parser THROWS
  // `ERR_INVALID_URL` on malformed targets like `//`, `///`, and `/\` — and this
  // runs BEFORE the dispatch try/catch, with the uncaughtException net only wired
  // under TINA4_DEBUG, so an unguarded throw crashes the worker in production
  // (unauthenticated remote DoS — scanners send `//` routinely). Guard it: on a
  // parse failure, derive the path/query straight from the raw target so routing
  // proceeds to a normal 404 instead of taking the process down. (#33)
  try {
    const url = parseRequestTarget(req.url ?? "/", proto, host);
    return { path: url.pathname, queryString: url.search.replace(/^\?/, ""), fullUrl: url.fullUrl };
  } catch {
    const rawTarget = req.url ?? "/";
    const questionIdx = rawTarget.indexOf("?");
    return {
      path: questionIdx >= 0 ? rawTarget.slice(0, questionIdx) : rawTarget,
      queryString: questionIdx >= 0 ? rawTarget.slice(questionIdx + 1) : "",
      fullUrl: `${proto}://${host}${rawTarget}`,
    };
  }
}

/**
 * The path a request will be routed on, as sent (still percent-encoded, no
 * query string): the same value createRequest() stores as `req.rawPath`.
 */
export function requestRawPath(req: IncomingMessage): string {
  return requestTarget(req).path;
}

export function createRequest(req: IncomingMessage): Tina4Request {
  const tReq = req as Tina4Request;
  // Construction-only mutable view of the same object — the core wire-derived
  // fields (path/queryString/url/ip/remoteIp/cookies/contentType/query) are
  // `readonly` on Tina4Request itself; this alias is how THIS function is
  // still allowed to set them exactly once, the same way PHP's constructor
  // writes its own `readonly` properties.
  const w = tReq as Writable<Tina4Request>;
  // Wrap `req.headers` so mixed-case lookups work — Node's underlying object
  // is already lower-cased, this just lets readers use any casing they like.
  (tReq as unknown as { headers: IncomingHttpHeaders }).headers =
    makeCaseInsensitiveHeaders(req.headers);

  const { path, queryString, fullUrl } = requestTarget(req);
  const query: Record<string, string> = {};
  try {
    for (const [key, value] of new URLSearchParams(queryString)) {
      if (isUnsafeFieldName(key)) continue;
      // Reflect.set, not query[key]=value: the key is already filtered
      // (isUnsafeFieldName drops __proto__/constructor/prototype), and the
      // reflective write keeps that guarantee legible to static analysis
      // (js/remote-property-injection).
      Reflect.set(query, key, value);
    }
  } catch { /* unparseable query — leave query empty, still route the path */ }

  tReq.params = {};
  w.query = query;
  // Path, query string, and full URL — same shape across all four frameworks.
  // `path` is the URL path only; `queryString` is the raw query without "?".
  // `url` is overridden from Node's IncomingMessage.url (path+query) to the
  // full absolute URL — parity with PHP/Python/Ruby.
  // `path` is decoded once, from the path as sent, by the same function the
  // router matches with; `rawPath` keeps the path as sent.
  w.rawPath = path;
  w.path = matchablePath(path);
  w.queryString = queryString;
  w.url = fullUrl;
  tReq.body = undefined;
  // Set by the route's shape, if it has one (ADR-0124).
  tReq.data = null;
  tReq.files = {};
  w.contentType = (req.headers["content-type"] ?? "") as string;

  // Parse cookies from Cookie header
  const cookieHeader = (req.headers.cookie ?? "") as string;
  const cookies: Record<string, string> = {};
  if (cookieHeader) {
    for (const pair of cookieHeader.split(";")) {
      const [k, ...v] = pair.trim().split("=");
      const name = k ? k.trim() : "";
      // Reflective write of an already-filtered cookie name (js/remote-property-injection).
      if (name && !isUnsafeFieldName(name)) Reflect.set(cookies, name, v.join("=").trim());
    }
  }
  w.cookies = cookies;

  // Raw socket peer — NEVER honours a forwarding header, so it can be trusted
  // for security decisions. Resolved BEFORE .ip: the peer decides whether the
  // forwarding headers may be believed at all (TINA4_TRUSTED_PROXIES, ADR-0019).
  w.remoteIp = req.socket?.remoteAddress ?? "";
  w.ip = resolveClientIp(req.headers, tReq.remoteIp) || "127.0.0.1";

  // Add convenience methods
  tReq.header = function (name: string): string | undefined {
    const val = req.headers[name.toLowerCase()];
    if (Array.isArray(val)) return val[0];
    return val;
  };

  tReq.bearerToken = function (): string | null {
    const auth = tReq.header("authorization") ?? "";
    if (auth.toLowerCase().startsWith("bearer ")) {
      return auth.slice(7);
    }
    return null;
  };

  tReq.param = function (key: string, defaultValue?: string | number): string | number | undefined {
    return tReq.params[key] ?? tReq.query[key] ?? defaultValue;
  };

  tReq.parseBody = function (routeLimit?: number): Promise<void> {
    return parseBody(tReq, routeLimit);
  };

  return tReq;
}


// ── Request limits (ADR-0068) ────────────────────────────────────────────────
// Here rather than in a module of their own: request.ts sits below the server
// and transport.ts, so both can read them without an import cycle, and the
// core barrel's eager module graph stays one module smaller.

export const DEFAULT_MAX_UPLOAD_SIZE = 10_485_760;

const warnedLimits = new Set<string>();

/**
 * Read a numeric limit from the environment. A value that is not a usable
 * number falls back to the default with a warning naming the variable (the
 * same rule as PHP's Server::resolveLimit) - a typo must never be what
 * disables a DoS guard.
 */
export function resolveLimit(name: string, fallback: number, zeroAllowed = false): number {
  const raw = (process.env[name] ?? "").trim();
  if (raw === "") return fallback;
  const value = /^[0-9]+$/.test(raw) ? Number(raw) : NaN;
  if (Number.isSafeInteger(value) && (value > 0 || (value === 0 && zeroAllowed))) return value;
  if (!warnedLimits.has(`${name}=${raw}`)) {
    warnedLimits.add(`${name}=${raw}`);
    Log.warning(`${name}=${raw} is not a usable limit - using ${fallback}`);
  }
  return fallback;
}

/** TINA4_MAX_UPLOAD_SIZE, read when it is needed so a value from .env counts. */
export function maxUploadSize(): number {
  return resolveLimit("TINA4_MAX_UPLOAD_SIZE", DEFAULT_MAX_UPLOAD_SIZE);
}

/** What a 413 names when the global cap refused the body. */
export const GLOBAL_BODY_LIMIT = "TINA4_MAX_UPLOAD_SIZE";
/** What a 413 names when the matched route's own cap refused it (ADR-0121 s5). */
export const ROUTE_BODY_LIMIT = "the route's max_body_size";

/** The cap a request body is held to, and the name its 413 gives it. */
export interface BodyCap {
  limit: number;
  source: string;
}

/**
 * The body cap for a request: the matched route's own `maxBodySize` when it
 * sets one (ADR-0121), else TINA4_MAX_UPLOAD_SIZE (also for a path that
 * matches no route).
 */
export function bodyCap(routeLimit: number | undefined): BodyCap {
  return routeLimit === undefined
    ? { limit: maxUploadSize(), source: GLOBAL_BODY_LIMIT }
    : { limit: routeLimit, source: ROUTE_BODY_LIMIT };
}

/**
 * The 413 wording (ADR-0068 section 4, ADR-0121 s5). It names the cap that
 * refused the body: TINA4_MAX_UPLOAD_SIZE, or "the route's max_body_size" -
 * written so in all four frameworks, as the contract's name for the setting.
 */
export function bodyTooLargeMessage(bytes: number | bigint | string, limit: number, source: string = GLOBAL_BODY_LIMIT): string {
  return `Request body (${bytes} bytes) exceeds ${source} (${limit} bytes)`;
}

export class PayloadTooLargeError extends Error {
  public statusCode = 413;
  constructor(actual: number, limit: number, source: string = GLOBAL_BODY_LIMIT) {
    super(bodyTooLargeMessage(actual, limit, source));
    this.name = "PayloadTooLargeError";
  }
}

/**
 * The text of a JSON request body, as received, kept on the request under this
 * internal key. JSON.parse rounds an integer past 2^53; a protocol that must
 * echo a value back exactly (the JSON-RPC id the MCP routes answer with) reads
 * it from here. Not part of the public request surface.
 */
export const RAW_JSON_BODY = Symbol.for("tina4.request.rawJsonBody");

/** The JSON body text a request arrived with, or undefined when it was not JSON. */
export function rawJsonBody(req: unknown): string | undefined {
  const text = (req as Record<symbol, unknown> | null | undefined)?.[RAW_JSON_BODY];
  return typeof text === "string" ? text : undefined;
}

async function parseBody(req: Tina4Request, routeLimit?: number): Promise<void> {
  const method = req.method?.toUpperCase();
  if (method === "GET" || method === "HEAD" || method === "OPTIONS") return;

  // Check content-length header against the cap before reading the body: the
  // route's own maxBodySize when it has one, else TINA4_MAX_UPLOAD_SIZE.
  const { limit: uploadLimit, source } = bodyCap(routeLimit);

  const declaredLength = parseInt(req.headers["content-length"] ?? "0", 10);
  if (declaredLength > uploadLimit) {
    throw new PayloadTooLargeError(declaredLength, uploadLimit, source);
  }

  const contentType = req.headers["content-type"] ?? "";
  const chunks: Buffer[] = [];

  await new Promise<void>((resolve, reject) => {
    // A RUNNING cap, checked per chunk.
    //
    // The content-length check above only sees what the client DECLARES. A
    // chunked request declares nothing, so declaredLength is 0 and it sails
    // through. Without this counter the body is buffered in full and only
    // then measured, which means the limit cannot prevent the thing it exists
    // to prevent. Measured against a 1MB limit: a 40MB chunked POST with no
    // content-length was accepted whole and grew the server's RSS by exactly
    // 40.0MB before it was refused.
    //
    // Same defect as PHP's unbounded read buffer, and the same fix: stop at
    // the limit instead of measuring the damage afterwards.
    let received = 0;
    let refused = false;
    req.on("data", (chunk: Buffer) => {
      if (refused) return;
      received += chunk.length;
      if (received > uploadLimit) {
        refused = true;
        chunks.length = 0; // drop what we have; the request is dead
        reject(new PayloadTooLargeError(received, uploadLimit, source));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (!refused) resolve();
    });
    req.on("error", reject);
  });

  const raw = Buffer.concat(chunks);
  if (raw.length === 0) return;

  if (contentType.includes("multipart/form-data")) {
    const boundary = extractBoundary(contentType);
    if (boundary) {
      const { fields, files } = parseMultipart(raw, boundary);
      req.body = fields;
      req.files = files;
    } else {
      req.body = raw.toString("utf-8");
    }
  } else if (contentType.includes("application/json")) {
    const str = raw.toString("utf-8");
    (req as unknown as Record<symbol, string>)[RAW_JSON_BODY] = str;
    try {
      const parsed = JSON.parse(str);
      // An escaped half of a surrogate pair (a high one with no low one after
      // it, or a low one alone) holds no valid text, so the body is read as
      // malformed JSON - the raw string - as in the other three frameworks,
      // instead of a value that becomes U+FFFD wherever it is encoded. Only an
      // escape can produce one, hence the cheap check first.
      req.body = str.includes("\\u") && hasUnpairedSurrogate(parsed) ? str : parsed;
    } catch {
      req.body = str;
    }
  } else if (contentType.includes("application/x-www-form-urlencoded")) {
    req.body = nestFormFields([...new URLSearchParams(raw.toString("utf-8"))]);
  } else {
    req.body = raw.toString("utf-8");
  }
}

const UNPAIRED_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

/**
 * True when a string (or object key) in a parsed JSON value holds an unpaired
 * surrogate. Iterative, so a deeply nested body cannot exhaust the stack.
 */
function hasUnpairedSurrogate(value: unknown): boolean {
  const stack: unknown[] = [value];
  while (stack.length) {
    const item = stack.pop();
    if (typeof item === "string") {
      if (UNPAIRED_SURROGATE.test(item)) return true;
    } else if (Array.isArray(item)) {
      for (const entry of item) stack.push(entry);
    } else if (item && typeof item === "object") {
      for (const [key, entry] of Object.entries(item)) {
        if (UNPAIRED_SURROGATE.test(key)) return true;
        stack.push(entry);
      }
    }
  }
  return false;
}

/**
 * Extract the boundary string from a multipart content-type header.
 */
function extractBoundary(contentType: string): string | null {
  const match = contentType.match(/boundary=(?:"([^"]+)"|([^\s;]+))/);
  return match ? (match[1] ?? match[2]) : null;
}

/**
 * Parse multipart/form-data body into fields and files.
 * Zero-dependency implementation.
 */
export function parseMultipart(
  body: Buffer,
  boundary: string,
): { fields: Record<string, FormValue>; files: Record<string, UploadedFile | UploadedFile[]> } {
  const pairs: Array<[string, string]> = [];
  const files: Record<string, UploadedFile | UploadedFile[]> = {};

  const delimiter = Buffer.from(`--${boundary}`);
  const closeDelimiter = Buffer.from(`--${boundary}--`);
  const crlf = Buffer.from("\r\n");
  const doubleCrlf = Buffer.from("\r\n\r\n");

  let offset = 0;

  // Find first delimiter
  const firstIdx = bufferIndexOf(body, delimiter, offset);
  if (firstIdx === -1) return { fields: {}, files };
  offset = firstIdx + delimiter.length;

  // Skip CRLF after delimiter
  if (body[offset] === 0x0d && body[offset + 1] === 0x0a) {
    offset += 2;
  }

  while (offset < body.length) {
    // Find the end of headers (double CRLF)
    const headersEnd = bufferIndexOf(body, doubleCrlf, offset);
    if (headersEnd === -1) break;

    const headersStr = body.subarray(offset, headersEnd).toString("utf-8");
    offset = headersEnd + doubleCrlf.length;

    // Find next delimiter
    const nextDelimIdx = bufferIndexOf(body, delimiter, offset);
    if (nextDelimIdx === -1) break;

    // Content data is between current offset and nextDelimIdx - CRLF
    const contentEnd = nextDelimIdx - crlf.length;
    const content = body.subarray(offset, contentEnd);

    // Parse headers
    const disposition = parseDisposition(headersStr);
    const partContentType = parsePartContentType(headersStr);

    if (disposition.filename) {
      // File upload — standardised format: filename, type, content (raw bytes), size
      const file: UploadedFile = {
        fieldName: disposition.name,
        filename: disposition.filename,
        type: partContentType ?? "application/octet-stream",
        content: Buffer.from(content),
        size: content.length,
      };
      // Dict keyed by field name — multiple files under same name become array.
      // A file field named __proto__/constructor/prototype is never legitimate
      // and is dropped (js/remote-property-injection).
      if (isUnsafeFieldName(disposition.name)) {
        // skip
      } else if (files[disposition.name]) {
        const existing = files[disposition.name];
        // Reflective write of an already-filtered file-field name (js/remote-property-injection).
        Reflect.set(files, disposition.name, Array.isArray(existing) ? [...existing, file] : [existing, file]);
      } else {
        Reflect.set(files, disposition.name, file);
      }
    } else if (disposition.name) {
      // Regular field, nested once every part is read
      pairs.push([disposition.name, content.toString("utf-8")]);
    }

    // Move past the delimiter
    offset = nextDelimIdx + delimiter.length;

    // Check for close delimiter
    if (body[offset] === 0x2d && body[offset + 1] === 0x2d) {
      // "--" means end of multipart
      break;
    }

    // Skip CRLF after delimiter
    if (body[offset] === 0x0d && body[offset + 1] === 0x0a) {
      offset += 2;
    }
  }

  return { fields: nestFormFields(pairs), files };
}

/**
 * Persist an uploaded file's content inside `targetDir` under a SAFE name.
 *
 * The client-supplied filename is untrusted. Directory components are stripped
 * (so `../../evil` or `/etc/passwd` becomes `evil` / `passwd`), a NUL byte or an
 * unusable name (`''`/`.`/`..`) is refused, and the resolved path is confined to
 * `targetDir` (realpath containment) so an upload can never write outside it.
 *
 * @param file an uploaded-file descriptor (`req.files[name]`) carrying `content`.
 * @param targetDir the directory to write into (created if missing).
 * @param filename an explicit name to use instead of the client filename.
 * @returns the absolute path written.
 * @throws when the derived name is unsafe or would escape `targetDir`.
 */
export function saveUpload(file: UploadedFile, targetDir: string, filename?: string): string {
  const raw = String(filename ?? file.filename ?? "");
  if (raw.includes("\0")) throw new Error("upload filename contains a null byte");
  // Reduce to a single path segment, handling BOTH separators so a Windows
  // "..\\..\\evil" cannot smuggle a directory part past a POSIX basename.
  const base = raw.replace(/\\/g, "/").split("/").pop() ?? "";
  if (base === "" || base === "." || base === "..") {
    throw new Error(`upload filename is not a usable name: ${JSON.stringify(raw)}`);
  }
  mkdirSync(targetDir, { recursive: true });
  const dest = join(targetDir, base);
  // Defence in depth: the resolved parent of the destination must be exactly
  // the resolved target dir.
  const realDir = realpathSync(targetDir);
  const realParent = realpathSync(dirname(dest));
  if (realParent !== realDir) {
    throw new Error(`refusing to write outside ${targetDir}: ${JSON.stringify(raw)}`);
  }
  // Never write THROUGH a link already at target/base: a symlink (even a
  // dangling one) leads out of targetDir, and a hard link shares its bytes
  // with a file elsewhere. Such an entry is removed so the upload gets a file
  // of its own; a plain file is rewritten in place and keeps its mode.
  if (lstatSync(dest, { throwIfNoEntry: false })?.isSymbolicLink()) unlinkSync(dest);
  const flags = constants.O_WRONLY | constants.O_CREAT | (constants.O_NOFOLLOW ?? 0);
  // 0o600: a newly created upload is owner-only, never group/other readable or
  // writable (CWE-732). The mode applies only when O_CREAT makes the file; a
  // plain file rewritten in place keeps its own mode, per the note above.
  let fd = openSync(dest, flags, 0o600);
  try {
    if (fstatSync(fd).nlink > 1) {
      closeSync(fd);
      fd = -1;
      unlinkSync(dest);
      fd = openSync(dest, flags | constants.O_EXCL, 0o600);
    }
    ftruncateSync(fd, 0);
    writeFileSync(fd, file.content);
  } finally {
    if (fd >= 0) closeSync(fd);
  }
  return dest;
}

function bufferIndexOf(haystack: Buffer, needle: Buffer, offset: number): number {
  for (let i = offset; i <= haystack.length - needle.length; i++) {
    let found = true;
    for (let j = 0; j < needle.length; j++) {
      if (haystack[i + j] !== needle[j]) {
        found = false;
        break;
      }
    }
    if (found) return i;
  }
  return -1;
}

function parseDisposition(headers: string): { name: string; filename?: string } {
  const nameMatch = headers.match(/name="([^"]+)"/);
  const filenameMatch = headers.match(/filename="([^"]+)"/);
  return {
    name: nameMatch?.[1] ?? "",
    filename: filenameMatch?.[1],
  };
}

function parsePartContentType(headers: string): string | null {
  // ReDoS-safe: a single negated class captures the rest of the line (it stops
  // at CR/LF on its own, so no terminator alternation and no leading [ \t]* to
  // overlap). Trim the surrounding whitespace in code.
  const match = headers.match(/Content-Type:([^\r\n]*)/i);
  const value = match?.[1]?.trim();
  return value ? value : null;
}

/** A form field's value once its name is nested: `tags[]` a list, `user[name]` an object. */
export type FormValue = string | FormValue[] | { [key: string]: FormValue };

/** A field name nested this deep or deeper keeps its flat key. Rack's param_depth_limit. */
const FORM_DEPTH_LIMIT = 32;

/** A form with more fields than this is not nested at all. Rack's params_limit. */
const FORM_FIELD_LIMIT = 4096;

/** A field name longer than this keeps its flat key. */
const FORM_NAME_LIMIT = 1024;

/**
 * The three keys that reach the prototype chain. A query param, cookie or file
 * field literally named one of these is never legitimate, so the flat maps
 * (query / cookies / files) drop it. The nested body builder does NOT drop
 * `constructor`/`prototype` - a form MAY carry `user[constructor][name]` as
 * data - and stays safe a different way: its containers are prototype-less
 * (`Object.create(null)` in node() below), so assigning any of these as an own
 * key cannot pollute a prototype. `__proto__` segments are dropped outright
 * (the kept filter). Together these make prototype pollution structurally
 * impossible, not merely filtered (js/prototype-polluting-assignment,
 * js/remote-property-injection).
 */
const isUnsafeFieldName = (key: string): boolean =>
  key === "__proto__" || key === "constructor" || key === "prototype";

/**
 * Nest form fields the way PHP and Rack (tina4-ruby) nest a form: `tags[]`
 * collects an array, `user[name]` builds an object, `a[][x]` an array of
 * objects, and a repeated plain name keeps its last value. Used for urlencoded
 * and multipart bodies alike, so a form arrives in one shape however it was
 * encoded. A field that cannot nest - its name conflicts with an earlier one
 * (`a=1` then `a[b]=2`), nests too deep or is longer than FORM_NAME_LIMIT -
 * keeps its flat key; the rest still nest. A later plain name replaces an
 * earlier nested value of that name, as Rack and parse_str do. A field with a `__proto__` segment anywhere in its name is dropped.
 */
function nestFormFields(pairs: Array<[string, string]>): Record<string, FormValue> {
  const kept = pairs.filter(([name]) => !/(^|[[\]])__proto__([[\]]|$)/.test(name));
  if (kept.length > FORM_FIELD_LIMIT) return Object.fromEntries(kept);
  const nested = new WeakSet<object>();
  // Prototype-less: assigning any user key (including `constructor`/`prototype`)
  // as an own property on these containers cannot reach or mutate a prototype,
  // so the nested body is safe by construction (js/prototype-polluting-assignment).
  const node = (): Record<string, FormValue> => {
    const created: Record<string, FormValue> = Object.create(null);
    nested.add(created);
    return created;
  };
  const isNode = (value: unknown): value is Record<string, FormValue> =>
    typeof value === "object" && value !== null && nested.has(value);
  const own = (params: Record<string, FormValue>, key: string): FormValue | undefined =>
    Object.prototype.hasOwnProperty.call(params, key) ? params[key] : undefined;
  const list = (params: Record<string, FormValue>, key: string): FormValue[] => {
    let current = own(params, key);
    if (current === undefined) { current = []; Reflect.set(params, key, current); }
    if (!Array.isArray(current)) throw new RangeError(`expected an array for '${key}'`);
    return current;
  };
  const object = (params: Record<string, FormValue>, key: string): Record<string, FormValue> => {
    let current = own(params, key);
    if (current === undefined) { current = node(); Reflect.set(params, key, current); }
    if (!isNode(current)) throw new RangeError(`expected an object for '${key}'`);
    return current;
  };
  const hasKey = (params: Record<string, FormValue>, key: string): boolean => {
    if (key.includes("[]")) return false;
    let level: FormValue | undefined = params;
    for (const part of key.split(/[[\]]+/).filter(Boolean)) {
      if (!isNode(level) || own(level, part) === undefined) return false;
      level = level[part];
    }
    return true;
  };
  const splitName = (name: string, depth: number): [string, string] => {
    if (depth === 0) {
      const start = name.indexOf("[", 1);
      return start === -1 ? [name, ""] : [name.slice(0, start), name.slice(start)];
    }
    if (name.startsWith("[]")) return ["[]", name.slice(2)];
    const close = name.indexOf("]", 1);
    return name.startsWith("[") && close !== -1 ? [name.slice(1, close), name.slice(close + 1)] : [name, ""];
  };
  // `a[][x]`: fill the last record unless it already has `x`, else start one.
  const putListItem = (items: FormValue[], after: string, value: string, depth: number): void => {
    let childKey = after[2] === "[" && after.endsWith("]") ? after.slice(3, -1) : "";
    if (childKey === "" || childKey.includes("[") || childKey.includes("]")) childKey = after.slice(2);
    const last = items[items.length - 1];
    if (isNode(last) && !hasKey(last, childKey)) put(last, childKey, value, depth + 1);
    else items.push(put(node(), childKey, value, depth + 1) as FormValue);
  };
  // Rack::QueryParser#normalize_params, ported from tina4-ruby's form parser.
  const put = (params: Record<string, FormValue>, name: string, value: string, depth: number): FormValue | undefined => {
    const [key, after] = splitName(name, depth);
    if (key === "") return undefined;
    if (after === "" && key === "[]" && depth !== 0) return [value];
    // Reflective writes into prototype-less `node()` containers (js/remote-property-injection).
    if (after === "") Reflect.set(params, key, value);
    else if (after === "[") Reflect.set(params, name, value);
    else if (after === "[]") list(params, key).push(value);
    else if (after.startsWith("[]")) putListItem(list(params, key), after, value, depth);
    else put(object(params, key), after, value, depth + 1);
    return params;
  };
  // Counts brackets only up to the limit, so a name of millions of them costs nothing.
  const tooDeep = (name: string): boolean => {
    let count = 0;
    for (let at = name.indexOf("["); at !== -1; at = name.indexOf("[", at + 1)) {
      if (++count >= FORM_DEPTH_LIMIT) return true;
    }
    return false;
  };
  const fields = node();
  for (const [name, value] of kept) {
    if (name.length > FORM_NAME_LIMIT || tooDeep(name)) {
      Reflect.set(fields, name, value);  // prototype-less container (js/remote-property-injection)
      continue;
    }
    try {
      put(fields, name, value, 0);
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
      Reflect.set(fields, name, value);  // prototype-less container (js/remote-property-injection)
    }
  }
  return fields;
}
