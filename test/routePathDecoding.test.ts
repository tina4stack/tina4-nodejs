/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * Routes match the request path with every percent-escape decoded EXCEPT %2F
 * and %25, and each captured parameter is decoded exactly once afterwards.
 * Same rule as tina4-php and tina4-python (ADR-0004: the best implementation
 * prevails).
 *
 * Node used to match the route regex against the path exactly as the URL
 * parser left it (still percent-encoded). The WHATWG parser percent-encodes
 * every non-ASCII byte and every space, so a route registered with a literal
 * non-ASCII or space segment (`/café`, `/two words`) could never be reached:
 * `/caf%C3%A9` never equals `/café`. WebSocket parameters were not decoded at
 * all.
 *
 * Every HTTP case goes through a REAL server on a real port, with the
 * request-target written byte for byte down a raw socket. No mocks.
 *
 * Run with: npx tsx test/routePathDecoding.test.ts
 */
import net from "node:net";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Router, defaultRouter, startServer } from "../packages/core/src/index.ts";
import { decodePercent, matchablePath } from "../packages/core/src/router.ts";
import { freePort } from "./freePort.ts";
import { exitOnceDrained } from "../packages/core/src/server.ts";

delete process.env.TINA4_DEBUG;
process.env.TINA4_RATE_LIMIT = "100000";
process.env.TINA4_SECRET = "route-path-decoding-secret-0123456789";

const SCRATCH_DIR = mkdtempSync(join(tmpdir(), "tina4-route-decoding-"));
const ROUTES_DIR = join(SCRATCH_DIR, "src/routes");
mkdirSync(ROUTES_DIR, { recursive: true });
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

// The two-segment route is registered FIRST, so an encoded slash that crossed
// a segment boundary would land on it.
Router.get("/rp/f/{x}/{y}", async (req: any, res: any) => res({ route: "two", x: req.params.x, y: req.params.y }));
Router.get("/rp/f/{x}", async (req: any, res: any) => res({ route: "one", x: req.params.x }));
Router.get("/rp/admin", async (_req: any, res: any) => res({ route: "admin" }));
Router.get("/rp/n/{id:int}", async (req: any, res: any) => res({ route: "typed", id: req.params.id }));
Router.get("/rp/rest/{p:path}", async (req: any, res: any) => res({ route: "rest", p: req.params.p }));
Router.get("/rp/café", async (_req: any, res: any) => res({ route: "unicode" }));
Router.get("/rp/two words", async (_req: any, res: any) => res({ route: "space" }));
Router.get("/rp/a'b", async (_req: any, res: any) => res({ route: "quote" }));
Router.websocket("/rp/ws/{room}", () => {});

