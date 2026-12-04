/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * A `template` passed to a route helper must render the handler's object.
 *
 * The static helpers `Router.get/post/put/patch/delete/any(path, h, mw, meta,
 * template)` took `template` and never passed it on, and `Router.add("ANY", ...)`
 * dropped it too, so the route answered the object as JSON. Only
 * `Router.add("GET", ...)` rendered.
 *
 * REAL requests through a REAL startServer(), for every way of registering a
 * route: the static helpers, Router.add, the default router's own methods, the
 * top-level functions, and RouteGroup (nested too).
 */
import http from "node:http";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startServer, Router, RouteGroup, defaultRouter, get, post, put, patch, del, any } from "../packages/core/src/index.ts";
import { exitOnceDrained } from "../packages/core/src/server.ts";

let passed = 0;
let failed = 0;

function assert(label: string, condition: boolean, detail = "") {
  if (condition) {
    passed++;
    console.log(`  \x1b[32mPASS\x1b[0m ${label}`);
  } else {
    failed++;
    console.log(`  \x1b[31mFAIL\x1b[0m ${label} ${detail}`);
  }
}

process.env.TINA4_RATE_LIMIT = "100000";
process.env.TINA4_NO_BROWSER = "true";
process.env.TINA4_SECRET = "route-helper-template-0123456789ab";

const PORT = 3741;
const T = "hello.twig";
const root = mkdtempSync(join(tmpdir(), "tina4-route-tpl-"));
mkdirSync(join(root, "src/routes"), { recursive: true });
mkdirSync(join(root, "src/templates"), { recursive: true });
writeFileSync(join(root, "src/templates", T), "HELLO {{ who }}");

const data = async () => ({ who: "WORLD" });

// [path, method to request]
const cases: [string, string][] = [];
const reg = (path: string, ...methods: string[]) => methods.forEach((m) => cases.push([path, m]));

Router.get("/tpl/s/get", data, undefined, undefined, T); reg("/tpl/s/get", "GET");
Router.post("/tpl/s/post", data, undefined, undefined, T).noAuth(); reg("/tpl/s/post", "POST");
Router.put("/tpl/s/put", data, undefined, undefined, T).noAuth(); reg("/tpl/s/put", "PUT");
Router.patch("/tpl/s/patch", data, undefined, undefined, T).noAuth(); reg("/tpl/s/patch", "PATCH");
Router.delete("/tpl/s/delete", data, undefined, undefined, T).noAuth(); reg("/tpl/s/delete", "DELETE");
Router.any("/tpl/s/any", data, undefined, undefined, T).noAuth();
reg("/tpl/s/any", "GET", "POST", "PUT", "PATCH", "DELETE");

Router.add("GET", "/tpl/add/get", data, undefined, undefined, T); reg("/tpl/add/get", "GET");
Router.add("ANY", "/tpl/add/any", data, undefined, undefined, T).noAuth(); reg("/tpl/add/any", "GET", "POST");

defaultRouter.get("/tpl/i/get", data, undefined, undefined, T); reg("/tpl/i/get", "GET");
defaultRouter.any("/tpl/i/any", data, undefined, undefined, T).noAuth(); reg("/tpl/i/any", "GET", "PUT");

get("/tpl/f/get", data, undefined, undefined, T); reg("/tpl/f/get", "GET");
post("/tpl/f/post", data, undefined, undefined, T).noAuth(); reg("/tpl/f/post", "POST");
put("/tpl/f/put", data, undefined, undefined, T).noAuth(); reg("/tpl/f/put", "PUT");
patch("/tpl/f/patch", data, undefined, undefined, T).noAuth(); reg("/tpl/f/patch", "PATCH");
del("/tpl/f/del", data, undefined, undefined, T).noAuth(); reg("/tpl/f/del", "DELETE");
any("/tpl/f/any", data, undefined, undefined, T).noAuth(); reg("/tpl/f/any", "GET", "DELETE");

Router.group("/tpl/g", (g) => {
  g.get("/get", data, undefined, undefined, T); reg("/tpl/g/get", "GET");
  g.post("/post", data, undefined, undefined, T).noAuth(); reg("/tpl/g/post", "POST");
  g.put("/put", data, undefined, undefined, T).noAuth(); reg("/tpl/g/put", "PUT");
  g.patch("/patch", data, undefined, undefined, T).noAuth(); reg("/tpl/g/patch", "PATCH");
  g.delete("/delete", data, undefined, undefined, T).noAuth(); reg("/tpl/g/delete", "DELETE");
  g.any("/any", data, undefined, undefined, T).noAuth(); reg("/tpl/g/any", "GET", "PATCH");
  g.group("/n", (n) => { n.get("/get", data, undefined, undefined, T); }); reg("/tpl/g/n/get", "GET");
});

// A subclass may define its own add(): RouteGroup's verbs must not route through it.
class OwnAdd extends RouteGroup {
  add(item: string): string { return `own:${item}`; }
}
const sub = new OwnAdd(defaultRouter, "/tpl/sub");
assert("a RouteGroup subclass with its own add() still registers get()",
  typeof (sub.get("/get", data, undefined, undefined, T) as any)?.noAuth === "function");
reg("/tpl/sub/get", "GET");

// Control: no template keeps the JSON answer.
Router.get("/tpl/plain", data);

function request(path: string, method: string): Promise<{ status: number; type: string; body: string }> {
  return new Promise((resolve, reject) => {
    const body = method === "GET" ? undefined : "{}";
    const req = http.request({
      hostname: "127.0.0.1", port: PORT, path, method,
      headers: {
        "Content-Type": "application/json",
        ...(body === undefined ? {} : { "Content-Length": String(body.length) }),
      },
    }, (res) => {
      let text = "";
      res.on("data", (c) => { text += c; });
      res.on("end", () => resolve({ status: res.statusCode!, type: String(res.headers["content-type"] ?? ""), body: text.trim() }));
    });
    req.on("error", reject);
    req.end(body);
  });
}

const server = await startServer({
  port: PORT,
  host: "127.0.0.1",
  noBrowser: true,
  routesDir: join(root, "src/routes"),
  modelsDir: join(root, "src/models"),
  templatesDir: join(root, "src/templates"),
  staticDir: join(root, "public"),
});

try {
  for (const [path, method] of cases) {
    const r = await request(path, method);
    assert(`${method} ${path} renders its template`,
      r.status === 200 && r.type.startsWith("text/html") && r.body === "HELLO WORLD",
      `${r.status} ${r.type} ${r.body.slice(0, 60)}`);
  }
  const r = await request("/tpl/plain", "GET");
  assert("a route with no template still answers JSON",
    r.status === 200 && r.type.startsWith("application/json") && JSON.parse(r.body).who === "WORLD",
    `${r.status} ${r.type} ${r.body.slice(0, 60)}`);
} finally {
  server.close();
  rmSync(root, { recursive: true, force: true });
}

console.log(`\n${"=".repeat(50)}`);
console.log(`  Results: \x1b[32m${passed} passed\x1b[0m, \x1b[31m${failed} failed\x1b[0m`);
console.log(`${"=".repeat(50)}\n`);

exitOnceDrained(failed > 0 ? 1 : 0);
