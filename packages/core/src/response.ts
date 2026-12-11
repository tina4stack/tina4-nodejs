/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

import type { ServerResponse } from "node:http";
import fs from "node:fs";
import nodePath from "node:path";
import { fileURLToPath } from "node:url";
import { once } from "node:events";
import type { Tina4Response, CookieOptions } from "./types.js";
import { currentCspNonce } from "./csp.js";
import { toResponseJson } from "./responseJson.js";
import { assertFilename, attachmentDisposition, fileContentType, openFileBody, pumpStream } from "./responseStreaming.js";
import { UNBUFFERED_BODY, bindState, closeFile, dropRepresentation, newBuilderState } from "./responseState.js";

export { MIME_TABLE } from "./responseStreaming.js";
export {
  UNBUFFERED_BODY, commitResponse, dropRepresentation, isAnswered, markHandlerStart, resetResponse, responseTouches, selectNoContent,
} from "./responseState.js";

export { ResponseSerializationError, toResponseData, toResponseJson, isoInstant } from "./responseJson.js";

/** RFC 9110 `token`: one or more `tchar`. */
const HEADER_TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

/**
 * The caller's name as a JSON string literal with non-ASCII escaped, byte-
 * identical to Python's json.dumps (ADR-0068), so a name that is itself broken
 * cannot break the error message or the log line carrying it.
 */
export function quoteHeaderName(name: string): string {
  return JSON.stringify(name).replace(/[\u007f-\uffff]/g, (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));
}

/** A TypeError carrying node:http's own error code, as setHeader() throws natively. */
function headerRefusal(message: string, code: string): TypeError {
  return Object.assign(new TypeError(message), { code });
}

/**
 * Refuse a response header whose name is not an HTTP token or whose value
 * carries CR, LF or NUL, with the exact ADR-0068 wording. node:http refuses
 * these too, but names a broken header raw (a CR/LF in the name reaches the
 * log line) - this is the ADR's form, checked first.
 */
export function assertSafeHeader(name: string, value: unknown): void {
  if (!HEADER_TOKEN.test(name)) {
    throw headerRefusal(`Header name must be a valid HTTP token [${quoteHeaderName(name)}]`, "ERR_INVALID_HTTP_TOKEN");
  }
  const values = Array.isArray(value) ? value : [value];
  if (values.some((item) => /[\r\n\0]/.test(String(item)))) {
    throw headerRefusal(`Invalid character in header content [${quoteHeaderName(name)}]`, "ERR_INVALID_CHAR");
  }
}

/** Cache Frond instances by template directory to avoid repeated instantiation. */
const _frondCache = new Map<string, InstanceType<any>>();

/** Default templates directory — set via setDefaultTemplatesDir(). */
let _defaultTemplatesDir: string | null = null;

/** Global user Frond engine — set via setFrond(). */
let _globalFrond: InstanceType<any> | null = null;

/** Singleton framework Frond engine for built-in templates. */
let _frameworkFrond: InstanceType<any> | null = null;

/**
 * Set the default templates directory for render().
 * Called by server.ts during startup.
 */
export function setDefaultTemplatesDir(dir: string): void {
  _defaultTemplatesDir = dir;
}

/**
 * Return the global Frond engine, creating a default if needed.
 */
export async function getFrond(): Promise<InstanceType<any>> {
  if (_globalFrond) return _globalFrond;
  const dir = _defaultTemplatesDir ?? nodePath.resolve(process.cwd(), "src/templates");
  let engine = _frondCache.get(dir);
  if (!engine) {
    const { Frond, setCspNonceProvider } = await import("../../frond/src/engine.js");
    setCspNonceProvider(currentCspNonce);
    engine = new Frond(dir);
    _frondCache.set(dir, engine);
  }
  _globalFrond = engine;
  return engine;
}

/**
 * Return the singleton Frond engine for built-in framework templates.
 * Syncs custom filters/globals from the user engine.
 */
