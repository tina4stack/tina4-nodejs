/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * A route can set its own request body limit (ADR-0121, contract invariant
 * route-body-limit in http_hardening_contract.json version 2).
 *
 * TINA4_MAX_UPLOAD_SIZE was one cap for every route, so an app that took a
 * large upload on one route had to let every route buffer one. Now a route
 * declares `.maxBodySize(n)` on its chain (or `maxBodySize` wherever it can
 * declare `noAuth`), and that value replaces the global cap on that route, up
 * or down. The route is matched from the request head the way the dispatcher
 * matches it, so a declared length over the route's cap is refused before a
 * body byte is read, and a chunked body is counted against it as it arrives.
 *
 * NO MOCKS. Every server case boots a real Tina4 app through the real
 * startServer() in a child process and talks to it over a raw loopback socket,
 * on every listener tina4-nodejs ships: the main port, the IPv6 loopback
 * sibling on the same port, the AI port (port + 1000, debug) and a cluster
 * worker (TINA4_PRODUCTION=true).
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, openSync, closeSync, fstatSync, readSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import net from "node:net";
import { Router } from "../packages/core/src/index.ts";

import { TSX_CLI, moduleUrl, killProcessTree } from "./_portableSpawn.ts";
import { removeDirRetrying } from "./_tempDir.ts";

const REPO = resolve(import.meta.dirname, "..");
const CORE = moduleUrl(join(REPO, "packages/core/src/index.ts"));
/** Everything written to an open file, read from offset 0 through the fd itself. */
function readWholeFd(fd: number): string {
  const buffer = Buffer.alloc(fstatSync(fd).size);
  let offset = 0;
  while (offset < buffer.length) {
    const read = readSync(fd, buffer, offset, buffer.length - offset, offset);
    if (read === 0) break;
    offset += read;
  }
  return buffer.subarray(0, offset).toString("utf8");
}

const GLOBAL_LIMIT = 65_536; // TINA4_MAX_UPLOAD_SIZE for every server here
const UPLOAD_LIMIT = 1_048_576; // raised on the upload routes: 16x the global cap
const TINY_LIMIT = 16; // lowered on /tiny
const IDLE_SECONDS = 3; // TINA4_REQUEST_TIMEOUT: a body that never comes is a 408, not a 413

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

const globalBody = (bytes: number): string =>
  `{"error":"Request body (${bytes} bytes) exceeds TINA4_MAX_UPLOAD_SIZE (${GLOBAL_LIMIT} bytes)"}`;
const routeBody = (bytes: number, limit: number): string =>
  `{"error":"Request body (${bytes} bytes) exceeds the route's max_body_size (${limit} bytes)"}`;

// ── the app: one route per declaration form that can set noAuth ──────────────

const ECHO = `async (req: any, res: any) => res.json({ bytes: typeof req.body === "string" ? Buffer.byteLength(req.body) : 0 })`;

function appSource(port: number, routesDir: string): string {
  return [
    `import { startServer, post, put, any, Router, defaultRouter } from ${JSON.stringify(CORE)};`,
    `const echo = ${ECHO};`,
    // no limit of its own: TINA4_MAX_UPLOAD_SIZE applies
    `post("/api/json", echo).noAuth();`,
    // top-level chain, raised
    `post("/upload", echo).noAuth().maxBodySize(${UPLOAD_LIMIT});`,
    // static Router chain, lowered
    `Router.post("/tiny", echo).noAuth().maxBodySize(${TINY_LIMIT});`,
    // zero: the route takes no body at all
    `post("/nobody", echo).noAuth().maxBodySize(0);`,
    // the same path under two methods: only POST raises the cap
    `post("/same/{id}", echo).noAuth().maxBodySize(${UPLOAD_LIMIT});`,
    `put("/same/{id}", echo).noAuth();`,
    // a route group
    `Router.group("/grp", (g: any) => { g.post("/up", echo).noAuth().maxBodySize(${UPLOAD_LIMIT}); });`,
    // any(): one ref over a route per method
    `any("/anything", echo).noAuth().maxBodySize(${UPLOAD_LIMIT});`,
    // the raw route definition (what file discovery and the dev dashboard use)`,
    `defaultRouter.addRoute({ method: "POST", pattern: "/raw", handler: echo, noAuth: true, maxBodySize: ${UPLOAD_LIMIT} });`,
    // a secured route that raises its cap (ADR-0121 s8: the cap is decided before the auth gate)
    `post("/secured-upload", echo).maxBodySize(${UPLOAD_LIMIT});`,
    `const server = await startServer({ port: ${port}, routesDir: ${JSON.stringify(routesDir)} } as never);`,
    // the live router startServer returns, chained after boot
    `server.router.post("/late", echo).noAuth().maxBodySize(${UPLOAD_LIMIT});`,
    "",
  ].join("\n");
}

