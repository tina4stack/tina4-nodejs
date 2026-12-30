/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * Unit tests for the WebSocket module (Phase 5).
 * Run with: npx tsx test/websocket.test.ts
 *
 * Frame/handshake helpers are pure functions, tested directly. Everything that
 * touches a connection (the client registry, rooms, room delivery, sendJson)
 * runs over REAL sockets: a real server on 127.0.0.1 and real clients doing a
 * real upgrade. No test doubles.
 */
import { createServer } from "node:http";
import { createConnection } from "node:net";
import { randomBytes } from "node:crypto";
import {
  WebSocketServer,
  Router,
  defaultRouter,
  serveWebSocketRoute,
  computeAcceptKey,
  parseUpgradeHeaders,
  buildFrame,
  parseFrame,
  OP_TEXT,
  OP_BINARY,
  OP_CLOSE,
  OP_PING,
  OP_PONG,
  CLOSE_NORMAL,
  CLOSE_PROTOCOL_ERROR,
} from "../packages/core/src/index.ts";
import type {
  WebSocketConnection,
  WebSocketRouteHandler,
} from "../packages/core/src/index.ts";
import { exitOnceDrained } from "../packages/core/src/server.ts";
import { waitFor, startServer, connectClient, clientIdOnPath } from "./_wsClients.ts";
import type { RecordingClient } from "./_wsClients.ts";

let pass = 0;
let fail = 0;

function assert(name: string, condition: boolean, detail = "") {
  if (condition) {
    console.log(`  \x1b[32mPASS\x1b[0m ${name}`);
    pass++;
  } else {
    console.log(`  \x1b[31mFAIL\x1b[0m ${name} ${detail}`);
    fail++;
  }
}

console.log("=== WebSocket Tests ===\n");

// --- Handshake Key Computation ---
console.log("--- Handshake Key Computation ---");

// Test vector from RFC 6455 Section 4.2.2
const testKey = "dGhlIHNhbXBsZSBub25jZQ==";
const expectedAccept = "s3pPLMBiTxaQ9kYGzzhZRbK+xOo=";
const accept = computeAcceptKey(testKey);
assert("computeAcceptKey produces correct RFC 6455 value", accept === expectedAccept);

const key2 = computeAcceptKey("x3JJHMbDL1EzLkh9GBhXDw==");
assert("computeAcceptKey produces non-empty base64", key2.length > 0 && key2.endsWith("="));

const key3 = computeAcceptKey("anotherKey");
assert("different keys produce different accepts", key3 !== accept);

// --- Header Parsing ---
console.log("\n--- Header Parsing ---");

const rawHeaders = [
  "GET /ws HTTP/1.1",
  "Host: localhost:8080",
  "Upgrade: websocket",
  "Connection: Upgrade",
  "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
  "Sec-WebSocket-Version: 13",
  "",
  "",
].join("\r\n");

const headers = parseUpgradeHeaders(rawHeaders);
assert("parsed method is GET", headers["_method"] === "GET");
assert("parsed path is /ws", headers["_path"] === "/ws");
assert("parsed upgrade header", headers["upgrade"] === "websocket");
assert("parsed websocket key", headers["sec-websocket-key"] === "dGhlIHNhbXBsZSBub25jZQ==");
assert("parsed websocket version", headers["sec-websocket-version"] === "13");

// --- Frame Building (small payload) ---
console.log("\n--- Frame Building ---");

const smallPayload = Buffer.from("Hello", "utf-8");
const smallFrame = buildFrame(OP_TEXT, smallPayload);
assert("small frame starts with FIN + TEXT opcode", (smallFrame[0] & 0xff) === 0x81);
assert("small frame has correct length byte", smallFrame[1] === 5);
assert("small frame payload matches", smallFrame.subarray(2).toString("utf-8") === "Hello");

