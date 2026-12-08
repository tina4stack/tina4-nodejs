/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * The MCP HTTP routes send the JSON-RPC reply the MCP server encoded, untouched
 * (ADR-0050), and echo the client's id exactly.
 *
 * A REAL Tina4 server (startServer, a real socket) with an application MCP
 * server mounted by registerRoutes() and the dev-admin MCP server at /__dev/mcp.
 * Every route (Streamable HTTP and the legacy /message sink, app and dev) gets
 * a ping with a client-chosen id of 9007199254740993 and a small id control.
 *
 * Before the fix the routes JSON.parse'd the encoded reply and re-sent it
 * through response(object): the id past 2^53 became an unsafe integer and the
 * strict JSON rule answered 500. The request body is also read from its text,
 * so the reply carries 9007199254740993, not the nearest double ...992.
 */
import http from "node:http";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startServer, McpServer, defaultRouter } from "../packages/core/src/index.ts";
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

console.log("=== MCP reply bytes (ADR-0050: the encoded JSON-RPC reply is sent untouched) ===");

process.env.TINA4_DEBUG = "true";
process.env.TINA4_NO_AI_PORT = "true";
process.env.TINA4_RATE_LIMIT = "100000";
process.env.TINA4_SECRET = "mcp-reply-bytes-test-secret-0123456789abcdef";

const app = new McpServer("/app-mcp", "Reply Bytes", "1.0.0");
app.registerRoutes(defaultRouter as never);

const APP_DIR = mkdtempSync(join(tmpdir(), "tina4-mcp-bytes-"));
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
  body: string;
}

/** POST the exact JSON text given (never re-encoded here) over a fresh connection. */
function post(path: string, text: string): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1", port: PORT, path, method: "POST", agent: false,
        headers: { "Content-Type": "application/json", "Content-Length": String(Buffer.byteLength(text)), Connection: "close" },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => resolve({
          status: res.statusCode ?? 0,
          type: String(res.headers["content-type"] ?? ""),
          body: Buffer.concat(chunks).toString("utf8"),
        }));
      },
    );
    req.on("error", reject);
    req.end(text);
  });
}

const ROUTES = [
  ["app Streamable HTTP", "/app-mcp"],
  ["app legacy /message", "/app-mcp/message"],
  ["dev Streamable HTTP", "/__dev/mcp"],
  ["dev legacy /message", "/__dev/mcp/message"],
] as const;

try {
  for (const [label, path] of ROUTES) {
    const big = await post(path, '{"jsonrpc":"2.0","id":9007199254740993,"method":"ping"}');
    check(`MCP-BYTES ${label}: a big id is answered 200, not a strict-JSON 500`, big.status === 200, `${big.status} ${big.body}`);
    check(`MCP-BYTES ${label}: the reply is application/json`, big.type === "application/json", big.type);
    check(`MCP-BYTES ${label}: the reply echoes id 9007199254740993 exactly`,
      big.body === '{"jsonrpc":"2.0","id":9007199254740993,"result":{}}', big.body);

    const small = await post(path, '{"jsonrpc":"2.0","id":7,"method":"ping"}');
    check(`MCP-BYTES ${label}: control, a small id is echoed`,
      small.status === 200 && small.type === "application/json" && small.body === '{"jsonrpc":"2.0","id":7,"result":{}}',
      `${small.status} ${small.type} ${small.body}`);
  }

  // An "id" inside params is the caller's data, not the message id: it is left
  // to the normal parse (the exact-id rule applies to the message's own id only).
  const nested = await post("/app-mcp", '{"jsonrpc":"2.0","id":8,"method":"ping","params":{"id":9007199254740993}}');
  check("MCP-BYTES app: an id nested in params does not replace the message id",
    nested.status === 200 && nested.body === '{"jsonrpc":"2.0","id":8,"result":{}}', `${nested.status} ${nested.body}`);
} finally {
  server.close();
  process.chdir(ORIG_CWD);
  try { rmSync(APP_DIR, { recursive: true, force: true }); } catch { /* a Windows handle may linger */ }
}

console.log(`\n${pass} passed, ${fail} failed`);
exitOnceDrained(fail > 0 ? 1 : 0);
