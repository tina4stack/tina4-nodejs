/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * Feature 30, the response model and representation types (ADR-0050 as
 * accepted and amended 2026-12-08), against the shared fixture
 * tina4-documentation/plan/v3/fixtures/response_types_contract.json.
 *
 * One request-local builder buffers status, fields and representation; no
 * helper writes to the socket, and the finaliser commits once after the
 * after-hooks unwind. A returned string is text/plain (no markup sniffing),
 * JSON is strict, and file() streams a regular file.
 *
 * NO MOCKS. Every case runs in a real Tina4 app (test/_responseTypesApp.ts)
 * booted through startServer() in a child process and is read off a raw
 * loopback socket: the wire cases, the builder cases (the route makes the call
 * and answers what the builder holds or what the call threw), the ORM cases on
 * a real SQLite database, and the file cases on a real temporary filesystem.
 * A second boot runs the production cluster (TINA4_PRODUCTION=true) and
 * repeats the cases whose bytes it decides on its own worker processes.
 *
 * Each check names its fixture case id and name.
 * Run with: npx tsx test/responseTypesContract.test.ts
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, symlinkSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import net from "node:net";

import { TSX_CLI, killProcessTree } from "./_portableSpawn.ts";
import { removeDirRetrying } from "./_tempDir.ts";

const REPO = resolve(import.meta.dirname, "..");
const APP = join(REPO, "test", "_responseTypesApp.ts");

let passed = 0;
let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (ok) { passed++; console.log(`  PASS ${name}`); }
  else { failed++; console.error(`  FAIL ${name} ${detail}`); }
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

// The shared table the fixture owns (constants.mime_table), copied byte for byte.
const MIME_TABLE: Record<string, string> = {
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
};

const BIG = 64 * 1024 * 1024;

// ── the temporary project ─────────────────────────────────────────────────────

interface Fs {
  root: string;
  outside: string;
  fifo: string | null;
  link: string;
}

function buildProject(): Fs {
  const root = mkdtempSync(join(tmpdir(), "tina4-resptypes-"));
  const outside = mkdtempSync(join(tmpdir(), "tina4-resptypes-outside-"));
  for (const dir of ["src/routes", "files", "downloads", "public", "mime", "dir", "secretdir"]) {
    mkdirSync(join(root, dir), { recursive: true });
  }
  writeFileSync(join(root, "package.json"), '{"name":"resptypes","type":"module","private":true}\n');
  writeFileSync(join(root, "secret.env"), "SECRET=1\n");
  writeFileSync(join(root, "secret.txt"), "outside the root\n");
  writeFileSync(join(root, "secretdir", "secret.txt"), "outside the root\n");
  writeFileSync(join(root, "public", "inside.txt"), "inside the root\n");
  writeFileSync(join(outside, "outside.txt"), "an absolute path chosen by the app\n");
  writeFileSync(join(root, "dir", "report.csv"), "a,b\n1,2\n");
  writeFileSync(join(root, "ten.txt"), "0123456789");
  for (const ext of Object.keys(MIME_TABLE)) writeFileSync(join(root, "mime", `file${ext}`), "x");
  writeFileSync(join(root, "mime", "data.qqq"), "x");

  // 64 MiB of real bytes, written in 1 MiB pieces so this process never holds it.
  const fd = openSync(join(root, "big.bin"), "w");
  const piece = Buffer.alloc(1024 * 1024, 0x5a);
  for (let i = 0; i < BIG / piece.length; i++) writeSync(fd, piece);
  closeSync(fd);

  // RT-F05: a link inside the root that resolves outside it. POSIX gets the
  // fixture's file symlink; Windows cannot create one without elevation, so it
  // gets a directory junction (no privilege needed), which file() follows the
  // same way when it resolves the path.
  let link: string;
  if (process.platform === "win32") {
    symlinkSync(join(root, "secretdir"), join(root, "public", "linkdir"), "junction");
    link = join("linkdir", "secret.txt");
  } else {
    symlinkSync("../secret.txt", join(root, "public", "link"));
    link = "link";
  }

  // RT-F03: a named pipe (POSIX only; the fixture has Windows run RT-F01 again).
  let fifo: string | null = null;
  if (process.platform !== "win32") {
    fifo = join(root, "pipe");
    const made = spawnSync("mkfifo", [fifo]);
    if (made.status !== 0) throw new Error(`mkfifo failed: ${made.stderr}`);
  }
  return { root, outside, fifo, link };
}

// ── a real Tina4 server in a child process ────────────────────────────────────

interface Booted {
  child: ChildProcess;
  port: number;
  log: () => string;
}