const ROUTE_FILES: Record<string, string> = {
  "hello/get.ts": `export default async function (_req: any, res: any) { return res.json({ ok: true }); }`,
  // file-based routes: the limit is an export beside noAuth
  "files/[id]/put.ts":
    `export const noAuth = true;\nexport const maxBodySize = ${UPLOAD_LIMIT};\n` +
    `export default ${ECHO};`,
  "file-upload/post.ts":
    `export const noAuth = true;\nexport const maxBodySize = ${UPLOAD_LIMIT};\n` +
    `export default ${ECHO};`,
};

// ── a real Tina4 server in a child process ───────────────────────────────────

interface Booted {
  child: ChildProcess;
  root: string;
  log: () => string;
}

async function portIsFree(port: number, host = "127.0.0.1"): Promise<boolean> {
  return new Promise((resolveFree) => {
    const probe = net.createServer();
    probe.once("error", () => resolveFree(false));
    probe.listen(port, host, () => probe.close(() => resolveFree(true)));
  });
}

/** A free port whose AI sibling (port + 1000) is free as well. */
async function freePortPair(): Promise<number> {
  for (let attempt = 0; attempt < 50; attempt++) {
    const probe = net.createServer();
    await new Promise<void>((r) => probe.listen(0, "127.0.0.1", r));
    const { port } = probe.address() as net.AddressInfo;
    await new Promise<void>((r) => probe.close(() => r()));
    if (port + 1000 <= 65_535 && (await portIsFree(port + 1000))) return port;
  }
  throw new Error("no free port pair found");
}

async function bootApp(port: number, extraEnv: Record<string, string>, readyPort: number, readyHost = "127.0.0.1"): Promise<Booted> {
  const root = mkdtempSync(join(tmpdir(), "tina4-bodylimit-"));
  const routesDir = join(root, "src", "routes");
  for (const [file, source] of Object.entries(ROUTE_FILES)) {
    mkdirSync(join(routesDir, file, ".."), { recursive: true });
    writeFileSync(join(routesDir, file), source + "\n");
  }
  writeFileSync(join(root, "package.json"), '{"name":"bodylimit","type":"module","private":true}\n');
  writeFileSync(join(root, "app.ts"), appSource(port, routesDir));
  const logPath = join(root, "server.log");
  const fd = openSync(logPath, "w");
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const name of ["TINA4_MAX_UPLOAD_SIZE", "TINA4_MAX_REQUEST_HEADER", "TINA4_REQUEST_TIMEOUT", "TINA4_PRODUCTION", "TINA4_NO_AI_PORT", "TINA4_DEBUG", "TINA4_LOG_LEVEL"]) {
    delete env[name];
  }
  const child = spawn(process.execPath, [TSX_CLI, "app.ts"], {
    cwd: root,
    detached: true,
    stdio: ["ignore", fd, fd],
    env: {
      ...env,
      TINA4_OVERRIDE_CLIENT: "true",
      TINA4_NO_BROWSER: "true",
      TINA4_PORT: String(port),
      TINA4_MAX_UPLOAD_SIZE: String(GLOBAL_LIMIT),
      TINA4_REQUEST_TIMEOUT: String(IDLE_SECONDS),
      // Every request the dispatcher sees is logged: a request the transport
      // refused on its head never reaches the dispatcher, so never the log.
      TINA4_LOG_REQUESTS: "true",
      // Dozens of requests per listener; the rate limiter is not under test.
      TINA4_RATE_LIMIT: "false",
      ...extraEnv,
    },
  });
  closeSync(fd);
  const booted = { child, root, log: () => readFileSync(logPath, "utf8") };
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) break;
    const answer = await exchange(readyPort, get("/hello"), 3000, readyHost).catch(() => null);
    if (answer?.status === 200) return booted;
    await sleep(250);
  }
  const log = booted.log();
  stopApp(booted);
  throw new Error(`server never came up on ${readyHost}:${readyPort}:\n${log.slice(-3000)}`);
}