// --- Frame Building (medium payload, 126-byte extended) ---
const medPayload = Buffer.alloc(200, 0x41); // 200 bytes of 'A'
const medFrame = buildFrame(OP_TEXT, medPayload);
assert("medium frame uses 126 extended length", medFrame[1] === 126);
const medLen = medFrame.readUInt16BE(2);
assert("medium frame extended length is 200", medLen === 200);

// --- Frame Building (binary) ---
const binPayload = Buffer.from([0x00, 0x01, 0x02, 0x03]);
const binFrame = buildFrame(OP_BINARY, binPayload);
assert("binary frame has BINARY opcode", (binFrame[0] & 0x0f) === OP_BINARY);

// --- Frame Parsing (unmasked, small) ---
console.log("\n--- Frame Parsing ---");

const parsed = parseFrame(smallFrame);
assert("parsed small frame is not null", parsed !== null);
assert("parsed frame has fin=true", parsed!.fin === true);
assert("parsed frame has TEXT opcode", parsed!.opcode === OP_TEXT);
assert("parsed frame payload is Hello", parsed!.payload.toString("utf-8") === "Hello");
assert("parsed frame bytesConsumed correct", parsed!.bytesConsumed === smallFrame.length);

// --- Frame Parsing (masked, simulating client frame) ---
console.log("\n--- Masked Frame Parsing ---");

// Build a masked frame manually
const maskKey = Buffer.from([0x37, 0xfa, 0x21, 0x3d]);
const rawPayload = Buffer.from("Hi", "utf-8");
const maskedPayload = Buffer.alloc(rawPayload.length);
for (let i = 0; i < rawPayload.length; i++) {
  maskedPayload[i] = rawPayload[i] ^ maskKey[i % 4];
}

const maskedFrame = Buffer.alloc(2 + 4 + rawPayload.length);
maskedFrame[0] = 0x81; // FIN + TEXT
maskedFrame[1] = 0x80 | rawPayload.length; // MASKED + length
maskKey.copy(maskedFrame, 2);
maskedPayload.copy(maskedFrame, 6);

const parsedMasked = parseFrame(maskedFrame);
assert("masked frame parsed correctly", parsedMasked !== null);
assert("masked frame unmasked to 'Hi'", parsedMasked!.payload.toString("utf-8") === "Hi");

// --- Frame Round-trip ---
console.log("\n--- Frame Round-trip ---");

const testMessages = ["", "a", "Hello, World!", "Unicode: \u00e9\u00e8\u00ea"];
for (const msg of testMessages) {
  const payload = Buffer.from(msg, "utf-8");
  const frame = buildFrame(OP_TEXT, payload);
  const p = parseFrame(frame);
  assert(`round-trip: "${msg}"`, p !== null && p.payload.toString("utf-8") === msg);
}

// --- Incomplete Frame ---
const incomplete = Buffer.from([0x81]); // Only 1 byte
const parsedIncomplete = parseFrame(incomplete);
assert("incomplete frame returns null", parsedIncomplete === null);

// --- WebSocketServer API ---
console.log("\n--- WebSocketServer API ---");

const wss = new WebSocketServer({ port: 0 });
// Behavioural: a freshly constructed server has wired up its client map, room
// state, and backplane identity — not merely "returned a value".
assert(
  "WebSocketServer constructor wires empty client/room/backplane state",
  wss.getClients() instanceof Map &&
    wss.getClients().size === 0 &&
    wss.roomCount("any") === 0 &&
    typeof wss.instanceId === "string" &&
    wss.instanceId.length > 0,
);

const onResult = wss.on("open", () => {});
assert("on() returns WebSocketServer (chaining)", onResult === wss);