export async function getFrameworkFrond(): Promise<InstanceType<any> | null> {
  // fileURLToPath, not a string replace of "file://": the URL of a module under
  // C:\ is file:///C:/..., and any path with a space or # is percent-encoded.
  const frameworkDir = nodePath.resolve(nodePath.dirname(fileURLToPath(import.meta.url)), "..", "templates");
  if (!_frameworkFrond && fs.existsSync(frameworkDir)) {
    try {
      const { Frond, setCspNonceProvider } = await import("../../frond/src/engine.js");
      setCspNonceProvider(currentCspNonce);
      _frameworkFrond = new Frond(frameworkDir);
    } catch { return null; }
  }
  // Sync custom filters/globals from the user engine
  if (_frameworkFrond && _globalFrond) {
    if (typeof _globalFrond._filters === "object") {
      Object.assign(_frameworkFrond._filters ??= {}, _globalFrond._filters);
    }
    if (typeof _globalFrond._globals === "object") {
      Object.assign(_frameworkFrond._globals ??= {}, _globalFrond._globals);
    }
  }
  return _frameworkFrond;
}

/**
 * Register a pre-configured Frond engine for response.render().
 */
export function setFrond(engine: InstanceType<any>): void {
  _globalFrond = engine;
}

/** A representation helper was called after the response committed (ADR-0050). */
export class ResponseAlreadyCommitted extends Error {
  constructor(helper: string) {
    super(`${helper}() cannot change a response that has already been committed`);
    this.name = "ResponseAlreadyCommitted";
  }
}

/** RFC 9110 media type: type "/" subtype, optional parameters. */
const MEDIA_TYPE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+\/[!#$%&'*+\-.^_`|~0-9A-Za-z]+(\s*;.*)?$/;

/** A JSON media type: application/json or any +json suffix. */
function isJsonMediaType(contentType: string): boolean {
  const base = contentType.split(";")[0].trim().toLowerCase();
  return base === "application/json" || base.endsWith("+json");
}

function describe(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "an array";
  if (value instanceof Uint8Array) return "bytes";
  if (typeof value === "object") {
    const name = (value as { constructor?: { name?: string } }).constructor?.name;
    return name && name !== "Object" ? `a ${name}` : "an object";
  }
  return `a ${typeof value}`;
}

/** A status a helper may select: an integer 200 through 599 (ADR-0050). */
function assertStatus(code: unknown, helper: string): number {
  if (typeof code !== "number" || !Number.isInteger(code)) {
    throw new TypeError(`${helper}() status must be an integer, not ${describe(code)}`);
  }
  if (code < 200 || code > 599) {
    throw new RangeError(`${helper}() status must be 200 through 599, not ${code}`);
  }
  return code;
}

function assertMediaType(contentType: unknown, helper: string): string {
  // The ADR-0068 header-injection refusal comes first and keeps its own error
  // (ERR_INVALID_CHAR), whatever helper the value arrived through.
  if (typeof contentType === "string") assertSafeHeader("Content-Type", contentType);
  if (typeof contentType !== "string" || !MEDIA_TYPE.test(contentType)) {
    throw new TypeError(`${helper}() content type must be a media type such as "image/png"`);
  }
  return contentType;
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/**
 * A redirect target as one ASCII Location value (ADR-0050): non-empty, no
 * surrounding whitespace, no control character, a parseable URI reference;
 * non-ASCII is percent-encoded as UTF-8. CR/LF/NUL keep the ADR-0068 refusal.
 */
function redirectLocation(location: unknown): string {
  if (typeof location !== "string") throw new TypeError(`redirect() location must be a string, not ${describe(location)}`);
  assertSafeHeader("Location", location);
  if (location === "") throw new RangeError("redirect() location must not be empty");
  if (location.trim() !== location) throw new RangeError("redirect() location must not start or end with whitespace");
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f\s]/.test(location)) {
    throw new RangeError("redirect() location must not contain a control character or whitespace");
  }
  let encoded: string;
  try {
    encoded = location.replace(/[^\u0000-\u007f]+/g, (run) => encodeURIComponent(run));
    new URL(encoded, "http://localhost/");
  } catch {
    throw new RangeError("redirect() location is not a valid URI reference");
  }
  return encoded;
}

/** The six canonical file() arguments (ADR-0050), from the positional or the options form. */
interface FileArgs {
  status?: number;
  contentType?: string | null;
  download?: boolean;
  filename?: string | null;
  root?: string | null;
}

/** file()'s arguments in one shape, validated before anything changes. */
interface FileRequest {
  status?: number;
  type: string | null;
  name: string | null;
  download: boolean;
  root?: string | null;
}

