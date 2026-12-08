/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * The upstream relays forward what the upstream sent, untouched (ADR-0050).
 *
 * A REAL Tina4 server (startServer, a real socket) proxies to a REAL loopback
 * stand-in upstream (node:http on a random port, the place of the Rust agent):
 *
 *   POST /__feedback/api/turn  -> upstream /feedback/intake  (relayUpstreamResponse)
 *   GET  /__dev/api/threads    -> upstream /threads          (relayUpstreamResponse,
 *                                                             the event-stream relay)
 *
 * Every case asserts the exact status, Content-Type and BYTES the client gets.
 * A JSON body is never parsed and re-serialised: 9007199254740993 survives (a
 * JSON.parse rounds it to ...992), and so do the upstream's spacing and key
 * order. A non-JSON body keeps bytes that are not UTF-8. A global after-hook
 * stamps every relayed response, which only works when the relay selects on
 * the builder and the finaliser commits it once, after the hooks.
 */
import http from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startServer, getToken, MiddlewareRunner } from "../packages/core/src/index.ts";
import { exitOnceDrained } from "../packages/core/src/server.ts";
import { freePort } from "./freePort.ts";

let pass = 0;
let fail = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (ok) {
    pass++;
    console.log(`  \x1b[32mPASS\x1b[0m ${name}`);
  } else {
    fail++;
    console.log(`  \x1b[31mFAIL\x1b[0m ${name} ${detail}`);
  }
}

console.log("=== Upstream relay contract (ADR-0050: forward the upstream untouched) ===");

// ── The upstream's exact replies ──────────────────────────────────────────────
// Odd spacing, a key order JSON.stringify would keep but a re-encode would
// tighten, and an integer past 2^53 that JSON.parse rounds.
const BIG_JSON = Buffer.from('{ "n" :  9007199254740993 ,\n  "b":[1 , 2] }', "utf8");
const BIG_JSON_TYPE = "application/json; charset=utf-8";
// Not JSON, and not valid UTF-8 either (0xff 0xfe): a text decode turns those
// two bytes into U+FFFD.
const NOT_JSON = Buffer.concat([Buffer.from("plain <b>reply</b> ", "utf8"), Buffer.from([0xff, 0xfe])]);
const NOT_JSON_TYPE = "text/plain; charset=utf-8";
const SSE = Buffer.from("event: tick\ndata: 9007199254740993\n\ndata: done\n\n", "utf8");

const upstream = http.createServer((req, res) => {
  req.resume();
  req.on("end", () => {
    const url = new URL(req.url ?? "/", "http://upstream");
    const which = url.searchParams.get("case") ?? "";
    if (url.pathname === "/feedback/intake") {
      res.writeHead(201, { "Content-Type": BIG_JSON_TYPE, "Content-Length": BIG_JSON.length });
      res.end(BIG_JSON);
    } else if (which === "json") {
      res.writeHead(200, { "Content-Type": BIG_JSON_TYPE, "Content-Length": BIG_JSON.length });
      res.end(BIG_JSON);
    } else if (which === "text") {
      res.writeHead(418, { "Content-Type": NOT_JSON_TYPE, "Content-Length": NOT_JSON.length });
      res.end(NOT_JSON);
    } else if (which === "sse") {
      res.writeHead(202, { "Content-Type": "text/event-stream" });
      res.write(SSE.subarray(0, 20));
      setTimeout(() => res.end(SSE.subarray(20)), 30);
    } else {
      res.writeHead(404, { "Content-Type": "text/plain" });
      res.end("no such case");
    }
  });
});
await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
const upstreamPort = (upstream.address() as AddressInfo).port;

// ── The real Tina4 server ─────────────────────────────────────────────────────
const USER = "relay-tester@example.com";
process.env.TINA4_DEBUG = "true";
process.env.TINA4_NO_AI_PORT = "true";
process.env.TINA4_RATE_LIMIT = "100000";
process.env.TINA4_SECRET = "upstream-relay-test-secret-0123456789abcdef";
process.env.TINA4_ENABLE_FEEDBACK = "true";
process.env.TINA4_FEEDBACK_WHITELIST = USER;
process.env.TINA4_SUPERVISOR_URL = `http://127.0.0.1:${upstreamPort}`;

/** Stamps every relayed response after its handler: proof the relay went through the builder. */
class RelayAfterStamp {
  static afterStamp(req: any, res: any): [any, any] {
    const path = String(req.path ?? "");
    if (path.startsWith("/__dev/api/threads") || path.startsWith("/__feedback/api/turn")) res.header("X-Relay-After", "1");
    return [req, res];
  }
}
MiddlewareRunner.use(RelayAfterStamp);

