/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * ADR-0049 rate limiting, against test/fixtures/rate_limit_contract.json.
 *
 * The fixture bytes are the same in tina4-python, tina4-php and tina4-ruby. Its
 * vectors replay through the REAL policy parser, identity resolver and memory
 * store; the bucket vectors hand the store their recorded clock readings as
 * arguments (time is an input to the algorithm, not a stand-in for anything).
 *
 * Everything else is real: child servers started with startServer() over TCP,
 * the lab's Redis and Valkey for the shared provider (witnessed through a raw
 * socket of this file's own, not the store's code), and a real TCP relay in
 * front of Redis that the outage test closes and reopens. No doubles.
 *
 * Redis/Valkey coordinates: TINA4_TEST_REDIS_URL, TINA4_TEST_VALKEY_URL and
 * TINA4_TEST_REDIS_AUTH_URL. A missing one FAILS its case; it never skips.
 *
 * Run with: npx tsx test/rateLimitContract.test.ts
 */
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { randomBytes } from "node:crypto";
import { pathToFileURL } from "node:url";
import { freePort } from "./freePort.ts";
import { removeDirRetrying } from "./_tempDir.ts";
import { exitOnceDrained } from "../packages/core/src/server.ts";
// Namespace imports, so a function this port does not have yet fails its own
// case instead of the whole file at link time.
import * as rl from "../packages/core/src/rateLimiter.ts";
import * as tp from "../packages/core/src/trustedProxy.ts";

const rlx = rl as Record<string, any>;
const tpx = tp as Record<string, any>;

const REPO = resolve(import.meta.dirname, "..");
const FIXTURE = JSON.parse(readFileSync(join(import.meta.dirname, "fixtures", "rate_limit_contract.json"), "utf8"));
const VECTORS = FIXTURE.vectors;
const DENIED = VECTORS.wire.denied;
const SECRET = "hunter2-rate-limit-secret";
const INDEX_URL = pathToFileURL(join(REPO, "packages/core/src/index.ts")).href;
const TSX_LOADER = pathToFileURL(join(REPO, "node_modules/tsx/dist/loader.mjs")).href;

let pass = 0;
let fail = 0;

class AssertionFailed extends Error {}

function check(condition: unknown, detail: string): void {
  if (!condition) throw new AssertionFailed(detail);
}

function same(got: unknown, expected: unknown, detail = ""): void {
  const a = JSON.stringify(got);
  const b = JSON.stringify(expected);
  if (a !== b) throw new AssertionFailed(`${detail} got ${a} expected ${b}`);
}

/** The error `fn` raises (sync or async), or null. */
async function raised(fn: () => unknown): Promise<Error | null> {
  try {
    await fn();
    return null;
  } catch (error) {
    return error as Error;
  }
}

// RL_ONLY (a regex) narrows a run to the named cases while proving one by
// mutation. Unset - as in CI and run-all - every case runs.
const ONLY = process.env.RL_ONLY ? new RegExp(process.env.RL_ONLY) : null;

