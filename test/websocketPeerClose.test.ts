/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * A WebSocket connection is released when the peer closes its side.
 * Run with: npx tsx test/websocketPeerClose.test.ts
 *
 * A client that ends its TCP side without sending a close frame must have the
 * server close its side too and drop the connection from its count, on every
 * server path: WebSocketServer, a Router.websocket route (serveWebSocketRoute)
 * and the dev-reload channel. A connection whose peer stays is kept. Real
 * sockets - no doubles.
 */
import net from "node:net";
import { createServer, type Server } from "node:http";
import { randomBytes } from "node:crypto";
import {
  WebSocketServer, Router, defaultRouter, serveWebSocketRoute, devReloadWs, wsRouteManager,
} from "../packages/core/src/index.ts";
import { exitOnceDrained } from "../packages/core/src/server.ts";

let pass = 0;
let fail = 0;
function assert(name: string, condition: boolean, detail = "") {
  if (condition) { console.log(`  \x1b[32mPASS\x1b[0m ${name}`); pass++; }
  else { console.log(`  \x1b[31mFAIL\x1b[0m ${name} ${detail}`); fail++; }
}

interface Peer { socket: net.Socket; ended: boolean; closed: boolean }

async function upgraded(port: number, path: string): Promise<Peer> {
  const socket = net.createConnection({ host: "127.0.0.1", port, allowHalfOpen: true });
  const peer: Peer = { socket, ended: false, closed: false };
  socket.on("end", () => { peer.ended = true; });
  socket.on("close", () => { peer.closed = true; });
  socket.on("error", () => { /* reset by the server is fine */ });
  await new Promise<void>((r) => socket.once("connect", () => r()));
  socket.write(`GET ${path} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
    `Sec-WebSocket-Key: ${randomBytes(16).toString("base64")}\r\nSec-WebSocket-Version: 13\r\n\r\n`);
  await new Promise<void>((resolve, reject) => {
    let head = "";
    const timer = setTimeout(() => reject(new Error("no handshake answer")), 5000);
    const onData = (chunk: Buffer) => {
      head += chunk.toString("latin1");
      if (head.includes("\r\n\r\n")) { clearTimeout(timer); socket.off("data", onData); resolve(); }
    };
    socket.on("data", onData);
  });
  return peer;
}

async function waitFor(condition: () => boolean, ms = 3000): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (condition()) return true;
    await new Promise((r) => setTimeout(r, 20));
  }
  return condition();
}

async function peerCloseCases(label: string, port: number, path: string, openCount: () => number): Promise<void> {
  const stays = await upgraded(port, path);
  const leaves = await upgraded(port, path);
  assert(`${label}: both connections are counted`, await waitFor(() => openCount() === 2), `count ${openCount()}`);

  leaves.socket.end(); // FIN, no close frame
  assert(`${label}: the server closes its side when the peer closes its side`, await waitFor(() => leaves.ended || leaves.closed),
    "the server kept its side open");
  assert(`${label}: the connection leaves the count`, await waitFor(() => openCount() === 1), `count ${openCount()}`);
  assert(`${label}: NEGATIVE: a connection whose peer stays is kept`, !stays.ended && !stays.closed && openCount() === 1);

  stays.socket.destroy();
  await waitFor(() => openCount() === 0);
}

console.log("=== WebSocket connection released when the peer closes its side ===\n");

console.log("--- WebSocketServer ---");
{
  const server = new WebSocketServer({ port: 0 });
  await server.start();
  const port = ((server as unknown as { server: net.Server }).server.address() as net.AddressInfo).port;
  const clients = (server as unknown as { clients: Map<string, unknown> }).clients;
  await peerCloseCases("WebSocketServer", port, "/", () => clients.size);
  server.stop();
}

console.log("\n--- Router.websocket route ---");
let routeServer: Server;
{
  defaultRouter.clear();
  Router.websocket("/ws/peer", async () => { /* nothing to do */ });
  routeServer = createServer((_req, res) => { res.writeHead(426); res.end(); });
  routeServer.on("upgrade", (req, socket, head) => { if (!serveWebSocketRoute(req, socket as net.Socket, head)) socket.destroy(); });
  await new Promise<void>((r) => routeServer.listen(0, "127.0.0.1", r));
  await peerCloseCases("Router.websocket", (routeServer.address() as net.AddressInfo).port, "/ws/peer", () => wsRouteManager.size);
}

console.log("\n--- dev-reload channel ---");
{
  const srv = createServer((_req, res) => { res.writeHead(426); res.end(); });
  srv.on("upgrade", (req, socket, head) => { devReloadWs.handleUpgrade(req, socket as net.Socket, head); });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  await peerCloseCases("devReloadWs", (srv.address() as net.AddressInfo).port, "/__dev_reload", () => devReloadWs.size);
  devReloadWs.closeAll();
  srv.close();
}
routeServer.close();

console.log(`\n${"=".repeat(50)}`);
console.log(`  Results: \x1b[32m${pass} passed\x1b[0m, \x1b[31m${fail} failed\x1b[0m`);
console.log(`${"=".repeat(50)}\n`);
exitOnceDrained(fail > 0 ? 1 : 0);