async function freePort(): Promise<number> {
  // The child runs with TINA4_DEBUG unset and TINA4_NO_AI_PORT, so it opens no
  // second (AI) port: one free port is all it needs.
  const probe = net.createServer();
  await new Promise<void>((r) => probe.listen(0, "127.0.0.1", r));
  const { port } = probe.address() as net.AddressInfo;
  await new Promise<void>((r) => probe.close(() => r()));
  return port;
}

async function boot(fsx: Fs, name: string, extraEnv: Record<string, string>): Promise<Booted> {
  const port = await freePort();
  const logPath = join(fsx.root, `${name}.log`);
  const fd = openSync(logPath, "w");
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of ["TINA4_DEBUG", "TINA4_PRODUCTION", "TINA4_LOG_LEVEL", "TINA4_LOG_FORMAT", "TINA4_NO_AI_PORT"]) delete env[key];
  const child = spawn(process.execPath, [TSX_CLI, APP], {
    cwd: fsx.root,
    detached: true,
    stdio: ["ignore", fd, fd],
    env: {
      ...env,
      RT_PORT: String(port),
      RT_ROOT: fsx.root,
      RT_OUTSIDE: fsx.outside,
      RT_LINK: fsx.link,
      ...(fsx.fifo ? { RT_FIFO: fsx.fifo } : {}),
      TINA4_OVERRIDE_CLIENT: "true",
      TINA4_NO_BROWSER: "true",
      TINA4_NO_AI_PORT: "true",
      TINA4_RATE_LIMIT: "false",
      TINA4_AUTO_MIGRATE: "false",
      // a production boot refuses to start without a signing secret (ADR-0079 s2)
      TINA4_SECRET: Buffer.byteLength(process.env.TINA4_SECRET ?? "") >= 32
        ? process.env.TINA4_SECRET!
        : "tina4-nodejs-response-types-secret-0123456789abcdef",
      ...extraEnv,
    },
  });
  closeSync(fd);
  const booted = { child, port, log: () => readFileSync(logPath, "utf8") };
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) break;
    const answer = await request(port, "GET", "/ready", {}, 3000).catch(() => null);
    if (answer?.status === 200) return booted;
    await sleep(250);
  }
  const log = booted.log();
  stop(booted);
  throw new Error(`the ${name} server never came up:\n${log.slice(-3000)}`);
}

function stop(booted: Booted | undefined): void {
  if (!booted) return;
  try {
    if (booted.child.pid && booted.child.exitCode === null) killProcessTree(booted.child.pid);
  } catch {
    /* already gone */
  }
}

// ── raw HTTP over a loopback socket ───────────────────────────────────────────

interface Answer {
  status: number;
  /** Every field line, in wire order, names lower-cased. */
  fields: Array<[string, string]>;
  body: Buffer;
  ms: number;
}

const field = (a: Answer, name: string): string | undefined => a.fields.find(([n]) => n === name.toLowerCase())?.[1];
const fieldCount = (a: Answer, name: string): number => a.fields.filter(([n]) => n === name.toLowerCase()).length;
const text = (a: Answer): string => a.body.toString("utf8");

function dechunk(body: Buffer): Buffer {
  const parts: Buffer[] = [];
  let at = 0;
  while (at < body.length) {
    const lineEnd = body.indexOf("\r\n", at);
    if (lineEnd < 0) break;
    const size = parseInt(body.subarray(at, lineEnd).toString("latin1"), 16);
    if (!Number.isFinite(size) || size === 0) break;
    parts.push(body.subarray(lineEnd + 2, lineEnd + 2 + size));
    at = lineEnd + 2 + size + 2;
  }
  return Buffer.concat(parts);
}

function parse(data: Buffer, started: number): Answer {
  const headEnd = data.indexOf("\r\n\r\n");
  if (headEnd < 0) throw new Error(`no response head: ${JSON.stringify(data.toString("latin1").slice(0, 200))}`);
  const lines = data.subarray(0, headEnd).toString("latin1").split("\r\n");
  const status = Number(lines.shift()!.split(" ")[1]);
  const fields: Array<[string, string]> = lines.map((line) => {
    const colon = line.indexOf(":");
    return [line.slice(0, colon).trim().toLowerCase(), line.slice(colon + 1).trim()];
  });
  let body = data.subarray(headEnd + 4);
  if (fields.some(([n, v]) => n === "transfer-encoding" && v.toLowerCase().includes("chunked"))) body = dechunk(body);
  return { status, fields, body, ms: Date.now() - started };
}

