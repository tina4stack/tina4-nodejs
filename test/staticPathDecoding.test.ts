/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * Static files are looked up by the DECODED request path, and every safety
 * check runs on that decoded form. Same rule as tina4-php
 * (`StaticFiles::decodeRequestPath`) and tina4-ruby
 * (`RackApp#static_lookup_path`) - ADR-0004: the best implementation prevails.
 *
 * Node used to look files up by `req.path`, which the URL parser leaves
 * percent-encoded. A public file named `my file.pdf` (requested as
 * `/my%20file.pdf`) or `café.png` (`/caf%C3%A9.png`) answered 404.
 *
 * Decoding is done ONCE, for the filesystem lookup only, with "+" kept as "+".
 * A path that decodes to invalid UTF-8 or to a control character never names a
 * file. The traversal, dotfile and Swagger-gate checks all see the decoded
 * path, so `%2e`, `%2F`, `%5C` and `sw%61gger` are refused like their literal
 * forms.
 *
 * Every HTTP case goes through a REAL server on a real port, with the
 * request-target written byte for byte down a raw socket (fetch() would
 * normalise it first). No mocks.
 *
 * Run with: npx tsx test/staticPathDecoding.test.ts
 */
import net from "node:net";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { startServer } from "../packages/core/src/server.ts";
import { staticLookupPath } from "../packages/core/src/static.ts";
import { freePort } from "./freePort.ts";
import { exitOnceDrained } from "../packages/core/src/server.ts";

const SAVED: Record<string, string | undefined> = {
  TINA4_SWAGGER_ENABLED: process.env.TINA4_SWAGGER_ENABLED,
  TINA4_DEBUG: process.env.TINA4_DEBUG,
  TINA4_NO_AI_PORT: process.env.TINA4_NO_AI_PORT,
  TINA4_NO_BROWSER: process.env.TINA4_NO_BROWSER,
  TINA4_RATE_LIMIT: process.env.TINA4_RATE_LIMIT,
  TINA4_SECRET: process.env.TINA4_SECRET,
};
process.env.TINA4_SECRET = "static-path-decoding-secret-0123456789";
process.env.TINA4_SWAGGER_ENABLED = "false";
process.env.TINA4_DEBUG = "false";
process.env.TINA4_NO_AI_PORT = "true";
process.env.TINA4_NO_BROWSER = "true";
process.env.TINA4_RATE_LIMIT = "100000";

const BASE = mkdtempSync(join(tmpdir(), "tina4-static-decoding-"));
const PUBLIC = join(BASE, "public");
mkdirSync(join(BASE, "src", "routes"), { recursive: true });
mkdirSync(join(PUBLIC, "sub"), { recursive: true });

// Servable files whose names need percent-encoding in a URL.
writeFileSync(join(PUBLIC, "my file.txt"), "SPACE-NAME");
writeFileSync(join(PUBLIC, "café.txt"), "UTF8-NAME");
writeFileSync(join(PUBLIC, "a+b.txt"), "PLUS-NAME");
writeFileSync(join(PUBLIC, "100%.txt"), "PERCENT-NAME");
// U+FFFD is a legal file name character. Invalid UTF-8 (%FF) must never be
// "repaired" into it and land on this file.
writeFileSync(join(PUBLIC, "�.txt"), "REPLACEMENT-CHAR-NAME");
writeFileSync(join(PUBLIC, "sub", "page.txt"), "SUB-PAGE");
// Things that must never be served.
writeFileSync(join(PUBLIC, ".env"), "PUBLIC-DOTFILE");
writeFileSync(join(PUBLIC, "sub", ".env"), "SUB-DOTFILE");
writeFileSync(join(BASE, "secret.txt"), "OUTSIDE-PUBLIC");
// A control character in a name is only possible off Windows.
const CONTROL_NAMES = process.platform !== "win32";
if (CONTROL_NAMES) {
  writeFileSync(join(PUBLIC, "cr\rlf\n.txt"), "CONTROL-NAME");
}

const PORT = await freePort();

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

/** Write a literal request-target down a raw socket; return status + body. */
function rawGet(target: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const socket = new net.Socket();
    const chunks: Buffer[] = [];
    const timer = setTimeout(() => { socket.destroy(); reject(new Error("timeout")); }, 5000);
    socket.connect(PORT, "127.0.0.1", () => {
      socket.write(`GET ${target} HTTP/1.1\r\nHost: localhost\r\nAccept: application/json\r\nConnection: close\r\n\r\n`);
    });
    socket.on("data", (chunk) => chunks.push(chunk));
    socket.on("end", () => {
      clearTimeout(timer);
      const raw = Buffer.concat(chunks).toString("utf8");
      const m = raw.match(/^HTTP\/\d\.\d\s+(\d{3})/);
      if (!m) { reject(new Error(`no status line: ${JSON.stringify(raw.slice(0, 80))}`)); return; }
      const split = raw.indexOf("\r\n\r\n");
      resolve({ status: parseInt(m[1], 10), body: split >= 0 ? raw.slice(split + 4) : "" });
    });
    socket.on("error", reject);
  });
}

