/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * Tests for POST route protection — verifying authMiddleware blocks
 * unauthenticated requests on write routes.
 *
 * Run with: npx tsx test/postProtection.test.ts
 *
 * No test doubles: every request goes through the real front controller
 * (TestClient over a real Router), and authMiddleware runs as the route's own
 * middleware inside real dispatch. The routes are .noAuth() so the built-in
 * auth gate stands aside and authMiddleware is the only thing that can refuse
 * the write: a 401 carrying its { error: "Unauthorized" } body is its answer.
 * TINA4_SECRET is restored when the file finishes.
 */
import { Router } from "../packages/core/src/router.ts";
import { getToken, authMiddleware } from "../packages/core/src/auth.ts";
import { TestClient } from "../packages/core/src/testClient.ts";
import { expiredToken } from "./_expiredToken.ts";
import type { Tina4Request, Tina4Response } from "../packages/core/src/types.ts";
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

const SECRET = "test-secret-key-for-post-protection";
const savedSecret = process.env.TINA4_SECRET;
process.env.TINA4_SECRET = SECRET;
const authMw = authMiddleware(SECRET);

// ── A real app: routes on a real Router, driven through real dispatch ──

/** How many times a handler actually ran: authMiddleware calling next() is what lets it run. */
let handled = 0;
const handler = async (req: Tina4Request, res: Tina4Response) => {
  handled++;
  return res.json({ handled: true, auth: (req as any).auth ?? null });
};

const app = new Router();
app.get("/api/items", handler);
app.post("/api/items", handler, [authMw]).noAuth();
app.put("/api/items/{id}", handler, [authMw]).noAuth();
app.patch("/api/items/{id}", handler, [authMw]).noAuth();
app.delete("/api/items/{id}", handler, [authMw]).noAuth();
app.group("/api/admin", (group) => {
  group.get("/users", handler);
  group.post("/users", handler).noAuth();
  group.delete("/users/{id}", handler).noAuth();
}, [authMw]);

const client = new TestClient(app);
const bearer = (token: string) => ({ headers: { authorization: `Bearer ${token}` } });

/** Send one request and report the status, the parsed body and whether the handler ran. */
async function send(method: "get" | "post" | "put" | "patch" | "delete", path: string, options?: { headers: Record<string, string> }) {
  const before = handled;
  const res = await client[method](path, options);
  return { status: res.status, body: (res.json() ?? {}) as Record<string, any>, ran: handled > before };
}

const refusedByAuthMiddleware = (r: { status: number; body: Record<string, any> }) =>
  r.status === 401 && r.body.error === "Unauthorized";

