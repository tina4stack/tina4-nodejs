/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * An error raised after the response has started is logged and the response
 * ended; the server goes on answering.
 *
 * Once the status line and headers are on the wire, the error renderer can no
 * longer send a 500 page: it must log the error, write no body and end that
 * response, and never call writeHead() a second time.
 *
 * Real startServer(), real sockets, the real log file (TINA4_LOG_DIR). No mocks.
 */
import net from "node:net";
import { mkdtempSync, mkdirSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exitOnceDrained } from "../packages/core/src/server.ts";

let passed = 0;
let failed = 0;
function assert(label: string, condition: boolean): void {
  // Labels only: a FAIL line never echoes data received over the socket.
  if (condition) { passed++; console.log(`  \x1b[32mPASS\x1b[0m ${label}`); }
  else { failed++; console.log(`  \x1b[31mFAIL\x1b[0m ${label}`); }
}

const root = mkdtempSync(join(tmpdir(), "tina4-error-after-start-"));
mkdirSync(join(root, "src/routes"), { recursive: true });
const LOG_DIR = join(root, "logs");
process.env.TINA4_LOG_OUTPUT = "file";
process.env.TINA4_LOG_DIR = LOG_DIR;
process.env.TINA4_DEBUG = "false";
process.env.TINA4_RATE_LIMIT = "100000";
process.env.TINA4_NO_BROWSER = "true";
process.env.TINA4_SSE_HEARTBEAT = "0";

const { startServer, Router } = await import("../packages/core/src/index.ts");

const PORT = 3796;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitFor(check: () => boolean, ms = 3000): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) { if (check()) return true; await sleep(20); }
  return check();
}
const seen = { streamSourceClosed: false };

// The handler starts a stream, lets the first chunk go out, then fails.
Router.get("/started/stream-then-error", async (_req: any, res: any) => {
  void res.stream((async function* () {
    try {
      yield "data: first\n\n";
      await sleep(400);
      yield "data: second\n\n";
    } finally {
      seen.streamSourceClosed = true;
    }
  })());
  await sleep(100);
  throw new Error("route failed after the stream started");
});

// Not streaming: the handler writes the head and part of a body, then fails.
Router.get("/started/partial-then-error", async (_req: any, res: any) => {
  res.raw.writeHead(200, { "Content-Type": "text/plain" });
  res.raw.write("partial body");
  throw new Error("route failed after writing a partial body");
});

Router.get("/started/ok", async (_req: any, res: any) => res.json({ ok: true }));

interface Wire { raw: string; ended: boolean }

/** True once a raw response holds its whole body (terminating chunk or Content-Length). */
function complete(raw: string): boolean {
  const split = raw.indexOf("\r\n\r\n");
  if (split < 0) return false;
  const head = raw.slice(0, split).toLowerCase();
  if (head.includes("transfer-encoding: chunked")) return raw.endsWith("\r\n0\r\n\r\n");
  const length = /content-length:\s*(\d+)/.exec(head);
  return length !== null && Buffer.byteLength(raw.slice(split + 4)) >= Number(length[1]);
}

/**
 * GET over a raw socket. `ended` is true when the response arrived complete
 * (its terminating chunk or full Content-Length) - false when the connection
 * hung until the timeout or was cut short.
 */
function rawGet(path: string, timeoutMs = 10000): Promise<Wire> {
  return new Promise((resolve) => {
    const sock = net.connect(PORT, "127.0.0.1");
    let raw = "";
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      sock.destroy();
      resolve({ raw, ended: complete(raw) });
    };
    const timer = setTimeout(finish, timeoutMs);
    sock.on("connect", () => sock.write(`GET ${path} HTTP/1.1\r\nHost: 127.0.0.1:${PORT}\r\n\r\n`));
    sock.on("data", (d: Buffer) => { raw += d.toString("utf8"); if (complete(raw)) finish(); });
    sock.on("close", finish);
    sock.on("error", finish);
  });
}

function logText(): string {
  const file = join(LOG_DIR, "tina4.log");
  return existsSync(file) ? readFileSync(file, "utf8") : "";
}

const server = await startServer({ port: PORT, host: "127.0.0.1", basePath: root });

try {
  // Warm-up: the first request after boot lazily loads and compiles modules,
  // which on a loaded CI box can take seconds. Measure only warm requests.
  await rawGet("/started/ok", 60000);

  console.log("=== An error after the response has started (real server) ===");

  {
    const w = await rawGet("/started/stream-then-error");
    assert("stream: the status line and first chunk reached the client",
      w.raw.startsWith("HTTP/1.1 200") && w.raw.includes("data: first"));
    assert("stream: no error page or second status line follows", !w.raw.includes("HTTP/1.1 500")
      && !w.raw.includes("Internal Server Error"));
    assert("stream: the response was ended (terminating chunk, no hang)", w.ended);
    assert("stream: the stream's source was closed", await waitFor(() => seen.streamSourceClosed));
    const next = await rawGet("/started/ok");
    assert("stream: the server answers the next request", next.raw.startsWith("HTTP/1.1 200"));
  }

  {
    const w = await rawGet("/started/partial-then-error");
    assert("partial: the head and partial body reached the client",
      w.raw.startsWith("HTTP/1.1 200") && w.raw.includes("partial body"));
    assert("partial: no error page or second status line follows", !w.raw.includes("HTTP/1.1 500")
      && !w.raw.includes("Internal Server Error"));
    assert("partial: the response was ended (terminating chunk, no hang)", w.ended);
    const next = await rawGet("/started/ok");
    assert("partial: the server answers the next request", next.raw.startsWith("HTTP/1.1 200"));
  }

  await sleep(100);
  const log = logText();
  assert("both errors are logged as route errors",
    log.includes("route failed after the stream started") && log.includes("route failed after writing a partial body"));
  assert("the error renderer never tried to send headers again", !log.includes("ERR_HTTP_HEADERS_SENT"));
} finally {
  server.close();
}

console.log(`\nResults: ${passed} passed, ${failed} failed`);
exitOnceDrained(failed > 0 ? 1 : 0);