/** One request with Connection: close; the answer is everything read until the server closes. */
function request(port: number, method: string, path: string, headers: Record<string, string> = {}, timeoutMs = 15_000): Promise<Answer> {
  return new Promise((resolveAnswer, reject) => {
    const started = Date.now();
    const chunks: Buffer[] = [];
    const extra = Object.entries(headers).map(([k, v]) => `${k}: ${v}\r\n`).join("");
    const socket = net.connect(port, "127.0.0.1", () => {
      socket.write(`${method} ${path} HTTP/1.1\r\nHost: localhost\r\n${extra}Connection: close\r\n\r\n`);
    });
    socket.on("data", (chunk) => chunks.push(chunk));
    socket.on("error", reject);
    socket.on("close", () => {
      try {
        resolveAnswer(parse(Buffer.concat(chunks), started));
      } catch (error) {
        reject(error);
      }
    });
    socket.setTimeout(timeoutMs, () => socket.destroy());
  });
}

/** GET a large body while reading slowly: pause the socket every MiB. Counts bytes, keeps none. */
function slowDownload(port: number, path: string): Promise<{ status: number; contentLength: string | undefined; received: number }> {
  return new Promise((resolveDownload, reject) => {
    let head = Buffer.alloc(0);
    let status = 0;
    let contentLength: string | undefined;
    let received = 0;
    let sincePause = 0;
    const socket = net.connect(port, "127.0.0.1", () => {
      socket.write(`GET ${path} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n`);
    });
    socket.on("data", (chunk: Buffer) => {
      let rest = chunk;
      if (status === 0) {
        head = Buffer.concat([head, chunk]);
        const end = head.indexOf("\r\n\r\n");
        if (end < 0) return;
        const answer = parse(head, Date.now());
        status = answer.status;
        contentLength = field(answer, "content-length");
        rest = head.subarray(end + 4);
        head = Buffer.alloc(0);
      }
      received += rest.length;
      sincePause += rest.length;
      if (sincePause >= 1024 * 1024) {
        sincePause = 0;
        socket.pause();
        setTimeout(() => socket.resume(), 25);
      }
    });
    socket.on("error", reject);
    socket.on("close", () => resolveDownload({ status, contentLength, received }));
  });
}

const json = (a: Answer): any => {
  try {
    return JSON.parse(text(a));
  } catch {
    return null;
  }
};

const ENVELOPE_KEYS = ["error", "code", "message", "status", "request_id"];
function isProduction500(a: Answer): boolean {
  const body = json(a);
  return a.status === 500
    && field(a, "content-type") === "application/json"
    && body !== null
    && JSON.stringify(Object.keys(body)) === JSON.stringify(ENVELOPE_KEYS)
    && body.error === true && body.code === "INTERNAL_SERVER_ERROR"
    && body.message === "Internal Server Error" && body.status === 500;
}

const API = { Accept: "application/json" };

// ── the cases ─────────────────────────────────────────────────────────────────

async function automaticSelection(port: number): Promise<void> {
  let a = await request(port, "GET", "/a01");
  check("RT-A01 a returned response builder is used unchanged",
    a.status === 202 && field(a, "content-type") === "text/plain; charset=utf-8" && text(a) === "ok",
    `${a.status} ${field(a, "content-type")} ${text(a)}`);

  a = await request(port, "GET", "/a02");
  check("RT-A02 a handler that returns nothing and touched nothing answers 204",
    a.status === 204 && a.body.length === 0 && fieldCount(a, "content-type") === 0 && fieldCount(a, "content-length") === 0,
    `${a.status} ${JSON.stringify(a.fields)}`);

  a = await request(port, "GET", "/a03");
  check("RT-A03 a handler that returns nothing keeps the body it set",
    a.status === 200 && field(a, "content-type") === "application/json" && text(a) === '{"a":1}',
    `${a.status} ${field(a, "content-type")} ${text(a)}`);

  a = await request(port, "GET", "/a04");
  check("RT-A04 a returned map is strict json",
    a.status === 200 && field(a, "content-type") === "application/json" && text(a) === '{"b":2,"a":1}',
    `${a.status} ${field(a, "content-type")} ${text(a)}`);

  a = await request(port, "GET", "/a05");
  check("RT-A05 a returned string that looks like markup is text not html",
    a.status === 200 && field(a, "content-type") === "text/plain; charset=utf-8" && text(a) === "<h1>name</h1>",
    `${a.status} ${field(a, "content-type")} ${text(a)}`);

  a = await request(port, "GET", "/a06");
  check("RT-A06 a returned plain string is text",
    a.status === 200 && field(a, "content-type") === "text/plain; charset=utf-8" && text(a) === "hello",
    `${a.status} ${field(a, "content-type")} ${text(a)}`);

  a = await request(port, "GET", "/a07");
  check("RT-A07 a returned byte string is octet stream",
    a.status === 200 && field(a, "content-type") === "application/octet-stream" && a.body.toString("hex") === "00ff",
    `${a.status} ${field(a, "content-type")} ${a.body.toString("hex")}`);

  const scalars = await Promise.all(["/a08/bool", "/a08/int", "/a08/float"].map((p) => request(port, "GET", p)));
  check("RT-A08 a returned boolean or number is a json scalar",
    scalars.every((s) => s.status === 200 && field(s, "content-type") === "application/json")
      && JSON.stringify(scalars.map(text)) === JSON.stringify(["true", "42", "1.5"]),
    JSON.stringify(scalars.map((s) => [s.status, field(s, "content-type"), text(s)])));

  a = await request(port, "GET", "/a09");
  check("RT-A09 a returned integer is never taken as a status",
    a.status === 200 && field(a, "content-type") === "application/json" && text(a) === "404",
    `${a.status} ${field(a, "content-type")} ${text(a)}`);

  a = await request(port, "GET", "/a10", API);
  check("RT-A10 a returned value json cannot represent is a production 500",
    isProduction500(a) && !text(a).includes("w1dget"), `${a.status} ${text(a)}`);
}