// Behavioural: getClients() is the live client registry. Connect a REAL client
// to a REAL server and prove the map reflects it by id, path and size, then
// close it and prove the close path takes it out again.
{
  const { server, port } = await startServer();
  const before = server.getClients().size;
  const probe = await connectClient(port, "/api-probe");
  await waitFor(() => server.getClients().size === 1);
  const id = clientIdOnPath(server, "/api-probe");
  const clients = server.getClients();
  assert(
    "getClients reflects a connected client by id + size",
    id !== undefined && clients.get(id)?.id === id && clients.get(id)?.path === "/api-probe" &&
      clients.size === 1 && before === 0,
  );
  probe.socket.close();
  assert("getClients is empty again after the client closes",
    (await waitFor(() => server.getClients().size === 0)) && probe.closed);
  server.stop();
}

// --- Close Frame ---
console.log("\n--- Close Frame ---");

const closePayload = Buffer.from([0x03, 0xe8]); // 1000 = normal close
const closeFrame = buildFrame(OP_CLOSE, closePayload);
const parsedClose = parseFrame(closeFrame);
assert("close frame has CLOSE opcode", parsedClose!.opcode === OP_CLOSE);
assert("close frame payload has code 1000", parsedClose!.payload.readUInt16BE(0) === 1000);

// --- Ping/Pong Frames ---
console.log("\n--- Ping/Pong Frames ---");

const pingFrame = buildFrame(OP_PING, Buffer.alloc(0));
const parsedPing = parseFrame(pingFrame);
assert("ping frame has PING opcode", parsedPing!.opcode === OP_PING);

const pongFrame = buildFrame(OP_PONG, Buffer.from("pong-data"));
const parsedPong = parseFrame(pongFrame);
assert("pong frame has PONG opcode", parsedPong!.opcode === OP_PONG);
assert("pong frame has payload", parsedPong!.payload.toString("utf-8") === "pong-data");

// --- Constants ---
console.log("\n--- Constants ---");

assert("OP_TEXT is 0x1", OP_TEXT === 0x1);
assert("OP_BINARY is 0x2", OP_BINARY === 0x2);
assert("OP_CLOSE is 0x8", OP_CLOSE === 0x8);
assert("CLOSE_NORMAL is 1000", CLOSE_NORMAL === 1000);
assert("CLOSE_PROTOCOL_ERROR is 1002", CLOSE_PROTOCOL_ERROR === 1002);

// --- Extended Payload: 16-bit length ---
console.log("\n--- Extended Payload: 16-bit length ---");

const payload200 = Buffer.alloc(200, 0x42); // 200 bytes of 'B'
const frame200 = buildFrame(OP_TEXT, payload200);
const parsed200 = parseFrame(frame200);
assert("16-bit frame parsed correctly", parsed200 !== null);
assert("16-bit frame payload length is 200", parsed200!.payload.length === 200);
assert("16-bit frame payload content correct", parsed200!.payload[0] === 0x42 && parsed200!.payload[199] === 0x42);
assert("16-bit frame fin is true", parsed200!.fin === true);
assert("16-bit frame opcode is TEXT", parsed200!.opcode === OP_TEXT);

// --- Extended Payload: 64-bit length ---
console.log("\n--- Extended Payload: 64-bit length ---");

const payload70k = Buffer.alloc(70000, 0x43); // 70000 bytes of 'C'
const frame70k = buildFrame(OP_BINARY, payload70k);
assert("64-bit frame uses 127 extended length byte", frame70k[1] === 127);

const parsed70k = parseFrame(frame70k);
assert("64-bit frame parsed correctly", parsed70k !== null);
assert("64-bit frame payload length is 70000", parsed70k!.payload.length === 70000);
assert("64-bit frame payload content correct", parsed70k!.payload[0] === 0x43 && parsed70k!.payload[69999] === 0x43);
assert("64-bit frame opcode is BINARY", parsed70k!.opcode === OP_BINARY);

// --- Close codes ---
console.log("\n--- Close codes ---");

// 1000 - Normal
const closeNormal = Buffer.alloc(2);
closeNormal.writeUInt16BE(1000, 0);
const closeNormalFrame = buildFrame(OP_CLOSE, closeNormal);
const parsedCloseNormal = parseFrame(closeNormalFrame);
assert("close 1000 (normal) round-trips", parsedCloseNormal!.payload.readUInt16BE(0) === 1000);