function stopApp(booted: Booted | undefined): void {
  if (!booted) return;
  try {
    if (booted.child.pid && booted.child.exitCode === null) killProcessTree(booted.child.pid);
  } catch {
    /* already gone */
  }
  removeDirRetrying(booted.root);
}

// ── raw HTTP over a loopback socket ──────────────────────────────────────────

interface Answer {
  status: number | null;
  headers: Record<string, string>;
  body: string;
  raw: string;
}

function parseAnswer(text: string): Answer {
  const headEnd = text.indexOf("\r\n\r\n");
  const answer: Answer = { status: null, headers: {}, body: "", raw: text };
  if (headEnd < 0) return answer;
  const lines = text.slice(0, headEnd).split("\r\n");
  answer.status = Number(lines.shift()!.split(" ")[1]);
  for (const line of lines) {
    const colon = line.indexOf(":");
    answer.headers[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim();
  }
  answer.body = text.slice(headEnd + 4);
  return answer;
}

/** Send raw bytes; read until the server closes the connection or `timeoutMs` passes. */
function exchange(port: number, raw: string | Buffer, timeoutMs = 10_000, host = "127.0.0.1"): Promise<Answer> {
  return new Promise((resolveAnswer, reject) => {
    let data = Buffer.alloc(0);
    let connected = false;
    const socket = net.connect(port, host, () => {
      connected = true;
      socket.write(raw);
    });
    const finish = (): void => {
      socket.destroy();
      resolveAnswer(parseAnswer(data.toString("latin1")));
    };
    socket.on("data", (chunk) => {
      data = Buffer.concat([data, chunk]);
    });
    socket.on("error", (err) => {
      // A server that answers and stops reading resets a client still writing:
      // what it already sent is the answer. Failing to CONNECT is an error.
      if (!connected) reject(err);
    });
    socket.on("close", finish);
    socket.setTimeout(timeoutMs, finish);
  });
}

const get = (path: string): string => `GET ${path} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n`;

/** A request head with a declared Content-Length, optionally followed by that many bytes. */
function withLength(method: string, path: string, length: number, sendBody: boolean): Buffer {
  const head = `${method} ${path} HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/octet-stream\r\nContent-Length: ${length}\r\nConnection: close\r\n\r\n`;
  return sendBody ? Buffer.concat([Buffer.from(head), Buffer.alloc(length, 0x61)]) : Buffer.from(head);
}

/** A chunked body of `total` bytes in 16KB chunks: only a running count can stop it. */
function chunked(method: string, path: string, total: number): Buffer {
  const parts: Buffer[] = [
    Buffer.from(`${method} ${path} HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/octet-stream\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n`),
  ];
  for (let sent = 0; sent < total; ) {
    const n = Math.min(16_384, total - sent);
    parts.push(Buffer.from(`${n.toString(16)}\r\n`), Buffer.alloc(n, 0x61), Buffer.from("\r\n"));
    sent += n;
  }
  parts.push(Buffer.from("0\r\n\r\n"));
  return Buffer.concat(parts);
}

const show = (answer: Answer): string => ` - got: ${JSON.stringify(answer.raw.slice(0, 400))}`;

function expectServed(answer: Answer, bytes: number): void {
  expect(answer.status, show(answer)).toBe(200);
  expect(JSON.parse(answer.body), show(answer)).toEqual({ bytes });
}

/** The ADR-0068 transport rejection: exact JSON body, JSON type, connection closed. */
function expectRefused(answer: Answer, body: string): void {
  expect(answer.status, show(answer)).toBe(413);
  expect(answer.body, show(answer)).toBe(body);
  expect(answer.headers["content-type"], show(answer)).toBe("application/json");
  expect(answer.headers["connection"], show(answer)).toBe("close");
  expect(answer.headers["x-content-type-options"], show(answer)).toBe("nosniff");
}

// ── the listeners ────────────────────────────────────────────────────────────

interface Transport {
  name: string;
  host: string;
  port: () => number;
  log: () => string;
}

let mainApp: Booted | undefined;
let aiApp: Booted | undefined;
let clusterApp: Booted | undefined;
let mainPort = 0;
let aiBasePort = 0;
let clusterPort = 0;

beforeAll(async () => {
  mainPort = await freePortPair();
  aiBasePort = await freePortPair();
  clusterPort = await freePortPair();
  [mainApp, aiApp, clusterApp] = await Promise.all([
    // single process: the main port, plus its loopback sibling on ::1
    bootApp(mainPort, { TINA4_DEBUG: "false", TINA4_NO_AI_PORT: "true" }, mainPort),
    // debug: the stable AI port at port + 1000
    bootApp(aiBasePort, { TINA4_DEBUG: "true" }, aiBasePort + 1000),
    // production: the primary forks one worker per CPU and they share the port
    bootApp(clusterPort, { TINA4_DEBUG: "false", TINA4_NO_AI_PORT: "true", TINA4_PRODUCTION: "true" }, clusterPort),
  ]);
}, 180_000);

afterAll(() => {
  stopApp(mainApp);
  stopApp(aiApp);
  stopApp(clusterApp);
});

const TRANSPORTS: Transport[] = [
  { name: "main port", host: "127.0.0.1", port: () => mainPort, log: () => mainApp!.log() },
  { name: "loopback sibling (::1)", host: "::1", port: () => mainPort, log: () => mainApp!.log() },
  { name: "AI port", host: "127.0.0.1", port: () => aiBasePort + 1000, log: () => aiApp!.log() },
  { name: "cluster worker", host: "127.0.0.1", port: () => clusterPort, log: () => clusterApp!.log() },
];

let probeSerial = 0;
const uniqueId = (): string => `p${process.pid}x${Date.now().toString(36)}x${probeSerial++}`;

/**
 * Prove a request never reached the dispatcher: the dispatcher logs every
 * request it sees, so send a marker after it, wait for the marker's line, and
 * the probe's id must not be in the log.
 */
async function expectNeverDispatched(t: Transport, probeId: string): Promise<void> {
  const marker = uniqueId();
  const answer = await exchange(t.port(), get(`/marker-${marker}`), 10_000, t.host);
  expect(answer.status, show(answer)).toBe(404);
  const deadline = Date.now() + 10_000;
  while (!t.log().includes(`marker-${marker}`) && Date.now() < deadline) await sleep(50);
  expect(t.log(), "the dispatcher's request log never showed the marker").toContain(`marker-${marker}`);
  expect(t.log(), "the refused request reached the dispatcher: the head check did not refuse it").not.toContain(probeId);
}

describe.each(TRANSPORTS)("route-body-limit on the $name", (t) => {
  const send = (raw: string | Buffer, timeoutMs?: number): Promise<Answer> => exchange(t.port(), raw, timeoutMs, t.host);

  it("a route without a limit refuses a body over the global limit", async () => {
    const declared = GLOBAL_LIMIT * 4;
    expectRefused(await send(withLength("POST", "/api/json", declared, false)), globalBody(declared));
    expectRefused(await send(withLength("POST", "/api/json", GLOBAL_LIMIT + 1, true)), globalBody(GLOBAL_LIMIT + 1));
  });

  it("a route without a limit serves a body under the global limit", async () => {
    expectServed(await send(withLength("POST", "/api/json", 1024, true)), 1024);
    expectServed(await send(withLength("POST", "/api/json", GLOBAL_LIMIT, true)), GLOBAL_LIMIT);
  });

  it("a route with a raised limit accepts a body over the global limit", async () => {
    // 16x the global cap, then exactly at the route's own cap
    expectServed(await send(withLength("POST", "/upload", UPLOAD_LIMIT - 1024, true)), UPLOAD_LIMIT - 1024);
    expectServed(await send(withLength("POST", "/upload", UPLOAD_LIMIT, true)), UPLOAD_LIMIT);
    // matched the way the dispatcher matches: the query string is not the path
    expectServed(await send(withLength("POST", "/upload?part=1&of=2", GLOBAL_LIMIT * 2, true)), GLOBAL_LIMIT * 2);
    // a parameter route, and a percent-encoded path the router decodes to it
    expectServed(await send(withLength("POST", "/same/42", GLOBAL_LIMIT * 2, true)), GLOBAL_LIMIT * 2);
    expectServed(await send(withLength("POST", "/s%61me/42?x=1", GLOBAL_LIMIT * 2, true)), GLOBAL_LIMIT * 2);
    // the same path under a method that set no limit keeps the global cap
    expectRefused(await send(withLength("PUT", "/same/42", GLOBAL_LIMIT * 2, true)), globalBody(GLOBAL_LIMIT * 2));
  });

  it("a route refuses a declared body over its own limit before reading it", async () => {
    // Only the head is sent: no body byte exists to read. A 413 can only come
    // from the declared length; a server that waited for the body would answer
    // 408 after TINA4_REQUEST_TIMEOUT instead.
    const raised = uniqueId();
    const started = Date.now();
    expectRefused(await send(withLength("POST", `/same/${raised}`, UPLOAD_LIMIT + 1, false)), routeBody(UPLOAD_LIMIT + 1, UPLOAD_LIMIT));
    expect(Date.now() - started, "the refusal waited for a body").toBeLessThan(IDLE_SECONDS * 1000);
    await expectNeverDispatched(t, raised);

    const fileRoute = uniqueId();
    expectRefused(await send(withLength("PUT", `/files/${fileRoute}`, UPLOAD_LIMIT + 1, false)), routeBody(UPLOAD_LIMIT + 1, UPLOAD_LIMIT));
    await expectNeverDispatched(t, fileRoute);

    // a lowered route refuses under the global cap, still on the head alone
    expectRefused(await send(withLength("POST", "/tiny", TINY_LIMIT + 1, false)), routeBody(TINY_LIMIT + 1, TINY_LIMIT));
  });

  it("a route can lower the limit below the global limit", async () => {
    expectServed(await send(withLength("POST", "/tiny", TINY_LIMIT, true)), TINY_LIMIT);
    expectRefused(await send(withLength("POST", "/tiny", TINY_LIMIT + 1, true)), routeBody(TINY_LIMIT + 1, TINY_LIMIT));
    expectRefused(await send(withLength("POST", "/tiny", 1024, true)), routeBody(1024, TINY_LIMIT));
    // zero: the route takes no body at all
    expectServed(await send(withLength("POST", "/nobody", 0, true)), 0);
    expectRefused(await send(withLength("POST", "/nobody", 1, true)), routeBody(1, 0));
  });

  it("a chunked body is counted against the route limit", async () => {
    // no Content-Length, so only a running count can stop these
    expectServed(await send(chunked("POST", "/upload", GLOBAL_LIMIT * 4)), GLOBAL_LIMIT * 4);

    const tiny = await send(chunked("POST", "/tiny", 1024));
    expect(tiny.status, show(tiny)).toBe(413);
    const tinyCount = /^\{"error":"Request body \((\d+) bytes\) exceeds the route's max_body_size \(16 bytes\)"\}$/.exec(tiny.body);
    expect(tinyCount, show(tiny)).not.toBeNull();
    expect(Number(tinyCount![1])).toBeGreaterThan(TINY_LIMIT);

    const over = await send(chunked("POST", "/upload", UPLOAD_LIMIT * 2));
    expect(over.status, show(over)).toBe(413);
    const overCount = /^\{"error":"Request body \((\d+) bytes\) exceeds the route's max_body_size \(1048576 bytes\)"\}$/.exec(over.body);
    expect(overCount, show(over)).not.toBeNull();
    expect(Number(overCount![1])).toBeGreaterThan(UPLOAD_LIMIT);
    expect(Number(overCount![1]), "counted past the route's cap instead of stopping at it").toBeLessThanOrEqual(UPLOAD_LIMIT + 16_384);

    const plain = await send(chunked("POST", "/api/json", GLOBAL_LIMIT * 4));
    expect(plain.status, show(plain)).toBe(413);
    expect(plain.body, show(plain)).toMatch(/^\{"error":"Request body \(\d+ bytes\) exceeds TINA4_MAX_UPLOAD_SIZE \(65536 bytes\)"\}$/);
  });

  it("an unmatched path keeps the global limit", async () => {
    const declared = GLOBAL_LIMIT * 4;
    expectRefused(await send(withLength("POST", "/nowhere", declared, false)), globalBody(declared));
    expectRefused(await send(withLength("POST", "/upload/extra", declared, false)), globalBody(declared));
    // a method no route is registered for on a path that has a limit
    expectRefused(await send(withLength("DELETE", "/upload", declared, false)), globalBody(declared));
    // under the global cap an unmatched path is a plain 404
    const missing = await send(withLength("POST", "/nowhere", 1024, true));
    expect(missing.status, show(missing)).toBe(404);
  });

  it("the 413 over a route limit names the route's max_body_size", async () => {
    const raised = await send(withLength("POST", "/upload", UPLOAD_LIMIT + 1, true));
    expectRefused(raised, routeBody(UPLOAD_LIMIT + 1, UPLOAD_LIMIT));
    expect(raised.body).not.toContain("TINA4_MAX_UPLOAD_SIZE");
    const lowered = await send(withLength("POST", "/tiny", 100, false));
    expectRefused(lowered, routeBody(100, TINY_LIMIT));
    expect(lowered.body).not.toContain("TINA4_MAX_UPLOAD_SIZE");
  });

  it("every route declaration form can set the limit", async () => {
    const forms: Array<[string, string, string]> = [
      ["top-level post() chain", "POST", "/upload"],
      ["static Router.post() chain", "POST", "/tiny"],
      ["Router.group() chain", "POST", "/grp/up"],
      ["any() chain (POST)", "POST", "/anything"],
      ["any() chain (PUT)", "PUT", "/anything"],
      ["raw addRoute() definition", "POST", "/raw"],
      ["file-based route export (post.ts)", "POST", "/file-upload"],
      ["file-based route export with a param (put.ts)", "PUT", "/files/7"],
      ["startServer()'s live router chain", "POST", "/late"],
    ];
    for (const [form, method, path] of forms) {
      const limit = path === "/tiny" ? TINY_LIMIT : UPLOAD_LIMIT;
      if (limit > GLOBAL_LIMIT) {
        const accepted = await send(withLength(method, path, GLOBAL_LIMIT * 2, true));
        expect(accepted.status, `${form}: a body over the global cap was not accepted${show(accepted)}`).toBe(200);
        expect(JSON.parse(accepted.body), form).toEqual({ bytes: GLOBAL_LIMIT * 2 });
      }
      const refused = await send(withLength(method, path, limit + 1, false));
      expect(refused.status, `${form}: ${show(refused)}`).toBe(413);
      expect(refused.body, form).toBe(routeBody(limit + 1, limit));
    }
  });

  it("the route's limit is applied before the auth gate", async () => {
    // ADR-0121 s8: a secured route that raises its cap reads that much from a
    // client with no token before it answers 401; over its cap it is a 413.
    const unauthenticated = await send(withLength("POST", "/secured-upload", GLOBAL_LIMIT * 2, true));
    expect(unauthenticated.status, show(unauthenticated)).toBe(401);
    expectRefused(await send(withLength("POST", "/secured-upload", UPLOAD_LIMIT + 1, false)), routeBody(UPLOAD_LIMIT + 1, UPLOAD_LIMIT));
  });
});

// ── an invalid limit is refused at registration ──────────────────────────────

const handler = async (_req: unknown, res: any) => res.json({});
const INVALID: Array<[string, unknown, typeof RangeError | typeof TypeError]> = [
  ["a negative number", -1, RangeError],
  ["a fraction", 1.5, RangeError],
  ["NaN", Number.NaN, RangeError],
  ["Infinity", Number.POSITIVE_INFINITY, RangeError],
  ["an unsafe integer", Number.MAX_SAFE_INTEGER + 1, RangeError],
  ["a numeric string", "10", TypeError],
  ["true", true, TypeError],
  ["false", false, TypeError],
  ["null", null, TypeError],
  ["undefined", undefined, TypeError],
  ["a bigint", 10n, TypeError],
];

describe("an invalid limit is refused at registration", () => {
  it.each(INVALID)("an invalid limit is refused at registration: %s on the route chain", (_label, value, errorClass) => {
    const router = new Router();
    expect(() => router.post("/x", handler).maxBodySize(value as number)).toThrow(errorClass);
    expect(() => router.any("/y", handler).maxBodySize(value as number)).toThrow(errorClass);
    expect(() => router.group("/g", (g) => { g.put("/z", handler).maxBodySize(value as number); })).toThrow(errorClass);
    expect(() => router.post("/x", handler).maxBodySize(value as number)).toThrow(/maxBodySize/);
  });

  it.each(INVALID.filter(([, value]) => value !== undefined))(
    "an invalid limit is refused at registration: %s in a raw route definition",
    (_label, value, errorClass) => {
      const router = new Router();
      expect(() => router.addRoute({ method: "POST", pattern: "/raw", handler, maxBodySize: value as number })).toThrow(errorClass);
      expect(router.getRoutes(), "a refused definition must not be registered").toEqual([]);
    },
  );

  it("a valid limit is kept, zero included, and absent means the global cap", () => {
    const router = new Router();
    router.post("/zero", handler).maxBodySize(0);
    router.post("/big/{id:int}", handler).maxBodySize(UPLOAD_LIMIT);
    router.addRoute({ method: "PUT", pattern: "/def", handler, maxBodySize: 5 });
    router.addRoute({ method: "PATCH", pattern: "/def", handler, maxBodySize: undefined });
    router.post("/none", handler);
    expect(router.bodyLimit("POST", "/zero")).toBe(0);
    expect(router.bodyLimit("POST", "/big/7")).toBe(UPLOAD_LIMIT);
    expect(router.bodyLimit("POST", "/b%69g/7")).toBe(UPLOAD_LIMIT);
    expect(router.bodyLimit("POST", "/big/x")).toBeUndefined();
    expect(router.bodyLimit("GET", "/big/7")).toBeUndefined();
    expect(router.bodyLimit("PUT", "/def")).toBe(5);
    expect(router.bodyLimit("PATCH", "/def")).toBeUndefined();
    expect(router.bodyLimit("POST", "/none")).toBeUndefined();
    expect(router.bodyLimit("POST", "/nowhere")).toBeUndefined();
    // a copied route keeps it (startServer copies defaultRouter's routes into its own)
    const copy = new Router();
    for (const route of router.getRoutes()) copy.addRoute(route);
    expect(copy.bodyLimit("POST", "/big/7")).toBe(UPLOAD_LIMIT);
    expect(copy.bodyLimit("POST", "/zero")).toBe(0);
  });

  it.each([
    ["-1", "RangeError"],
    ['"10"', "TypeError"],
    ["true", "TypeError"],
    ["null", "TypeError"],
  ])("an invalid limit is refused at registration: a file-based route exporting maxBodySize = %s stops the boot", async (literal, errorName) => {
    const root = mkdtempSync(join(tmpdir(), "tina4-bodylimit-bad-"));
    try {
      const routesDir = join(root, "src", "routes");
      mkdirSync(join(routesDir, "bad"), { recursive: true });
      writeFileSync(join(routesDir, "bad", "post.ts"), `export const noAuth = true;\nexport const maxBodySize = ${literal};\nexport default ${ECHO};\n`);
      writeFileSync(join(root, "package.json"), '{"name":"bodylimit-bad","type":"module","private":true}\n');
      // Port 0: discovery refuses the file before anything listens, and the
      // boot never claims (kills the holder of) a port it would not use.
      writeFileSync(join(root, "app.ts"), `import { startServer } from ${JSON.stringify(CORE)};\nawait startServer({ port: 0, routesDir: ${JSON.stringify(routesDir)} } as never);\n`);
      // The child writes the log through this fd and the test reads it back
      // through the same fd, so the file is never reopened by path.
      const fd = openSync(join(root, "server.log"), "w+");
      let code: number | null;
      let log: string;
      try {
        const env: NodeJS.ProcessEnv = { ...process.env };
        delete env.TINA4_STRICT_DISCOVER;
        const child = spawn(process.execPath, [TSX_CLI, "app.ts"], {
          cwd: root,
          detached: true,
          stdio: ["ignore", fd, fd],
          env: { ...env, TINA4_OVERRIDE_CLIENT: "true", TINA4_NO_BROWSER: "true", TINA4_NO_AI_PORT: "true", TINA4_DEBUG: "false" },
        });
        // Generous: on a loaded host a tsx boot alone has taken over a minute.
        code = await new Promise<number | null>((resolveExit) => {
          const timer = setTimeout(() => {
            killProcessTree(child.pid);
            resolveExit(null);
          }, 150_000);
          child.once("exit", (exitCode) => {
            clearTimeout(timer);
            resolveExit(exitCode);
          });
        });
        log = readWholeFd(fd);
      } finally {
        closeSync(fd);
      }
      expect(code, `the boot did not stop:\n${log.slice(-2000)}`).toBe(1);
      expect(log).toContain("Refusing to start");
      expect(log).toMatch(new RegExp(`${errorName}: maxBodySize`));
    } finally {
      removeDirRetrying(root);
    }
  }, 180_000);
});
