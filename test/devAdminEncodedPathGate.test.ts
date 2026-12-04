/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * The /__dev gate sees the same path the router matches.
 *
 * The router decodes every percent-escape except %2F and %25 before matching
 * (test/routePathDecoding.test.ts), so `/__d%65v/api/status` reaches the
 * `/__dev/api/status` route. The dev-admin gate (Host allow-list, same-origin,
 * loopback peer - ADR-0082) is a prefix test on the request path. If it tested
 * the path as sent, an escaped letter anywhere in "/__dev" would skip the
 * whole gate while the router still served the dashboard route.
 *
 * Real server on a real port, request-targets written byte for byte down a raw
 * socket. The foreign Host header stands in for "a caller the gate refuses":
 * a gated request answers 403, an ungated one 200.
 *
 * Run with: npx tsx test/devAdminEncodedPathGate.test.ts
 */
import net from "node:net";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { startServer } from "../packages/core/src/index.ts";
import { freePort } from "./freePort.ts";
import { exitOnceDrained } from "../packages/core/src/server.ts";

process.env.TINA4_DEBUG = "true";
process.env.TINA4_NO_BROWSER = "true";
process.env.TINA4_RATE_LIMIT = "100000";
process.env.TINA4_SECRET = "dev-admin-encoded-path-secret-0123456789";

const SCRATCH_DIR = mkdtempSync(join(tmpdir(), "tina4-dev-encoded-path-"));
mkdirSync(join(SCRATCH_DIR, "src/routes"), { recursive: true });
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

function rawStatus(target: string, host: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const socket = new net.Socket();
    let raw = "";
    const timer = setTimeout(() => { socket.destroy(); reject(new Error("timeout")); }, 5000);
    socket.connect(PORT, "127.0.0.1", () => {
      socket.write(`GET ${target} HTTP/1.1\r\nHost: ${host}\r\nAccept: application/json\r\nConnection: close\r\n\r\n`);
    });
    socket.on("data", (chunk) => { raw += chunk.toString("latin1"); });
    socket.on("end", () => {
      clearTimeout(timer);
      const m = raw.match(/^HTTP\/\d\.\d\s+(\d{3})/);
      if (m) resolve(parseInt(m[1], 10));
      else reject(new Error(`no status line: ${JSON.stringify(raw.slice(0, 80))}`));
    });
    socket.on("error", reject);
  });
}

const server = await startServer({
  port: PORT,
  routesDir: join(SCRATCH_DIR, "src/routes"),
  modelsDir: join(SCRATCH_DIR, "src/models"),
  staticDir: join(SCRATCH_DIR, "public"),
});

try {
  console.log("=== the /__dev gate and the router agree on the path ===\n");
  const allowed = await rawStatus("/__dev/api/status", "localhost");
  assert("baseline: an allowed caller reaches /__dev/api/status", allowed === 200, `(${allowed})`);
  const refused = await rawStatus("/__dev/api/status", "rebind.evil.example");
  assert("baseline: a foreign Host is refused", refused === 403, `(${refused})`);

  for (const target of [
    "/__d%65v/api/status",
    "/__de%76/api/status",
    "/%5F%5Fdev/api/status",
    "/%5f%5fdev/api/status",
  ]) {
    const status = await rawStatus(target, "rebind.evil.example");
    assert(`${target} with a foreign Host is refused, not served`, status === 403, `(${status})`);
  }
  // "//x" is a scheme-relative target: the URL parser reads "__d%65v" as the
  // host, so this one never names a dev route at all. It must not be served.
  const schemeRelative = await rawStatus("//__d%65v/api/status", "rebind.evil.example");
  assert("//__d%65v/api/status with a foreign Host is never served", schemeRelative !== 200, `(${schemeRelative})`);
  const encodedAllowed = await rawStatus("/__d%65v/api/status", "localhost");
  assert("an allowed caller still reaches the route through its encoded form", encodedAllowed === 200, `(${encodedAllowed})`);
} finally {
  server.close();
  try { rmSync(SCRATCH_DIR, { recursive: true, force: true }); } catch {}
}

console.log(`\n${"=".repeat(50)}`);
console.log(`  Results: \x1b[32m${pass} passed\x1b[0m, \x1b[31m${fail} failed\x1b[0m`);
console.log(`${"=".repeat(50)}\n`);

exitOnceDrained(fail > 0 ? 1 : 0);
