/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * Unit tests for the Response module.
 * Run with: npx tsx test/response.test.ts
 */
import { createResponse, commitResponse } from "../packages/core/src/index.ts";
import http from "node:http";
import type { ServerResponse } from "node:http";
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

console.log("=== Response Tests ===\n");

// --- Real-server harness ----------------------------------------------------
// Every case drives createResponse() against a REAL node:http ServerResponse
// over a real socket. Each probe runs inside a
// live request handler; we then assert on the bytes/headers/status the HTTP
// client actually received off the wire — the strongest proof the callable and
// its methods produce the real observable effect (no fakes, no stubs).

interface RealResult {
  statusCode: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

/**
 * Start a one-shot real HTTP server, run `probe(response, raw)` inside its
 * request handler, fire a single real GET request, and resolve with the actual
 * response the client received. The harness commits the builder once after the
 * probe, as the dispatcher does.
 */
async function withRealResponse(
  probe: (response: ReturnType<typeof createResponse>, raw: ServerResponse) => unknown,
): Promise<RealResult> {
  const server = http.createServer(async (_req, res) => {
    const response = createResponse(res);
    await probe(response, res);
    // The dispatcher's one commit after the handler (ADR-0050); this harness is the dispatcher.
    await commitResponse(response);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as { port: number };
  try {
    return await new Promise<RealResult>((resolve, reject) => {
      const req = http.request(
        { host: "127.0.0.1", port: addr.port, path: "/", method: "GET" },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (c) => chunks.push(c as Buffer));
          res.on("end", () =>
            resolve({
              statusCode: res.statusCode ?? 0,
              headers: res.headers,
              body: Buffer.concat(chunks).toString("utf8"),
            }),
          );
        },
      );
      req.on("error", reject);
      req.end();
    });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

// --- createResponse wraps a real ServerResponse -----------------------------
console.log("--- createResponse (real socket) ---");

{
  // 1. createResponse returns a CALLABLE that actually serialises + ends the
  //    response. Invoke it once and assert the real wire effect.
  const r = await withRealResponse((response) => {
    response({ ok: true });
  });
  assert(
    "createResponse callable serialises body to the socket",
    r.body === '{"ok":true}',
    r.body,
  );
  assert(
    "createResponse callable sets application/json on the socket",
    r.headers["content-type"] === "application/json",
    String(r.headers["content-type"]),
  );
}

{
  // 2. response.raw is the LIVE underlying socket: mutating through the wrapper
  //    is visible on response.raw (and lands on the wire).
  let rawIsLive = false;
  const r = await withRealResponse((response, raw) => {
    response.status(418);
    rawIsLive = response.raw === raw && (response.raw as ServerResponse).statusCode === 418;
  });
  assert("response.raw is the live underlying ServerResponse", rawIsLive);
  assert("mutation via wrapper reaches the wire (418)", r.statusCode === 418, String(r.statusCode));
}

{
  // 3. json() serialises and sets content-type — asserted off the wire.
  const r = await withRealResponse((response) => {
    response.json({ a: 1 });
  });
  assert("json writes serialised body to socket", r.body === '{"a":1}', r.body);
  assert("json sets application/json on socket", r.headers["content-type"] === "application/json");
}

{
  // 4. html() sends the literal HTML with a text/html content type.
  const r = await withRealResponse((response) => {
    response.html("<b>x</b>");
  });
  assert("html writes literal HTML to socket", r.body === "<b>x</b>", r.body);
  assert(
    "html sets text/html on socket",
    String(r.headers["content-type"]).includes("text/html"),
    String(r.headers["content-type"]),
  );
}

{
  // 5. text() sends the literal string with a text/plain content type.
  const r = await withRealResponse((response) => {
    response.text("hi");
  });
  assert("text writes literal string to socket", r.body === "hi", r.body);
  assert(
    "text sets text/plain on socket",
    String(r.headers["content-type"]).includes("text/plain"),
    String(r.headers["content-type"]),
  );
}

{
  // 6. send() delegates to the callable, honouring an explicit content type.
  const r = await withRealResponse((response) => {
    response.send("data", 200, "text/csv");
  });
  assert("send honours explicit content type on socket", r.headers["content-type"] === "text/csv");
  assert("send writes the body to socket", r.body === "data", r.body);
}

{
  // 7. status() sets the code on the live response and returns itself for chaining.
  let chained = false;
  const r = await withRealResponse((response) => {
    const ret = response.status(404);
    chained = ret === response;
    response.text("nope");
  });
  assert("status sets status code on the wire", r.statusCode === 404, String(r.statusCode));
  assert("status returns response for chaining", chained);
}

{
  // 8. header() emits a custom header that arrives at the client.
  const r = await withRealResponse((response) => {
    response.header("X-A", "1");
    response.text("ok");
  });
  assert("header reaches the client", r.headers["x-a"] === "1", String(r.headers["x-a"]));
}

{
  // 9. redirect() sets 302 + Location on the wire.
  const r = await withRealResponse((response) => {
    response.redirect("/x");
  });
  assert("redirect sets 302 on the wire", r.statusCode === 302, String(r.statusCode));
  assert("redirect sets Location on the wire", r.headers["location"] === "/x", String(r.headers["location"]));
}

{
  // 10. cookie() emits a Set-Cookie header the client receives.
  const r = await withRealResponse((response) => {
    response.cookie("s", "v");
    response.text("ok");
  });
  const c = r.headers["set-cookie"];
  const cookieStr = Array.isArray(c) ? c[0] : String(c);
  assert("cookie sets Set-Cookie on the wire", cookieStr.includes("s=v"), cookieStr);
}

{
  // 11. clearCookie() emits a Max-Age=0 expiry cookie the client receives.
  const r = await withRealResponse((response) => {
    response.clearCookie("s");
    response.text("ok");
  });
  const c = r.headers["set-cookie"];
  const cookieStr = Array.isArray(c) ? c[0] : String(c);
  assert("clearCookie emits Max-Age=0 on the wire", cookieStr.includes("Max-Age=0"), cookieStr);
}

{
  // 12. addHeader() (parity primary) applies the header to the live response.
  const r = await withRealResponse((response) => {
    response.addHeader("X-Custom", "value-1");
    response.text("ok");
  });
  assert(
    "addHeader reaches the client",
    r.headers["x-custom"] === "value-1",
    String(r.headers["x-custom"]),
  );
}

// --- .json() sets content-type and sends JSON ---
console.log("\n--- .json() ---");

{
  const r = await withRealResponse((response) => { response.json({ name: "Alice", age: 30 }); });
  assert("json sets content-type to application/json", r.headers["content-type"] === "application/json");
  assert("json sends JSON string", r.body === '{"name":"Alice","age":30}', r.body);
  assert("json default status is 200", r.statusCode === 200);
}

{
  const r = await withRealResponse((response) => { response.json({ created: true }, 201); });
  assert("json with status sets status code", r.statusCode === 201);
}

{
  let chained = false;
  const r = await withRealResponse((response) => { chained = response.json([1, 2, 3]) === response; });
  assert("json returns response for chaining", chained);
  assert("json handles arrays", r.body === "[1,2,3]", r.body);
}

// --- .html() sends HTML ---
console.log("\n--- .html() ---");

{
  const r = await withRealResponse((response) => { response.html("<h1>Hello</h1>"); });
  assert("html sets content-type to text/html", String(r.headers["content-type"]).includes("text/html"));
  assert("html sends HTML string", r.body === "<h1>Hello</h1>", r.body);
}

{
  const r = await withRealResponse((response) => { response.html("<p>Not found</p>", 404); });
  assert("html with status sets status code", r.statusCode === 404);
}

// --- .text() sends plain text ---
console.log("\n--- .text() ---");

{
  const r = await withRealResponse((response) => { response.text("Hello World"); });
  assert("text sets content-type to text/plain", String(r.headers["content-type"]).includes("text/plain"));
  assert("text sends string", r.body === "Hello World", r.body);
}

// --- .redirect() sends 302 ---
console.log("\n--- .redirect() ---");

{
  const r = await withRealResponse((response) => { response.redirect("/login"); });
  assert("redirect sets status 302 by default", r.statusCode === 302);
  assert("redirect sets Location header", r.headers["location"] === "/login");
}

{
  const r = await withRealResponse((response) => { response.redirect("/new-page", 301); });
  assert("redirect with custom code", r.statusCode === 301);
  assert("redirect with custom code sets Location", r.headers["location"] === "/new-page");
}

// --- .cookie() sets Set-Cookie header ---
console.log("\n--- .cookie() ---");

{
  const r = await withRealResponse((response) => { response.cookie("token", "xyz", {
    maxAge: 3600,
    path: "/",
    httpOnly: true,
    secure: true,
    sameSite: "Strict",
  }); });
  const cookies = r.headers["set-cookie"];
  const cookieStr = Array.isArray(cookies) ? cookies[0] : String(cookies);
  assert("cookie includes Max-Age", cookieStr.includes("Max-Age=3600"));
  assert("cookie includes Path", cookieStr.includes("Path=/"));
  assert("cookie includes HttpOnly", cookieStr.includes("HttpOnly"));
  assert("cookie includes Secure", cookieStr.includes("Secure"));
  assert("cookie includes SameSite", cookieStr.includes("SameSite=Strict"));
}

// --- Multiple cookies ---
console.log("\n--- Multiple cookies ---");

{
  const r = await withRealResponse((response) => { response.cookie("a", "1"); response.cookie("b", "2"); });
  const cookies = r.headers["set-cookie"];
  assert("multiple cookies are set", Array.isArray(cookies) && cookies.length === 2, JSON.stringify(cookies));
}

// --- Callable response: automatic selection (ADR-0050) ---
console.log("\n--- Automatic selection ---");

{
  const r = await withRealResponse((response) => { response({ users: [] }); });
  assert("object is JSON", r.headers["content-type"] === "application/json");
  assert("object serialised", r.body === '{"users":[]}', r.body);
}

{
  // ADR-0050: markup sniffing is gone. A string is text whatever it contains;
  // html() is the explicit way to send HTML.
  const r = await withRealResponse((response) => { response("<h1>Hello</h1>"); });
  assert("a markup-looking string is text/plain, never sniffed as HTML",
    String(r.headers["content-type"]).startsWith("text/plain"), String(r.headers["content-type"]));
  assert("the markup string is sent unchanged", r.body === "<h1>Hello</h1>", r.body);
}

{
  const r = await withRealResponse((response) => { response("plain text"); });
  assert("plain text is text/plain", String(r.headers["content-type"]).includes("text/plain"));
}

{
  // ADR-0050: no data and no chosen status is 204 No Content, with no type.
  const r = await withRealResponse((response) => { response(null); });
  assert("null with no status is 204", r.statusCode === 204, String(r.statusCode));
  assert("null sends no body and no content type", r.body === "" && r.headers["content-type"] === undefined);
}

{
  const r = await withRealResponse((response) => { response({ ok: true }, 201); });
  assert("callable with status sets status code", r.statusCode === 201);
}

{
  const r = await withRealResponse((response) => { response("data", 200, "text/csv"); });
  assert("explicit content type is used", r.headers["content-type"] === "text/csv");
}

// --- Buffer handling ---
console.log("\n--- Buffer handling ---");

{
  const r = await withRealResponse((response) => { response(Buffer.from("binary data")); });
  assert("buffer sets application/octet-stream", r.headers["content-type"] === "application/octet-stream");
  assert("buffer bytes are sent", r.body === "binary data", r.body);
}

// --- addHeader (parity with Python/PHP/Ruby) ---
console.log("\n--- addHeader ---");

{
  const r = await withRealResponse((response) => {
    response.addHeader("X-One", "1");
    response.addHeader("X-Two", "2");
    response.json({ ok: true });
  });
  assert("addHeader + json coexist (X-One)", r.headers["x-one"] === "1");
  assert("addHeader + json coexist (X-Two)", r.headers["x-two"] === "2");
  assert("json content-type still set", r.headers["content-type"] === "application/json");
}

{
  // ADR-0050: addHeader appends (a second value is a second field line) and
  // returns the builder so it chains like header().
  let chained = false;
  const r = await withRealResponse((response) => {
    chained = response.addHeader("X-Multi", "a") === response;
    response.addHeader("X-Multi", "b");
  });
  assert("addHeader returns the builder", chained);
  assert("addHeader appends a second value", r.headers["x-multi"] === "a, b", String(r.headers["x-multi"]));
}

// Summary
console.log(`\n${"=".repeat(50)}`);
console.log(`  Results: \x1b[32m${pass} passed\x1b[0m, \x1b[31m${fail} failed\x1b[0m`);
console.log(`${"=".repeat(50)}\n`);

exitOnceDrained(fail > 0 ? 1 : 0);
