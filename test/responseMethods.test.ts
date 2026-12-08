/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * Response methods over a real socket: file(), render(), status().json() chaining.
 * Run with: npx tsx test/responseMethods.test.ts
 */
import { createResponse, commitResponse } from "../packages/core/src/index.ts";
import type { Tina4Response } from "../packages/core/src/types.ts";
import http from "node:http";
import { writeFileSync, mkdirSync, rmSync, existsSync } from "node:fs";
import { join } from "node:path";
import { exitOnceDrained } from "../packages/core/src/server.ts";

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

type Exchanged = { statusCode: number; headers: http.IncomingHttpHeaders; data: string };

/**
 * Run a probe against the framework's own createResponse() over a REAL
 * node:http ServerResponse, commit it the way the dispatcher does (one commit
 * after the handler, ADR-0050), and return what a real client received.
 */
async function exchange(probe: (response: Tina4Response) => unknown): Promise<Exchanged> {
  const server = http.createServer(async (_req, res) => {
    const response = createResponse(res);
    await probe(response);
    await commitResponse(response);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  try {
    return await new Promise<Exchanged>((resolve, reject) => {
      http.get({ host: "127.0.0.1", port, path: "/" }, (resp) => {
        const chunks: Buffer[] = [];
        resp.on("data", (c: Buffer) => chunks.push(c));
        resp.on("end", () => resolve({ statusCode: resp.statusCode ?? 0, headers: resp.headers, data: Buffer.concat(chunks).toString("utf8") }));
      }).on("error", reject);
    });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

console.log("=== Response Methods Tests ===\n");

// --- Setup: create temp files for file() tests ---
const tmpDir = join(import.meta.dirname ?? ".", "__tmp_response_test__");
if (!existsSync(tmpDir)) mkdirSync(tmpDir, { recursive: true });

const htmlFile = join(tmpDir, "test.html");
writeFileSync(htmlFile, "<h1>Hello</h1>");

const jsonFile = join(tmpDir, "data.json");
writeFileSync(jsonFile, '{"key":"value"}');

const pdfFile = join(tmpDir, "doc.pdf");
writeFileSync(pdfFile, "fake-pdf-content");

// --- res.file() serves file with correct MIME type ---
console.log("--- res.file() ---");

{
  const ended = await exchange((response) => response.file(htmlFile));
  assert("file() serves HTML with the shared table's type", ended.headers["content-type"] === "text/html; charset=utf-8", String(ended.headers["content-type"]));
  assert("file() sets Content-Length from the opened file", ended.headers["content-length"] === "14");
  assert("file() sends file content", ended.data === "<h1>Hello</h1>");
}

{
  const ended = await exchange((response) => response.file(jsonFile));
  assert("file() serves JSON with correct MIME", ended.headers["content-type"] === "application/json");
}

{
  const ended = await exchange((response) => response.file(pdfFile));
  assert("file() serves PDF with correct MIME", ended.headers["content-type"] === "application/pdf");
}

// --- res.file() returns 404 for missing file ---
console.log("\n--- res.file() 404 ---");

{
  const ended = await exchange((response) => response.file("/nonexistent/file.txt"));
  assert("file() returns 404 for missing file", ended.statusCode === 404);
  assert("file() sends 'File not found' message", ended.data.includes("File not found"));
}

// --- res.file() with download sets Content-Disposition ---
console.log("\n--- res.file() download ---");

{
  const ended = await exchange((response) => response.file(htmlFile, { download: true }));
  const disposition = String(ended.headers["content-disposition"]);
  assert("file() with download sets Content-Disposition", ended.headers["content-disposition"] !== undefined);
  assert("file() Content-Disposition includes filename", disposition.includes("test.html"));
  assert("file() Content-Disposition is attachment", disposition.startsWith("attachment"));
}

// --- res.file() with custom contentType ---
{
  const ended = await exchange((response) => response.file(htmlFile, { contentType: "application/octet-stream" }));
  assert("file() respects custom contentType", ended.headers["content-type"] === "application/octet-stream");
}

// --- res.status() sets status code ---
console.log("\n--- res.status() ---");

{
  let chained = false;
  const ended = await exchange((response) => { chained = response.status(404) === response; });
  assert("status() sets status code", ended.statusCode === 404);
  assert("status() returns response for chaining", chained);
}

// --- res.status().json() chaining ---
console.log("\n--- res.status().json() chaining ---");

{
  const ended = await exchange((response) => response.status(201).json({ created: true }));
  assert("status().json() chaining sets status", ended.statusCode === 201);
  assert("status().json() chaining sends JSON", ended.data === '{"created":true}');
  assert("status().json() chaining sets content-type", ended.headers["content-type"] === "application/json");
}

{
  const ended = await exchange((response) => response.status(400).text("Bad request"));
  assert("status().text() chaining sets status", ended.statusCode === 400);
  assert("status().text() chaining sends text", ended.data === "Bad request");
}

// --- res.header() sets header and is chainable ---
console.log("\n--- res.header() ---");

{
  let chained = false;
  const ended = await exchange((response) => { chained = response.header("X-Custom", "value") === response; });
  assert("header() sets custom header", ended.headers["x-custom"] === "value");
  assert("header() returns response for chaining", chained);
}

{
  const ended = await exchange((response) => response.header("X-Request-Id", "abc").header("X-Version", "1.0").json({ ok: true }));
  assert("header() chaining sets multiple headers", ended.headers["x-request-id"] === "abc");
  assert("header() chaining sets second header", ended.headers["x-version"] === "1.0");
  assert("header() chain to json() works", ended.data === '{"ok":true}');
}

// --- res.cookie() sets Set-Cookie header with options ---
console.log("\n--- res.cookie() with options ---");

{
  let chained = false;
  const ended = await exchange((response) => {
    chained = response.cookie("session", "abc123", {
      path: "/",
      maxAge: 3600,
      httpOnly: true,
      secure: true,
      sameSite: "Lax",
    }) === response;
  });
  const cookies = ended.headers["set-cookie"];
  const cookieStr = Array.isArray(cookies) ? cookies[0] : String(cookies);
  assert("cookie() sets Set-Cookie header", cookies !== undefined);
  assert("cookie() includes name=value", cookieStr.includes("session=abc123"));
  assert("cookie() includes Path", cookieStr.includes("Path=/"));
  assert("cookie() includes Max-Age", cookieStr.includes("Max-Age=3600"));
  assert("cookie() includes HttpOnly", cookieStr.includes("HttpOnly"));
  assert("cookie() includes Secure", cookieStr.includes("Secure"));
  assert("cookie() includes SameSite", cookieStr.includes("SameSite=Lax"));
  assert("cookie() returns response for chaining", chained);
}

// --- res.render() with a template that does not resolve ---
console.log("\n--- res.render() ---");

{
  // @tina4/frond IS installed (the built-in engine), but "test.twig" does not
  // resolve in the default templates dir, so Frond.render() throws
  // "Template not found: ...". response.render() catches that and answers
  // 500 with json({error,statusCode,message}).
  const ended = await exchange((response) => response.render("test.twig", { name: "World" }));
  assert("render() unresolvable template ends with status 500", ended.statusCode === 500);
  const body = JSON.parse(ended.data) as { error?: string; statusCode?: number; message?: string };
  assert("render() error body.error is 'Template engine error'", body.error === "Template engine error");
  assert("render() error body.statusCode is 500", body.statusCode === 500);
  assert(
    "render() error body.message names the missing template",
    typeof body.message === "string" && body.message.includes("test.twig"),
    `message was: ${body.message}`,
  );
  assert("render() error sends application/json", String(ended.headers["content-type"]).includes("application/json"));
}

// --- Cleanup ---
rmSync(tmpDir, { recursive: true, force: true });

// --- Summary ---
console.log(`\n${"=".repeat(50)}`);
console.log(`  Results: \x1b[32m${pass} passed\x1b[0m, \x1b[31m${fail} failed\x1b[0m`);
console.log(`${"=".repeat(50)}\n`);

exitOnceDrained(fail > 0 ? 1 : 0);
