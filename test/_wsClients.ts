/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * Real-socket helpers shared by the WebSocketServer suites (websocket.test.ts,
 * websocketHardening.test.ts). A real server on an ephemeral port, real clients
 * doing a real upgrade over 127.0.0.1 - nothing here stands in for a socket.
 *
 * A helper, not a suite: run-all.ts never collects test/_*.ts.
 */
import net from "node:net";
import { randomUUID } from "node:crypto";
import { WebSocketServer } from "../packages/core/src/index.ts";

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export async function waitFor(condition: () => boolean, timeoutMs = 5000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (condition()) return true;
    await sleep(20);
  }
  return condition();
}

/** Start a real server on an ephemeral port and return it with that port. */
export async function startServer(): Promise<{ server: WebSocketServer; port: number }> {
  const server = new WebSocketServer({ port: 0 });
  await server.start();
  const address = (server as unknown as { server: net.Server }).server.address() as net.AddressInfo;
  return { server, port: address.port };
}

/** A real WebSocket client (Node's built-in) that records every message it receives. */
export interface RecordingClient {
  socket: WebSocket;
  received: Array<string | Buffer>;
  closed: boolean;
}

export async function connectClient(port: number, path = "/"): Promise<RecordingClient> {
  const socket = new WebSocket(`ws://127.0.0.1:${port}${path}`);
  socket.binaryType = "arraybuffer";
  const client: RecordingClient = { socket, received: [], closed: false };
  socket.addEventListener("message", (event) => {
    client.received.push(typeof event.data === "string" ? event.data : Buffer.from(event.data as ArrayBuffer));
  });
  socket.addEventListener("close", () => { client.closed = true; });
  await new Promise<void>((resolve, reject) => {
    socket.addEventListener("open", () => resolve(), { once: true });
    socket.addEventListener("error", () => reject(new Error(`could not connect to ${port}${path}`)), { once: true });
  });
  return client;
}

/**
 * A raw TCP client that completes the WebSocket handshake by hand and then
 * does whatever the test needs with the bare socket (never read, or vanish).
 */
export async function rawHandshake(port: number, path = "/"): Promise<net.Socket> {
  const socket = net.createConnection({ host: "127.0.0.1", port });
  await new Promise<void>((resolve) => socket.once("connect", () => resolve()));
  socket.write(
    `GET ${path} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
      `Sec-WebSocket-Key: ${Buffer.from(randomUUID().slice(0, 16)).toString("base64")}\r\nSec-WebSocket-Version: 13\r\n\r\n`,
  );
  await new Promise<void>((resolve) => {
    let head = "";
    const onData = (chunk: Buffer) => {
      head += chunk.toString("latin1");
      if (head.includes("\r\n\r\n")) { socket.off("data", onData); resolve(); }
    };
    socket.on("data", onData);
  });
  return socket;
}

/** The server-side id of the client that connected on `path`. */
export function clientIdOnPath(server: WebSocketServer, path: string): string | undefined {
  for (const [id, client] of server.getClients()) if (client.path === path) return id;
  return undefined;
}
