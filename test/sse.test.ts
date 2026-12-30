/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * Response.stream() - Server-Sent Events and other chunked bodies - ON THE WIRE.
 *
 * These cases used to drive stream() through a hand-built ServerResponse
 * stand-in whose own write() called toString() on every chunk. That stand-in
 * is exactly what hid tina4-nodejs#228 (Buffer chunks decoded to text), so it
 * is gone: every case below runs a REAL startServer() and reads the response
 * with a raw `net` client that parses the HTTP/1.1 chunked framing itself, so
 * the status line, the headers, each written chunk and the terminating
 * zero-length chunk are all observed exactly as a client receives them.
 *
 * Server-side facts a socket cannot show (what stream() returned, whether the
 * handler saw a rethrow, whether the source was closed) are recorded by the
 * route handlers themselves, inside the real server, and read back here.
 *
 * Binary bytes, the declared content type and the heartbeat on/off by content
 * type are covered by test/streamBinary.test.ts.
 *
 * Run with: npx tsx test/sse.test.ts
 */
import net from "node:net";
import { mkdtempSync, mkdirSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startServer, Router } from "../packages/core/src/index.ts";
import { exitOnceDrained } from "../packages/core/src/server.ts";

let pass = 0;
let fail = 0;
function assert(name: string, condition: boolean): void {
  // Labels only: a FAIL line never echoes data received over the socket
  // (CodeQL js/log-injection).
  if (condition) { console.log(`  \x1b[32mPASS\x1b[0m ${name}`); pass++; }
  else { console.log(`  \x1b[31mFAIL\x1b[0m ${name}`); fail++; }
}

process.env.TINA4_NO_BROWSER = "true";
process.env.TINA4_SSE_HEARTBEAT = "0";

const PORT = 3793;
const root = mkdtempSync(join(tmpdir(), "tina4-sse-wire-"));
mkdirSync(join(root, "src/routes"), { recursive: true });
// The server's real log, as JSON lines in a real file, so a case can read the
// level it was logged at (the disconnect line is DEBUG, tina4-python parity).
const logDir = join(root, "logs");
process.env.TINA4_LOG_DIR = logDir;
process.env.TINA4_LOG_OUTPUT = "both";
process.env.TINA4_LOG_FORMAT = "json";
process.env.TINA4_LOG_FILE_LEVEL = "DEBUG";