async function helpers(port: number): Promise<void> {
  let a = await request(port, "GET", "/h01");
  check("RT-H01 json null is a 200 with body null",
    a.status === 200 && field(a, "content-type") === "application/json" && text(a) === "null",
    `${a.status} ${field(a, "content-type")} ${text(a)}`);

  a = await request(port, "GET", "/h02");
  check("RT-H02 a status set before a helper is kept", a.status === 201 && text(a) === '{"id":7}', `${a.status} ${text(a)}`);

  const types = await Promise.all(["html", "text", "xml", "binary", "png"].map((p) => request(port, "GET", `/h03/${p}`)));
  const want = ["text/html; charset=utf-8", "text/plain; charset=utf-8", "application/xml; charset=utf-8", "application/octet-stream", "image/png"];
  check("RT-H03 each helper sets exactly its media type",
    JSON.stringify(types.map((t) => field(t, "content-type"))) === JSON.stringify(want)
      && types.every((t) => fieldCount(t, "content-type") === 1),
    JSON.stringify(types.map((t) => field(t, "content-type"))));

  a = await request(port, "GET", "/h04");
  check("RT-H04 the error helper emits the canonical object",
    a.status === 400 && field(a, "content-type") === "application/json"
      && text(a) === '{"error":true,"code":"VALIDATION_FAILED","message":"Email is required","status":400}',
    `${a.status} ${text(a)}`);

  const refusals = await Promise.all(["html", "text", "xml"].map((p) => request(port, "GET", `/h05/${p}`)));
  check("RT-H05 an object passed to html text or xml is a type error",
    refusals.every((r, i) => {
      const body = json(r);
      return body?.threw === true && body.category === "TypeError"
        && body.message.includes(["html", "text", "xml"][i]) && body.state.body === null;
    }),
    JSON.stringify(refusals.map(json)));

  const statuses = await Promise.all(["199", "600"].map((c) => request(port, "GET", `/h06/${c}`)));
  check("RT-H06 a final status outside 200 to 599 is refused",
    statuses.every((s) => json(s)?.category === "RangeError" && json(s)?.state.status === 200),
    JSON.stringify(statuses.map(json)));
}