function fileRequest(
  status: number | FileArgs | undefined,
  contentType: string | null | undefined,
  download: boolean | undefined,
  filename: string | null | undefined,
  root: string | null | undefined,
): FileRequest {
  const args: FileArgs = typeof status === "object" && status !== null ? status : { status, contentType, download, filename, root };
  if (args.status !== undefined) assertStatus(args.status, "file");
  return {
    status: args.status,
    type: args.contentType === undefined || args.contentType === null ? null : assertMediaType(args.contentType, "file"),
    name: args.filename === undefined || args.filename === null ? null : assertFilename(args.filename),
    download: args.download === true,
    root: args.root,
  };
}

/**
 * Creates the request's response builder: callable for automatic selection,
 * with explicit helpers. Nothing here writes to the socket; every helper sets
 * state and returns the builder, and the dispatcher commits once.
 *
 *   return { users: [] };                              // JSON (any map, list, model, result)
 *   return "plain words";                              // text/plain - never sniffed as HTML
 *   return res.html("<h1>Hi</h1>");                    // HTML is always explicit
 *   return res.json(data, HTTP_CREATED);               // a status given to a helper wins
 *   return res.status(404).json({ error: "missing" }); // a status set before a helper is kept
 *   return res.redirect("/login");                     // 302, no body, no Content-Type
 *   return res.file("report.pdf", { download: true }); // streamed, never loaded
 */
