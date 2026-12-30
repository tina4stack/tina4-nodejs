/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * GraphQL.registerRoute() - the built-in HTTP route (tina4-php register(),
 * tina4-ruby register_route, tina4-python register_route; ADR-0083).
 * Run with: npx tsx test/graphqlBuiltinRoute.test.ts
 *
 *   - POST <path>, public: no bearer token needed, the query runs;
 *   - the request media type must be exactly application/json - the part
 *     before any ';', trimmed, any case. Anything else is 415 with the PHP/Ruby
 *     body and the resolver never runs (the mutation's side effect is checked);
 *   - with TINA4_CSRF=true the route is still behind the CSRF check: no token
 *     or a bad token is 403 and the mutation does not run.
 *
 * Every case goes through a REAL startServer() over real HTTP. NO MOCKS. The
 * mutation's resolver increments a counter, and the tests read it.
 *
 * Mutation-proved: a substring test for application/json turns
 * "text/plain; application/json" red; comparing without toLowerCase() turns
 * APPLICATION/JSON red; comparing the whole header turns the charset case red;
 * dropping .noAuth() turns the no-token cases red (401); chaining .noCsrf()
 * turns the CSRF cases red.
 */
import http from "node:http";
import net from "node:net";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startServer, GraphQL, Router } from "../packages/core/src/index.ts";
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

const API_KEY = "gqlroute-api-key-0123456789abcdef0123";
process.env.TINA4_SECRET = "gqlroute-contract-secret-0123456789abcdef";
process.env.TINA4_API_KEY = API_KEY;
process.env.TINA4_NO_BROWSER = "true";
process.env.TINA4_DEBUG = "false";
delete process.env.TINA4_CSRF;
delete process.env.TINA4_GRAPHQL_ENDPOINT;

const JSON_REQUIRED = JSON.stringify({ data: null, errors: [{ message: "GraphQL requires a Content-Type of application/json" }] });
const QUERY = JSON.stringify({ query: "{ ping }" });
const MUTATION = JSON.stringify({ query: "mutation { bump }" });

let bumps = 0;

const gql = new GraphQL();
gql.addQuery("ping", {}, "String", () => "pong");
gql.addQuery("sawRequest", {}, "Boolean", (_root, _args, ctx) => (ctx as Record<string, unknown>)?.request !== undefined);
gql.addQuery("echo", { word: "String" }, "String", (_root, args) => args.word);
gql.addMutation("bump", {}, "Boolean", () => { bumps++; return true; });
gql.registerRoute();

const other = new GraphQL();
other.addQuery("where", {}, "String", () => "api");
other.registerRoute("api/graphql");

const locked = new GraphQL();
locked.addQuery("secret", {}, "String", () => "s3cret");
locked.registerRoute("/locked/graphql").secure();

// The router rule registerRoute().secure() relies on: the last of .noAuth() and
// .secure() wins, as in tina4-python.
Router.post("/plain/noauth-then-secure", async (_req, res) => res.json({ ok: true })).noAuth().secure();
Router.post("/plain/secure-then-noauth", async (_req, res) => res.json({ ok: true })).secure().noAuth();

async function freePort(): Promise<number> {
  const probe = net.createServer();
  await new Promise<void>((r) => probe.listen(0, "127.0.0.1", r));
  const { port } = probe.address() as net.AddressInfo;
  await new Promise<void>((r) => probe.close(() => r()));
  return port;
}

function post(port: number, body: string, contentType: string | null = "application/json",
  path = "/graphql", headers: Record<string, string> = {}): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: "127.0.0.1", port, path, method: "POST",
      headers: {
        ...(contentType === null ? {} : { "Content-Type": contentType }),
        "Content-Length": String(Buffer.byteLength(body)),
        ...headers,
      },
    }, (res) => {
      let data = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => { data += chunk; });
      res.on("end", () => resolve({ status: res.statusCode!, body: data }));
    });
    req.on("error", reject);
    req.end(body);
  });
}

async function serve(name: string) {
  const root = mkdtempSync(join(tmpdir(), `tina4-gqlroute-${name}-`));
  mkdirSync(join(root, "src/routes"), { recursive: true });
  const port = await freePort();
  const server = await startServer({
    port,
    host: "127.0.0.1",
    noBrowser: true,
    routesDir: join(root, "src/routes"),
    modelsDir: join(root, "src/models"),
    staticDir: join(root, "public"),
  });
  return { port, close: () => { server.close(); rmSync(root, { recursive: true, force: true }); } };
}

console.log("=== GraphQL built-in route ===\n");