async function strictJson(booted: Booted): Promise<void> {
  const port = booted.port;
  let a = await request(port, "GET", "/j01");
  check("RT-J01 json bytes are compact unicode and keep key order",
    text(a) === '{"z":"café","a":"a/b","n":[1,2]}' && a.body.equals(Buffer.from('{"z":"café","a":"a/b","n":[1,2]}', "utf8")),
    text(a));

  const refused = await Promise.all(["/j02/a", "/j02/b"].map((p) => request(port, "GET", p, API)));
  check("RT-J02 nan and infinity are refused", refused.every(isProduction500), JSON.stringify(refused.map((r) => [r.status, text(r)])));

  a = await request(port, "GET", "/j03", API);
  check("RT-J03 an unsafe integer is refused", isProduction500(a), `${a.status} ${text(a)}`);

  // the log line of the three 500s above and of RT-A10: the error class, never the value
  await sleep(300);
  const log = booted.log();
  check("RT-A10 RT-J02 RT-J03 the log names ResponseSerializationError and never the offending value",
    (log.match(/ResponseSerializationError/g) ?? []).length >= 4
      && !log.includes("w1dget-s3cret-value") && !/\bNaN\b/.test(log) && !log.includes("Infinity")
      && !log.includes("9007199254740992"),
    log.split("\n").filter((l) => /Serializ|NaN|Infinity|9007|w1dget/.test(l)).join(" | "));

  a = await request(port, "GET", "/j04");
  let body = json(a);
  check("RT-J04 a cycle is refused with its path",
    body?.category === "ResponseSerializationError" && body.path === "$.self"
      && body.state.contentType === null && body.state.body === null,
    text(a));
  a = await request(port, "GET", "/j04/indirect");
  body = json(a);
  check("RT-J04 an indirect cycle is refused with its path",
    body?.category === "ResponseSerializationError" && body.path === "$.list[0].back", text(a));

  a = await request(port, "GET", "/j05");
  body = json(a);
  check("RT-J05 a set is refused so the app turns it into a list",
    body?.category === "ResponseSerializationError" && body.path === "$.tags", text(a));

  const keys = await Promise.all(["/j06/map", "/j06/symbol"].map((p) => request(port, "GET", p)));
  check("RT-J06 a non string map key is refused",
    keys.every((k) => json(k)?.category === "ResponseSerializationError" && json(k)?.path === "$"),
    JSON.stringify(keys.map(json)));

  a = await request(port, "GET", "/j07");
  body = json(a);
  check("RT-J07 the error path names the nested position",
    body?.category === "ResponseSerializationError" && body.path === "$.users[2].balance"
      && !body.message.includes("w1dget"),
    text(a));

  a = await request(port, "GET", "/j08", API);
  check("RT-J08 a serialization failure commits nothing",
    isProduction500(a) && fieldCount(a, "x-before") === 0, `${a.status} ${JSON.stringify(a.fields)} ${text(a)}`);
}

async function nativeTypes(port: number): Promise<void> {
  let a = await request(port, "GET", "/t01");
  check("RT-T01 a naive datetime is iso 8601 with a T (a JavaScript Date always carries a zone, so the Z form)",
    text(a) === '{"at":"2026-12-08T10:00:00Z"}', text(a));
  check("RT-T02 a utc datetime carries Z", text(a) === '{"at":"2026-12-08T10:00:00Z"}', text(a));

  a = await request(port, "GET", "/t03");
  check("RT-T03 a fractional second appears only when non zero",
    text(a) === '{"at":"2026-12-08T10:00:00.25Z","ms100":"2026-12-08T10:00:00.1Z","ms001":"2026-12-08T10:00:00.001Z"}', text(a));

  a = await request(port, "GET", "/t04");
  check("RT-T04 a date is iso 8601 (JavaScript has no date-only type: a date string is kept, a Date is its instant)",
    text(a) === '{"d":"2026-12-08","midnight":"2026-12-08T00:00:00Z"}', text(a));

  a = await request(port, "GET", "/t05");
  check("RT-T05 bytes inside a structure are base64", text(a) === '{"b":"aGk=","u":"aGk="}', text(a));

  a = await request(port, "GET", "/t06");
  check("RT-T06 a uuid is its canonical string (no UUID type in JavaScript: the string is sent unchanged)",
    text(a) === '{"id":"A0EEBC99-9C0B-4EF8-BB6D-6BB9BD380A11"}', text(a));

  a = await request(port, "GET", "/t07");
  check("RT-T07 a decimal is its exact string (no Decimal type in JavaScript: a decimal string is kept exactly)",
    text(a) === '{"price":"12.50","n":12.5}', text(a));

  a = await request(port, "GET", "/x01");
  check("NODE-X01 a Point, a docstore ObjectId and the MongoDB driver's ObjectId/Decimal128/Long/Int32/Double/Binary serialise to their JSON meaning",
    a.status === 200 && text(a) === '{"point":{"type":"Point","coordinates":[18.42,-33.92]},"doc":"65a1b2c3d4e5f60718293a4b",'
      + '"oid":"65a1b2c3d4e5f60718293a4c","dec":"12.50","long":42,"i32":7,"dbl":1.5,"bin":"aGk="}', text(a));
  a = await request(port, "GET", "/x02");
  check("NODE-X02 an unsupported BSON type raises at its path",
    json(a)?.threw === true && json(a)?.path === "$.at" && json(a)?.state?.body === null, text(a));
  a = await request(port, "GET", "/x03");
  check("NODE-X03 a BSON Long outside +/-(2^53-1) raises",
    json(a)?.threw === true && json(a)?.path === "$.n", text(a));

  a = await request(port, "GET", "/x04");
  check("NODE-X04 an object property holding undefined is an absent key (JavaScript's optional field), null is kept",
    a.status === 200 && text(a) === '{"a":1,"c":{"e":null}}', text(a));
  a = await request(port, "GET", "/x05");
  check("NODE-X05 undefined as an array element raises at its index",
    json(a)?.threw === true && json(a)?.path === "$.list[1]", text(a));
  a = await request(port, "GET", "/x06");
  check("NODE-X06 json(undefined) raises at the root",
    json(a)?.threw === true && json(a)?.path === "$", text(a));

  const model = await request(port, "GET", "/t08/model");
  const own = await request(port, "GET", "/t08/tojson");
  const body = json(model);
  check("RT-T08 a model returned whole matches its own to_json",
    model.status === 200 && field(model, "content-type") === "application/json"
      && text(model) === text(own) && body?.data === "aGk=" && body?.at === "2026-12-08T10:00:00",
    `${text(model)} vs ${text(own)}`);
}

