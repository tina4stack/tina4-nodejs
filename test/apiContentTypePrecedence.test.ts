/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * Content-Type precedence for post/put/patch, sendRequest and streamBytes
 * (cross-framework rule, same as tina4-ruby):
 *   1. an explicit per-call contentType wins,
 *   2. else a Content-Type configured on the client (constructor headers /
 *      addHeaders, or a stream's per-call headers) applies,
 *   3. else application/json.
 * Every case drives a REAL loopback HTTP server that records the
 * Content-Type it actually received. No mocks.
 * Run with: npx tsx test/apiContentTypePrecedence.test.ts
 */
import { Api } from "../packages/core/src/api.ts";
import type { ApiOptions, ApiResult, ApiTransport } from "../packages/core/src/api.ts";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { exitOnceDrained } from "../packages/core/src/server.ts";

process.env.TINA4_ALLOW_PRIVATE_REQUESTS ??= "true";

let pass = 0;
let fail = 0;

function assert(name: string, condition: boolean, detail = "") {
  if (condition) {
    console.log(`  \x1b[32mPASS\x1b[0m ${name}`);
    pass++;
  } else {
    // Report the label only: the detail carries header values the test server
    // received (tokens, cookies), which must never reach a log line.
    console.log(`  \x1b[31mFAIL\x1b[0m ${name}${detail ? " (values withheld)" : ""}`);
    fail++;
  }
}

let received: { contentType?: string; body: string } = { body: "" };
// Every value of a header name (any case) as it arrived; rawHeaders keeps duplicates.
let rawAll: (name: string) => string[] = () => [];
const server = http.createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on("data", (c: Buffer) => chunks.push(c));
  req.on("end", () => {
    received = { contentType: req.headers["content-type"], body: Buffer.concat(chunks).toString("utf-8") };
    const raw = req.rawHeaders;
    rawAll = (name) => raw.flatMap((v, i) => (i % 2 === 0 && v.toLowerCase() === name ? [raw[i + 1]] : []));
    const extra: Record<string, string> = req.url === "/set-cookie" ? { "Set-Cookie": "jar=1" } : {};
    res.writeHead(200, { "Content-Type": "application/json", ...extra });
    res.end("{}");
  });
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

const FORM = "application/x-www-form-urlencoded";

function expectType(name: string, expected: string) {
  assert(name, received.contentType === expected, `got ${received.contentType}`);
}

type Verb = "post" | "put" | "patch";
for (const verb of ["post", "put", "patch"] as Verb[]) {
  await new Api(base)[verb]("/x", "a=b", FORM);
  expectType(`${verb}: explicit contentType is sent`, FORM);

  await new Api(base, { headers: { "Content-Type": "text/plain" } })[verb]("/x", "a=b", FORM);
  expectType(`${verb}: explicit contentType beats configured`, FORM);

  await new Api(base, { headers: { "content-type": "text/plain" } })[verb]("/x", "a=b", FORM);
  expectType(`${verb}: explicit contentType beats lowercase configured`, FORM);

  await new Api(base, { headers: { "Content-Type": "application/vnd.api+json" } })[verb]("/x", { a: 1 });
  expectType(`${verb}: configured Content-Type applies when none given`, "application/vnd.api+json");
  assert(`${verb}: object body still JSON-encoded`, received.body === '{"a":1}', `got ${received.body}`);

  const added = new Api(base);
  added.addHeaders({ "content-type": "text/plain" });
  await added[verb]("/x", "hi");
  expectType(`${verb}: addHeaders Content-Type applies to a string body`, "text/plain");

  await new Api(base)[verb]("/x", { a: 1 });
  expectType(`${verb}: defaults to application/json`, "application/json");
}

await new Api(base).post("/x", { a: 1 }, "text/plain");
expectType("post: explicit contentType labels an object body too", "text/plain");
assert("post: object body with explicit type still JSON-encoded", received.body === '{"a":1}', `got ${received.body}`);

// sendRequest
await new Api(base).sendRequest("POST", "/x", "a=b", FORM);
expectType("sendRequest: passes an explicit contentType through", FORM);
await new Api(base, { headers: { "Content-Type": "text/plain" } }).sendRequest("PUT", "/x", "hi");
expectType("sendRequest: configured Content-Type applies when none passed", "text/plain");
await new Api(base).sendRequest("PATCH", "/x", { a: 1 });
expectType("sendRequest: defaults to application/json", "application/json");

// Bodiless: the configured header is still sent as-is.
await new Api(base, { headers: { "Content-Type": "text/plain" } }).post("/x");
expectType("bodiless post: configured Content-Type still sent", "text/plain");

// Streams
async function drain(it: AsyncGenerator<Uint8Array>) {
  for await (const _ of it) { /* consume */ }
}
await drain(new Api(base, { headers: { "Content-Type": "text/plain" } })
  .streamBytes("/x", { method: "POST", body: "hi", headers: { "Content-Type": "text/csv" } }));
expectType("stream: per-call header applies when none given", "text/csv");
await drain(new Api(base, { headers: { "Content-Type": "text/plain" } })
  .streamBytes("/x", { method: "POST", body: "hi" }));
expectType("stream: configured header applies when none given", "text/plain");
await drain(new Api(base)
  .streamBytes("/x", { method: "POST", body: "a=b", contentType: FORM, headers: { "content-type": "text/csv" } }));
expectType("stream: explicit contentType beats per-call header", FORM);
await drain(new Api(base).streamBytes("/x", { method: "POST", body: { a: 1 } }));
expectType("stream: defaults to application/json", "application/json");

// Upload keeps its order: per-call headers > multipart > configured.
await new Api(base, { headers: { "Content-Type": "text/plain" } })
  .upload("/x", { fileBytes: Buffer.from("data"), filename: "a.txt" });
assert("upload: multipart beats a configured Content-Type",
  (received.contentType ?? "").startsWith("multipart/form-data; boundary="), `got ${received.contentType}`);
await new Api(base).upload("/x", {
  fileBytes: Buffer.from("data"), filename: "a.txt", headers: { "Content-Type": "multipart/mixed; boundary=x" },
});
expectType("upload: per-call header still overrides multipart", "multipart/mixed; boundary=x");

// Header names are case-insensitive: the same name in two cases must go out as
// ONE line on every send path (asserted on every raw value received).
function expectOnly(name: string, label: string, expected: string[]) {
  const got = rawAll(name);
  assert(label, JSON.stringify(got) === JSON.stringify(expected), `got ${got.length} line(s)`);
}
await new Api(base, { headers: { "content-type": "text/plain" } })
  .upload("/x", { fileBytes: Buffer.from("data"), filename: "a.txt" });
assert("one line: upload multipart replaces a configured content-type in any case",
  rawAll("content-type").length === 1 && rawAll("content-type")[0].startsWith("multipart/form-data; boundary="),
  `got ${rawAll("content-type").length} line(s)`);
await new Api(base, { headers: { "CONTENT-TYPE": "text/plain" } }).upload("/x", {
  fileBytes: Buffer.from("data"), filename: "a.txt", headers: { "content-type": "multipart/mixed; boundary=x" },
});
expectOnly("content-type", "one line: upload per-call content-type replaces multipart in any case", ["multipart/mixed; boundary=x"]);
await drain(new Api(base, { headers: { "content-type": "text/plain" } })
  .streamBytes("/x", { method: "POST", body: "hi", headers: { "Content-Type": "text/csv" } }));
expectOnly("content-type", "one line: stream per-call header replaces a configured one in another case", ["text/csv"]);
{
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "tina4-ct-"));
  try {
    await new Api(base, { headers: { "content-type": "text/plain" } }).download("/x", join(dir, "out"));
    expectOnly("content-type", "one line: download sends a configured lowercase content-type once", ["text/plain"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
await new Api(base, { headers: { "user-agent": "probe/1" } }).post("/x", "hi");
expectOnly("user-agent", "one line: configured user-agent in any case replaces the default", ["probe/1"]);
await new Api(base, { bearerToken: "synthetic-token", headers: { authorization: "Basic c3ludGg6ZXRpYw==" } }).post("/x", "hi");
expectOnly("authorization", "one line: bearer token replaces a configured authorization in any case", ["Bearer synthetic-token"]);
{
  const jar = new Api(base, { headers: { cookie: "configured=1" }, cookies: true });
  await jar.get("/set-cookie");
  await jar.post("/x", "hi");
  expectOnly("cookie", "one line: cookie jar replaces a configured cookie in any case", ["jar=1"]);
}

// The merged headers OBJECT must also hold one key per name (any case), so a
// user-supplied transport sees exactly what goes on the wire. This transport is
// the public `transport` option: it records the headers it is handed, then
// performs the real request with node:http against the loopback server.
const handed: Record<string, string>[] = [];
const forwardingTransport: ApiTransport = (method, url, headers, body) => new Promise<ApiResult>((resolve) => {
  handed.push({ ...headers });
  const req = http.request(url, { method, headers }, (res) => {
    const chunks: Buffer[] = [];
    res.on("data", (c: Buffer) => chunks.push(c));
    res.on("end", () => {
      const out: Record<string, string> = {};
      for (const [k, v] of Object.entries(res.headers)) if (v !== undefined) out[k] = Array.isArray(v) ? v.join(", ") : v;
      resolve({ http_code: res.statusCode ?? null, body: Buffer.concat(chunks).toString("utf-8"), headers: out, error: null });
    });
  });
  req.on("error", (e) => resolve({ http_code: null, body: null, headers: {}, error: e.message }));
  if (body) req.write(body);
  req.end();
});
function transportApi(opts: ApiOptions = {}) {
  return new Api(base, { ...opts, transport: forwardingTransport });
}
/** One key named `name` (any case) in the last handed object, and that value alone on the wire. */
function expectHanded(label: string, name: string, check: (value: string) => boolean) {
  const keys = Object.keys(handed[handed.length - 1]).filter((k) => k.toLowerCase() === name);
  const value = keys.length === 1 ? handed[handed.length - 1][keys[0]] : "";
  const wire = rawAll(name);
  assert(`transport: ${label}`, keys.length === 1 && check(value) && wire.length === 1 && wire[0] === value,
    `handed ${keys.length} key(s), wire ${wire.length} line(s)`);
}

await transportApi({ headers: { "content-type": "text/plain" } }).post("/x", "a=b", FORM);
expectHanded("explicit contentType replaces a configured content-type", "content-type", (v) => v === FORM);
await transportApi({ headers: { "content-type": "text/plain" } }).post("/x", "hi");
expectHanded("configured lowercase content-type is kept once", "content-type", (v) => v === "text/plain");
await transportApi({ headers: { "user-agent": "probe/1" } }).post("/x", "hi");
expectHanded("configured user-agent replaces the default", "user-agent", (v) => v === "probe/1");
await transportApi({ bearerToken: "synthetic-token", headers: { authorization: "Basic c3ludGg6ZXRpYw==" } }).post("/x", "hi");
expectHanded("bearer token replaces a configured authorization", "authorization", (v) => v === "Bearer synthetic-token");
{
  const jar = transportApi({ headers: { cookie: "configured=1" }, cookies: true });
  await jar.get("/set-cookie");
  await jar.post("/x", "hi");
  expectHanded("cookie jar replaces a configured cookie", "cookie", (v) => v === "jar=1");
}
await transportApi({ headers: { "content-length": "999" } }).post("/x", "hi");
expectHanded("body length replaces a configured content-length", "content-length", (v) => v === "2");
await transportApi({ headers: { "content-type": "text/plain" } }).upload("/x", { fileBytes: Buffer.from("data"), filename: "a.txt" });
expectHanded("upload multipart replaces a configured content-type", "content-type", (v) => v.startsWith("multipart/form-data; boundary="));
await transportApi({ headers: { "CONTENT-TYPE": "text/plain" } }).upload("/x", {
  fileBytes: Buffer.from("data"), filename: "a.txt", headers: { "content-type": "multipart/mixed; boundary=x" },
});
expectHanded("upload per-call content-type replaces multipart", "content-type", (v) => v === "multipart/mixed; boundary=x");
{
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "tina4-ct-"));
  try {
    await transportApi({ headers: { "user-agent": "probe/1" } }).download("/x", join(dir, "out"));
    expectHanded("download: configured user-agent replaces the default", "user-agent", (v) => v === "probe/1");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
await transportApi({ headers: { "x-tenant": "a", "X-Tenant": "b" } }).post("/x", "hi");
expectHanded("one configured name given in two cases collapses to the last", "x-tenant", (v) => v === "b");
assert("transport: no handed object ever holds a name twice", handed.every((h) => {
  const names = Object.keys(h).map((k) => k.toLowerCase());
  return new Set(names).size === names.length;
}), `checked ${handed.length} request(s)`);

await new Promise<void>((resolve) => server.close(() => resolve()));

console.log(`\n${"=".repeat(50)}`);
console.log(`  Results: \x1b[32m${pass} passed\x1b[0m, \x1b[31m${fail} failed\x1b[0m`);
console.log(`${"=".repeat(50)}\n`);

exitOnceDrained(fail > 0 ? 1 : 0);