const plain = await serve("plain");
try {
  let r = await post(plain.port, QUERY);
  assert("a JSON post with no token runs the query", r.status === 200 && r.body === JSON.stringify({ data: { ping: "pong" } }), `${r.status} ${r.body}`);

  let before = bumps;
  r = await post(plain.port, MUTATION);
  assert("a JSON mutation with no token runs", r.status === 200 && r.body === JSON.stringify({ data: { bump: true } }), `${r.status} ${r.body}`);
  assert("a JSON mutation with no token ran its resolver", bumps === before + 1, `bumps ${before} -> ${bumps}`);

  r = await post(plain.port, QUERY, "application/json; charset=utf-8");
  assert("a charset parameter is still JSON", r.status === 200 && r.body === JSON.stringify({ data: { ping: "pong" } }), `${r.status} ${r.body}`);

  r = await post(plain.port, QUERY, "APPLICATION/JSON");
  assert("the media type is compared in any case", r.status === 200 && r.body === JSON.stringify({ data: { ping: "pong" } }), `${r.status} ${r.body}`);

  for (const contentType of [
    "text/plain; application/json",
    "text/plain; x=application/json",
    "application/x-www-form-urlencoded",
    "text/plain",
    "multipart/form-data; boundary=x",
    "application/json-patch+json",
    null,
  ]) {
    const body = contentType === "application/x-www-form-urlencoded" ? "query=mutation%20%7B%20bump%20%7D" : MUTATION;
    before = bumps;
    r = await post(plain.port, body, contentType);
    assert(`${JSON.stringify(contentType)} is 415 with the JSON-required body`, r.status === 415 && r.body === JSON_REQUIRED, `${r.status} ${r.body}`);
    assert(`${JSON.stringify(contentType)} did not run the mutation`, bumps === before, `bumps ${before} -> ${bumps}`);
  }

  r = await post(plain.port, JSON.stringify({ query: "query ($w: String) { echo(word: $w) }", variables: { w: "hi" } }));
  assert("variables reach the resolver", r.status === 200 && r.body === JSON.stringify({ data: { echo: "hi" } }), `${r.status} ${r.body}`);

  r = await post(plain.port, JSON.stringify({ query: "{ sawRequest }" }));
  assert("the request is in the resolver context", r.status === 200 && r.body === JSON.stringify({ data: { sawRequest: true } }), `${r.status} ${r.body}`);

  r = await post(plain.port, "{not json");
  assert("malformed JSON is an error envelope", r.status === 200 &&
    r.body === JSON.stringify({ data: null, errors: [{ message: "Invalid JSON in request body" }] }), `${r.status} ${r.body}`);

  r = await post(plain.port, JSON.stringify({ query: "{ where }" }), "application/json", "/api/graphql");
  assert("a path without a leading slash is served from root", r.status === 200 && r.body === JSON.stringify({ data: { where: "api" } }), `${r.status} ${r.body}`);

  r = await post(plain.port, JSON.stringify({ query: "{ secret }" }), "application/json", "/locked/graphql");
  assert("secure() chained on the route requires a token", r.status === 401, `${r.status} ${r.body}`);
  r = await post(plain.port, JSON.stringify({ query: "{ secret }" }), "application/json", "/locked/graphql", { Authorization: `Bearer ${API_KEY}` });
  assert("secure() chained on the route admits a token", r.status === 200 && r.body === JSON.stringify({ data: { secret: "s3cret" } }), `${r.status} ${r.body}`);

  r = await post(plain.port, "{}", "application/json", "/plain/noauth-then-secure");
  assert(".noAuth().secure() requires a token (the last one wins)", r.status === 401, `${r.status} ${r.body}`);
  r = await post(plain.port, "{}", "application/json", "/plain/secure-then-noauth");
  assert(".secure().noAuth() stays public (the last one wins)", r.status === 200, `${r.status} ${r.body}`);
} finally {
  plain.close();
}

process.env.TINA4_CSRF = "true";
const guarded = await serve("csrf");
try {
  for (const [label, headers] of [["no token", {}], ["a bad token", { "X-Form-Token": "not-a-real-token" }]] as const) {
    const before = bumps;
    const r = await post(guarded.port, MUTATION, "application/json", "/graphql", headers);
    assert(`with TINA4_CSRF=true, ${label} is 403`, r.status === 403, `${r.status} ${r.body}`);
    assert(`with TINA4_CSRF=true, ${label} did not run the mutation`, bumps === before, `bumps ${before} -> ${bumps}`);
  }
  const before = bumps;
  const r = await post(guarded.port, MUTATION, "application/json", "/graphql", { Authorization: `Bearer ${API_KEY}` });
  assert("with TINA4_CSRF=true, an API client bearer still gets through", r.status === 200 && bumps === before + 1, `${r.status} ${r.body}`);
} finally {
  guarded.close();
  delete process.env.TINA4_CSRF;
}

console.log(`\n${"=".repeat(50)}`);
console.log(`  Results: \x1b[32m${passed} passed\x1b[0m, \x1b[31m${failed} failed\x1b[0m`);
console.log(`${"=".repeat(50)}\n`);

exitOnceDrained(failed > 0 ? 1 : 0);