async function ormValues(port: number): Promise<void> {
  let a = await request(port, "GET", "/r01");
  let body = json(a);
  check("RT-R01 a list of models is a list of objects",
    Array.isArray(body) && body.length === 2 && body.every((row: any) => typeof row === "object" && row.name && "price" in row)
      && body[0].name === "first" && body[1].name === "second",
    text(a));

  a = await request(port, "GET", "/r02");
  body = json(a);
  check("RT-R02 a model nested in a map is normalised",
    body?.user?.name === "first" && body?.meta?.owner?.name === "first" && body.meta.owner.data === "aGk=", text(a));

  a = await request(port, "GET", "/r03");
  check("RT-R03 a database result nested in a list is its records",
    text(a) === '[[{"id":1,"name":"first"},{"id":2,"name":"second"}]]', text(a));

  a = await request(port, "GET", "/r04");
  check("RT-R04 an application protocol value recurses", text(a) === '{"x":{"when":"2026-12-08T10:00:00Z"}}', text(a));
}

async function bufferedBuilder(port: number): Promise<void> {
  let a = await request(port, "GET", "/b01");
  check("RT-B01 an after hook can still change a response a helper built",
    a.status === 202 && field(a, "x-after") === "1" && text(a) === '{"a":1}', `${a.status} ${JSON.stringify(a.fields)} ${text(a)}`);

  a = await request(port, "GET", "/b02");
  check("RT-B02 a header set twice under different casing is one field",
    fieldCount(a, "content-type") === 1 && text(a) === "x", JSON.stringify(a.fields));

  a = await request(port, "GET", "/b03");
  const cookies = a.fields.filter(([n]) => n === "set-cookie").map(([, v]) => v);
  check("RT-B03 set cookie accumulates",
    cookies.filter((c) => c.startsWith("a=1") || c.startsWith("b=2")).length === 2, JSON.stringify(cookies));
}

async function bodyless(port: number): Promise<void> {
  let a = await request(port, "HEAD", "/n01");
  check("RT-N01 head keeps the get headers and sends nothing",
    a.status === 200 && field(a, "content-type") === "application/json" && field(a, "content-length") === "7" && a.body.length === 0,
    `${a.status} ${JSON.stringify(a.fields)} ${a.body.length}`);

  const none = await Promise.all(["204", "205"].map((c) => request(port, "GET", `/n02/${c}`)));
  check("RT-N02 204 and 205 carry no representation",
    none.map((n) => n.status).join() === "204,205"
      && none.every((n) => n.body.length === 0 && fieldCount(n, "content-type") === 0 && fieldCount(n, "content-length") === 0),
    JSON.stringify(none.map((n) => [n.status, n.fields, n.body.length])));

  a = await request(port, "GET", "/n03");
  check("RT-N03 304 keeps validators only",
    a.status === 304 && a.body.length === 0 && field(a, "etag") === '"v1"'
      && fieldCount(a, "content-type") === 0 && fieldCount(a, "content-length") === 0,
    `${a.status} ${JSON.stringify(a.fields)}`);
}