/** Write a literal request-target down a raw socket; return status + body. */
function rawGet(target: string, method = "GET"): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const socket = new net.Socket();
    const chunks: Buffer[] = [];
    const timer = setTimeout(() => { socket.destroy(); reject(new Error("timeout")); }, 5000);
    socket.connect(PORT, "127.0.0.1", () => {
      socket.write(`${method} ${target} HTTP/1.1\r\nHost: localhost\r\nAccept: application/json\r\nConnection: close\r\n\r\n`);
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

/** Parse a JSON body, tolerating chunked transfer framing. */
function json(body: string): any {
  const start = body.indexOf("{");
  const end = body.lastIndexOf("}");
  try { return JSON.parse(body.slice(start, end + 1)); } catch { return null; }
}

async function expectRoute(name: string, target: string, expected: Record<string, unknown>): Promise<void> {
  const { status, body } = await rawGet(target);
  const data = json(body);
  assert(name, status === 200 && JSON.stringify(data) === JSON.stringify(expected),
    `(${target} -> ${status} ${JSON.stringify(data)})`);
}

async function expectStatus(name: string, target: string, expected: number, method = "GET"): Promise<void> {
  const { status } = await rawGet(target, method);
  assert(name, status === expected, `(${method} ${target} -> ${status})`);
}

const server = await startServer({
  port: PORT,
  routesDir: ROUTES_DIR,
  modelsDir: join(SCRATCH_DIR, "src/models"),
  staticDir: join(SCRATCH_DIR, "public"),
});

try {
  console.log("=== a literal route reached through its encoded form ===\n");
  await expectRoute("/caf%C3%A9 reaches the /café route", "/rp/caf%C3%A9", { route: "unicode" });
  await expectRoute("lower-case /caf%c3%a9 reaches the /café route", "/rp/caf%c3%a9", { route: "unicode" });
  await expectRoute("/two%20words reaches the /two words route", "/rp/two%20words", { route: "space" });
  await expectRoute("/a%27b reaches the /a'b route", "/rp/a%27b", { route: "quote" });
  await expectRoute("/a'b still reaches the /a'b route", "/rp/a'b", { route: "quote" });
  await expectStatus("POST /caf%C3%A9 is a 405 (the path is known)", "/rp/caf%C3%A9", 405, "POST");

  console.log("\n=== an encoded slash stays inside its segment ===\n");
  await expectRoute("/f/a%2Fb reaches the ONE-segment route", "/rp/f/a%2Fb", { route: "one", x: "a/b" });
  await expectRoute("/f/a%2fb (lower case) reaches the ONE-segment route", "/rp/f/a%2fb", { route: "one", x: "a/b" });
  await expectRoute("/f/a/b still reaches the two-segment route", "/rp/f/a/b", { route: "two", x: "a", y: "b" });
  await expectRoute("{p:path} decodes an encoded slash in its capture", "/rp/rest/a%2Fb/c", { route: "rest", p: "a/b/c" });

  console.log("\n=== the pattern is anchored at the true end ===\n");
  await expectRoute("/admin still matches", "/rp/admin", { route: "admin" });
  await expectStatus("/admin%0A is a 404", "/rp/admin%0A", 404);
  await expectStatus("/admin%0a is a 404", "/rp/admin%0a", 404);
  await expectStatus("/n/42%0A is a 404 for an int route", "/rp/n/42%0A", 404);

  console.log("\n=== each parameter is decoded exactly once ===\n");
  await expectRoute("+ stays +", "/rp/f/a+b", { route: "one", x: "a+b" });
  await expectRoute("%2B decodes to +", "/rp/f/a%2Bb", { route: "one", x: "a+b" });
  await expectRoute("%20 decodes to a space", "/rp/f/a%20b", { route: "one", x: "a b" });
  await expectRoute("%252F decodes once, to the text %2F", "/rp/f/a%252Fb", { route: "one", x: "a%2Fb" });
  await expectRoute("%2541 decodes once, to the text %41", "/rp/f/%2541", { route: "one", x: "%41" });
  await expectRoute("a UTF-8 parameter decodes", "/rp/f/caf%C3%A9", { route: "one", x: "café" });
  await expectRoute("an int parameter still casts", "/rp/n/42", { route: "typed", id: 42 });
  await expectStatus("a malformed escape in a parameter is not a 500", "/rp/f/%E0%A4%A", 200);
  await expectStatus("invalid UTF-8 in a parameter is not a 500", "/rp/f/%FF", 200);

  console.log("\n=== the router surface: WebSocket and Allow share the rule ===\n");
  const ws = defaultRouter.matchWebSocketWithParams("/rp/ws/a%2Fb");
  assert("a WebSocket parameter keeps an encoded slash in its segment and decodes once",
    ws?.params.room === "a/b", `(${JSON.stringify(ws?.params)})`);
  assert("a WebSocket path with an encoded slash never splits into two segments",
    defaultRouter.matchWebSocketWithParams("/rp/ws/a/b") === null);
  const wsUnicode = defaultRouter.matchWebSocketWithParams("/rp/ws/caf%C3%A9");
  assert("a WebSocket parameter decodes UTF-8", wsUnicode?.params.room === "café", `(${JSON.stringify(wsUnicode?.params)})`);
  assert("a WebSocket path with %0A does not match", defaultRouter.matchWebSocketWithParams("/rp/ws/x%0A")?.params.room !== "x");
  assert("Allow is built from the decoded path",
    defaultRouter.methodsAllowedForPath("/rp/caf%C3%A9").includes("GET"),
    `(${defaultRouter.methodsAllowedForPath("/rp/caf%C3%A9").join(",")})`);
  assert("Allow ignores a trailing %0A", defaultRouter.methodsAllowedForPath("/rp/admin%0A").length === 0);

  console.log("\n=== the decoding helpers themselves ===\n");
  assert("matchablePath keeps %2F and %25 (either case) encoded",
    matchablePath("/a%2Fb%2fc%25d%41") === "/a%2Fb%2fc%25dA", matchablePath("/a%2Fb%2fc%25d%41"));
  assert("matchablePath leaves an unencoded path untouched", matchablePath("/plain/path") === "/plain/path");
  assert("decodePercent leaves + alone", decodePercent("a+b") === "a+b");
  assert("decodePercent decodes a multi-byte UTF-8 run", decodePercent("caf%C3%A9") === "café");
  assert("decodePercent replaces invalid UTF-8 and never throws", decodePercent("%FF") === String.fromCharCode(0xfffd));
  assert("decodePercent keeps a malformed escape as written", decodePercent("%zz%A") === "%zz%A");
} finally {
  server.close();
  try { rmSync(SCRATCH_DIR, { recursive: true, force: true }); } catch {}
  delete process.env.TINA4_RATE_LIMIT;
}

console.log(`\n${"=".repeat(50)}`);
console.log(`  Results: \x1b[32m${pass} passed\x1b[0m, \x1b[31m${fail} failed\x1b[0m`);
console.log(`${"=".repeat(50)}\n`);

exitOnceDrained(fail > 0 ? 1 : 0);