async function main() {
  console.log("=== POST Route Protection Tests ===\n");

  // ── POST route with authMiddleware rejects unauthenticated ───────

  console.log("-- POST with authMiddleware --");

  {
    const r = await send("post", "/api/items");
    assert("POST without token: middleware blocks (no next)", r.ran === false);
    assert("POST without token: returns 401", refusedByAuthMiddleware(r), JSON.stringify(r));
  }

  // ── POST with valid token succeeds ──────────────────────────────

  {
    const r = await send("post", "/api/items", bearer(getToken({ userId: 1, role: "admin" })));
    assert("POST with valid token: middleware calls next()", r.ran === true);
    assert("POST with valid token: attaches auth to request", r.body.auth?.userId === 1, JSON.stringify(r.body));
    assert("POST with valid token: no error response sent", r.status === 200 && r.body.handled === true, JSON.stringify(r));
  }

  // ── POST with expired token returns 401 ──────────────────────────

  console.log("\n-- Expired token --");

  {
    const r = await send("post", "/api/items", bearer(expiredToken({ userId: 1 })));
    assert("Expired token: does not call next()", r.ran === false);
    assert("Expired token: returns 401", refusedByAuthMiddleware(r), JSON.stringify(r));
  }

  // ── POST with malformed token returns 401 ────────────────────────

  console.log("\n-- Malformed token --");

  {
    const r = await send("post", "/api/items", bearer("not.a.valid.jwt"));
    assert("Malformed token: does not call next()", r.ran === false);
    assert("Malformed token: returns 401", refusedByAuthMiddleware(r), JSON.stringify(r));
  }

  // ── POST with wrong secret returns 401 ───────────────────────────

  console.log("\n-- Wrong secret --");

  {
    process.env.TINA4_SECRET = "wrong-secret-0123456789abcdef012";
    const wrongToken = getToken({ userId: 1 });
    process.env.TINA4_SECRET = SECRET;
    const r = await send("post", "/api/items", bearer(wrongToken));
    assert("Wrong secret: does not call next()", r.ran === false);
    assert("Wrong secret: returns 401", refusedByAuthMiddleware(r), JSON.stringify(r));
  }

  // ── GET route without middleware is public ────────────────────────

  console.log("\n-- Route registration and matching --");

  {
    const getResult = app.match("GET", "/api/items");
    assert("GET route registered and matchable", getResult !== null);
    assert("GET route has no middleware by default", (getResult?.middlewares?.length ?? 0) === 0);
    const r = await send("get", "/api/items");
    assert("GET route answers without a token", r.status === 200 && r.ran === true, JSON.stringify(r));
  }

  // ── POST route with authMiddleware registered ────────────────────

  {
    const postResult = app.match("POST", "/api/items");
    assert("POST route with authMiddleware registered", postResult !== null);
    assert("POST route has 1 middleware", postResult?.middlewares?.length === 1);
  }

  // ── PUT/PATCH/DELETE with authMiddleware ──────────────────────────

  console.log("\n-- PUT/PATCH/DELETE with authMiddleware --");

  {
    const putResult = app.match("PUT", "/api/items/1");
    const patchResult = app.match("PATCH", "/api/items/1");
    const deleteResult = app.match("DELETE", "/api/items/1");

    assert("PUT route with authMiddleware", putResult !== null && (putResult.middlewares?.length ?? 0) === 1);
    assert("PATCH route with authMiddleware", patchResult !== null && (patchResult.middlewares?.length ?? 0) === 1);
    assert("DELETE route with authMiddleware", deleteResult !== null && (deleteResult.middlewares?.length ?? 0) === 1);
  }

  // ── PUT/PATCH/DELETE without token blocked by middleware ──────────

  {
    const r = await send("put", "/api/items/1");
    assert("PUT without token: middleware blocks", r.ran === false);
    assert("PUT without token: returns 401", refusedByAuthMiddleware(r), JSON.stringify(r));
  }

  for (const method of ["patch", "delete"] as const) {
    const r = await send(method, "/api/items/1");
    assert(`${method.toUpperCase()} without token: refused by authMiddleware (401)`, refusedByAuthMiddleware(r) && r.ran === false, JSON.stringify(r));
  }

  // ── Mixed: GET public, POST protected ────────────────────────────

  console.log("\n-- Mixed routes --");

  {
    const getMatch = app.match("GET", "/api/items");
    const postMatch = app.match("POST", "/api/items");

    assert("GET /api/items is public (no middleware)", (getMatch?.middlewares?.length ?? 0) === 0);
    assert("POST /api/items is protected (has middleware)", (postMatch?.middlewares?.length ?? 0) === 1);
  }

  // ── Token with custom claims ─────────────────────────────────────

  console.log("\n-- Custom claims preserved through auth --");

  {
    const r = await send("post", "/api/items", bearer(getToken({ userId: 42, role: "admin", scope: "write" })));
    assert("Custom claims: next called", r.ran === true);
    assert("Custom claims: userId preserved", r.body.auth?.userId === 42);
    assert("Custom claims: role preserved", r.body.auth?.role === "admin");
    assert("Custom claims: scope preserved", r.body.auth?.scope === "write");
  }

  // ── Route group with middleware ──────────────────────────────────

  console.log("\n-- Route group with authMiddleware --");

  {
    const adminGet = app.match("GET", "/api/admin/users");
    const adminPost = app.match("POST", "/api/admin/users");
    const adminDelete = app.match("DELETE", "/api/admin/users/1");

    assert("Group GET has auth middleware", (adminGet?.middlewares?.length ?? 0) === 1);
    assert("Group POST has auth middleware", (adminPost?.middlewares?.length ?? 0) === 1);
    assert("Group DELETE has auth middleware", (adminDelete?.middlewares?.length ?? 0) === 1);
  }

  {
    // The group's middleware guards a GET too: group membership, not the method, decides.
    const refused = await send("get", "/api/admin/users");
    assert("Group GET without token: refused by authMiddleware (401)", refusedByAuthMiddleware(refused) && refused.ran === false, JSON.stringify(refused));
    const allowed = await send("delete", "/api/admin/users/1", bearer(getToken({ userId: 5 })));
    assert("Group DELETE with a valid token reaches the handler", allowed.status === 200 && allowed.ran === true && allowed.body.auth?.userId === 5, JSON.stringify(allowed));
  }
}

main()
  .catch((error) => {
    failed++;
    console.log(`  \x1b[31mFAIL\x1b[0m the suite threw: ${error?.stack ?? error}`);
  })
  .finally(() => {
    if (savedSecret === undefined) delete process.env.TINA4_SECRET;
    else process.env.TINA4_SECRET = savedSecret;

    console.log(`\n${"=".repeat(50)}`);
    console.log(`  Results: \x1b[32m${passed} passed\x1b[0m, \x1b[31m${failed} failed\x1b[0m`);
    console.log(`${"=".repeat(50)}\n`);

    exitOnceDrained(failed > 0 ? 1 : 0);
  });