function logRecords(prefix: string): Array<{ level: string; message: string }> {
  const file = join(logDir, "tina4.log");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").split("\n").flatMap((line) => {
    if (!line.startsWith("{")) return [];
    try {
      const record = JSON.parse(line);
      return String(record.message ?? "").startsWith(prefix) ? [record] : [];
    } catch { return []; }
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** What the route handlers observed, inside the real server. */
const seen = {
  returnedTheResponse: false,
  boomRethrew: null as boolean | null,
  sourceReturned: false,
  disconnectClosed: false,
  disconnectResolved: false,
  disconnectReturnedTheResponse: false,
  disconnectWrites: 0,
  floodWrites: 0,
  floodClosed: false,
  floodResolved: false,
  idleWaiting: false,
  idleClosed: false,
  idleResolved: false,
  endIdleWait: null as null | (() => void),
  resetWrites: 0,
  resetClosed: false,
  resetResolved: false,
};

// ── routes ────────────────────────────────────────────────────────────────

Router.get("/sse/hello", async (_req: any, res: any) => {
  const result = await res.stream((async function* () { yield "data: hello\n\n"; })());
  seen.returnedTheResponse = result === res;
  return result;
});

Router.get("/sse/three", async (_req: any, res: any) =>
  res.stream((async function* () {
    yield "data: message 0\n\n";
    yield "data: message 1\n\n";
    yield "data: message 2\n\n";
  })()));

Router.get("/sse/events", async (_req: any, res: any) =>
  res.stream((async function* () {
    for (let i = 0; i < 5; i++) yield `event: update\ndata: {"count":${i}}\n\n`;
  })()));

Router.get("/sse/ndjson", async (_req: any, res: any) =>
  res.stream((async function* () {
    yield '{"event":"start"}\n';
    yield '{"event":"end"}\n';
  })(), "application/x-ndjson"));

Router.get("/sse/empty", async (_req: any, res: any) =>
  res.stream((async function* () { /* nothing */ })()));

Router.get("/sse/boom", async (_req: any, res: any) => {
  try {
    const result = await res.stream((async function* () {
      yield "data: one\n\n";
      throw new Error("generator blew up");
    })());
    seen.boomRethrew = false;
    return result;
  } catch (err) {
    seen.boomRethrew = true;
    throw err;
  }
});

Router.get("/sse/source-failure", async (_req: any, res: any) => {
  // An async iterable whose .return() cleanup hook is observable.
  let yielded = false;
  const source = {
    [Symbol.asyncIterator]() {
      return {
        next: async () => {
          if (!yielded) { yielded = true; return { done: false, value: "data: start\n\n" }; }
          throw new Error("source failure");
        },
        return: async () => { seen.sourceReturned = true; return { done: true, value: undefined }; },
      };
    },
    return: async () => { seen.sourceReturned = true; return { done: true, value: undefined }; },
  };
  return res.stream(source);
});

Router.get("/sse/infinite", async (_req: any, res: any) => {
  async function* infinite(): AsyncGenerator<string> {
    try {
      let i = 0;
      while (true) {
        seen.disconnectWrites++;
        yield `data: ${i++}\n\n`;
        await sleep(20);
      }
    } finally {
      seen.disconnectClosed = true; // the stream's loop called .return()
    }
  }
  const result = await res.stream(infinite());
  seen.disconnectResolved = true;
  seen.disconnectReturnedTheResponse = result === res;
  return result;
});

// Never awaits: it produces faster than any client reads, so whenever the
// client leaves the pump is waiting for the socket to drain.
Router.get("/sse/flood", async (_req: any, res: any) => {
  const big = "x".repeat(65536);
  async function* flood(): AsyncGenerator<string> {
    try {
      yield "data: 0\n\n";
      while (true) {
        seen.floodWrites++;
        yield `data: ${big}\n\n`;
      }
    } finally {
      seen.floodClosed = true;
    }
  }
  const result = await res.stream(flood());
  seen.floodResolved = true;
  return result;
});

// One event, then waits on something the client cannot end (an event bus with
// nothing to say). The test ends the wait itself, after the client has gone.
Router.get("/sse/idle", async (_req: any, res: any) => {
  async function* idle(): AsyncGenerator<string> {
    try {
      yield "data: 0\n\n";
      seen.idleWaiting = true;
      await new Promise<void>((resolve) => { seen.endIdleWait = resolve; });
      yield "data: late\n\n";
    } finally {
      seen.idleClosed = true;
    }
  }
  const result = await res.stream(idle());
  seen.idleResolved = true;
  return result;
});

// Ticks until its client goes; the client RESETS the connection (an RST, not
// a FIN), which Windows reports as ECONNRESET / WinError 10054.
Router.get("/sse/reset", async (_req: any, res: any) => {
  async function* ticks(): AsyncGenerator<string> {
    try {
      let i = 0;
      while (true) {
        seen.resetWrites++;
        yield `data: ${i++}\n\n`;
        await sleep(20);
      }
    } finally {
      seen.resetClosed = true;
    }
  }
  const result = await res.stream(ticks());
  seen.resetResolved = true;
  return result;
});

Router.get("/sse/slow", async (_req: any, res: any) =>
  res.stream((async function* () {
    yield "data: a\n\n";
    await sleep(250);
    yield "data: b\n\n";
  })()));

Router.get("/sse/plain", async (_req: any, res: any) => res.json({ ok: true }));

// ── a raw HTTP/1.1 client ─────────────────────────────────────────────────

interface Wire {
  status: number;
  headers: Record<string, string>;
  chunks: string[];   // each chunk of the chunked body, in order
  terminated: boolean; // the zero-length terminating chunk arrived
}

/** Parse a raw HTTP/1.1 response whose body uses chunked transfer encoding. */
function parseWire(raw: Buffer): Wire {
  const split = raw.indexOf("\r\n\r\n");
  const head = raw.subarray(0, split < 0 ? raw.length : split).toString("latin1").split("\r\n");
  const status = Number((head.shift() ?? "").split(" ")[1] ?? 0);
  const headers: Record<string, string> = {};
  for (const line of head) {
    const colon = line.indexOf(":");
    if (colon > 0) headers[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim();
  }
  const chunks: string[] = [];
  let terminated = false;
  if (split >= 0 && /chunked/i.test(headers["transfer-encoding"] ?? "")) {
    let at = split + 4;
    while (at < raw.length) {
      const eol = raw.indexOf("\r\n", at);
      if (eol < 0) break;
      const size = parseInt(raw.subarray(at, eol).toString("latin1"), 16);
      if (Number.isNaN(size)) break;
      if (size === 0) { terminated = true; break; }
      chunks.push(raw.subarray(eol + 2, eol + 2 + size).toString("utf8"));
      at = eol + 2 + size + 2;
    }
  }
  return { status, headers, chunks, terminated };
}

/** True once a raw response holds its whole body (terminating chunk or Content-Length). */
function complete(raw: Buffer): boolean {
  const w = parseWire(raw);
  if (w.terminated) return true;
  const length = Number(w.headers["content-length"]);
  const split = raw.indexOf("\r\n\r\n");
  return Number.isFinite(length) && split >= 0 && raw.length - (split + 4) >= length;
}

/**
 * GET over a raw socket; resolve once the response is complete (a stream keeps
 * the connection alive, so the server does not close it), on close, or at the
 * timeout - an unterminated stream then shows up as terminated === false.
 */
function rawGet(path: string, timeoutMs = 10000): Promise<Wire> {
  return new Promise((resolve, reject) => {
    const sock = net.connect(PORT, "127.0.0.1");
    let raw = Buffer.alloc(0);
    const finish = () => { clearTimeout(timer); sock.destroy(); resolve(parseWire(raw)); };
    const timer = setTimeout(finish, timeoutMs);
    sock.on("connect", () => sock.write(`GET ${path} HTTP/1.1\r\nHost: 127.0.0.1:${PORT}\r\n\r\n`));
    sock.on("data", (d: Buffer) => { raw = Buffer.concat([raw, d]); if (complete(raw)) finish(); });
    sock.on("end", finish);
    sock.on("error", (err) => { clearTimeout(timer); reject(err); });
  });
}

/** Read until the first body chunk arrives, then hang up mid-stream.
 *  reset: send an RST (resetAndDestroy) instead of closing. */
function getThenHangUp(path: string, reset = false): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = net.connect(PORT, "127.0.0.1");
    let raw = Buffer.alloc(0);
    const done = (gotChunk: boolean) => { if (reset) sock.resetAndDestroy(); else sock.destroy(); resolve(gotChunk); };
    const timer = setTimeout(() => done(false), 10000);
    sock.on("connect", () => sock.write(`GET ${path} HTTP/1.1\r\nHost: 127.0.0.1:${PORT}\r\n\r\n`));
    sock.on("data", (d: Buffer) => {
      raw = Buffer.concat([raw, d]);
      if (raw.includes("data: 0\n\n")) { clearTimeout(timer); done(true); }
    });
    sock.on("error", () => { clearTimeout(timer); resolve(false); });
  });
}

