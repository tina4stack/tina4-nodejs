/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * Tests for the customer feedback widget (Tier 4).
 *
 * Mirrors the python parity tests at tina4_python/tests/test_feedback.py
 * and the Tier-3 supervisor proxy pattern in test/devAdmin.test.ts.
 *
 * Every request case goes through a REAL Tina4 server (startServer, a real
 * loopback socket). The signed-in user is a real JWT (getToken) sent as a
 * Bearer token, which the framework verifies. The feedback turn is proxied to
 * a REAL node:http stand-in for the Rust agent. Widget injection is read off
 * the HTML the server actually served.
 *
 * Run with: npx tsx test/feedback.test.ts
 */

import http from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  feedbackEnabled,
  feedbackWhitelist,
  Router,
  DevAdmin,
  startServer,
  getToken,
  get,
} from "../packages/core/src/index.ts";
import { _resetFeedbackRateLimit } from "../packages/core/src/feedback.ts";
import { exitOnceDrained } from "../packages/core/src/server.ts";
import { freePort } from "./freePort.ts";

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

console.log("=== Customer Feedback Widget Tests ===\n");

// ── Helpers ─────────────────────────────────────────────────────

// Snapshot + clean env before each section
function withEnv(env: Record<string, string | undefined>, fn: () => void | Promise<void>): Promise<void> {
  const prior: Record<string, string | undefined> = {};
  for (const k of Object.keys(env)) prior[k] = process.env[k];
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  const restore = () => {
    for (const [k, v] of Object.entries(prior)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
  try {
    const out = fn();
    if (out && typeof (out as Promise<void>).then === "function") {
      return (out as Promise<void>).finally(restore);
    }
    restore();
    return Promise.resolve();
  } catch (e) {
    restore();
    throw e;
  }
}

const SAMPLE_HTML =
  "<!doctype html><html><head><title>x</title></head><body><h1>Hi</h1></body></html>";
const FRAGMENT = "<div>partial</div>";

// ── feedbackEnabled / feedbackWhitelist ─────────────────────────

console.log("--- env gating ---");

await withEnv({ TINA4_ENABLE_FEEDBACK: undefined, TINA4_FEEDBACK_WHITELIST: undefined }, () => {
  assert("disabled when env unset", feedbackEnabled() === false);
  assert("whitelist empty when env unset", feedbackWhitelist().length === 0);
});

await withEnv({ TINA4_ENABLE_FEEDBACK: "true", TINA4_FEEDBACK_WHITELIST: "Alice@Example.com, bob@x.io" }, () => {
  assert("enabled when env=true", feedbackEnabled() === true);
  const wl = feedbackWhitelist();
  assert("whitelist lowercased + trimmed", wl.length === 2 && wl[0] === "alice@example.com" && wl[1] === "bob@x.io");
});

await withEnv({ TINA4_ENABLE_FEEDBACK: "false", TINA4_FEEDBACK_WHITELIST: "alice@x.io" }, () => {
  assert("whitelist empty when master switch off", feedbackWhitelist().length === 0);
});

// ── The real stand-in agent (the supervisor's /feedback/intake) ─

type Captured = { method: string; url: string; body: string };
const captured: Captured[] = [];
const agent = http.createServer((req, res) => {
  let body = "";
  req.setEncoding("utf-8");
  req.on("data", (c) => { body += c; });
  req.on("end", () => {
    captured.push({ method: req.method ?? "", url: req.url ?? "", body });
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, echo: JSON.parse(body || "{}") }));
  });
});
await new Promise<void>((resolve) => agent.listen(0, "127.0.0.1", resolve));

// ── The real Tina4 server ───────────────────────────────────────
// TINA4_DEBUG is on at boot so DevAdmin registers the feedback routes, the
// way a dev server does. The injection cases turn it off per request (it is
// read on every request) so the dev toolbar does not change the page and the
// feedback widget is the only thing that can.

process.env.TINA4_DEBUG = "true";
process.env.TINA4_NO_AI_PORT = "true";
process.env.TINA4_NO_BROWSER = "true";
process.env.TINA4_RATE_LIMIT = "100000";
process.env.TINA4_SECRET = "feedback-test-secret-0123456789abcdef-0123";
process.env.TINA4_SUPERVISOR_URL = `http://127.0.0.1:${(agent.address() as AddressInfo).port}`;
delete process.env.TINA4_FEEDBACK_DEV_USER;