async function redirects(port: number): Promise<void> {
  const codes = ["301", "302", "303", "307", "308"];
  const answers = await Promise.all(codes.map((c) => request(port, "GET", `/d01/${c}`)));
  check("RT-D01 the five redirect statuses are accepted",
    answers.every((a, i) => a.status === Number(codes[i]) && field(a, "location") === "/x" && a.body.length === 0
      && fieldCount(a, "content-type") === 0),
    JSON.stringify(answers.map((a) => [a.status, a.fields, text(a)])));

  const refused = await Promise.all(["200", "304"].map((c) => request(port, "GET", `/d02/${c}`)));
  check("RT-D02 any other redirect status is refused",
    refused.every((r) => json(r)?.category === "RangeError" && json(r)?.state.status === 200
      && json(r)?.state.contentType === null),
    JSON.stringify(refused.map(json)));

  let a = await request(port, "GET", "/d03");
  check("RT-D03 non ascii is percent encoded", field(a, "location") === "/caf%C3%A9?q=%C3%A9", JSON.stringify(a.fields));

  const bad = await Promise.all(["space", "empty"].map((p) => request(port, "GET", `/d04/${p}`)));
  check("RT-D04 surrounding whitespace or an empty location is refused",
    bad.every((r) => json(r)?.threw === true && ["TypeError", "RangeError"].includes(json(r)?.category)),
    JSON.stringify(bad.map(json)));

  a = await request(port, "GET", "/d05");
  check("RT-D05 a redirect keeps cookies set before it",
    a.status === 302 && fieldCount(a, "set-cookie") === 1 && field(a, "set-cookie")!.startsWith("s=1"), JSON.stringify(a.fields));
}

async function files(booted: Booted, fsx: Fs): Promise<void> {
  const port = booted.port;
  let a = await request(port, "GET", "/f01");
  check("RT-F01 a directory is 404", a.status === 404 && text(a) === "File not found", `${a.status} ${text(a)}`);

  a = await request(port, "GET", "/f02");
  check("RT-F02 a missing file is 404", a.status === 404, `${a.status}`);

  a = await request(port, "GET", "/f03");
  check(fsx.fifo
    ? "RT-F03 a fifo is 404 and the call does not block"
    : "RT-F03 a fifo is 404 and the call does not block (Windows has no FIFO: RT-F01 runs again, per the fixture)",
  a.status === 404 && a.ms < 1000, `${a.status} in ${a.ms}ms`);

  a = await request(port, "GET", "/f04");
  check("RT-F04 a dot dot segment is 403 before opening", a.status === 403 && !text(a).includes("SECRET"), `${a.status} ${text(a)}`);

  a = await request(port, "GET", "/f05");
  const inside = await request(port, "GET", "/f05/inside");
  check("RT-F05 a symlink out of root is 403",
    a.status === 403 && !text(a).includes("outside") && inside.status === 200 && text(inside) === "inside the root\n",
    `${a.status} ${text(a)} / inside ${inside.status}`);

  a = await request(port, "GET", "/f06");
  check("RT-F06 an absolute path without root is served",
    a.status === 200 && text(a) === "an absolute path chosen by the app\n", `${a.status} ${text(a)}`);

  await request(port, "GET", "/f07/mark");
  const download = await slowDownload(port, "/f07");
  const mem = json(await request(port, "GET", "/f07/peak"));
  const growthMiB = (mem.peak - mem.base) / (1024 * 1024);
  check("RT-F07 a large file streams under a memory ceiling",
    download.status === 200 && download.contentLength === String(BIG) && download.received === BIG && growthMiB < 16,
    `status=${download.status} length=${download.contentLength} received=${download.received} growth=${growthMiB.toFixed(1)}MiB`);
  console.log(`  NOTE RT-F07 peak RSS growth while streaming 64 MiB to a slow reader: ${growthMiB.toFixed(1)} MiB (ceiling 16)`);

  const exts = Object.keys(MIME_TABLE);
  const typed = await Promise.all(exts.map((ext) => request(port, "GET", `/f08?name=file${ext}`)));
  const wrong = exts.filter((ext, i) => typed[i].status !== 200 || field(typed[i], "content-type") !== MIME_TABLE[ext]);
  check("RT-F08 content type comes from the shared table", wrong.length === 0,
    wrong.map((ext) => `${ext}=${field(typed[exts.indexOf(ext)], "content-type")}`).join(" "));

  a = await request(port, "GET", "/f09");
  check("RT-F09 an unknown extension is octet stream", field(a, "content-type") === "application/octet-stream", JSON.stringify(a.fields));

  a = await request(port, "GET", "/f10");
  check("RT-F10 download uses the basename",
    field(a, "content-disposition") === 'attachment; filename="report.csv"' && text(a) === "a,b\n1,2\n", JSON.stringify(a.fields));

  a = await request(port, "GET", "/f11");
  check("RT-F11 a non ascii filename gets filename star",
    field(a, "content-disposition") === "attachment; filename=\"r_sum_.pdf\"; filename*=UTF-8''r%C3%A9sum%C3%A9.pdf",
    JSON.stringify(a.fields));

  const refused = await Promise.all(["separator", "control"].map((p) => request(port, "GET", `/f12/${p}`)));
  check("RT-F12 a filename with a separator or control is refused",
    refused.every((r) => ["TypeError", "RangeError"].includes(json(r)?.category) && json(r)?.state.body === null),
    JSON.stringify(refused.map(json)));

  a = await request(port, "HEAD", "/f13");
  check("RT-F13 head on a file sends no bytes",
    a.status === 200 && field(a, "content-length") === "10" && a.body.length === 0, `${a.status} ${JSON.stringify(a.fields)} ${a.body.length}`);
}