const APP_DIR = mkdtempSync(join(tmpdir(), "tina4-relay-"));
mkdirSync(join(APP_DIR, "src", "routes"), { recursive: true });
writeFileSync(join(APP_DIR, "package.json"), '{"type":"module"}');
const ORIG_CWD = process.cwd();
process.chdir(APP_DIR);

const PORT = await freePort();
const server = await startServer({
  port: PORT,
  routesDir: join(APP_DIR, "src", "routes"),
  modelsDir: join(APP_DIR, "src", "models"),
  staticDir: join(APP_DIR, "public"),
});

interface Reply {
  status: number;
  type: string;
  after: string;
  body: Buffer;
}

/** One real request over a fresh connection; the body is collected as bytes. */
function request(method: string, path: string, headers: Record<string, string> = {}, payload?: string): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1", port: PORT, path, method, agent: false,
        headers: {
          Connection: "close",
          ...(payload === undefined ? {} : { "Content-Type": "application/json", "Content-Length": String(Buffer.byteLength(payload)) }),
          ...headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => resolve({
          status: res.statusCode ?? 0,
          type: String(res.headers["content-type"] ?? ""),
          after: String(res.headers["x-relay-after"] ?? ""),
          body: Buffer.concat(chunks),
        }));
      },
    );
    req.on("error", reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

const sameOrigin = { "Sec-Fetch-Site": "same-origin" };
const show = (r: Reply) => `status=${r.status} type=${r.type} after=${r.after} body=${JSON.stringify(r.body.toString("latin1"))}`;

try {
  // 1. The feedback relay: a JSON body with an integer past 2^53 and odd spacing.
  {
    const token = getToken({ email: USER });
    const r = await request("POST", "/__feedback/api/turn", { Authorization: `Bearer ${token}` }, JSON.stringify({ message: "hi" }));
    check("RELAY-01 feedback turn: the upstream status is kept", r.status === 201, show(r));
    check("RELAY-01 feedback turn: the upstream Content-Type is kept exactly", r.type === BIG_JSON_TYPE, show(r));
    check("RELAY-01 feedback turn: the upstream bytes arrive untouched (9007199254740993, spacing, order)",
      r.body.equals(BIG_JSON), show(r));
    check("RELAY-01 feedback turn: an after-hook still reaches the relayed response (one commit)", r.after === "1", show(r));
  }

  // 2. The supervisor relay, JSON.
  {
    const r = await request("GET", "/__dev/api/threads?case=json", sameOrigin);
    check("RELAY-02 supervisor json: status, Content-Type and bytes untouched",
      r.status === 200 && r.type === BIG_JSON_TYPE && r.body.equals(BIG_JSON), show(r));
    check("RELAY-02 supervisor json: an after-hook still reaches it", r.after === "1", show(r));
  }

  // 3. The supervisor relay, a non-JSON body that is not UTF-8 either.
  {
    const r = await request("GET", "/__dev/api/threads?case=text", sameOrigin);
    check("RELAY-03 supervisor non-json: the 418 is kept", r.status === 418, show(r));
    check("RELAY-03 supervisor non-json: the Content-Type is kept exactly", r.type === NOT_JSON_TYPE, show(r));
    check("RELAY-03 supervisor non-json: bytes untouched, 0xff 0xfe included", r.body.equals(NOT_JSON), show(r));
    check("RELAY-03 supervisor non-json: an after-hook still reaches it", r.after === "1", show(r));
  }

  // 4. The supervisor relay, an event stream: streamed through stream(), its status kept.
  {
    const r = await request("GET", "/__dev/api/threads?case=sse", sameOrigin);
    check("RELAY-04 supervisor event stream: the 202 is kept", r.status === 202, show(r));
    check("RELAY-04 supervisor event stream: text/event-stream", r.type === "text/event-stream", show(r));
    check("RELAY-04 supervisor event stream: every event arrives in order, untouched", r.body.equals(SSE), show(r));
  }
} finally {
  server.close();
  upstream.close();
  process.chdir(ORIG_CWD);
  try { rmSync(APP_DIR, { recursive: true, force: true }); } catch { /* a Windows handle may linger */ }
}

console.log(`\n${pass} passed, ${fail} failed`);
exitOnceDrained(fail > 0 ? 1 : 0);