// 1001 - Going Away
const closeGoingAway = Buffer.alloc(2);
closeGoingAway.writeUInt16BE(1001, 0);
const closeGAFrame = buildFrame(OP_CLOSE, closeGoingAway);
const parsedCloseGA = parseFrame(closeGAFrame);
assert("close 1001 (going away) round-trips", parsedCloseGA!.payload.readUInt16BE(0) === 1001);

// 1002 - Protocol Error
const closeProto = Buffer.alloc(2);
closeProto.writeUInt16BE(1002, 0);
const closeProtoFrame = buildFrame(OP_CLOSE, closeProto);
const parsedCloseProto = parseFrame(closeProtoFrame);
assert("close 1002 (protocol error) round-trips", parsedCloseProto!.payload.readUInt16BE(0) === 1002);

// Close with reason text
const closeWithReason = Buffer.alloc(2 + Buffer.byteLength("Server shutting down"));
closeWithReason.writeUInt16BE(1001, 0);
closeWithReason.write("Server shutting down", 2, "utf-8");
const closeReasonFrame = buildFrame(OP_CLOSE, closeWithReason);
const parsedCloseReason = parseFrame(closeReasonFrame);
assert("close with reason preserves code", parsedCloseReason!.payload.readUInt16BE(0) === 1001);
assert("close with reason preserves text", parsedCloseReason!.payload.subarray(2).toString("utf-8") === "Server shutting down");

// --- Multiple opcodes ---
console.log("\n--- Multiple opcodes ---");

// OP_CONTINUATION
const contFrame = buildFrame(0x0, Buffer.from("continuation"));
const parsedCont = parseFrame(contFrame);
assert("continuation frame opcode is 0x0", parsedCont!.opcode === 0x0);

// OP_PING with data
const pingData = Buffer.from("ping-payload");
const pingFrame2 = buildFrame(OP_PING, pingData);
const parsedPing2 = parseFrame(pingFrame2);
assert("ping with data round-trips", parsedPing2!.payload.toString("utf-8") === "ping-payload");
assert("ping opcode is 0x9", parsedPing2!.opcode === 0x9);

// OP_PONG with data
const pongData = Buffer.from("pong-payload");
const pongFrame2 = buildFrame(OP_PONG, pongData);
const parsedPong2 = parseFrame(pongFrame2);
assert("pong with data round-trips", parsedPong2!.payload.toString("utf-8") === "pong-payload");
assert("pong opcode is 0xa", parsedPong2!.opcode === 0xa);

// --- FIN flag ---
console.log("\n--- FIN flag ---");

const noFinFrame = buildFrame(OP_TEXT, Buffer.from("partial"), false);
const parsedNoFin = parseFrame(noFinFrame);
assert("non-FIN frame has fin=false", parsedNoFin!.fin === false);
assert("non-FIN frame still has correct payload", parsedNoFin!.payload.toString("utf-8") === "partial");

const finFrame = buildFrame(OP_TEXT, Buffer.from("complete"), true);
const parsedFin = parseFrame(finFrame);
assert("FIN frame has fin=true", parsedFin!.fin === true);

// --- Empty payload frames ---
console.log("\n--- Empty payload ---");

const emptyTextFrame = buildFrame(OP_TEXT, Buffer.alloc(0));
const parsedEmpty = parseFrame(emptyTextFrame);
assert("empty payload frame parses", parsedEmpty !== null);
assert("empty payload has length 0", parsedEmpty!.payload.length === 0);

const emptyPingFrame = buildFrame(OP_PING, Buffer.alloc(0));
const parsedEmptyPing = parseFrame(emptyPingFrame);
assert("empty ping frame parses", parsedEmptyPing !== null);

// --- Exactly 125 bytes (max small payload) ---
console.log("\n--- Boundary payload sizes ---");

