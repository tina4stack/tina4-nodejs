/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * The bodies that go out in chunks rather than buffered whole (ADR-0050):
 * response.file() - confinement (ADR-0012), opening once, the shared extension
 * table, the download disposition, streaming from the descriptor that was
 * opened - and response.stream() - the source pump with its SSE heartbeat.
 * Both wait for the client to drain and stop when it goes away.
 */
import type { ServerResponse } from "node:http";
import fs from "node:fs";
import nodePath from "node:path";
import { once } from "node:events";
import { promisify } from "node:util";

/**
 * The shared extension table for file() (response_types_contract.json
 * constants.mime_table). The fixture owns these exact spellings; the operating
 * system's MIME database never decides parity.
 */
export const MIME_TABLE: Readonly<Record<string, string>> = Object.freeze({
  ".html": "text/html; charset=utf-8", ".htm": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8", ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8", ".json": "application/json",
  ".xml": "application/xml; charset=utf-8", ".txt": "text/plain; charset=utf-8",
  ".csv": "text/csv; charset=utf-8", ".md": "text/markdown; charset=utf-8",
  ".pdf": "application/pdf", ".zip": "application/zip", ".png": "image/png",
  ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp",
  ".svg": "image/svg+xml", ".ico": "image/x-icon", ".avif": "image/avif",
  ".mp3": "audio/mpeg", ".wav": "audio/wav", ".ogg": "audio/ogg", ".mp4": "video/mp4",
  ".webm": "video/webm", ".woff": "font/woff", ".woff2": "font/woff2", ".ttf": "font/ttf",
  ".otf": "font/otf", ".wasm": "application/wasm",
});

/** Bytes read from a file per chunk: bounded, so a large file never sits in memory. */
const FILE_CHUNK = 64 * 1024;

/** An open regular file: its descriptor and the size fstat gave for it. */
export interface OpenFile {
  fd: number;
  size: number;
}

/** What file() answers instead of a file. */
export interface FileRefusal {
  status: 403 | 404;
  message: string;
}

const FORBIDDEN: FileRefusal = Object.freeze({ status: 403, message: "Forbidden" });
const NOT_FOUND: FileRefusal = Object.freeze({ status: 404, message: "File not found" });

/** The type a file is served as: the explicit one, else the shared table by extension. */
export function fileContentType(path: string, explicit: string | null): string {
  return explicit ?? MIME_TABLE[nodePath.extname(path).toLowerCase()] ?? "application/octet-stream";
}

