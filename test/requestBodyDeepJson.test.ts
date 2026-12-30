/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * A JSON body of 100000 lists nested inside each other, on a plain route.
 *
 * tina4-python's json.loads recursed on it: before 3.13.175 the built-in server
 * dropped the connection and uvicorn sent a bare 500, on every JSON route
 * (found by shapes case SHP-15). V8's JSON.parse doesn't recurse, so on Node
 * the body parses and the route answers; this pins that. A recursive step added
 * to the parse - a reviver, say - would overflow the stack on this body, and
 * the request would then be read as malformed JSON (the raw text) or fail.
 *
 * A real child server over a real socket; nothing mocked.
 *
 * Run with: npx tsx test/requestBodyDeepJson.test.ts
 */
import { spawn } from "node:child_process";
import { request as httpRequest } from "node:http";
import { closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TSX_CLI, killProcessTree } from "./_portableSpawn.ts";
import { freePort } from "./freePort.ts";

const APP = join(import.meta.dirname, "_requestBodyDeepJsonApp.ts");
const DEPTH = 100000;
let pass = 0;
let fail = 0;

function assert(name: string, condition: boolean, detail = ""): void {
  if (condition) {
    console.log(`  \x1b[32mPASS\x1b[0m ${name}`);
    pass++;
  } else {
    console.log(`  \x1b[31mFAIL\x1b[0m ${name} ${detail}`);
    fail++;
  }
}

const sleep = (ms: number) => new Promise((settle) => setTimeout(settle, ms));

function send(port: number, method: string, path: string, body?: string): Promise<{ status: number; text: string }> {
  return new Promise((resolve) => {
    const headers: Record<string, string> = {};
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
      headers["Content-Length"] = String(Buffer.byteLength(body));
    }
    const req = httpRequest({ host: "127.0.0.1", port, method, path, headers, agent: false }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString("utf8") }));
      res.on("error", (e) => resolve({ status: -1, text: String(e) }));
    });
    req.setTimeout(60_000, () => req.destroy(new Error("no answer")));
    req.on("error", (e) => resolve({ status: -1, text: String(e) }));
    req.end(body);
  });
}

console.log("=== A JSON body nested 100000 deep on a plain route ===\n");

const scratch = mkdtempSync(join(tmpdir(), "shapes-node-deep-"));
mkdirSync(join(scratch, "src", "routes"), { recursive: true });
writeFileSync(join(scratch, "package.json"), '{"type":"module"}');
const port = await freePort();
const logPath = join(scratch, "server.log");
const fd = openSync(logPath, "w");
const child = spawn(process.execPath, [TSX_CLI, APP], {
  cwd: scratch, detached: process.platform !== "win32", stdio: ["ignore", fd, fd],
  env: {
    ...process.env, PORT: String(port), TINA4_OVERRIDE_CLIENT: "true", TINA4_NO_BROWSER: "true",
    TINA4_NO_AI_PORT: "true", TINA4_AUTO_MIGRATE: "false", TINA4_DEBUG: "false",
    TINA4_SECRET: "tina4-nodejs-deep-json-secret-0123456789abcdef",
  },
});
closeSync(fd);
const log = () => readFileSync(logPath, "utf8");
const deadline = Date.now() + 90_000;
while (Date.now() < deadline && child.exitCode === null && !log().includes("deep-json-app: serving")) await sleep(100);

try {
  const deep = await send(port, "POST", "/deep/echo", "[".repeat(DEPTH) + "]".repeat(DEPTH));
  assert("a body 100000 lists deep reaches a plain route parsed, with a 200",
    deep.status === 200 && deep.text === '{"type":"list","length":null}', `${deep.status} ${deep.text.slice(0, 300)}`);
  const alive = await send(port, "GET", "/deep/alive");
  assert("the server still answers afterwards", alive.status === 200 && alive.text === '{"alive":true}',
    `${alive.status} ${alive.text.slice(0, 300)}`);
  const shallow = await send(port, "POST", "/deep/echo", "[".repeat(40) + "]".repeat(40));
  assert("a body 40 lists deep parses the same way", shallow.status === 200 && shallow.text === '{"type":"list","length":null}',
    `${shallow.status} ${shallow.text}`);
  const bad = await send(port, "POST", "/deep/echo", "[".repeat(DEPTH));
  assert("100000 unclosed lists are malformed JSON: the raw text reaches the route",
    bad.status === 200 && bad.text === `{"type":"string","length":${DEPTH}}`, `${bad.status} ${bad.text.slice(0, 300)}`);
} finally {
  if (child.pid && child.exitCode === null) {
    try { killProcessTree(child.pid); } catch { /* already gone */ }
  }
  await sleep(200);
  try { rmSync(scratch, { recursive: true, force: true }); } catch { /* a Windows handle may linger */ }
}

console.log(`\n  Results: ${pass} passed, ${fail} failed\n`);
process.exit(fail > 0 ? 1 : 0);