async function expectServed(name: string, target: string, body: string): Promise<void> {
  const res = await rawGet(target);
  assert(name, res.status === 200 && res.body === body, `(${target} -> ${res.status} ${JSON.stringify(res.body.slice(0, 40))})`);
}

/** Refused: a 404, and none of the guarded bytes anywhere in the response. */
async function expectRefused(name: string, target: string, mustNotContain: string[] = []): Promise<void> {
  const res = await rawGet(target);
  const leaked = mustNotContain.filter((marker) => res.body.includes(marker));
  assert(name, res.status === 404 && leaked.length === 0, `(${target} -> ${res.status}, leaked ${JSON.stringify(leaked)})`);
}

const server = await startServer({ port: PORT, basePath: BASE });
const SWAGGER_UI = "swagger-ui-bundle";

try {
  console.log("=== a file whose name needs encoding is served ===\n");
  await expectServed("/my%20file.txt serves 'my file.txt'", "/my%20file.txt", "SPACE-NAME");
  await expectServed("/caf%C3%A9.txt serves 'café.txt'", "/caf%C3%A9.txt", "UTF8-NAME");
  await expectServed("lower-case /caf%c3%a9.txt serves 'café.txt'", "/caf%c3%a9.txt", "UTF8-NAME");
  await expectServed("a literal + stays + (/a+b.txt serves 'a+b.txt')", "/a+b.txt", "PLUS-NAME");
  await expectServed("%2B decodes to + (/a%2Bb.txt serves 'a+b.txt')", "/a%2Bb.txt", "PLUS-NAME");
  await expectRefused("+ is never a space (/my+file.txt is not 'my file.txt')", "/my+file.txt", ["SPACE-NAME"]);
  await expectServed("%25 decodes once (/100%25.txt serves '100%.txt')", "/100%25.txt", "PERCENT-NAME");
  await expectServed("a correctly encoded U+FFFD (%EF%BF%BD) is a real name", "/%EF%BF%BD.txt", "REPLACEMENT-CHAR-NAME");
  await expectServed("an encoded slash inside the public dir is just a slash", "/sub%2Fpage.txt", "SUB-PAGE");
  await expectServed("an unencoded path is unchanged", "/sub/page.txt", "SUB-PAGE");

  console.log("\n=== an encoded traversal is refused like a literal one ===\n");
  await expectRefused("/%2e%2e%2Fsecret.txt", "/%2e%2e%2Fsecret.txt", ["OUTSIDE-PUBLIC"]);
  await expectRefused("/%2E%2E%2fsecret.txt", "/%2E%2E%2fsecret.txt", ["OUTSIDE-PUBLIC"]);
  await expectRefused("/sub%2F..%2F..%2Fsecret.txt", "/sub%2F..%2F..%2Fsecret.txt", ["OUTSIDE-PUBLIC"]);
  await expectRefused("/sub/%2e%2e%2F%2e%2e%2Fsecret.txt", "/sub/%2e%2e%2F%2e%2e%2Fsecret.txt", ["OUTSIDE-PUBLIC"]);
  await expectRefused("/%2e%2e%5Csecret.txt (encoded backslash)", "/%2e%2e%5Csecret.txt", ["OUTSIDE-PUBLIC"]);
  await expectRefused("/sub%5C..%5C..%5Csecret.txt (encoded backslash)", "/sub%5C..%5C..%5Csecret.txt", ["OUTSIDE-PUBLIC"]);

  console.log("\n=== an encoded dotfile is refused like a literal one ===\n");
  await expectRefused("/.env (literal, unchanged)", "/.env", ["PUBLIC-DOTFILE"]);
  await expectRefused("/%2eenv", "/%2eenv", ["PUBLIC-DOTFILE"]);
  await expectRefused("/%2Eenv", "/%2Eenv", ["PUBLIC-DOTFILE"]);
  await expectRefused("/sub%2F.env", "/sub%2F.env", ["SUB-DOTFILE"]);
  await expectRefused("/sub%5C.env (encoded backslash)", "/sub%5C.env", ["SUB-DOTFILE"]);
  await expectRefused("/sub/%2eenv", "/sub/%2eenv", ["SUB-DOTFILE"]);

  console.log("\n=== a control character or invalid UTF-8 never names a file ===\n");
  await expectRefused("/my%00file.txt (NUL) is a 404, not a 500", "/my%00file.txt", ["SPACE-NAME"]);
  await expectRefused("/my%20file.txt%00 (trailing NUL) is a 404", "/my%20file.txt%00", ["SPACE-NAME"]);
  await expectRefused("/sub/page.txt%0D%0A (CRLF) is a 404", "/sub/page.txt%0D%0A", ["SUB-PAGE"]);
  if (CONTROL_NAMES) {
    await expectRefused("/cr%0Dlf%0A.txt never reaches a file whose name holds CR/LF", "/cr%0Dlf%0A.txt", ["CONTROL-NAME"]);
  }
  await expectRefused("/%FF.txt (invalid UTF-8) never reaches the U+FFFD file", "/%FF.txt", ["REPLACEMENT-CHAR-NAME"]);
  await expectRefused("/%C3.txt (truncated UTF-8) never reaches the U+FFFD file", "/%C3.txt", ["REPLACEMENT-CHAR-NAME"]);
  await expectRefused("/%ED%A0%80.txt (encoded surrogate) never reaches the U+FFFD file", "/%ED%A0%80.txt", ["REPLACEMENT-CHAR-NAME"]);

  console.log("\n=== the Swagger asset gate sees the decoded path (swagger disabled) ===\n");
  await expectRefused("/swagger/index.html (literal, unchanged)", "/swagger/index.html", [SWAGGER_UI]);
  await expectRefused("/sw%61gger/index.html", "/sw%61gger/index.html", [SWAGGER_UI]);
  await expectRefused("/%73wagger/index.html", "/%73wagger/index.html", [SWAGGER_UI]);
  await expectRefused("/swagger%2Findex.html", "/swagger%2Findex.html", [SWAGGER_UI]);
  await expectRefused("/%2Fswagger/index.html", "/%2Fswagger/index.html", [SWAGGER_UI]);
  await expectRefused("//swagger/index.html", "//swagger/index.html", [SWAGGER_UI]);
  await expectRefused("/%5Cswagger/index.html (encoded backslash)", "/%5Cswagger/index.html", [SWAGGER_UI]);
  await expectRefused("/sw%61gger/oauth2-redirect.html", "/sw%61gger/oauth2-redirect.html", ["swaggerUIRedirectOauth2"]);
  await expectServed("a non-swagger bundled asset still serves through an escape",
    "/css/tina4%2Emin.css", (await rawGet("/css/tina4.min.css")).body);

  console.log("\n=== the lookup-path helper ===\n");
  assert("decodes a space", staticLookupPath("/my%20file.txt") === "/my file.txt");
  assert("decodes UTF-8", staticLookupPath("/caf%C3%A9.txt") === "/café.txt");
  assert("keeps + as +", staticLookupPath("/a+b.txt") === "/a+b.txt");
  assert("decodes exactly once", staticLookupPath("/a%252Fb") === "/a%2Fb");
  assert("keeps a malformed escape as written", staticLookupPath("/a%zz%A") === "/a%zz%A");
  assert("keeps a leading UTF-8 BOM", staticLookupPath("/%EF%BB%BFx") === "/﻿x");
  for (const [label, raw] of [
    ["NUL", "/a%00b"], ["CR", "/a%0Db"], ["LF", "/a%0Ab"], ["TAB", "/a%09b"],
    ["unit separator", "/a%1Fb"], ["DEL", "/a%7Fb"], ["literal NUL", "/a\u0000b"],
  ] as const) {
    assert(`refuses a ${label}`, staticLookupPath(raw) === null);
  }
  for (const [label, raw] of [
    ["lone 0xFF", "/%FF"], ["truncated sequence", "/%C3"], ["overlong slash", "/%C0%AF"],
    ["encoded surrogate", "/%ED%A0%80"], ["split sequence", "/%C3x%A9"],
  ] as const) {
    assert(`refuses invalid UTF-8 (${label})`, staticLookupPath(raw) === null);
  }
} finally {
  server.close();
  await new Promise((r) => setTimeout(r, 300));
  try { rmSync(BASE, { recursive: true, force: true }); } catch {}
  for (const [key, value] of Object.entries(SAVED)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

console.log(`\n${"=".repeat(50)}`);
console.log(`  Results: \x1b[32m${pass} passed\x1b[0m, \x1b[31m${fail} failed\x1b[0m`);
console.log(`${"=".repeat(50)}\n`);

exitOnceDrained(fail > 0 ? 1 : 0);