async function waitFor(check: () => boolean, ms = 3000): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (check()) return true;
    await sleep(20);
  }
  return check();
}

const server = await startServer({ port: PORT, host: "127.0.0.1", basePath: root });

try {
  // Warm-up: the first request after boot lazily loads and compiles modules,
  // which on a loaded CI box can take seconds. Measure only warm requests.
  await rawGet("/sse/plain", 60000);

  console.log("=== Response.stream() on the wire (real server, raw socket) ===\n");

  console.log("--- Headers and return value ---");
  {
    const w = await rawGet("/sse/hello");
    assert("stream answers 200", w.status === 200);
    assert("stream sets Content-Type to text/event-stream", w.headers["content-type"] === "text/event-stream");
    assert("stream sets Cache-Control to no-cache", w.headers["cache-control"] === "no-cache");
    assert("stream sets Connection to keep-alive", w.headers["connection"] === "keep-alive");
    assert("stream sets X-Accel-Buffering to no", w.headers["x-accel-buffering"] === "no");
    assert("stream sends no Content-Length (the body is chunked)",
      w.headers["content-length"] === undefined && /chunked/i.test(w.headers["transfer-encoding"] ?? ""));
    assert("single chunk arrives as exactly one chunk", w.chunks.length === 1 && w.chunks[0] === "data: hello\n\n");
    assert("stream ends the response (terminating chunk sent)", w.terminated);
    assert("stream resolves with the response object", seen.returnedTheResponse);
  }

  console.log("\n--- Chunks in order ---");
  {
    const w = await rawGet("/sse/three");
    assert("three yields arrive as three chunks, in order",
      w.chunks.length === 3 && w.chunks[0] === "data: message 0\n\n"
        && w.chunks[1] === "data: message 1\n\n" && w.chunks[2] === "data: message 2\n\n");
    assert("three-chunk stream is terminated", w.terminated);
  }

  console.log("\n--- SSE formatted events ---");
  {
    const w = await rawGet("/sse/events");
    assert("five SSE events arrive as five chunks", w.chunks.length === 5);
    assert("first event carries its event field and count 0",
      w.chunks[0] === 'event: update\ndata: {"count":0}\n\n');
    assert("last event carries count 4", w.chunks[4] === 'event: update\ndata: {"count":4}\n\n');
  }

  console.log("\n--- NDJSON stream ---");
  {
    const w = await rawGet("/sse/ndjson");
    assert("NDJSON content type reaches the wire", w.headers["content-type"] === "application/x-ndjson");
    assert("NDJSON lines arrive as two chunks, in order",
      w.chunks.length === 2 && w.chunks[0] === '{"event":"start"}\n' && w.chunks[1] === '{"event":"end"}\n');
  }

  console.log("\n--- Empty generator ---");
  {
    const w = await rawGet("/sse/empty");
    assert("empty generator answers 200", w.status === 200);
    assert("empty generator sends no body chunks", w.chunks.length === 0);
    assert("empty generator still ends the response", w.terminated);
  }

  console.log("\n--- Hardening: generator raises mid-stream ---");
  {
    const w = await rawGet("/sse/boom");
    assert("chunk yielded before the error was delivered", w.chunks.length === 1 && w.chunks[0] === "data: one\n\n");
    assert("stream ended cleanly after the error", w.terminated);
    assert("the error never reaches the client", !w.chunks.join("").includes("blew up"));
    assert("stream() did not rethrow into the handler", seen.boomRethrew === false);
    const after = await rawGet("/sse/plain");
    assert("server still serves after a raising stream", after.status === 200);
  }

  console.log("\n--- Hardening: source cleanup on error ---");
  {
    const w = await rawGet("/sse/source-failure");
    assert("first chunk delivered before the source failed", w.chunks[0] === "data: start\n\n");
    assert("source cleanup (.return) invoked on mid-stream error", seen.sourceReturned);
    assert("stream ended after the source failed", w.terminated);
  }

  console.log("\n--- Hardening: client disconnect mid-stream ---");
  {
    const gotFirst = await getThenHangUp("/sse/infinite");
    assert("disconnect: the client received the first chunk", gotFirst);
    assert("disconnect: the generator was closed (its finally ran)", await waitFor(() => seen.disconnectClosed));
    assert("disconnect: stream() resolved without throwing", await waitFor(() => seen.disconnectResolved));
    assert("disconnect: stream() resolved with the response object", seen.disconnectReturnedTheResponse);
    const writesAtClose = seen.disconnectWrites;
    await sleep(200);
    assert("disconnect: the generator is not pulled after the client left", seen.disconnectWrites === writesAtClose);
    const after = await rawGet("/sse/plain");
    assert("disconnect: server still serves after a hang-up", after.status === 200);
  }

  console.log("\n--- Hardening: client leaves a stream that outpaces it ---");
  {
    const gotFirst = await getThenHangUp("/sse/flood");
    assert("flood: the client received the first chunk", gotFirst);
    assert("flood: the generator was closed (its finally ran)", await waitFor(() => seen.floodClosed));
    assert("flood: stream() resolved", await waitFor(() => seen.floodResolved));
    const writesAtClose = seen.floodWrites;
    await sleep(200);
    assert("flood: the generator is not pulled after the client left", seen.floodWrites === writesAtClose);
    const after = await rawGet("/sse/plain");
    assert("flood: server still serves after a hang-up", after.status === 200);
  }

  console.log("\n--- Hardening: client leaves an idle stream ---");
  {
    const gotFirst = await getThenHangUp("/sse/idle");
    assert("idle: the client received the first chunk", gotFirst);
    assert("idle: the generator is waiting", await waitFor(() => seen.idleWaiting));
    // The generator is parked on its own await, which JavaScript cannot
    // interrupt: the stream still ends at once and lets go of the request.
    assert("idle: stream() resolved while the generator was still waiting", await waitFor(() => seen.idleResolved));
    assert("idle: the generator's finally has not run yet", !seen.idleClosed);
    // When its wait ends it runs on to its next yield, where the return the
    // stream queued closes it.
    seen.endIdleWait?.();
    assert("idle: the generator is closed once its wait ends", await waitFor(() => seen.idleClosed));
  }

  console.log("\n--- Hardening: a client that resets the connection ---");
  {
    const gotFirst = await getThenHangUp("/sse/reset", true);
    assert("reset: the client received the first chunk", gotFirst);
    assert("reset: the generator was closed (its finally ran)", await waitFor(() => seen.resetClosed));
    assert("reset: stream() resolved", await waitFor(() => seen.resetResolved));
    const writesAtClose = seen.resetWrites;
    await sleep(200);
    assert("reset: the generator is not pulled after the reset", seen.resetWrites === writesAtClose);
    const after = await rawGet("/sse/plain");
    assert("reset: server still serves after a reset", after.status === 200);
  }

  console.log("\n--- Hardening: a client leaving is logged at DEBUG ---");
  {
    assert("leave: logged as SSE/stream client disconnected",
      await waitFor(() => logRecords("SSE/stream client disconnected").length >= 4));
    const levels = new Set(logRecords("SSE/stream client disconnected").map((r) => r.level));
    assert("leave: every disconnect line is DEBUG", levels.size === 1 && levels.has("DEBUG"));
    const sourceErrors = logRecords("SSE/stream source error");
    assert("leave: never logged as a source error",
      sourceErrors.every((r) => r.message.includes("generator blew up") || r.message.includes("source failure")));
    const otherErrors = logRecords("").filter((r) => (r.level === "ERROR" || r.level === "CRITICAL")
      && !r.message.includes("generator blew up") && !r.message.includes("source failure"));
    assert("leave: no hang-up or reset reached ERROR", otherErrors.length === 0);
    assert("leave: a source that raises is still an ERROR", sourceErrors.length >= 1 && sourceErrors.every((r) => r.level === "ERROR"));
  }

  console.log("\n--- Hardening: heartbeat opt-out ---");
  {
    process.env.TINA4_SSE_HEARTBEAT = "0";
    const w = await rawGet("/sse/slow");
    assert("heartbeat disabled (=0): only the yielded chunks arrive",
      w.chunks.length === 2 && w.chunks[0] === "data: a\n\n" && w.chunks[1] === "data: b\n\n");
  }
} finally {
  server.close();
}

console.log(`\n${"=".repeat(50)}`);
console.log(`  Results: \x1b[32m${pass} passed\x1b[0m, \x1b[31m${fail} failed\x1b[0m`);
console.log(`${"=".repeat(50)}\n`);

exitOnceDrained(fail > 0 ? 1 : 0);