const payload125 = Buffer.alloc(125, 0x44);
const frame125 = buildFrame(OP_TEXT, payload125);
assert("125-byte payload uses small length encoding", frame125[1] === 125);
const parsed125 = parseFrame(frame125);
assert("125-byte payload round-trips", parsed125!.payload.length === 125);

const payload126 = Buffer.alloc(126, 0x45);
const frame126 = buildFrame(OP_TEXT, payload126);
assert("126-byte payload uses 16-bit extended length", frame126[1] === 126);
const parsed126 = parseFrame(frame126);
assert("126-byte payload round-trips", parsed126!.payload.length === 126);

const payload65535 = Buffer.alloc(65535, 0x46);
const frame65535 = buildFrame(OP_TEXT, payload65535);
assert("65535-byte payload uses 16-bit extended length", frame65535[1] === 126);

const payload65536 = Buffer.alloc(65536, 0x47);
const frame65536 = buildFrame(OP_TEXT, payload65536);
assert("65536-byte payload uses 64-bit extended length", frame65536[1] === 127);

// --- Truncated extended frames ---
console.log("\n--- Truncated frames ---");

// 16-bit extended but only 3 bytes available
const trunc16 = Buffer.from([0x81, 126, 0x00]); // missing second byte of length
const parsedTrunc16 = parseFrame(trunc16);
assert("truncated 16-bit frame returns null", parsedTrunc16 === null);

// 64-bit extended but only 5 bytes available
const trunc64 = Buffer.from([0x81, 127, 0x00, 0x00, 0x00]); // missing rest of 8-byte length
const parsedTrunc64 = parseFrame(trunc64);
assert("truncated 64-bit frame returns null", parsedTrunc64 === null);

// --- WebSocket Rooms ---
console.log("\n--- WebSocket Rooms ---");

// Every case below that needs a member stands up a REAL WebSocketServer on an
// ephemeral port and connects REAL clients over 127.0.0.1 (a real upgrade, a
// real client id from the server). Room calls are made against those ids and
// delivery is read from what each client actually received.

/** A real server with one real client per path; `done()` closes all of it. */
async function liveServer(paths: string[]): Promise<{
  server: WebSocketServer;
  clients: RecordingClient[];
  ids: string[];
  done: () => Promise<void>;
}> {
  const { server, port } = await startServer();
  const clients: RecordingClient[] = [];
  for (const path of paths) clients.push(await connectClient(port, path));
  await waitFor(() => server.getClients().size === paths.length);
  const ids = paths.map((path) => clientIdOnPath(server, path)!);
  const done = async () => {
    for (const client of clients) client.socket.close();
    await waitFor(() => clients.every((c) => c.closed));
    server.stop();
  };
  return { server, clients, ids, done };
}

/**
 * Push a sentinel to `client` through the server and wait for it. TCP keeps
 * order, so anything the server sent before the sentinel has arrived by then:
 * this is how "nothing was sent" is proven without a fixed sleep.
 */
async function drained(server: WebSocketServer, id: string, client: RecordingClient): Promise<boolean> {
  const marker = `sentinel-${randomBytes(4).toString("hex")}`;
  server.sendTo(id, marker);
  const arrived = await waitFor(() => client.received.includes(marker));
  client.received.splice(client.received.indexOf(marker), 1);
  return arrived;
}

const count = (client: RecordingClient, message: string): number =>
  client.received.filter((m) => m === message).length;

// getRoomConnections returns empty array for unknown room
{
  const s = new WebSocketServer({ port: 0 });
  const conns = s.getRoomConnections("chat");
  assert("getRoomConnections returns [] for unknown room", Array.isArray(conns) && conns.length === 0);
}

// roomCount returns 0 for unknown room
{
  const s = new WebSocketServer({ port: 0 });
  assert("roomCount returns 0 for unknown room", s.roomCount("chat") === 0);
}