export function createResponse(res: ServerResponse): Tina4Response {
  const state = newBuilderState(res);

  const touch = (): void => { state.touches++; };
  const assertOpen = (helper: string): void => {
    if (state.committed || res.headersSent || res.writableEnded) throw new ResponseAlreadyCommitted(helper);
  };

  // Every header this Response sets goes through here, so every one is
  // checked (ADR-0068). After commit a field change is ignored: a stream or a
  // raw write already sent the head, and an after-hook may still try.
  const safeSetHeader = (name: string, value: string | number | readonly string[]) => {
    assertSafeHeader(name, value);
    touch();
    if (!res.headersSent) res.setHeader(name, value);
  };

  // True once the route set Content-Type with header(); automatic selection
  // then keeps it instead of choosing one (ADR-0072, #144). Explicit helpers
  // always set exactly their own media type.
  let contentTypeFromHeader = false;
  const noteContentTypeHeader = (name: string) => {
    if (name.toLowerCase() === "content-type") contentTypeFromHeader = true;
  };

  /**
   * Select a buffered representation. Callers validate and serialise FIRST, so
   * a refused value leaves the builder exactly as it was.
   */
  const select = (bytes: Buffer, contentType: string | null, status: number | undefined): void => {
    if (state.file !== null) {
      closeFile(state);
      res.removeHeader("Content-Length");
      res.removeHeader("Content-Disposition");
    }
    if (status !== undefined) {
      res.statusCode = status;
      state.statusChosen = true;
    }
    if (contentType === null) res.removeHeader("Content-Type");
    else res.setHeader("Content-Type", contentType);
    state.body = bytes;
    state.selected = true;
    touch();
  };

  const asBytes = (value: Uint8Array): Buffer =>
    Buffer.isBuffer(value) ? value : Buffer.from(value.buffer, value.byteOffset, value.byteLength);

  const textHelper = (helper: string, contentType: string) =>
    function (content: string, status?: number): Tina4Response {
      if (typeof content !== "string") {
        throw new TypeError(`${helper}() takes a string, not ${describe(content)}; its string form is never used`);
      }
      if (status !== undefined) assertStatus(status, helper);
      assertOpen(helper);
      select(Buffer.from(content, "utf8"), contentType, status);
      return response;
    };

  // ── The callable: automatic selection, response(data, status, contentType) ──
  const response = function (data?: unknown, statusCode?: number, contentType?: string): Tina4Response {
    if (data === response) return response;
    if (statusCode !== undefined) assertStatus(statusCode, "response");

    if (contentType !== undefined && contentType !== null && contentType !== "") {
      assertMediaType(contentType, "response");
      let bytes: Buffer;
      if (typeof data === "string") bytes = Buffer.from(data, "utf8");
      else if (data instanceof Uint8Array) bytes = asBytes(data);
      else if (data === null || data === undefined) bytes = Buffer.alloc(0);
      else if (isJsonMediaType(contentType)) bytes = Buffer.from(toResponseJson(data), "utf8");
      else throw new TypeError(`response() cannot send ${describe(data)} as ${contentType}; use json() or pass a string or bytes`);
      assertOpen("response");
      select(bytes, contentType, statusCode);
      return response;
    }

    const keep = (detected: string): string =>
      contentTypeFromHeader && res.hasHeader("Content-Type") ? String(res.getHeader("Content-Type")) : detected;

    if (data === null || data === undefined) {
      assertOpen("response");
      const status = statusCode ?? (state.statusChosen ? undefined : 204);
      select(Buffer.alloc(0), null, status);
      return response;
    }
    if (typeof data === "string") {
      assertOpen("response");
      select(Buffer.from(data, "utf8"), keep("text/plain; charset=utf-8"), statusCode);
      return response;
    }
    if (data instanceof Uint8Array) {
      assertOpen("response");
      select(asBytes(data), keep("application/octet-stream"), statusCode);
      return response;
    }
    // Maps, lists, models, results, booleans and numbers are strict JSON;
    // anything JSON cannot hold raises ResponseSerializationError here.
    const json = Buffer.from(toResponseJson(data), "utf8");
    assertOpen("response");
    select(json, keep("application/json"), statusCode);
    return response;
  } as Tina4Response;

  bindState(response, state);

  // ── Attach the underlying ServerResponse (compatibility raw-transport accessor) ──
  response.raw = res;

  // ── Per-response CSP nonce (ADR-0088) ──
  // Read the request-scoped nonce (csp.ts), minting one on first access. Inside
  // a request this is the SAME value runDispatch() established and the security
  // middleware names in the Content-Security-Policy header, so a route emitting
  // an inline block as `<script nonce="${res.cspNonce}">` stays CSP-clean.
  response.cspNonce = currentCspNonce();

  // ── Explicit helpers: each sets exactly its media type ──

  response.json = function (data: unknown, status?: number): Tina4Response {
    if (status !== undefined) assertStatus(status, "json");
    const bytes = Buffer.from(toResponseJson(data), "utf8");
    assertOpen("json");
    select(bytes, "application/json", status);
    return response;
  };

  response.html = textHelper("html", "text/html; charset=utf-8");
  response.text = textHelper("text", "text/plain; charset=utf-8");
  response.xml = textHelper("xml", "application/xml; charset=utf-8");

  response.binary = function (data: Uint8Array, status?: number, contentType?: string): Tina4Response {
    if (!(data instanceof Uint8Array)) throw new TypeError(`binary() takes bytes (a Buffer or Uint8Array), not ${describe(data)}`);
    if (status !== undefined) assertStatus(status, "binary");
    const type = contentType === undefined || contentType === null ? "application/octet-stream" : assertMediaType(contentType, "binary");
    assertOpen("binary");
    select(asBytes(data), type, status);
    return response;
  };

  response.send = function (data?: unknown, statusCode?: number, contentType?: string): Tina4Response {
    return response(data, statusCode, contentType);
  };

  response.status = function (code: number): Tina4Response {
    assertStatus(code, "status");
    touch();
    if (!res.headersSent) {
      res.statusCode = code;
      state.statusChosen = true;
    }
    return response;
  };

  response.header = function (name: string, value: string | number | readonly string[]): Tina4Response {
    safeSetHeader(name, value);
    noteContentTypeHeader(name);
    return response;
  };

  /** Append a header field value (the neutral add_header): never replaces. */
  response.addHeader = function (name: string, value: string): Tina4Response {
    assertSafeHeader(name, value);
    touch();
    if (!res.headersSent) res.appendHeader(name, value);
    noteContentTypeHeader(name);
    return response;
  };

  response.redirect = function (url: string, code?: number): Tina4Response {
    const status = code ?? 302;
    if (typeof status !== "number" || !REDIRECT_STATUSES.has(status)) {
      throw new RangeError(`redirect() status must be 301, 302, 303, 307 or 308, not ${String(status)}`);
    }
    const location = redirectLocation(url); // before anything changes
    assertOpen("redirect");
    res.setHeader("Location", location);
    select(Buffer.alloc(0), null, status);
    return response;
  };

  response.cookie = function (name: string, value: string, options?: CookieOptions): Tina4Response {
    // The name and value are percent-encoded below, so they cannot carry CR,
    // LF, NUL or ';' to the wire and keep being encoded (ADR-0068). Attribute
    // values are written as given, so one carrying those is refused: a ';'
    // would add an attribute (say Domain=) the application never set.
    for (const attribute of [options?.path, options?.domain, options?.sameSite, options?.maxAge]) {
      if (attribute !== undefined && /[\r\n\0;]/.test(String(attribute))) {
        throw headerRefusal(`Invalid character in cookie content [${quoteHeaderName(name)}]`, "ERR_INVALID_CHAR");
      }
    }
    const parts = [`${encodeURIComponent(name)}=${encodeURIComponent(value)}`];
    if (options?.maxAge !== undefined) parts.push(`Max-Age=${options.maxAge}`);
    if (options?.expires) parts.push(`Expires=${options.expires.toUTCString()}`);
    if (options?.path) parts.push(`Path=${options.path}`);
    if (options?.domain) parts.push(`Domain=${options.domain}`);
    if (options?.secure) parts.push("Secure");
    if (options?.httpOnly) parts.push("HttpOnly");
    if (options?.sameSite) parts.push(`SameSite=${options.sameSite}`);

    // Set-Cookie is the one field that accumulates: one line per cookie.
    const existing = res.getHeader("Set-Cookie");
    const cookies: string[] = [];
    if (Array.isArray(existing)) cookies.push(...(existing as string[]));
    else if (typeof existing === "string") cookies.push(existing);
    cookies.push(parts.join("; "));
    safeSetHeader("Set-Cookie", cookies);

    return response;
  };

  response.clearCookie = function (name: string, options?: CookieOptions): Tina4Response {
    return response.cookie(name, "", { ...options, maxAge: 0, expires: new Date(0) });
  };

  response.error = function (code: string, message: string, status?: number): Tina4Response {
    const statusCode = status ?? 400;
    return response.json(errorResponse(code, message, statusCode), statusCode);
  };

  /**
   * Serve a file: file(path, status?, contentType?, download?, filename?, root?)
   * or file(path, { status, contentType, download, filename, root }).
   *
   * SECURITY (ADR-0012, kept by the ADR-0050 amendment): a path with a ".."
   * segment is 403 before anything opens - `response.file("downloads/" + name)`
   * with name = "../secret.env" otherwise reaches the project's .env, which IS
   * inside the project root, so containment alone does not close it. With a
   * root, the resolved file (symlinks followed) must stay inside it or it is
   * 403. Without a root, a path the application chose is served as given.
   *
   * The file is opened once and checked through the descriptor: anything but a
   * readable regular file (missing, a directory, a FIFO, a device) is 404 "File
   * not found", and a FIFO is opened non-blocking so the call never waits for a
   * writer. Content-Length comes from that descriptor, and the finaliser
   * streams the file from it in bounded chunks - it is never loaded whole.
   */
  response.file = function (
    path: string,
    status?: number | FileArgs,
    contentType?: string | null,
    download?: boolean,
    filename?: string | null,
    root?: string | null,
  ): Tina4Response {
    if (typeof path !== "string" || path === "") throw new TypeError("file() path must be a non-empty string");
    const args = fileRequest(status, contentType, download, filename, root);
    assertOpen("file");

    const opened = openFileBody(path, args.root);
    if ("message" in opened) {
      select(Buffer.from(opened.message, "utf8"), "text/plain; charset=utf-8", opened.status);
      return response;
    }
    select(Buffer.alloc(0), fileContentType(path, args.type), args.status);
    state.body = null;
    state.file = opened;
    res.setHeader("Content-Length", opened.size);
    if (args.download) res.setHeader("Content-Disposition", attachmentDisposition(args.name ?? nodePath.basename(path)));
    return response;
  };

  // ── Template rendering via Frond: an HTML representation, buffered ──

  response.render = async function (
    templateName: string,
    data?: Record<string, unknown>,
    status?: number,
    templateDir?: string,
  ): Promise<Tina4Response> {
    let html: string;
    try {
      const { Frond, setCspNonceProvider } = await import("../../frond/src/engine.js");
      setCspNonceProvider(currentCspNonce);
      const dir = templateDir ?? _defaultTemplatesDir ?? nodePath.resolve(process.cwd(), "src/templates");
      let engine = _frondCache.get(dir);
      if (!engine) {
        engine = new Frond(dir);
        _frondCache.set(dir, engine);
      }
      html = engine.render(templateName, data ?? {});
    } catch (err) {
      return response.json({
        error: "Template engine error",
        statusCode: 500,
        message: err instanceof Error ? err.message : "Frond template engine is not available. Ensure @tina4/frond is installed.",
      }, 500);
    }
    // No status given: keep the one already set (200 on a fresh response,
    // or whatever status() set before render) - the same rule as json/html.
    return response.html(html, status);
  };

  /**
   * Stream response from an async generator: Server-Sent Events (the default
   * content type) or any other chunked body.
   *
   * The one deliberate exception to the buffered builder (ADR-0050, the
   * streaming feature): a stream commits on its first chunk, so the bodyless
   * and after-mutation rules do not apply once it starts.
   *
   * A string chunk is sent as UTF-8; a Buffer or Uint8Array chunk is sent as
   * its bytes, unchanged, so binary bodies (images, archives) stream intact.
   * The `: keep-alive` heartbeat comment is an SSE construct and is only
   * written on a `text/event-stream` response.
   *
   * Usage:
   *   export default async function (req, res) {
   *     return res.stream(async function* () {
   *       for (let i = 0; i < 10; i++) {
   *         yield `data: message ${i}\n\n`;
   *         await new Promise(r => setTimeout(r, 1000));
   *       }
   *     }());
   *   }
   */
  response.stream = async function (
    source: AsyncIterable<string | Uint8Array>,
    contentType: string = "text/event-stream",
  ): Promise<Tina4Response> {
    assertSafeHeader("Content-Type", contentType);
    if (res.headersSent) return response;
    closeFile(state);
    state.body = null;
    state.selected = true;
    state.committed = true;
    touch();
    res.removeHeader("Content-Length");
    (res as unknown as Record<symbol, boolean>)[UNBUFFERED_BODY] = true;
    // A status chosen before stream() is kept, as for every other helper.
    res.writeHead(state.statusChosen ? res.statusCode : 200, {
      "Content-Type": contentType,
      "Cache-Control": "no-cache",
      "Connection": "keep-alive",
      "X-Accel-Buffering": "no",
    });

    await pumpStream(res, source, contentType);
    return response;
  };

  // ── Readers: inspection never commits ──

  response.getStatus = function (): number {
    return res.statusCode;
  };

  response.getHeader = function (name: string): string | number | string[] | undefined {
    return res.getHeader(name);
  };

  response.getHeaders = function (): Record<string, string | number | string[] | undefined> {
    return { ...res.getHeaders() };
  };

  response.getBody = function (): Buffer | null {
    return state.body;
  };

  return response;
}

