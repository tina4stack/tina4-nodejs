/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * TINA4_WS_MAX_CONNECTIONS (parity with tina4-python).
 * Run with: npx tsx test/websocketMaxConnections.test.ts
 *
 * Once a server holds that many open WebSocket connections (default 10000), the
 * next upgrade is answered "HTTP/1.1 503 Service Unavailable" before the
 * handshake; a connection that closes frees its slot. Covered on every server
 * path: WebSocketServer, a Router.websocket route (serveWebSocketRoute - the
 * integrated server's upgrade handler, used by the realtime mounts too) and the
 * dev-reload channel. Real sockets - no doubles.
 */
import net from "node:net";
import { createServer, type Server } from "node:http";
import { randomBytes } from "node:crypto";
import {
  WebSocketServer, Router, defaultRouter, serveWebSocketRoute, devReloadWs, wsRouteManager,
  maxConnections, atConnectionCap, DEFAULT_MAX_CONNECTIONS,
} from "../packages/core/src/index.ts";
import { exitOnceDrained } from "../packages/core/src/server.ts";

let pass = 0;
let fail = 0;
function assert(name: string, condition: boolean, detail = "") {
  if (condition) { console.log(`  \x1b[32mPASS\x1b[0m ${name}`); pass++; }
  else { console.log(`  \x1b[31mFAIL\x1b[0m ${name} ${detail}`); fail++; }
}

const CAP = 3;
const savedCap = process.env.TINA4_WS_MAX_CONNECTIONS;

/** Every socket a case opens; closed (and awaited) before the next case. */
const opened: net.Socket[] = [];

/** Send an upgrade request; resolves with the status line and the socket. */
async function upgrade(port: number, path: string): Promise<{ status: string; socket: net.Socket }> {
  const socket = net.createConnection({ host: "127.0.0.1", port });
  opened.push(socket);
  socket.on("error", () => { /* a refused socket may reset */ });
  await new Promise<void>((resolve, reject) => {
    socket.once("connect", () => resolve());
    socket.once("error", reject);
  });
  socket.write(`GET ${path} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
    `Sec-WebSocket-Key: ${randomBytes(16).toString("base64")}\r\nSec-WebSocket-Version: 13\r\n\r\n`);
  const status = await new Promise<string>((resolve) => {
    let head = "";
    const timer = setTimeout(() => resolve(head.split("\r\n")[0]), 5000);
    const done = () => { clearTimeout(timer); socket.off("data", onData); resolve(head.split("\r\n")[0]); };
    const onData = (chunk: Buffer) => { head += chunk.toString("latin1"); if (head.includes("\r\n")) done(); };
    socket.on("data", onData);
    socket.once("close", done);
  });
  return { status, socket };
}

async function closeAll(openCount: () => number): Promise<void> {
  for (const s of opened.splice(0)) s.destroy();
  const deadline = Date.now() + 5000;
  while (openCount() > 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
}

async function capCases(label: string, port: number, path: string, openCount: () => number): Promise<void> {
  process.env.TINA4_WS_MAX_CONNECTIONS = String(CAP);
  try {
    const held: net.Socket[] = [];
    let accepted = 0;
    for (let i = 0; i < CAP; i++) {
      const { status, socket } = await upgrade(port, path);
      if (status.includes(" 101 ")) accepted++;
      held.push(socket);
    }
    assert(`${label}: the first ${CAP} upgrades are accepted`, accepted === CAP, `accepted ${accepted}`);

    const over = await upgrade(port, path);
    assert(`${label}: the upgrade past the cap is answered 503`, over.status === "HTTP/1.1 503 Service Unavailable", JSON.stringify(over.status));

    held.pop()!.destroy();
    let freed = "";
    for (let i = 0; i < 50; i++) {
      freed = (await upgrade(port, path)).status;
      if (freed.includes(" 101 ")) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    assert(`${label}: a closed connection frees its slot`, freed.includes(" 101 "), JSON.stringify(freed));

    const again = await upgrade(port, path);
    assert(`${label}: the freed slot is counted once`, again.status === "HTTP/1.1 503 Service Unavailable", JSON.stringify(again.status));
  } finally {
    await closeAll(openCount);
  }

  delete process.env.TINA4_WS_MAX_CONNECTIONS;
  try {
    let accepted = 0;
    for (let i = 0; i < CAP + 2; i++) if ((await upgrade(port, path)).status.includes(" 101 ")) accepted++;
    assert(`${label}: upgrades under the default cap are accepted`, accepted === CAP + 2, `accepted ${accepted}`);
  } finally {
    await closeAll(openCount);
  }
}

console.log("=== WebSocket connection cap (TINA4_WS_MAX_CONNECTIONS) ===\n");

// --- maxConnections() ---
console.log("--- maxConnections ---");
{
  delete process.env.TINA4_WS_MAX_CONNECTIONS;
  assert("the default is 10000, as in tina4-python", maxConnections() === 10000 && DEFAULT_MAX_CONNECTIONS === 10000);
  process.env.TINA4_WS_MAX_CONNECTIONS = " 25 ";
  assert("a positive whole number is read from the environment", maxConnections() === 25);
  assert("atConnectionCap is true at the cap and false below it", atConnectionCap(25) && !atConnectionCap(24));
  const accepted = ["0", "-5", "abc", "1.5", ""].filter((v) => { process.env.TINA4_WS_MAX_CONNECTIONS = v; return maxConnections() !== 10000; });
  assert("NEGATIVE: a value that is not a positive whole number falls back to the default", accepted.length === 0, JSON.stringify(accepted));
  delete process.env.TINA4_WS_MAX_CONNECTIONS;
}

// --- 1. WebSocketServer ---
console.log("\n--- WebSocketServer ---");
{
  const server = new WebSocketServer({ port: 0 });
  await server.start();
  const port = ((server as unknown as { server: net.Server }).server.address() as net.AddressInfo).port;
  const clients = (server as unknown as { clients: Map<string, unknown> }).clients;
  await capCases("WebSocketServer", port, "/cap", () => clients.size);
  server.stop();
}

// --- 2. Router.websocket route (serveWebSocketRoute: the integrated server and the realtime mounts) ---
console.log("\n--- Router.websocket route ---");
let routeServer: Server;
{
  defaultRouter.clear();
  Router.websocket("/ws/cap", async () => { /* nothing to do */ });
  routeServer = createServer((_req, res) => { res.writeHead(426); res.end(); });
  routeServer.on("upgrade", (req, socket, head) => { if (!serveWebSocketRoute(req, socket as net.Socket, head)) socket.destroy(); });
  await new Promise<void>((r) => routeServer.listen(0, "127.0.0.1", r));
  await capCases("Router.websocket", (routeServer.address() as net.AddressInfo).port, "/ws/cap", () => wsRouteManager.size);
}

// --- 3. dev-reload channel (devReloadWs) ---
console.log("\n--- dev-reload channel ---");
{
  const srv = createServer((_req, res) => { res.writeHead(426); res.end(); });
  srv.on("upgrade", (req, socket, head) => { devReloadWs.handleUpgrade(req, socket as net.Socket, head); });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  await capCases("devReloadWs", (srv.address() as net.AddressInfo).port, "/__dev_reload", () => devReloadWs.size);
  devReloadWs.closeAll();
  srv.close();
}
routeServer.close();

if (savedCap !== undefined) process.env.TINA4_WS_MAX_CONNECTIONS = savedCap;
console.log(`\n${"=".repeat(50)}`);
console.log(`  Results: \x1b[32m${pass} passed\x1b[0m, \x1b[31m${fail} failed\x1b[0m`);
console.log(`${"=".repeat(50)}\n`);
exitOnceDrained(fail > 0 ? 1 : 0);