// joinRoom adds client to room
{
  const live = await liveServer(["/c1"]);
  live.server.joinRoom(live.ids[0], "chat");
  assert("joinRoom: client appears in room", live.server.getRoomConnections("chat").includes(live.ids[0]));
  await live.done();
}

// roomCount reflects membership
{
  const live = await liveServer(["/c1", "/c2"]);
  live.server.joinRoom(live.ids[0], "chat");
  live.server.joinRoom(live.ids[1], "chat");
  assert("roomCount is 2 after two joins", live.server.roomCount("chat") === 2);
  await live.done();
}

// joinRoom is idempotent
{
  const live = await liveServer(["/c1"]);
  live.server.joinRoom(live.ids[0], "chat");
  live.server.joinRoom(live.ids[0], "chat");
  assert("joinRoom idempotent: roomCount stays 1", live.server.roomCount("chat") === 1);
  await live.done();
}

// leaveRoom removes client from room
{
  const live = await liveServer(["/c1"]);
  live.server.joinRoom(live.ids[0], "chat");
  live.server.leaveRoom(live.ids[0], "chat");
  assert("leaveRoom: client removed from room", !live.server.getRoomConnections("chat").includes(live.ids[0]));
  await live.done();
}

// leaveRoom on non-member is no-op
{
  const s = new WebSocketServer({ port: 0 });
  s.leaveRoom("nobody", "chat");
  assert("leaveRoom on non-member: no error", s.roomCount("chat") === 0);
}

// getClientRooms returns room names for a client
{
  const live = await liveServer(["/c1"]);
  live.server.joinRoom(live.ids[0], "chat");
  live.server.joinRoom(live.ids[0], "sports");
  const rooms = live.server.getClientRooms(live.ids[0]);
  assert("getClientRooms returns both rooms",
    rooms.includes("chat") && rooms.includes("sports") && rooms.length === 2);
  await live.done();
}

// getClientRooms returns [] for unknown client
{
  const s = new WebSocketServer({ port: 0 });
  assert("getClientRooms returns [] for unknown client",
    Array.isArray(s.getClientRooms("ghost")) && s.getClientRooms("ghost").length === 0);
}

// client can be in multiple rooms
{
  const live = await liveServer(["/c1"]);
  live.server.joinRoom(live.ids[0], "room-a");
  live.server.joinRoom(live.ids[0], "room-b");
  live.server.joinRoom(live.ids[0], "room-c");
  assert("client can join 3 rooms", live.server.getClientRooms(live.ids[0]).length === 3);
  await live.done();
}

// multiple clients in same room
{
  const live = await liveServer(["/c1", "/c2", "/c3"]);
  for (const id of live.ids) live.server.joinRoom(id, "lobby");
  const conns = live.server.getRoomConnections("lobby");
  assert("3 clients in same room", live.ids.every((id) => conns.includes(id)) && conns.length === 3);
  await live.done();
}

// room is empty after last member leaves
{
  const live = await liveServer(["/c1"]);
  live.server.joinRoom(live.ids[0], "quiet");
  live.server.leaveRoom(live.ids[0], "quiet");
  assert("room is empty after last member leaves", live.server.roomCount("quiet") === 0);
  await live.done();
}

// broadcastToRoom sends to all room members
{
  const live = await liveServer(["/c1", "/c2", "/c3"]);
  const [c1, c2, c3] = live.clients;
  live.server.joinRoom(live.ids[0], "vip");
  live.server.joinRoom(live.ids[1], "vip");
  live.server.broadcastToRoom("vip", "hello");
  await waitFor(() => c1.received.includes("hello") && c2.received.includes("hello"));
  assert("broadcastToRoom sends to room members",
    (await drained(live.server, live.ids[0], c1)) && (await drained(live.server, live.ids[1], c2)) &&
      count(c1, "hello") === 1 && count(c2, "hello") === 1,
    JSON.stringify([c1.received, c2.received]));
  assert("broadcastToRoom skips the connected non-member",
    (await drained(live.server, live.ids[2], c3)) && c3.received.length === 0, JSON.stringify(c3.received));
  await live.done();
}