/**
 * Build a standard error response envelope (standalone helper).
 *
 * Usage:
 *   return response(errorResponse("VALIDATION_FAILED", "Email is required", 400), 400);
 */
export function errorResponse(code: string, message: string, status: number = 400): Record<string, unknown> {
  return { error: true, code, message, status };
}

/**
 * Content negotiation for an error response (feature 42, ERR-DEC-02): does an
 * Accept header prefer application/json over text/html?
 *
 * `Accept: application/json` (an API client) prefers JSON; a browser Accept
 * (`text/html`, `*\/*`, or no header at all) prefers HTML. A mixed Accept
 * header - a real browser's
 * `text/html,application/xhtml+xml,application/xml;q=0.9,*\/*;q=0.8` - is
 * resolved by q-value: whichever of the two media types this function cares
 * about is weighted higher wins; a tie or neither present defaults to HTML,
 * the historical/back-compatible behaviour for an unspecified client. This is
 * the ONE shared decision reused by the 403/404/500 error paths (server.ts's
 * serveNotFound/renderDispatchError, middleware.ts's interpretHookResult), so
 * a JSON API client sees the SAME negotiated shape everywhere
 * (ERR-403-SPLIT) - ported with the same algorithm to Python/PHP/Ruby.
 */
export function acceptPrefersJson(accept: string | undefined | null): boolean {
  if (!accept) return false;

  let bestJson = -1;
  let bestHtml = -1;
  for (const part of accept.split(",")) {
    const segments = part.trim().split(";");
    const media = (segments[0] ?? "").trim().toLowerCase();
    let q = 1;
    for (const rawParam of segments.slice(1)) {
      const param = rawParam.trim();
      if (param.startsWith("q=")) {
        const parsed = Number(param.slice(2));
        if (!Number.isNaN(parsed)) q = parsed;
      }
    }
    if (media === "application/json") {
      bestJson = Math.max(bestJson, q);
    } else if (media === "text/html" || media === "*/*" || media === "application/xhtml+xml") {
      bestHtml = Math.max(bestHtml, q);
    }
  }

  if (bestJson < 0) return false;
  if (bestHtml < 0) return true;
  return bestJson > bestHtml;
}

