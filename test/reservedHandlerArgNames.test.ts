/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * A path parameter named like the handler's own request/response argument must
 * not replace that argument (tina4-nodejs#233).
 *
 * resolveHandlerArgs() bound handler arguments by name and checked the route
 * parameters FIRST, so a file route under `[request]` called
 * `handler(request, response)` with the URL segment as `request`. Every use of
 * request.params / headers / body then threw a TypeError far from the cause.
 *
 * The four names request / req / response / res always bind the framework's
 * request and response objects; a path parameter of that name is still read
 * from request.params. Other path parameters keep binding by name.
 *
 * Real file routes are discovered from a temp src/routes tree by a REAL
 * startServer() and hit over a REAL socket. No mocks.
 */
import http from "node:http";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startServer } from "../packages/core/src/index.ts";
import { exitOnceDrained } from "../packages/core/src/server.ts";

let passed = 0;
let failed = 0;
function assert(label: string, condition: boolean): void {
  // Labels only: a FAIL line never echoes data received over the socket
  // (CodeQL js/log-injection).
  if (condition) { passed++; console.log(`  \x1b[32mPASS\x1b[0m ${label}`); }
  else { failed++; console.log(`  \x1b[31mFAIL\x1b[0m ${label}`); }
}

process.env.TINA4_RATE_LIMIT = "100000";
process.env.TINA4_NO_BROWSER = "true";

const PORT = 3792;
const root = mkdtempSync(join(tmpdir(), "tina4-reserved-args-"));
const routes = join(root, "src/routes");

function route(dir: string, source: string): void {
  mkdirSync(join(routes, dir), { recursive: true });
  writeFileSync(join(routes, dir, "get.ts"), source);
}

// Each handler reports what it received; it never trusts the shape first, so a
// misbinding shows up as a readable assertion failure, not a 500.
const describe = `
function describe(value: any) {
  if (typeof value === "string") return "string:" + value;
  if (typeof value === "function" && typeof value.json === "function") return "response";
  if (value && typeof value === "object" && "params" in value && "headers" in value) return "request";
  return typeof value;
}`;

route("rn/items/[request]", `${describe}
export default async function (request: any, response: any) {
  const res = typeof response === "function" ? response : request;
  return res.json({ first: describe(request), second: describe(response), param: request?.params?.request ?? null });
}`);

route("rn/outs/[response]", `${describe}
export default async function (request: any, response: any) {
  const res = typeof response === "function" ? response : request;
  return res.json({ first: describe(request), second: describe(response), param: request?.params?.response ?? null });
}`);

route("rn/short/[req]", `${describe}
export default async function (req: any, res: any) {
  const out = typeof res === "function" ? res : req;
  return out.json({ first: describe(req), second: describe(res), param: req?.params?.req ?? null });
}`);

route("rn/shortres/[res]", `${describe}
export default async function (req: any, res: any) {
  const out = typeof res === "function" ? res : req;
  return out.json({ first: describe(req), second: describe(res), param: req?.params?.res ?? null });
}`);

// Control: an ordinary path parameter still binds by name, in any position.
route("rn/things/[id]", `${describe}
export default async function (request: any, id: any, response: any) {
  return response.json({ first: describe(request), id, third: describe(response) });
}`);

function getJson(path: string): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: "127.0.0.1", port: PORT, path, method: "GET" }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let body: any = text;
        try { body = JSON.parse(text); } catch { /* not JSON: the assertions below then fail */ }
        resolve({ status: res.statusCode ?? 0, body });
      });
    });
    req.on("error", reject);
    req.end();
  });
}

const server = await startServer({ port: PORT, host: "127.0.0.1", basePath: root });

try {
  console.log("=== Reserved handler argument names vs path parameters (real server) ===");

  for (const [path, param] of [
    ["/rn/items/abc", "abc"],
    ["/rn/outs/xyz", "xyz"],
    ["/rn/short/s1", "s1"],
    ["/rn/shortres/r1", "r1"],
  ] as const) {
    const r = await getJson(path);
    assert(`${path}: handler gets the request object first`,
      r.status === 200 && r.body?.first === "request");
    assert(`${path}: handler gets the response object second`,
      r.body?.second === "response");
    assert(`${path}: the segment is still in request.params`,
      r.body?.param === param);
  }

  const control = await getJson("/rn/things/42");
  assert("ordinary_path_param_still_binds_by_name_in_the_middle",
    control.status === 200 && control.body?.first === "request" && control.body?.id === "42"
      && control.body?.third === "response");
} finally {
  server.close();
}

console.log(`\nResults: ${passed} passed, ${failed} failed`);
exitOnceDrained(failed > 0 ? 1 : 0);
