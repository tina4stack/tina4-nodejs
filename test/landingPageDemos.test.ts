/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * The demos live in tina4stack/tina4-demos. The framework ships no demo code:
 * the welcome page links to the demos and makes no request of its own, and the
 * dev admin has no gallery endpoints.
 *
 * Driven through the REAL startServer() over a real HTTP socket - a real GET /,
 * and real requests to the gated /__dev routes. No doubles.
 *
 * Run with: npx tsx test/landingPageDemos.test.ts
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import http from "node:http";
import { startServer, resetTemplateCache } from "../packages/core/src/index.ts";
import { freePort } from "./freePort.ts";

const DEMOS_REPO = "https://github.com/tina4stack/tina4-demos";
const NODE_DEMOS = `${DEMOS_REPO}/tree/main/nodejs`;
// Anything on the page that would send a request (a script call, or an inline
// handler that makes one).
const NETWORK_CALLS = /\bfetch\s*\(|XMLHttpRequest|sendBeacon|EventSource|new\s+WebSocket|import\s*\(/;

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

function request(method: string, port: number, path: string, body?: unknown): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const r = http.request(
      {
        hostname: "127.0.0.1", port, path, method, agent: false,
        headers: {
          Host: `localhost:${port}`,
          Connection: "close",
          ...(payload !== undefined
            ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload), Origin: `http://localhost:${port}` }
            : {}),
        },
      },
      (rs) => {
        let text = "";
        rs.on("data", (c) => (text += c));
        rs.on("end", () => resolve({ status: rs.statusCode ?? 0, body: text }));
      },
    );
    r.on("error", reject);
    if (payload !== undefined) r.write(payload);
    r.end();
  });
}

async function main() {
  const saved = {
    TINA4_DEBUG: process.env.TINA4_DEBUG,
    TINA4_OVERRIDE_CLIENT: process.env.TINA4_OVERRIDE_CLIENT,
    TINA4_RATE_LIMIT: process.env.TINA4_RATE_LIMIT,
    TINA4_NO_AI_PORT: process.env.TINA4_NO_AI_PORT,
    TINA4_NO_BROWSER: process.env.TINA4_NO_BROWSER,
  };
  const dir = mkdtempSync(join(tmpdir(), "tina4-landing-demos-"));
  mkdirSync(join(dir, "src/routes"), { recursive: true });
  process.env.TINA4_DEBUG = "true";
  process.env.TINA4_OVERRIDE_CLIENT = "true";
  process.env.TINA4_RATE_LIMIT = "10000";
  process.env.TINA4_NO_AI_PORT = "true";
  process.env.TINA4_NO_BROWSER = "true";
  resetTemplateCache();
  const port = await freePort();
  const server = await startServer({ port, basePath: dir });

  try {
    const landing = await request("GET", port, "/");
    assert("the landing page answers in dev", landing.status === 200, String(landing.status));
    const page = landing.body;

    // ── the Demos section links to the demos repository ──────────
    assert("the landing page has a Demos section", page.includes('id="demos"'));
    assert("it links to the Node.js demos folder", page.includes(`href="${NODE_DEMOS}"`));
    assert("it links to the demos repository", page.includes(`href="${DEMOS_REPO}"`));
    assert("the header button points at the Demos section", page.includes('href="#demos"'));

    // ── the landing page makes no network call ────────────────────
    // The whole page, not just its <script> elements: the Getting Started
    // sample is the only other code on it, and it makes no such call either.
    const call = NETWORK_CALLS.exec(page);
    assert("nothing on the landing page sends a request", call === null,
      call ? page.slice(Math.max(0, call.index - 200), call.index + 200) : "");
    assert("the landing page names no /__dev/api/ endpoint", !page.includes("/__dev/api/"));
    assert("the landing page has no form", !page.toLowerCase().includes("<form"));

    // ── the dev admin has no gallery endpoints ─────────────────────
    // A dev endpoint that exists answers this caller, so the 404s below are
    // the missing routes, not the gate.
    const status = await request("GET", port, "/__dev/api/status");
    assert("a dev admin endpoint answers this caller", status.status === 200, String(status.status));
    const list = await request("GET", port, "/__dev/api/gallery");
    assert("GET /__dev/api/gallery is gone", list.status === 404, String(list.status));
    const deploy = await request("POST", port, "/__dev/api/gallery/deploy", { name: "auth" });
    assert("POST /__dev/api/gallery/deploy is gone", deploy.status === 404, String(deploy.status));

    // ── the package ships no gallery ──────────────────────────────
    const root = join(import.meta.dirname, "..");
    assert("packages/core/gallery is gone", !existsSync(join(root, "packages", "core", "gallery")));
    const files = JSON.parse(readFileSync(join(root, "package.json"), "utf-8")).files as string[];
    assert("package.json ships no gallery files", !files.some((f) => f.includes("gallery")), files.join(", "));
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }

  console.log(`\n${"=".repeat(50)}`);
  console.log(`  Results: \x1b[32m${pass} passed\x1b[0m, \x1b[31m${fail} failed\x1b[0m`);
  console.log(`${"=".repeat(50)}\n`);
  if (fail > 0) process.exitCode = 1;
}

void main();