/** True when the request's Accept header prefers JSON - see acceptPrefersJson(). */
export function wantsJson(req: { headers?: Record<string, string | string[] | undefined> }): boolean {
  const accept = req?.headers?.["accept"];
  return acceptPrefersJson(Array.isArray(accept) ? accept[0] : accept);
}

const ERROR_CODE_NAMES: Record<number, string> = {
  401: "UNAUTHORIZED", 403: "FORBIDDEN", 404: "NOT_FOUND",
  405: "METHOD_NOT_ALLOWED", 500: "INTERNAL_SERVER_ERROR",
};

/**
 * The ONE JSON error envelope for a negotiated 401/403/404/500 (ERR-DEC-02).
 *
 * Reuses errorResponse() (error: true, code, message, status) already shared
 * by app-level response.error() calls, plus request_id for correlation
 * (feature 43, ERR-404-REQUESTID) - the SAME shape Python/PHP/Ruby build.
 */
export function negotiatedErrorBody(code: number, message: string, requestId: string): Record<string, unknown> {
  const body = errorResponse(ERROR_CODE_NAMES[code] ?? `HTTP_${code}`, message, code);
  body.request_id = requestId;
  return body;
}

/**
 * Select a negotiated error on the response builder (ERR-DEC-02, #342): a
 * browser gets errors/{code}.twig (app override first, then the framework
 * default), an API client the JSON envelope, both carrying request_id. The
 * ONE cross-module negotiated writer, used by the auth/RBAC gate (authGate.ts)
 * and the throwing-middleware 500 (middleware.ts), which own no renderer of
 * their own; server.ts's 404/500 and middleware.ts's renderForbidden keep their
 * own copies. error_message is ALWAYS empty here (CWE-209 for the 500).
 *
 * Lives in response.ts (a leaf module) so authGate/middleware can import it
 * without the circular dependency a server.ts renderer would create.
 */