/** RFC 6266 attachment disposition: a quoted ASCII fallback, plus filename* when not ASCII. */
export function attachmentDisposition(name: string): string {
  const fallback = name.replace(/[^\u0020-\u007e]/g, "_").replace(/["\\]/g, (c) => `\\${c}`);
  if (/^[\u0020-\u007e]*$/.test(name)) return `attachment; filename="${fallback}"`;
  const star = encodeURIComponent(name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `attachment; filename="${fallback}"; filename*=UTF-8''${star}`;
}

/** A download name is one basename: no separator, no control character. */
export function assertFilename(filename: unknown): string {
  if (typeof filename !== "string") throw new TypeError(`file() filename must be a string, not ${typeof filename}`);
  // eslint-disable-next-line no-control-regex
  if (filename === "" || filename === "." || filename === ".." || /[/\\\u0000-\u001f\u007f]/.test(filename)) {
    throw new RangeError("file() filename must be one basename with no separator or control character");
  }
  return filename;
}

function within(candidate: string, dir: string): boolean {
  return dir === nodePath.parse(dir).root || candidate === dir || candidate.startsWith(dir + nodePath.sep);
}

/**
 * The real path of `path` inside `root`, or the refusal. Lexically first: a
 * path outside the root is 403 whether or not it exists, so the answer never
 * tells a caller what lies outside it. Then through links: a symlink or
 * junction inside the root that leads out is 403.
 */
function confine(path: string, root: string): string | FileRefusal {
  const declared = nodePath.resolve(root);
  let base: string;
  try {
    base = fs.realpathSync(declared);
  } catch {
    return NOT_FOUND;
  }
  const named = nodePath.isAbsolute(path) ? nodePath.resolve(path) : nodePath.join(base, path);
  if (!within(named, base) && !within(named, declared)) return FORBIDDEN;
  let target: string;
  try {
    target = fs.realpathSync(named);
  } catch {
    return NOT_FOUND;
  }
  return within(target, base) ? target : FORBIDDEN;
}

/**
 * Open once and check through the descriptor: anything but a readable regular
 * file (missing, a directory, a FIFO, a device) is 404. A FIFO is opened
 * non-blocking, so the call never waits for a writer.
 */
function openRegular(target: string): OpenFile | FileRefusal {
  let fd: number;
  try {
    fd = fs.openSync(target, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0));
  } catch {
    return NOT_FOUND;
  }
  try {
    const stat = fs.fstatSync(fd);
    if (stat.isFile()) return { fd, size: stat.size };
  } catch {
    /* unreadable: answered as missing below */
  }
  try { fs.closeSync(fd); } catch { /* already closed */ }
  return NOT_FOUND;
}

/**
 * The file file() serves, or the refusal it answers with (ADR-0012): a `..`
 * segment is always 403; with a root the file must stay inside it; without one
 * a path the application chose is served as given.
 */
export function openFileBody(path: string, root: string | null | undefined): OpenFile | FileRefusal {
  if (path.split(/[\\/]/).includes("..")) return FORBIDDEN;
  let target = path;
  if (root) {
    const confined = confine(path, root);
    if (typeof confined !== "string") return confined;
    target = confined;
  }
  return openRegular(target);
}

/** Close a descriptor file() opened, ignoring one already closed. */
export function closeFd(fd: number): void {
  try {
    fs.closeSync(fd);
  } catch {
    /* already closed */
  }
}

/** The client went away or the response finished: stop writing. */
function gone(raw: ServerResponse): boolean {
  return raw.writableEnded || (raw.socket?.destroyed ?? false) || raw.destroyed;
}

/** Nothing to do: a closed socket while waiting, a heartbeat that never started. */
function ignore(): undefined {
  return undefined;
}

const readAt = promisify(fs.read) as (fd: number, buffer: Buffer, offset: number, length: number, position: number) =>
  Promise<{ bytesRead: number }>;

/**
 * Stream an opened file through ONE reused 64 KiB buffer: read a chunk, write
 * it, and read the next only once that chunk has left (its write callback) or
 * the client has gone. Memory stays at one chunk whatever the file's size, and
 * a slow client paces the reads. A read failure after the head went out has
 * nothing left to answer with, so the connection is closed and the client sees
 * a short body, not a hang.
 */
export async function streamFile(raw: ServerResponse, fd: number, size: number): Promise<void> {
  const buffer = Buffer.allocUnsafe(Math.max(1, Math.min(FILE_CHUNK, size)));
  const write = promisify(raw.write.bind(raw)) as (chunk: Uint8Array) => Promise<void>;
  let position = 0;
  try {
    while (position < size && !gone(raw)) {
      const { bytesRead } = await readAt(fd, buffer, 0, Math.min(buffer.length, size - position), position);
      if (bytesRead === 0) break;
      const left = new AbortController();
      await Promise.race([write(buffer.subarray(0, bytesRead)).catch(ignore), once(raw, "close", { signal: left.signal }).catch(ignore)]);
      left.abort();
      position += bytesRead;
    }
  } catch (err) {
    const { Log } = await import("./logger.js");
    Log.error(`file() stream failed after commit: ${err instanceof Error ? err.message : String(err)}`);
    raw.destroy();
    return;
  } finally {
    closeFd(fd);
  }
  if (!raw.writableEnded) raw.end();
}

/** Close a stream source best-effort, so its producer releases what it holds. */
async function closeSource(source: AsyncIterable<unknown>): Promise<void> {
  const s = source as { return?: () => unknown; close?: () => unknown; aclose?: () => unknown };
  try {
    if (typeof s.return === "function") await s.return();
    else if (typeof s.aclose === "function") await s.aclose();
    else if (typeof s.close === "function") await s.close();
  } catch {
    /* cleanup is best-effort */
  }
}

/**
 * Keep-alive heartbeat: a ':' SSE comment line every TINA4_SSE_HEARTBEAT
 * seconds (default 15; 0 or less disables it) so proxies and load balancers do
 * not reap an idle but healthy connection. The comment line is SSE framing, so
 * only an event stream gets it: on any other content type it would be spliced
 * into the body (tina4-nodejs#228). The timer is unref'd so it never holds the
 * process open on its own. Returns the function that stops it.
 */
function startHeartbeat(raw: ServerResponse, contentType: string): () => void {
  const isEventStream = contentType.split(";")[0].trim().toLowerCase() === "text/event-stream";
  const seconds = parseFloat(process.env.TINA4_SSE_HEARTBEAT ?? "15");
  if (!isEventStream || !Number.isFinite(seconds) || seconds <= 0) return ignore;
  const timer = setInterval(() => {
    if (gone(raw)) return;
    try {
      raw.write(": keep-alive\n\n");
    } catch {
      /* write race with a closing socket: the pump's guard handles it */
    }
  }, seconds * 1000);
  timer.unref?.();
  return () => clearInterval(timer);
}

/** What the race below resolves to once the client has gone. */
const CLIENT_GONE = Symbol("client gone");

/**
 * Let go of a source the client left behind, without waiting for it. A
 * generator parked at a yield runs its finally now; one parked on its own
 * await takes the return the moment that await settles (JavaScript cannot
 * interrupt an await), so it is never pulled again.
 */
function releaseSource(iterator: AsyncIterator<unknown>, source: AsyncIterable<unknown>): void {
  try {
    const done = typeof iterator.return === "function" ? iterator.return() : closeSource(source);
    Promise.resolve(done).catch(ignore);
  } catch {
    /* cleanup is best-effort */
  }
}

/** Resolves to CLIENT_GONE once the response closes - at once if it already has. */
function clientClosed(raw: ServerResponse, signal: AbortSignal): Promise<typeof CLIENT_GONE> {
  if (gone(raw)) return Promise.resolve(CLIENT_GONE);
  return once(raw, "close", { signal }).then(() => CLIENT_GONE, () => CLIENT_GONE);
}

/** Write one chunk; on a full buffer wait for drain or the client leaving. True when the client has gone. */
async function writeChunk(raw: ServerResponse, chunk: string | Uint8Array, closed: Promise<typeof CLIENT_GONE>, signal: AbortSignal): Promise<boolean> {
  if (!raw.write(chunk) && !gone(raw)) {
    await Promise.race([once(raw, "drain", { signal }).catch(ignore), closed]);
  }
  return gone(raw);
}

/** Pump every chunk. True when the client left first, false when the source ran out. */
async function pumpChunks(raw: ServerResponse, iterator: AsyncIterator<string | Uint8Array>, closed: Promise<typeof CLIENT_GONE>, signal: AbortSignal): Promise<boolean> {
  while (true) {
    const next = iterator.next();
    next.catch(ignore); // still pending when the client leaves first
    const step = await Promise.race([next, closed]);
    if (step === CLIENT_GONE || gone(raw)) return true;
    if (step.done) return false;
    if (await writeChunk(raw, step.value, closed, signal)) return true;
  }
}

/**
 * Pump a stream source to a response whose head has gone out: a string as
 * UTF-8, bytes as they are (decoding bytes to text turned every non-UTF-8 byte
 * into U+FFFD, #228). When write() reports a full buffer it waits for drain
 * instead of buffering ahead of a slow client; a source that raises is logged
 * and the stream ended cleanly, never crashing the worker.
 *
 * The client can leave at any moment. Every wait - for the source's next
 * chunk, for the socket to drain - is raced against the response closing, so
 * a client that leaves ends the stream at once, the source is closed, and the
 * leave is logged at DEBUG (tina4-python parity). Before, a source faster than
 * the client waited for a drain that never came, and an idle source was
 * pulled again after its client had gone.
 */
export async function pumpStream(raw: ServerResponse, source: AsyncIterable<string | Uint8Array>, contentType: string): Promise<void> {
  const stopHeartbeat = startHeartbeat(raw, contentType);
  const listening = new AbortController();
  const closed = clientClosed(raw, listening.signal);
  const iterator = source[Symbol.asyncIterator]();
  let clientLeft = false;
  try {
    clientLeft = await pumpChunks(raw, iterator, closed, listening.signal);
  } catch (err) {
    const { Log } = await import("./logger.js");
    Log.error(`SSE/stream source error: ${err instanceof Error ? err.message : String(err)}`);
    await closeSource(source);
  } finally {
    listening.abort();
    stopHeartbeat();
  }
  if (clientLeft) {
    releaseSource(iterator, source);
    const { Log } = await import("./logger.js");
    Log.debug("SSE/stream client disconnected");
  }
  if (!raw.writableEnded) raw.end();
}