// broadcastToRoom does not send to non-members
{
  const live = await liveServer(["/c1", "/c2"]);
  const [c1, c2] = live.clients;
  live.server.joinRoom(live.ids[0], "vip");
  // c2 not in room
  live.server.broadcastToRoom("vip", "hello");
  await waitFor(() => c1.received.includes("hello"));
  assert("broadcastToRoom does not send to non-members",
    (await drained(live.server, live.ids[1], c2)) && c2.received.length === 0, JSON.stringify(c2.received));
  await live.done();
}

// broadcastToRoom with exclude list
{
  const live = await liveServer(["/c1", "/c2"]);
  const [c1, c2] = live.clients;
  live.server.joinRoom(live.ids[0], "room");
  live.server.joinRoom(live.ids[1], "room");
  live.server.broadcastToRoom("room", "msg", [live.ids[0]]);
  await waitFor(() => c2.received.includes("msg"));
  assert("broadcastToRoom excludes specified client",
    (await drained(live.server, live.ids[0], c1)) && count(c1, "msg") === 0 && count(c2, "msg") === 1,
    JSON.stringify([c1.received, c2.received]));
  await live.done();
}

// broadcastToRoom to empty room is no-op
{
  const live = await liveServer(["/c1"]);
  const [c1] = live.clients;
  let threw = false;
  try {
    live.server.broadcastToRoom("ghost-room", "hello");
  } catch {
    threw = true;
  }
  assert("broadcastToRoom on empty room is no-op",
    !threw && (await drained(live.server, live.ids[0], c1)) && c1.received.length === 0, JSON.stringify(c1.received));
  await live.done();
}

// rooms are cleaned up when client leaves all rooms
{
  const live = await liveServer(["/c1"]);
  live.server.joinRoom(live.ids[0], "a");
  live.server.joinRoom(live.ids[0], "b");
  live.server.leaveRoom(live.ids[0], "a");
  live.server.leaveRoom(live.ids[0], "b");
  assert("client has no rooms after leaving all", live.server.getClientRooms(live.ids[0]).length === 0);
  await live.done();
}

// a client that closes its connection leaves every room it was in
{
  const live = await liveServer(["/c1", "/c2"]);
  const [c1, c2] = live.clients;
  live.server.joinRoom(live.ids[0], "a");
  live.server.joinRoom(live.ids[0], "b");
  live.server.joinRoom(live.ids[1], "a");
  c1.socket.close();
  await waitFor(() => c1.closed && live.server.getClients().size === 1);
  assert("closing a connection removes it from every room",
    !live.server.getRoomConnections("a").includes(live.ids[0]) && live.server.roomCount("b") === 0 &&
      live.server.getClientRooms(live.ids[0]).length === 0,
    JSON.stringify({ a: live.server.getRoomConnections("a"), b: live.server.getRoomConnections("b") }));
  live.server.broadcastToRoom("a", "after-close");
  assert("NEGATIVE: the member that stayed still gets room traffic",
    (await waitFor(() => c2.received.includes("after-close"))) && live.server.getRoomConnections("a").includes(live.ids[1]));
  await live.done();
}

// --- WebSocketConnection.sendJson over a LIVE connection (real send path) ---
//
// sendJson on the REAL framework WebSocketConnection (built by
// createRouteConnection in websocket.ts) calls send(JSON.stringify(data)),
// which writes a server->client TEXT frame on the raw socket. These cases stand
// up a live integrated-server WS route (serveWebSocketRoute, the exact entry
// server.ts wires into its `upgrade` event), connect a real client socket,
// have the route's open handler call the real conn.sendJson(...), then assert
// against the bytes the client actually receives — decoded via the framework's
// own parseFrame. No mocks, no in-test stub, no self-built object.
console.log("\n--- WebSocketConnection.sendJson (live connection) ---");