async function test(name: string, body: () => Promise<void> | void): Promise<void> {
  if (ONLY && !ONLY.test(name)) return;
  try {
    await body();
    console.log(`  \x1b[32mPASS\x1b[0m ${name}`);
    pass++;
  } catch (error) {
    const detail = error instanceof AssertionFailed ? error.message : (error as Error)?.stack ?? String(error);
    console.log(`  \x1b[31mFAIL\x1b[0m ${name} ${detail}`);
    fail++;
  } finally {
    await stopAll();
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ── real child servers ──────────────────────────────────────────────────

const roots: string[] = [];
const servers: Server[] = [];

const ROUTES = `
import * as t4 from ${JSON.stringify(INDEX_URL)};
const { get, post, startServer } = t4 as any;

get("/rl/page", async (_req: any, res: any) => res.json({ ok: true }));

// POST is secured by default: with no token the auth gate answers 401.
post("/rl/secured", async (_req: any, res: any) => res.json({ ok: true }));

get("/rl/spoof", async (_req: any, res: any) => {
  res.header("X-RateLimit-Limit", "999");
  res.header("X-RateLimit-Remaining", "999");
  res.header("X-RateLimit-Reset", "1");
  return res.json({ ok: true });
});

get("/rl/degraded", async (_req: any, res: any) => {
  const probe = (t4 as any).isRateLimitDegraded;
  return res.json({ degraded: typeof probe === "function" ? probe() : null });
});

process.chdir(process.env.RL_ROOT as string);
await startServer({ port: Number(process.env.RL_PORT), host: "127.0.0.1", basePath: process.env.RL_ROOT });
console.log("TEST-SERVER-READY");
`;

const CLEARED = [
  "TINA4_RATE_LIMIT", "TINA4_RATE_WINDOW", "TINA4_RATE_LIMIT_URL", "TINA4_TRUSTED_PROXIES", "TINA4_CORS_ORIGINS",
  "WEB_CONCURRENCY", "TINA4_HEALTH_PATH", "TINA4_READINESS_PATH", "TINA4_PRODUCTION", "TINA4_DATABASE_URL",
  "TINA4_CSRF",
];

function project(): string {
  const root = mkdtempSync(join(tmpdir(), "tina4-rl49-"));
  roots.push(root);
  mkdirSync(join(root, "src", "routes"), { recursive: true });
  writeFileSync(join(root, "package.json"), '{"type":"module"}');
  writeFileSync(join(root, "serve.ts"), ROUTES);
  return root;
}

function childEnv(root: string, port: number, extra: Record<string, string>): NodeJS.ProcessEnv {
  const env: Record<string, string | undefined> = {
    ...process.env,
    RL_PORT: String(port),
    RL_ROOT: root,
    TINA4_DEBUG: "false",
    TINA4_NO_BROWSER: "true",
    TINA4_NO_AI_PORT: "true",
    TINA4_OVERRIDE_CLIENT: "true",
    TINA4_LOG_REQUESTS: "false",
    TINA4_SECRET: "rate-limit-contract-secret-0123456789abcdef",
  };
  for (const name of CLEARED) delete env[name];
  return { ...env, ...extra } as NodeJS.ProcessEnv;
}

function portOpen(port: number): Promise<boolean> {
  return new Promise((done) => {
    const socket = net.connect({ host: "127.0.0.1", port });
    socket.setTimeout(300);
    socket.once("connect", () => { socket.destroy(); done(true); });
    socket.once("timeout", () => { socket.destroy(); done(false); });
    socket.once("error", () => done(false));
  });
}

interface Reply { status: number; headers: Record<string, string>; body: Buffer }

class Server {
  child!: ChildProcess;
  port = 0;
  output = "";

  async start(extra: Record<string, string>): Promise<this> {
    const root = project();
    this.port = await freePort();
    this.child = spawn(process.execPath, ["--import", TSX_LOADER, join(root, "serve.ts")], {
      cwd: REPO, env: childEnv(root, this.port, extra), stdio: ["ignore", "pipe", "pipe"],
    });
    servers.push(this);
    this.child.stdout!.on("data", (c) => { this.output += c; });
    this.child.stderr!.on("data", (c) => { this.output += c; });
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline) {
      if (this.child.exitCode !== null) break;
      if (this.output.includes("TEST-SERVER-READY") && await portOpen(this.port)) return this;
      await sleep(100);
    }
    throw new AssertionFailed(`child server never became ready (exit=${this.child.exitCode}):\n${this.output}`);
  }

  request(method: string, path: string, headers: Record<string, string> = {}): Promise<Reply> {
    return new Promise((done, reject) => {
      const req = http.request({ host: "127.0.0.1", port: this.port, path, method, headers, agent: false }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const flat: Record<string, string> = {};
          for (const [k, v] of Object.entries(res.headers)) flat[k.toLowerCase()] = Array.isArray(v) ? v.join(", ") : String(v);
          done({ status: res.statusCode ?? 0, headers: flat, body: Buffer.concat(chunks) });
        });
      });
      req.setTimeout(15_000, () => req.destroy(new Error("request timed out")));
      req.on("error", reject);
      req.end();
    });
  }

  async stop(): Promise<void> {
    if (this.child.exitCode !== null || this.child.signalCode !== null) return;
    const exited = new Promise((r) => this.child.once("exit", r));
    this.child.kill();
    await Promise.race([exited, sleep(10_000)]);
  }
}

async function start(extra: Record<string, string> = {}): Promise<Server> {
  return new Server().start(extra);
}

async function stopAll(): Promise<void> {
  for (const server of servers.splice(0)) await server.stop();
}