// The page the app serves; the idempotence case serves an already-injected copy.
let pageHtml = SAMPLE_HTML;
get("/page", async (_req, res) => res.html(pageHtml));
get("/fragment", async (_req, res) => res.html(FRAGMENT));
get("/__dev/whatever", async (_req, res) => res.html(SAMPLE_HTML));
get("/__feedback/page", async (_req, res) => res.html(SAMPLE_HTML));

const APP_DIR = mkdtempSync(join(tmpdir(), "tina4-feedback-"));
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

const ALICE = getToken({ email: "alice@x.io" });
const BOB = getToken({ email: "bob@x.io" });

interface Reply {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

/** One real request over a fresh loopback connection. */
function request(method: string, path: string, token?: string, json?: unknown): Promise<Reply> {
  const payload = json === undefined ? undefined : JSON.stringify(json);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1", port: PORT, path, method, agent: false,
        headers: {
          Connection: "close",
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
          ...(payload === undefined ? {} : { "Content-Type": "application/json", "Content-Length": String(Buffer.byteLength(payload)) }),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString("utf-8") }));
      },
    );
    req.on("error", reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

const page = async (path: string, token?: string): Promise<string> => (await request("GET", path, token)).body;

try {
  // ── Widget injection (what the server serves) ────────────────

  console.log("\n--- widget injection on served HTML ---");

  // 1. "skips injection when disabled" — master switch off → html unchanged
  await withEnv({ TINA4_DEBUG: "false", TINA4_ENABLE_FEEDBACK: undefined, TINA4_FEEDBACK_WHITELIST: "alice@x.io" }, async () => {
    const out = await page("/page", ALICE);
    assert("skips injection when disabled", out === SAMPLE_HTML, out);
  });

  // 2. "skips injection on /__dev paths" — even when fully enabled
  await withEnv({ TINA4_DEBUG: "false", TINA4_ENABLE_FEEDBACK: "true", TINA4_FEEDBACK_WHITELIST: "alice@x.io" }, async () => {
    const out = await page("/__dev/whatever", ALICE);
    assert("skips injection on /__dev paths", out === SAMPLE_HTML, out);
    const out2 = await page("/__feedback/page", ALICE);
    assert("skips injection on /__feedback paths", out2 === SAMPLE_HTML, out2);
  });

  // 3. "injects for whitelisted user" — the user is the verified JWT
  await withEnv({ TINA4_DEBUG: "false", TINA4_ENABLE_FEEDBACK: "true", TINA4_FEEDBACK_WHITELIST: "alice@x.io" }, async () => {
    const out = await page("/page", ALICE);
    assert("injects for whitelisted user", out.includes("data-tina4-feedback") && out.includes("/__feedback/widget.js"), out);
    assert("script inserted before last </body>", out.indexOf("data-tina4-feedback") < out.lastIndexOf("</body>"), out);
    const anon = await page("/page");
    assert("no token, no widget: the identity is the signed-in user", anon === SAMPLE_HTML, anon);
  });

  // 4. "is idempotent on re-injection" — an already-injected page is not injected again
  await withEnv({ TINA4_DEBUG: "false", TINA4_ENABLE_FEEDBACK: "true", TINA4_FEEDBACK_WHITELIST: "alice@x.io" }, async () => {
    const once = await page("/page", ALICE);
    pageHtml = once;
    try {
      const twice = await page("/page", ALICE);
      const occurrences = (twice.match(/data-tina4-feedback/g) ?? []).length;
      assert("idempotent on re-injection", occurrences === 1, twice);
    } finally {
      pageHtml = SAMPLE_HTML;
    }
  });

  // Edge: user not in whitelist
  await withEnv({ TINA4_DEBUG: "false", TINA4_ENABLE_FEEDBACK: "true", TINA4_FEEDBACK_WHITELIST: "someone@else.io" }, async () => {
    const out = await page("/page", ALICE);
    assert("non-whitelisted user gets no widget", out === SAMPLE_HTML, out);
  });

  // Edge: html without </body>
  await withEnv({ TINA4_DEBUG: "false", TINA4_ENABLE_FEEDBACK: "true", TINA4_FEEDBACK_WHITELIST: "alice@x.io" }, async () => {
    const out = await page("/fragment", ALICE);
    assert("html with no </body> is returned unchanged", out === FRAGMENT, out);
  });

  // ── POST /__feedback/api/turn ────────────────────────────────

  console.log("\n--- POST /__feedback/api/turn ---");

  // 5. "rejects non-whitelisted turn POST" — signed in as bob, only alice is listed
  await withEnv({ TINA4_ENABLE_FEEDBACK: "true", TINA4_FEEDBACK_WHITELIST: "alice@x.io" }, async () => {
    _resetFeedbackRateLimit();
    captured.length = 0;
    const r = await request("POST", "/__feedback/api/turn", BOB, { message: "hi" });
    assert("rejects non-whitelisted turn POST", r.status === 403, `${r.status} ${r.body}`);
    assert("a rejected turn never reaches the agent", captured.length === 0);
  });

  // 6. "rate limits at 5/hour"
  await withEnv({ TINA4_ENABLE_FEEDBACK: "true", TINA4_FEEDBACK_WHITELIST: "alice@x.io" }, async () => {
    _resetFeedbackRateLimit();
    const statuses: number[] = [];
    for (let i = 0; i < 6; i++) {
      statuses.push((await request("POST", "/__feedback/api/turn", ALICE, { message: `turn ${i}` })).status);
    }
    assert("first 5 turns accepted (200)", statuses.slice(0, 5).every((s) => s === 200), statuses.join(","));
    assert("6th turn is rate-limited with 429", statuses[5] === 429, statuses.join(","));
  });

  // 7. "forwards turn to supervisor" with server-stamped sender
  await withEnv({ TINA4_ENABLE_FEEDBACK: "true", TINA4_FEEDBACK_WHITELIST: "alice@x.io" }, async () => {
    _resetFeedbackRateLimit();
    captured.length = 0;
    // Client attempts to spoof `sender` — the server must overwrite it.
    const r = await request("POST", "/__feedback/api/turn", ALICE, { message: "first thoughts", sender: "evil@attacker.io" });
    assert("the agent's reply is relayed (200)", r.status === 200, `${r.status} ${r.body}`);
    assert("outbound POST reached the stub", captured.length === 1);
    assert("outbound path is /feedback/intake", captured[0]?.url === "/feedback/intake");
    assert("outbound method is POST", captured[0]?.method === "POST");
    let body: any = {};
    try { body = JSON.parse(captured[0]?.body ?? "{}"); } catch { /* keep default */ }
    assert("sender is server-stamped from whitelist identity", body.sender === "alice@x.io", captured[0]?.body);
    assert("client-supplied sender is overwritten", body.sender !== "evil@attacker.io");
    assert("message body forwarded verbatim", body.message === "first thoughts");
  });

  // ── GET /__feedback/widget.js ────────────────────────────────

  console.log("\n--- GET /__feedback/widget.js ---");

  // 8. "serves widget.js with no-cache headers"
  {
    const r = await request("GET", "/__feedback/widget.js");
    assert("returns 200", r.status === 200, String(r.status));
    const cacheCtrl = String(r.headers["cache-control"] ?? "").toLowerCase();
    assert("Cache-Control header present", cacheCtrl.length > 0);
    assert("Cache-Control marks no-cache", cacheCtrl.includes("no-cache"), cacheCtrl);
    assert("Cache-Control marks must-revalidate", cacheCtrl.includes("must-revalidate"), cacheCtrl);
    const ct = String(r.headers["content-type"] ?? "").toLowerCase();
    assert("Content-Type is application/javascript", ct.includes("application/javascript"), ct);
    assert("body is non-empty", r.body.length > 0);
  }
} finally {
  server.close();
  agent.close();
  process.chdir(ORIG_CWD);
  try { rmSync(APP_DIR, { recursive: true, force: true }); } catch { /* a Windows handle may linger */ }
}

// ── route registration smoke ────────────────────────────────────

console.log("\n--- route registration ---");

{
  // The DevAdmin.register call also registers the feedback routes via
  // registerFeedbackRoutes(router). Sanity-check both endpoints exist.
  process.env.TINA4_DEBUG = "true";
  const router = new Router();
  DevAdmin.register(router);
  const routes = router.getRoutes();
  const turn = routes.find((r) => r.method === "POST" && r.pattern === "/__feedback/api/turn");
  const widget = routes.find((r) => r.method === "GET" && r.pattern === "/__feedback/widget.js");
  assert("POST /__feedback/api/turn registered", turn !== undefined);
  assert("GET /__feedback/widget.js registered", widget !== undefined);
}

// ── Summary ─────────────────────────────────────────────────────

console.log(`\n${"=".repeat(50)}`);
console.log(`Results: \x1b[32m${pass} passed\x1b[0m, \x1b[31m${fail} failed\x1b[0m`);
console.log(`${"=".repeat(50)}\n`);

exitOnceDrained(fail > 0 ? 1 : 0);