export async function renderNegotiatedError(
  req: { headers?: Record<string, string | string[] | undefined>; path?: string },
  res: Tina4Response,
  code: number,
  message: string,
): Promise<void> {
  // A stream already sent its head: there is no error left to select.
  if (res.raw.headersSent) return;
  const { Log } = await import("./logger.js");
  const requestId = Log.getRequestId() ?? "";

  // Through the builder, like every other producer: the after-hooks that run
  // next can still add their fields, and the finaliser commits once. Only the
  // old body and the fields describing it go; a cookie or a header the handler
  // or a hook set stays on the error (parity with Python/PHP/Ruby). A failed
  // handler was already reset by dispatch before it got here.
  const writeJson = (): void => {
    dropRepresentation(res);
    res.json(negotiatedErrorBody(code, message, requestId), code);
  };

  if (wantsJson(req)) {
    writeJson();
    return;
  }

  const data = { path: req?.path ?? "", error_message: "", request_id: requestId, status_code: code };
  const template = `errors/${code}.twig`;
  let html: string | null = null;
  try {
    html = (await getFrond()).render(template, data);
  } catch {
    /* fall through to the framework default */
  }
  if (!html) {
    try {
      const fw = await getFrameworkFrond();
      html = fw ? fw.render(template, data) : null;
    } catch {
      html = null;
    }
  }
  if (html) {
    dropRepresentation(res);
    res.html(html, code);
    return;
  }
  writeJson();
}