/** Start a real server that must exit non-zero before it ever accepts a connection. */
async function bootFails(extra: Record<string, string>): Promise<string> {
  const root = project();
  const port = await freePort();
  const child = spawn(process.execPath, ["--import", TSX_LOADER, join(root, "serve.ts")], {
    cwd: REPO, env: childEnv(root, port, extra), stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout!.on("data", (c) => { output += c; });
  child.stderr!.on("data", (c) => { output += c; });
  let accepted = false;
  const deadline = Date.now() + 120_000;
  while (child.exitCode === null && child.signalCode === null && Date.now() < deadline) {
    if (await portOpen(port)) accepted = true;
    await sleep(100);
  }
  if (child.exitCode === null && child.signalCode === null) {
    child.kill();
    throw new AssertionFailed(`the server is still running with ${JSON.stringify(extra)}:\n${output}`);
  }
  check(child.exitCode !== 0, `the server started with ${JSON.stringify(extra)} (exit ${child.exitCode}):\n${output}`);
  check(!accepted && !(await portOpen(port)), `the server accepted a connection with ${JSON.stringify(extra)}`);
  return output;
}

const ip = (n: number) => `198.51.100.${n}`;

function rateHeaders(headers: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(headers).filter(([k]) => k.startsWith("x-ratelimit-")));
}

// ── the lab's Redis / Valkey ────────────────────────────────────────────

function lab(name: string): string {
  const value = (process.env[name] ?? "").trim();
  if (!value) throw new AssertionFailed(`${name} is not set: point it at the lab (tina4-documentation lab/lab-env.sh nodejs)`);
  return value;
}

/** The lab URL under another scheme, with a key prefix. */
function urlFor(labUrl: string, scheme = "redis", prefix?: string): string {
  const url = scheme + labUrl.slice(labUrl.indexOf("://"));
  return prefix ? `${url}?prefix=${prefix}` : url;
}

const newPrefix = () => `t49-${randomBytes(4).toString("hex")}`;

type Resp = string | number | null | Resp[];

/**
 * An independent witness on the lab server: its own socket and its own tiny
 * RESP reader, so what the store wrote is checked by code that is not the store.
 */
async function witness(labUrl: string, ...commands: string[][]): Promise<Resp[]> {
  const u = new URL(labUrl);
  const setup: string[][] = [];
  if (u.password) setup.push(u.username ? ["AUTH", decodeURIComponent(u.username), decodeURIComponent(u.password)] : ["AUTH", decodeURIComponent(u.password)]);
  const db = u.pathname.replace(/^\//, "");
  if (db && db !== "0") setup.push(["SELECT", db]);
  const all = [...setup, ...commands];
  const wire = all.map((args) => `*${args.length}\r\n${args.map((a) => `$${Buffer.byteLength(a)}\r\n${a}\r\n`).join("")}`).join("");
  const socket = net.connect({ host: u.hostname, port: Number(u.port || 6379) });
  let buffer = Buffer.alloc(0);
  const replies: Resp[] = [];
  const parse = (at: number): [Resp, number] | null => {
    const end = buffer.indexOf("\r\n", at);
    if (end === -1) return null;
    const kind = String.fromCharCode(buffer[at]);
    const line = buffer.toString("utf8", at + 1, end);
    if (kind === "+") return [line, end + 2];
    if (kind === "-") return [`ERR:${line}`, end + 2];
    if (kind === ":") return [Number(line), end + 2];
    if (kind === "$") {
      const n = Number(line);
      if (n < 0) return [null, end + 2];
      if (buffer.length < end + 2 + n + 2) return null;
      return [buffer.toString("utf8", end + 2, end + 2 + n), end + 4 + n];
    }
    const items: Resp[] = [];
    let pos = end + 2;
    for (let i = 0; i < Number(line); i++) {
      const item = parse(pos);
      if (!item) return null;
      items.push(item[0]);
      pos = item[1];
    }
    return [items, pos];
  };
  await new Promise<void>((done, reject) => {
    socket.on("error", reject);
    socket.on("data", (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      for (let next = parse(0); next; next = parse(0)) {
        replies.push(next[0]);
        buffer = buffer.subarray(next[1]);
      }
      if (replies.length >= all.length) done();
    });
    socket.write(wire);
  });
  socket.destroy();
  for (const reply of replies.slice(0, setup.length)) check(reply === "OK", `witness setup failed: ${reply}`);
  return replies.slice(setup.length);
}

async function dropPrefix(labUrl: string, prefix: string): Promise<void> {
  const [keys] = await witness(labUrl, ["KEYS", `${prefix}:*`]);
  for (const key of (keys as string[]) ?? []) await witness(labUrl, ["DEL", key]);
}

function policyFor(url: string, limit: number, windowSeconds = 60) {
  return { enabled: true, off: false, limit, windowSeconds, url, probePaths: new Set<string>() };
}

const ENV_KEYS = ["TINA4_RATE_LIMIT", "TINA4_RATE_WINDOW", "TINA4_RATE_LIMIT_URL", "TINA4_TRUSTED_PROXIES", "WEB_CONCURRENCY"];

/** Run `body` with these process env values, then put the old ones back. */
async function withEnv(values: Record<string, string>, body: () => Promise<void>): Promise<void> {
  const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  for (const k of ENV_KEYS) delete process.env[k];
  Object.assign(process.env, values);
  try {
    await body();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await rlx.resetRateLimitPolicy?.();
  }
}

console.log("=== ADR-0049 rate limiting contract ===\n");

// ── off-by-default ──────────────────────────────────────────────────────

await test("the limiter is off by default", async () => {
  const server = await start();
  for (let i = 0; i < 120; i++) {
    const r = await server.request("GET", "/rl/page");
    check(r.status === 200, `request ${i} answered ${r.status}`);
    same(rateHeaders(r.headers), {}, `request ${i}`);
  }
});

await test("an off value keeps the limiter off", async () => {
  const server = await start({ TINA4_RATE_LIMIT: "off", TINA4_RATE_WINDOW: "1" });
  for (let i = 0; i < 10; i++) {
    const r = await server.request("GET", "/rl/page");
    check(r.status === 200, `request ${i} answered ${r.status}`);
    same(rateHeaders(r.headers), {}, `request ${i}`);
  }
});

// ── policy-vectors ──────────────────────────────────────────────────────

await test("config vectors resolve", () => {
  for (const vector of VECTORS.config) {
    if ("error_names" in vector) {
      let error: Error | null = null;
      try { rlx.parseRateLimitPolicy(vector.env); } catch (e) { error = e as Error; }
      check(error instanceof rlx.RateLimitConfigError, `${JSON.stringify(vector.env)} was accepted (${error})`);
      check(error!.message.includes(vector.error_names), `${JSON.stringify(vector.env)}: ${error!.message}`);
      continue;
    }
    const policy = rlx.parseRateLimitPolicy(vector.env);
    same({ enabled: policy.enabled, limit: policy.limit, window: policy.windowSeconds, url: policy.url },
      vector.expect, JSON.stringify(vector.env));
    check(Number.isSafeInteger(policy.limit), `limit ${policy.limit} is not a whole number`);
  }
});

await test("true turns the limiter on at 240 per 60 seconds", async () => {
  const server = await start({ TINA4_RATE_LIMIT: "true" });
  const r = await server.request("GET", "/rl/page");
  check(r.status === 200, `status ${r.status}`);
  check(r.headers["x-ratelimit-limit"] === "240", `limit ${r.headers["x-ratelimit-limit"]}`);
  check(r.headers["x-ratelimit-remaining"] === "239", `remaining ${r.headers["x-ratelimit-remaining"]}`);
  const ahead = Number(r.headers["x-ratelimit-reset"]) - Math.floor(Date.now() / 1000);
  check(ahead >= 0 && ahead <= 2, `reset is ${ahead}s ahead`);
});

// ── invalid-config-fails-startup ────────────────────────────────────────

await test("a real server refuses to boot on an invalid limit", async () => {
  check((await bootFails({ TINA4_RATE_LIMIT: "banana" })).includes("TINA4_RATE_LIMIT"), "the error does not name TINA4_RATE_LIMIT");
  check((await bootFails({ TINA4_RATE_WINDOW: "oops" })).includes("TINA4_RATE_WINDOW"), "the error does not name TINA4_RATE_WINDOW");
  check((await bootFails({ TINA4_RATE_LIMIT_URL: "memcached://127.0.0.1:11211" })).includes("TINA4_RATE_LIMIT_URL"),
    "the error does not name TINA4_RATE_LIMIT_URL");
});

await test("a malformed trusted proxy entry stops the server", async () => {
  const output = await bootFails({ TINA4_TRUSTED_PROXIES: "10.0.0.1,,10.0.0.2" });
  check(output.includes("TINA4_TRUSTED_PROXIES"), output);
});

// ── trusted-proxy-vectors ───────────────────────────────────────────────

await test("trusted proxy vectors resolve", () => {
  for (const vector of VECTORS.trusted_proxies) {
    if ("error_names" in vector) {
      let error: Error | null = null;
      try { tpx.parseTrustedProxies(vector.raw); } catch (e) { error = e as Error; }
      check(error instanceof tpx.TrustedProxyConfigError, `${JSON.stringify(vector.raw)} was accepted (${error})`);
      check(error!.message.includes(vector.error_names), error!.message);
      let policyError: Error | null = null;
      try { rlx.parseRateLimitPolicy({ TINA4_TRUSTED_PROXIES: vector.raw }); } catch (e) { policyError = e as Error; }
      check(policyError instanceof rlx.RateLimitConfigError, `the policy accepted ${JSON.stringify(vector.raw)}`);
      continue;
    }
    same(tpx.parseTrustedProxies(vector.raw).map((n: unknown) => tpx.formatNetwork(n)), vector.expect, JSON.stringify(vector.raw));
  }
});

// ── client-identity-vectors ─────────────────────────────────────────────

await test("client identity vectors resolve", async () => {
  const saved = process.env.TINA4_TRUSTED_PROXIES;
  try {
    for (const vector of VECTORS.identity) {
      process.env.TINA4_TRUSTED_PROXIES = vector.trusted;
      const resolved = tpx.resolveClientIp(vector.headers, vector.peer);
      const key = resolved ? `ip:${resolved}` : FIXTURE.constants.unknown_peer_key;
      check(key === vector.key, `${vector.why} ${JSON.stringify(vector)} -> ${key}`);
    }
  } finally {
    if (saved === undefined) delete process.env.TINA4_TRUSTED_PROXIES;
    else process.env.TINA4_TRUSTED_PROXIES = saved;
  }
});

await test("a malformed forwarded chain cannot choose a bucket", async () => {
  const server = await start({ TINA4_RATE_LIMIT: "2", TINA4_TRUSTED_PROXIES: "127.0.0.1" });
  const chains = ["198.51.100.2,not-an-ip", "198.51.100.3:443", "[2001:db8::9]"];
  const statuses: number[] = [];
  for (const chain of chains) statuses.push((await server.request("GET", "/rl/page", { "X-Forwarded-For": chain })).status);
  // Three different malformed chains, one bucket: the socket peer's.
  same(statuses, [200, 200, 429], "malformed chains");
  // A valid chain from the same proxy is a different client with its own bucket.
  const valid = await server.request("GET", "/rl/page", { "X-Forwarded-For": "198.51.100.2" });
  check(valid.status === 200, `a valid chain answered ${valid.status}`);
});

// ── token-bucket-vectors ────────────────────────────────────────────────

await test("token bucket vectors replay", async () => {
  for (const sequence of VECTORS.bucket) {
    const store = new rlx.MemoryRateLimitStore();
    for (const event of sequence.events) {
      const d = await store.consume(event.key, sequence.limit, sequence.window, event.mono, event.epoch);
      same({ allowed: d.allowed, remaining: d.remaining, reset: d.reset, retry_after: d.retryAfter }, event.expect,
        `${sequence.name} @ ${event.mono}`);
      check(d.limit === sequence.limit, `${sequence.name}: limit ${d.limit}`);
    }
    store.close();
  }
});

await test("a rejected attempt consumes no token", async () => {
  const server = await start({ TINA4_RATE_LIMIT: "1", TINA4_RATE_WINDOW: "1" });
  // Warm the route up on the never-counted probe path, so the first page
  // request is not slowed by first-request work in the child.
  await server.request("GET", "/__health");
  check((await server.request("GET", "/rl/page")).status === 200, "the first request was refused");
  // The server took the token before this answer arrived: from here, the
  // refill is at most one window away.
  const first = performance.now();
  let refused = 0;
  while (performance.now() - first < 600) {
    const r = await server.request("GET", "/rl/page");
    check(r.status === 429, `a request inside the empty second answered ${r.status}`);
    refused++;
  }
  check(refused >= 3, `only ${refused} refusals`);
  await sleep(Math.max(0, first + 1150 - performance.now()));
  // One token a second: the refusals took nothing, so the next one is here.
  const r = await server.request("GET", "/rl/page");
  check(r.status === 200, `the request after one window answered ${r.status}`);
});

// ── probes-and-preflight-bypass ─────────────────────────────────────────

await test("classification vectors over a real server", async () => {
  const server = await start({ TINA4_RATE_LIMIT: "50", TINA4_TRUSTED_PROXIES: "127.0.0.1", TINA4_CORS_ORIGINS: "https://app.example" });
  let n = 10;
  for (const vector of VECTORS.classification) {
    const client = { "X-Forwarded-For": ip(n++) };
    const r = await server.request(vector.method, vector.path, { ...vector.headers, ...client });
    check(r.status !== 429, `${vector.why} answered 429`);
    if (!vector.counts) same(rateHeaders(r.headers), {}, vector.why);
    const after = await server.request("GET", "/rl/page", client);
    const expected = 50 - (vector.counts ? 2 : 1);
    check(after.headers["x-ratelimit-remaining"] === String(expected),
      `${vector.why} ${vector.method} ${vector.path}: remaining ${after.headers["x-ratelimit-remaining"]}, expected ${expected}`);
  }
});

await test("health and readiness never count", async () => {
  const server = await start({ TINA4_RATE_LIMIT: "2" });
  const page: number[] = [];
  for (let i = 0; i < 3; i++) page.push((await server.request("GET", "/rl/page")).status);
  same(page, [200, 200, 429], "the page");
  for (const path of ["/__health", "/health", "/__ready", "/ready"]) {
    for (let i = 0; i < 3; i++) {
      const r = await server.request("GET", path);
      check(r.status !== 429, `${path} answered 429`);
      same(rateHeaders(r.headers), {}, path);
    }
  }
  check((await server.request("GET", "/__health")).status === 200, "/__health is not 200 for an exhausted client");
});

// ── wire-429 ────────────────────────────────────────────────────────────

await test("the 429 has exact bytes and headers", async () => {
  const server = await start({ TINA4_RATE_LIMIT: "3" });
  for (let i = 0; i < 3; i++) check((await server.request("GET", "/rl/page")).status === 200, `request ${i} was refused`);
  const before = Date.now() / 1000;
  const r = await server.request("GET", "/rl/page");
  check(r.status === DENIED.status, `status ${r.status}`);
  check(r.headers["content-type"].split(";")[0].trim() === DENIED.content_type_media, `content-type ${r.headers["content-type"]}`);
  check(r.headers["cache-control"] === "no-store", `cache-control ${r.headers["cache-control"]}`);
  const retry = r.headers["retry-after"];
  check(/^\d+$/.test(retry) && Number(retry) >= 1 && Number(retry) <= 20, `retry-after ${retry}`);
  check(r.body.toString() === DENIED.body_template.replace("<retry_after>", retry), `body ${r.body.toString()}`);
  check(r.headers["x-ratelimit-limit"] === "3", `limit ${r.headers["x-ratelimit-limit"]}`);
  check(r.headers["x-ratelimit-remaining"] === "0", `remaining ${r.headers["x-ratelimit-remaining"]}`);
  const reset = Number(r.headers["x-ratelimit-reset"]);
  check(reset >= before + 55 && reset <= before + 62, `X-RateLimit-Reset ${reset} is not the absolute epoch the bucket is full`);
  // A refusal is still a page: it carries the security headers every refusal gets.
  check(r.headers["x-content-type-options"] === "nosniff", "the 429 has no security headers");
  const example = DENIED.example;
  const body = rlx.deniedRateLimitBody({ allowed: false, limit: example.limit, remaining: 0, reset: example.reset, retryAfter: example.retry_after });
  check(String(body) === example.body, `deniedRateLimitBody gave ${body}`);
});

await test("a head 429 has no body", async () => {
  const server = await start({ TINA4_RATE_LIMIT: "1" });
  check((await server.request("HEAD", "/rl/page")).status === 200, "the first HEAD was refused");
  const r = await server.request("HEAD", "/rl/page");
  check(r.status === 429 && r.body.length === 0, `status ${r.status} body ${r.body.length} bytes`);
  check(/^\d+$/.test(r.headers["retry-after"] ?? "") && r.headers["cache-control"] === "no-store", JSON.stringify(r.headers));
  check(r.headers["x-ratelimit-remaining"] === "0", `remaining ${r.headers["x-ratelimit-remaining"]}`);
});

await test("the 429 carries cors for an allowed origin", async () => {
  const server = await start({ TINA4_RATE_LIMIT: "1", TINA4_CORS_ORIGINS: "https://app.example" });
  const origin = { Origin: "https://app.example" };
  check((await server.request("GET", "/rl/page", origin)).status === 200, "the first request was refused");
  const r = await server.request("GET", "/rl/page", origin);
  check(r.status === 429, `status ${r.status}`);
  check(r.headers["access-control-allow-origin"] === "https://app.example", JSON.stringify(r.headers));
});

// ── allowed-headers-framework-owned ─────────────────────────────────────

await test("allowed responses carry an absolute reset", async () => {
  const server = await start({ TINA4_RATE_LIMIT: "4", TINA4_RATE_WINDOW: "60" });
  const before = Date.now() / 1000;
  const r = await server.request("GET", "/rl/page");
  check(r.headers["x-ratelimit-limit"] === "4", `limit ${r.headers["x-ratelimit-limit"]}`);
  check(r.headers["x-ratelimit-remaining"] === "3", `remaining ${r.headers["x-ratelimit-remaining"]}`);
  // one token spent at 4 per 60s: full again 15 seconds from now, as an epoch
  const reset = Number(r.headers["x-ratelimit-reset"]);
  check(reset >= before + 14 && reset <= before + 17, `reset ${reset}, now ${before}`);
});

await test("a route cannot overwrite the rate headers", async () => {
  const server = await start({ TINA4_RATE_LIMIT: "5" });
  const r = await server.request("GET", "/rl/spoof");
  check(r.headers["x-ratelimit-limit"] === "5", `limit ${r.headers["x-ratelimit-limit"]}`);
  check(r.headers["x-ratelimit-remaining"] === "4", `remaining ${r.headers["x-ratelimit-remaining"]}`);
  check(Number(r.headers["x-ratelimit-reset"]) > Date.now() / 1000, `reset ${r.headers["x-ratelimit-reset"]}`);
});

// ── memory-multi-worker-fails ───────────────────────────────────────────

await test("topology vectors resolve", async () => {
  for (const vector of VECTORS.topology) {
    let error: Error | null = null;
    try { rlx.validateRateLimitTopology(vector.enabled, vector.url, vector.workers); } catch (e) { error = e as Error; }
    if ("error_names" in vector) {
      check(error instanceof rlx.RateLimitConfigError && error.message.includes(vector.error_names), `${JSON.stringify(vector)}: ${error}`);
    } else {
      check(error === null, `${JSON.stringify(vector)}: ${error}`);
    }
  }
  // An external server declaring its workers...
  check((await bootFails({ TINA4_RATE_LIMIT: "10", WEB_CONCURRENCY: "4" })).includes("TINA4_RATE_LIMIT_URL"),
    "WEB_CONCURRENCY=4 did not stop the boot naming TINA4_RATE_LIMIT_URL");
  // ...and the cluster Tina4 starts itself (one worker per CPU in production).
  check(rlx.effectiveRateLimitWorkers({ TINA4_PRODUCTION: "true" }) === (await import("node:os")).cpus().length
    || (await import("node:os")).cpus().length < 2, "the production cluster's workers are not counted");
});

// ── shared-provider-redis ───────────────────────────────────────────────

await test("two coordinators share one redis quota", async () => {
  const labUrl = lab("TINA4_TEST_REDIS_URL");
  const prefix = newPrefix();
  const url = urlFor(labUrl, "redis", prefix);
  const first = new rlx.RateLimitCoordinator(policyFor(url, 5));
  const second = new rlx.RateLimitCoordinator(policyFor(url, 5));
  try {
    const allowed: boolean[] = [];
    for (let n = 0; n < 8; n++) allowed.push((await (n % 2 ? first : second).consume("ip:203.0.113.9")).allowed);
    same(allowed, [true, true, true, true, true, false, false, false], "shared quota");
    const [exists, pttl] = await witness(labUrl, ["EXISTS", `${prefix}:ip:203.0.113.9`], ["PTTL", `${prefix}:ip:203.0.113.9`]);
    check(exists === 1, `the key ${prefix}:ip:203.0.113.9 is not stored`);
    check(typeof pttl === "number" && pttl > 0 && pttl <= 60000, `PTTL ${pttl}`);
  } finally {
    first.close();
    second.close();
    await dropPrefix(labUrl, prefix);
  }
});

async function contend(url: string, limit: number, workers: number): Promise<number> {
  const coordinators = Array.from({ length: workers }, () => new rlx.RateLimitCoordinator(policyFor(url, limit)));
  try {
    await Promise.all(coordinators.map((c) => c.store.ping()));
    const decisions = await Promise.all(coordinators.map((c) => c.consume("ip:198.51.100.200")));
    check(decisions.every((d) => d !== null), "a consume failed");
    return decisions.filter((d) => d.allowed).length;
  } finally {
    for (const c of coordinators) c.close();
  }
}

await test("concurrent consumes never exceed the limit", async () => {
  const labUrl = lab("TINA4_TEST_REDIS_URL");
  const prefix = newPrefix();
  try {
    const allowed = await contend(urlFor(labUrl, "redis", prefix), 20, 60);
    check(allowed === 20, `${allowed} of 60 allowed on a limit of 20`);
  } finally {
    await dropPrefix(labUrl, prefix);
  }
});

await test("valkey shares a quota too", async () => {
  const labUrl = lab("TINA4_TEST_VALKEY_URL");
  const prefix = newPrefix();
  const url = urlFor(labUrl, "valkey", prefix);
  try {
    check(rlx.parseRateLimitPolicy({ TINA4_RATE_LIMIT_URL: url }).url === url, "valkey:// is not accepted");
    const allowed = await contend(url, 7, 25);
    check(allowed === 7, `${allowed} of 25 allowed on a limit of 7`);
  } finally {
    await dropPrefix(labUrl, prefix);
  }
});

// ── provider-startup-validation ─────────────────────────────────────────

await test("an unreachable provider stops startup", async () => {
  const dead = await freePort();
  const output = await bootFails({ TINA4_RATE_LIMIT: "5", TINA4_RATE_LIMIT_URL: `redis://:${SECRET}@127.0.0.1:${dead}/0` });
  check(output.includes("TINA4_RATE_LIMIT_URL") && output.includes("unreachable"), output);
  check(!output.includes(SECRET), "the password is in the output");
});

await test("the provider password never appears in errors", async () => {
  const dead = await freePort();
  await withEnv({ TINA4_RATE_LIMIT: "5", TINA4_RATE_LIMIT_URL: `redis://:${SECRET}@127.0.0.1:${dead}/0` }, async () => {
    const error = await raised(() => rlx.loadRateLimitPolicy());
    check(error instanceof rlx.RateLimitConfigError, `loadRateLimitPolicy gave ${error}`);
    check(error!.message.includes("TINA4_RATE_LIMIT_URL") && !error!.message.includes(SECRET), error!.message);
  });
  let error: Error | null = null;
  try { rlx.parseRateLimitPolicy({ TINA4_RATE_LIMIT_URL: `redis://:${SECRET}@cache:notaport/0` }); } catch (e) { error = e as Error; }
  check(error instanceof rlx.RateLimitConfigError && !error.message.includes(SECRET), String(error));
});

await test("a password protected redis is used with the url credentials", async () => {
  const labUrl = lab("TINA4_TEST_REDIS_AUTH_URL");
  const prefix = newPrefix();
  try {
    await withEnv({ TINA4_RATE_LIMIT: "2", TINA4_RATE_LIMIT_URL: urlFor(labUrl, "redis", prefix) }, async () => {
      await rlx.loadRateLimitPolicy();
      const allowed: boolean[] = [];
      for (let i = 0; i < 3; i++) allowed.push((await rlx.rateLimitCoordinator().consume("ip:203.0.113.1")).allowed);
      same(allowed, [true, true, false], "authenticated quota");
      const [deleted] = await witness(labUrl, ["DEL", `${prefix}:ip:203.0.113.1`]);
      check(deleted === 1, `the authenticated store wrote nothing (DEL ${deleted})`);
    });
    const wrong = new URL(labUrl);
    wrong.password = "wrong-password";
    await withEnv({ TINA4_RATE_LIMIT: "2", TINA4_RATE_LIMIT_URL: urlFor(wrong.toString(), "redis", prefix) }, async () => {
      const error = await raised(() => rlx.loadRateLimitPolicy());
      check(error instanceof rlx.RateLimitConfigError && error.message.includes("TINA4_RATE_LIMIT_URL"), String(error));
      check(!error!.message.includes("wrong-password"), error!.message);
    });
  } finally {
    await dropPrefix(labUrl, prefix);
  }
});

// ── provider-outage-fails-open ──────────────────────────────────────────

/** A real TCP relay in front of the lab Redis that can be cut and restored. */
class Relay {
  server!: net.Server;
  sockets = new Set<net.Socket>();
  constructor(readonly host: string, readonly target: number, public port = 0) {}

  async open(): Promise<this> {
    this.server = net.createServer((client) => {
      const upstream = net.connect({ host: this.host, port: this.target });
      for (const s of [client, upstream]) {
        this.sockets.add(s);
        s.on("error", () => { client.destroy(); upstream.destroy(); });
        s.on("close", () => { this.sockets.delete(s); client.destroy(); upstream.destroy(); });
      }
      client.pipe(upstream);
      upstream.pipe(client);
    });
    await new Promise<void>((done, reject) => {
      this.server.once("error", reject);
      this.server.listen(this.port, "127.0.0.1", () => done());
    });
    this.port = (this.server.address() as net.AddressInfo).port;
    return this;
  }

  async close(): Promise<void> {
    const closed = new Promise((r) => this.server.close(r));
    for (const s of this.sockets) s.destroy();
    this.sockets.clear();
    await closed;
  }
}

await test("a provider outage fails open and reports degraded", async () => {
  const labUrl = lab("TINA4_TEST_REDIS_URL");
  const u = new URL(labUrl);
  const db = u.pathname.replace(/^\//, "") || "0";
  const prefix = newPrefix();
  let relay = await new Relay(u.hostname, Number(u.port || 6379)).open();
  const client = { "X-Forwarded-For": "198.51.100.50" };
  try {
    const server = await start({
      TINA4_RATE_LIMIT: "1", TINA4_RATE_WINDOW: "60", TINA4_TRUSTED_PROXIES: "127.0.0.1",
      TINA4_RATE_LIMIT_URL: `redis://127.0.0.1:${relay.port}/${db}?prefix=${prefix}`,
    });
    const degraded = async (n: number) => {
      const r = await server.request("GET", "/rl/degraded", { "X-Forwarded-For": ip(150 + n) });
      check(r.status === 200, `/rl/degraded answered ${r.status}`);
      return JSON.parse(r.body.toString()).degraded;
    };
    const first = await server.request("GET", "/rl/page", client);
    check(first.status === 200 && first.headers["x-ratelimit-remaining"] === "0", `${first.status} ${JSON.stringify(first.headers)}`);
    check((await server.request("GET", "/rl/page", client)).status === 429, "the shared bucket did not refuse");
    check((await degraded(0)) === false, "degraded before the outage");
    await relay.close();
    await sleep(200);
    for (let i = 0; i < 3; i++) {
      const r = await server.request("GET", "/rl/page", client);
      check(r.status === 200, `an outage must let the request through (got ${r.status})`);
      same(rateHeaders(r.headers), {}, "rate headers during the outage");
    }
    check((await degraded(1)) === true, "not degraded during the outage");
    const count = server.output.split("Rate-limit provider").length - 1;
    check(count === 1, `the outage diagnostic is not bounded: logged ${count} times\n${server.output}`);
    relay = await new Relay(u.hostname, Number(u.port || 6379), relay.port).open();
    // Back on the same quota in Redis: the bucket is still empty, never a fresh memory one.
    const back = await server.request("GET", "/rl/page", client);
    check(back.status === 429, `after the outage the client answered ${back.status}`);
    check((await degraded(2)) === false, "still degraded once the provider answered");
  } finally {
    await stopAll();
    await relay.close().catch(() => undefined);
    await dropPrefix(labUrl, prefix);
  }
});

for (const root of roots) removeDirRetrying(root);
console.log(`\n${"=".repeat(50)}`);
console.log(`  Results: \x1b[32m${pass} passed\x1b[0m, \x1b[31m${fail} failed\x1b[0m`);
console.log(`${"=".repeat(50)}\n`);
exitOnceDrained(fail > 0 ? 1 : 0);
