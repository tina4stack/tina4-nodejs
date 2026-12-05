/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * TINA4_WS_MAX_FRAME_SIZE (parity with tina4-python and tina4-php).
 * Run with: npx tsx test/websocketFrameLimit.test.ts
 *
 * A WebSocket frame whose declared payload length is past the limit (default
 * 1 MiB), or a 64-bit length with the most significant bit set (RFC 6455
 * section 5.2), is refused on the frame HEADER, before the payload is waited
 * for: a warning is logged, that connection is closed and the server keeps
 * serving. Covered on every server path: WebSocketServer, a Router.websocket
 * route (serveWebSocketRoute - the integrated server's upgrade handler, which
 * the realtime mounts use too) and the dev-reload channel. Real sockets, real
 * frames - no doubles.
 */
import net from "node:net";
import { createServer, type Server } from "node:http";
import { randomBytes } from "node:crypto";
import {
  WebSocketServer, Router, defaultRouter, serveWebSocketRoute, devReloadWs,
  parseFrame, maxFrameSize, DEFAULT_MAX_FRAME_SIZE, FrameLengthError, buildFrame, OP_TEXT,
} from "../packages/core/src/index.ts";
import type { WebSocketConnection, WebSocketRouteHandler, WebSocketClient } from "../packages/core/src/index.ts";
import { exitOnceDrained } from "../packages/core/src/server.ts";

let pass = 0;
let fail = 0;
function assert(name: string, condition: boolean, detail = "") {
  if (condition) { console.log(`  \x1b[32mPASS\x1b[0m ${name}`); pass++; }
  else { console.log(`  \x1b[31mFAIL\x1b[0m ${name} ${detail}`); fail++; }
}

const MIB = 1048576;
const savedLimit = process.env.TINA4_WS_MAX_FRAME_SIZE;
delete process.env.TINA4_WS_MAX_FRAME_SIZE;

/** A masked client frame (RFC 6455 requires a client to mask), in the shortest length form. */
function clientFrame(opcode: number, payload: Buffer): Buffer {
  const mask = randomBytes(4);
  const len = payload.length;
  let head: Buffer;
  if (len < 126) head = Buffer.from([0x80 | opcode, 0x80 | len]);
  else if (len < 65536) { head = Buffer.from([0x80 | opcode, 0x80 | 126, 0, 0]); head.writeUInt16BE(len, 2); }
  else { head = Buffer.alloc(10); head[0] = 0x80 | opcode; head[1] = 0x80 | 127; head.writeBigUInt64BE(BigInt(len), 2); }
  const body = Buffer.alloc(len);
  for (let i = 0; i < len; i++) body[i] = payload[i] ^ mask[i % 4];
  return Buffer.concat([head, mask, body]);
}

/** A client text frame HEADER declaring `length` in the 64-bit form, with its mask - no payload follows. */
function header64(length: bigint): Buffer {
  const head = Buffer.alloc(14);
  head[0] = 0x81;
  head[1] = 0x80 | 127;
  head.writeBigUInt64BE(length, 2);
  head.write("MASK", 10, "latin1");
  return head;
}

/** A raw upgraded client that records the server's text frames and notices the close. */
interface RawClient { socket: net.Socket; messages: string[]; pongs: number; closed: boolean }