{
  // Register one WS route per payload shape. The open handler exercises the
  // REAL conn.sendJson; the chosen payload is what the client must receive.
  const makeRoute = (path: string, payload: unknown): void => {
    const handler: WebSocketRouteHandler = async (conn: WebSocketConnection, event) => {
      if (event === "open") conn.sendJson(payload);
    };
    Router.websocket(path, handler);
  };

  defaultRouter.clear();
  makeRoute("/ws/json-object", { hello: "world", n: 42 });
  makeRoute("/ws/json-array", [1, 2, 3]);
  makeRoute("/ws/json-null", null);

  const srv = createServer((_req, res) => {
    res.writeHead(426);
    res.end("Upgrade Required");
  });
  // Wire EXACTLY as server.ts does: user WS routes go through serveWebSocketRoute.
  srv.on("upgrade", (req, socket, head) => {
    if (serveWebSocketRoute(req, socket, head)) return;
    try {
      socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
      socket.destroy();
    } catch {
      /* gone */
    }
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const livePort = (srv.address() as { port: number }).port;

  /**
   * Open a real WS connection to `path`, complete the RFC 6455 handshake, then
   * resolve with the FIRST server-sent frame's decoded TEXT payload (the bytes
   * the client received, parsed by the framework's own parseFrame). Returns
   * null on timeout / no frame.
   */
  function receiveFirstFrame(path: string, timeoutMs = 4000): Promise<string | null> {
    return new Promise((resolve) => {
      const key = randomBytes(16).toString("base64");
      const sock = createConnection({ host: "127.0.0.1", port: livePort }, () => {
        sock.write(
          `GET ${path} HTTP/1.1\r\nHost: 127.0.0.1:${livePort}\r\n` +
            `Upgrade: websocket\r\nConnection: Upgrade\r\n` +
            `Sec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`,
        );
      });
      let buf = Buffer.alloc(0);
      let handshakeDone = false;
      const timer = setTimeout(() => {
        sock.destroy();
        resolve(null);
      }, timeoutMs);
      sock.on("data", (chunk: Buffer) => {
        buf = Buffer.concat([buf, chunk]);
        if (!handshakeDone) {
          const idx = buf.indexOf("\r\n\r\n");
          if (idx === -1) return; // headers not complete yet
          handshakeDone = true;
          buf = buf.subarray(idx + 4); // anything after headers is frame bytes
        }
        const frame = parseFrame(buf);
        if (!frame) return; // wait for more bytes
        clearTimeout(timer);
        sock.destroy();
        resolve(frame.opcode === OP_TEXT ? frame.payload.toString("utf-8") : null);
      });
      sock.on("error", () => {
        clearTimeout(timer);
        resolve(null);
      });
    });
  }

  // The interface impl now lives in framework code (createRouteConnection), so
  // existence is proven by the live route actually sending through it below.
  const objFrame = await receiveFirstFrame("/ws/json-object");
  assert(
    "sendJson exists and serializes object to JSON over a live connection",
    objFrame === '{"hello":"world","n":42}' &&
      typeof objFrame === "string" &&
      JSON.stringify(JSON.parse(objFrame)) === '{"hello":"world","n":42}',
  );

  const arrFrame = await receiveFirstFrame("/ws/json-array");
  assert(
    "sendJson serializes array to JSON over a live connection",
    arrFrame === "[1,2,3]",
    `got ${JSON.stringify(arrFrame)}`,
  );

  const nullFrame = await receiveFirstFrame("/ws/json-null");
  assert(
    "sendJson handles null over a live connection",
    nullFrame === "null",
    `got ${JSON.stringify(nullFrame)}`,
  );

  srv.close();
}

// Summary
console.log(`\n${"=".repeat(50)}`);
console.log(`  Results: \x1b[32m${pass} passed\x1b[0m, \x1b[31m${fail} failed\x1b[0m`);
console.log(`${"=".repeat(50)}\n`);

exitOnceDrained(fail > 0 ? 1 : 0);