async function surface(port: number): Promise<void> {
  let a = await request(port, "GET", "/s01");
  check("RT-S01 every neutral operation exists",
    JSON.stringify(json(a)?.has) === JSON.stringify(["status", "header", "add_header", "cookie", "json", "html", "text", "xml", "binary", "error", "redirect", "file", "send", "render", "stream"]),
    text(a));

  a = await request(port, "GET", "/s02");
  const norm = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]/g, "");
  check("RT-S02 file takes the six canonical arguments",
    JSON.stringify((json(a)?.parameters ?? []).map(norm)) === JSON.stringify(["path", "status", "contenttype", "download", "filename", "root"]),
    text(a));

  a = await request(port, "GET", "/s03");
  check("RT-S03 ruby drops csv and add cors headers (Node: the names never existed)",
    json(a)?.csv === "undefined" && json(a)?.addCorsHeaders === "undefined", text(a));
}

/** The cases a production cluster worker answers on its own: the same bytes. */
async function cluster(booted: Booted): Promise<void> {
  const port = booted.port;
  let a = await request(port, "GET", "/a05");
  check("RT-A05 [production cluster] a returned string that looks like markup is text not html",
    a.status === 200 && field(a, "content-type") === "text/plain; charset=utf-8" && text(a) === "<h1>name</h1>",
    `${a.status} ${field(a, "content-type")}`);
  a = await request(port, "GET", "/a02");
  check("RT-A02 [production cluster] a handler that returns nothing and touched nothing answers 204",
    a.status === 204 && a.body.length === 0 && fieldCount(a, "content-type") === 0, `${a.status}`);
  a = await request(port, "GET", "/a10", API);
  check("RT-A10 [production cluster] a returned value json cannot represent is a production 500", isProduction500(a), `${a.status} ${text(a)}`);
  a = await request(port, "GET", "/b01");
  check("RT-B01 [production cluster] an after hook can still change a response a helper built",
    a.status === 202 && field(a, "x-after") === "1" && text(a) === '{"a":1}', `${a.status} ${text(a)}`);
  a = await request(port, "GET", "/n02/204");
  check("RT-N02 [production cluster] 204 and 205 carry no representation",
    a.status === 204 && a.body.length === 0 && fieldCount(a, "content-length") === 0, `${a.status}`);
  a = await request(port, "HEAD", "/f13");
  check("RT-F13 [production cluster] head on a file sends no bytes",
    a.status === 200 && field(a, "content-length") === "10" && a.body.length === 0, `${a.status}`);
  a = await request(port, "GET", "/f10");
  check("RT-F10 [production cluster] download uses the basename",
    field(a, "content-disposition") === 'attachment; filename="report.csv"' && text(a) === "a,b\n1,2\n", `${a.status}`);
}

console.log("=== Response types contract (ADR-0050, Node) ===");
const fsx = buildProject();
let single: Booted | undefined;
let clustered: Booted | undefined;
try {
  single = await boot(fsx, "single", {});
  await automaticSelection(single.port);
  await helpers(single.port);
  await strictJson(single);
  await nativeTypes(single.port);
  await ormValues(single.port);
  await bufferedBuilder(single.port);
  await bodyless(single.port);
  await redirects(single.port);
  await files(single, fsx);
  await surface(single.port);
  stop(single);
  single = undefined;

  clustered = await boot(fsx, "cluster", { TINA4_PRODUCTION: "true", RT_NO_DB: "1" });
  await cluster(clustered);
} catch (error) {
  failed++;
  console.error(`  FAIL the suite stopped: ${error instanceof Error ? error.stack : String(error)}`);
} finally {
  stop(single);
  stop(clustered);
  removeDirRetrying(fsx.root);
  removeDirRetrying(fsx.outside);
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