async function rawClient(port: number, path: string): Promise<RawClient> {
  const socket = net.createConnection({ host: "127.0.0.1", port });
  await new Promise<void>((r) => socket.once("connect", () => r()));
  const client: RawClient = { socket, messages: [], pongs: 0, closed: false };
  socket.on("close", () => { client.closed = true; });
  socket.on("error", () => { client.closed = true; });
  socket.write(`GET ${path} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
    `Sec-WebSocket-Key: ${randomBytes(16).toString("base64")}\r\nSec-WebSocket-Version: 13\r\n\r\n`);
  await new Promise<void>((resolve, reject) => {
    let head = Buffer.alloc(0);
    let frames = Buffer.alloc(0);
    let upgraded = false;
    socket.on("data", (chunk: Buffer) => {
      if (!upgraded) {
        head = Buffer.concat([head, chunk]);
        const end = head.indexOf("\r\n\r\n");
        if (end < 0) return;
        if (!head.subarray(0, 12).toString("latin1").includes("101")) { reject(new Error(head.toString("latin1"))); return; }
        upgraded = true;
        chunk = head.subarray(end + 4);
        resolve();
      }
      frames = Buffer.concat([frames, chunk]);
      for (let f = parseFrame(frames); f; f = parseFrame(frames)) {
        frames = frames.subarray(f.bytesConsumed);
        if (f.opcode === OP_TEXT) client.messages.push(f.payload.toString("utf-8"));
        if (f.opcode === 0xa) client.pongs++;
      }
    });
  });
  return client;
}

async function waitFor(condition: () => boolean, ms = 3000): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (condition()) return true;
    await new Promise((r) => setTimeout(r, 20));
  }
  return condition();
}

/**
 * The four cases against one server path. `echoes` paths answer a text message
 * with "echo:<bytes>"; the dev-reload channel only answers PING with PONG, which
 * is how it proves a frame was consumed and the connection is still open.
 */
async function frameLimitCases(label: string, port: number, path: string, echoes: boolean): Promise<void> {
  const delivered = async (c: RawClient, size: number, n: number) =>
    echoes ? waitFor(() => c.messages.includes(`echo:${size}`), 10000) : waitFor(() => c.pongs >= n, 10000);
  const sendProbe = (c: RawClient) => c.socket.write(echoes ? clientFrame(0x1, Buffer.from("still here")) : clientFrame(0x9, Buffer.from("p")));

  // (a) 1 MiB + 1 declared: closed on the header alone
  const a = await rawClient(port, path);
  a.socket.write(header64(BigInt(MIB + 1)));
  assert(`${label}: a header declaring 1 MiB + 1 closes the connection before any payload`, await waitFor(() => a.closed),
    "the server waited for an oversized frame");

  // (b) most significant bit set
  const b = await rawClient(port, path);
  b.socket.write(Buffer.concat([header64((1n << 63n) + 3n), Buffer.from("abc")]));
  assert(`${label}: a 64-bit length with the most significant bit set closes the connection`, await waitFor(() => b.closed),
    "the connection was left open");

  // the server keeps serving after both refusals
  const after = await rawClient(port, path);
  sendProbe(after);
  assert(`${label}: the server still serves a new connection after the refusals`,
    echoes ? await waitFor(() => after.messages.includes("echo:10")) : await waitFor(() => after.pongs >= 1));
  after.socket.destroy();

  // (c) exactly the default limit is still delivered, then the next message
  const c = await rawClient(port, path);
  c.socket.write(clientFrame(echoes ? 0x1 : 0x9, Buffer.alloc(echoes ? MIB : 125, 0x61)));
  if (!echoes) c.socket.write(clientFrame(0x2, Buffer.alloc(MIB, 0x61))); // a full 1 MiB frame on the drain-only channel
  sendProbe(c);
  assert(`${label}: a frame of exactly 1 MiB is still accepted, and the next message after it`,
    (await delivered(c, MIB, 2)) && (echoes ? await waitFor(() => c.messages.includes("echo:10")) : true) && !c.closed,
    `messages=${c.messages.length} pongs=${c.pongs} closed=${c.closed}`);
  c.socket.destroy();

  // (d) a lowered TINA4_WS_MAX_FRAME_SIZE: the limit passes, one byte more closes
  process.env.TINA4_WS_MAX_FRAME_SIZE = "200";
  try {
    const d = await rawClient(port, path);
    d.socket.write(clientFrame(0x2, Buffer.alloc(200, 0x62)));
    sendProbe(d);
    assert(`${label}: TINA4_WS_MAX_FRAME_SIZE=200 accepts a 200-byte frame`,
      (echoes ? await waitFor(() => d.messages.includes("echo:10")) : await waitFor(() => d.pongs >= 1)) && !d.closed);
    d.socket.destroy();

    const e = await rawClient(port, path);
    e.socket.write(clientFrame(0x2, Buffer.alloc(201, 0x63)));
    assert(`${label}: TINA4_WS_MAX_FRAME_SIZE=200 closes the connection on a 201-byte frame`, await waitFor(() => e.closed),
      "a 201-byte frame passed a 200-byte limit");
  } finally {
    delete process.env.TINA4_WS_MAX_FRAME_SIZE;
  }
}

console.log("=== WebSocket frame size limit (TINA4_WS_MAX_FRAME_SIZE) ===\n");

// --- maxFrameSize() and parseFrame() ---
console.log("--- maxFrameSize / parseFrame ---");
{
  assert("the default is 1 MiB, as in tina4-python and tina4-php", maxFrameSize() === MIB && DEFAULT_MAX_FRAME_SIZE === MIB);
  process.env.TINA4_WS_MAX_FRAME_SIZE = " 4096 ";
  assert("a positive whole number is read from the environment", maxFrameSize() === 4096);
  const rejected = ["0", "-5", "abc", "1.5", ""].filter((v) => { process.env.TINA4_WS_MAX_FRAME_SIZE = v; return maxFrameSize() !== MIB; });
  assert("NEGATIVE: a value that is not a positive whole number falls back to the default", rejected.length === 0, JSON.stringify(rejected));
  delete process.env.TINA4_WS_MAX_FRAME_SIZE;

  const thrown = (fn: () => unknown): Error | null => { try { fn(); return null; } catch (e) { return e as Error; } };
  const msb = thrown(() => parseFrame(Buffer.concat([header64((1n << 63n) + 3n), Buffer.from("abc")])));
  assert("parseFrame refuses a set most significant bit even with no size limit",
    msb instanceof FrameLengthError && msb.message === "WebSocket frame length has its most significant bit set", String(msb));
  const big = thrown(() => parseFrame(header64(201n), 200));
  assert("parseFrame refuses a declared length past the limit on the header alone",
    big instanceof FrameLengthError && big.message === "WebSocket frame payload of 201 bytes is past the 200-byte limit", String(big));
  let atLimit: ReturnType<typeof parseFrame> = null;
  const atLimitError = thrown(() => { atLimit = parseFrame(clientFrame(0x1, Buffer.alloc(200, 0x61)), 200); });
  assert("parseFrame does not refuse a frame of exactly the limit", atLimitError === null, String(atLimitError));
  assert("parseFrame accepts a frame of exactly the limit", atLimit !== null && atLimit.payload.length === 200);
  assert("parseFrame without a limit still returns null while the payload is incomplete", parseFrame(header64(201n)) === null);
}

// --- 1. WebSocketServer (processBuffer) ---
console.log("\n--- WebSocketServer ---");
{
  const server = new WebSocketServer({ port: 0 });
  server.on("message", (client: WebSocketClient, message: string | Buffer) => {
    client.socket.write(buildFrame(OP_TEXT, Buffer.from(`echo:${Buffer.byteLength(message)}`)));
  });
  await server.start();
  const port = ((server as unknown as { server: net.Server }).server.address() as net.AddressInfo).port;
  await frameLimitCases("WebSocketServer", port, "/", true);
  server.stop();
}

// --- 2. Router.websocket route (serveWebSocketRoute: the integrated server and the realtime mounts) ---
console.log("\n--- Router.websocket route ---");
let routeServer: Server;
{
  defaultRouter.clear();
  const handler: WebSocketRouteHandler = async (conn: WebSocketConnection, event, data) => {
    if (event === "message") conn.send(`echo:${Buffer.byteLength(String(data))}`);
  };
  Router.websocket("/ws/frame-limit", handler);
  routeServer = createServer((_req, res) => { res.writeHead(426); res.end(); });
  routeServer.on("upgrade", (req, socket, head) => { if (!serveWebSocketRoute(req, socket as net.Socket, head)) socket.destroy(); });
  await new Promise<void>((r) => routeServer.listen(0, "127.0.0.1", r));
  await frameLimitCases("Router.websocket", (routeServer.address() as net.AddressInfo).port, "/ws/frame-limit", true);
}

// --- 3. dev-reload channel (devReloadWs) ---
console.log("\n--- dev-reload channel ---");
{
  const srv = createServer((_req, res) => { res.writeHead(426); res.end(); });
  srv.on("upgrade", (req, socket, head) => { devReloadWs.handleUpgrade(req, socket as net.Socket, head); });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  await frameLimitCases("devReloadWs", (srv.address() as net.AddressInfo).port, "/__dev_reload", false);
  devReloadWs.closeAll();
  srv.close();
}
routeServer.close();

if (savedLimit !== undefined) process.env.TINA4_WS_MAX_FRAME_SIZE = savedLimit;
console.log(`\n${"=".repeat(50)}`);
console.log(`  Results: \x1b[32m${pass} passed\x1b[0m, \x1b[31m${fail} failed\x1b[0m`);
console.log(`${"=".repeat(50)}\n`);
exitOnceDrained(fail > 0 ? 1 : 0);
