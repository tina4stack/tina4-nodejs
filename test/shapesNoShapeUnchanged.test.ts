/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * AC-1 of shapes (feature 143, ADR-0124, case SHP-01): an app that declares no
 * shape answers byte for byte as it did before shapes existed.
 *
 * test/fixtures/shapes_no_shape_recording.json was recorded by THIS file on the
 * release before shapes (v3 at 4e89fa76, 3.13.173), by running it there with
 * TINA4_SHAPES_RECORD set to the recording's path. Here it replays the same
 * requests from shapes_contract.json against the same app and compares the
 * status, every header in the order sent, and the body bytes. Only the values
 * that change per request are blanked: the Date header and the
 * Content-Security-Policy nonce. Each request sends a fixed X-Request-ID, which
 * the framework honours, so the request id is compared too.
 *
 * Neither this file nor its app imports the shapes module, so the same file
 * runs on the release before shapes. A real child server and a real socket;
 * nothing mocked.
 *
 * Run with: npx tsx test/shapesNoShapeUnchanged.test.ts
 */
import { spawn, type ChildProcess } from "node:child_process";
import { request as httpRequest } from "node:http";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TSX_CLI, killProcessTree } from "./_portableSpawn.ts";
import { freePort } from "./freePort.ts";

const FIXTURES = join(import.meta.dirname, "fixtures");
const CONTRACT = JSON.parse(readFileSync(join(FIXTURES, "shapes_contract.json"), "utf8"));
const CASE = CONTRACT.invariants.flatMap((inv: any) => inv.cases).find((c: any) => c.id === "SHP-01");
const RECORDING = join(FIXTURES, "shapes_no_shape_recording.json");
const APP = join(import.meta.dirname, "_shapesNoShapeApp.ts");
const VOLATILE = new Set(["date"]);
const REQUEST_ID = "shapes-ac1";
const NONCE = /'nonce-[^']+'/g;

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

const sleep = (ms: number) => new Promise((settle) => setTimeout(settle, ms));

/**
 * The child's environment: what it inherits, with every TINA4_ setting and the
 * Swagger fallbacks taken out, then the app's own pinned. The recording and the
 * replay may run under different shells (the lab, CI), so nothing they happen
 * to export may reach the answers.
 */
function childEnv(port: number): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.startsWith("TINA4_") && key !== "SWAGGER_DEV_URL" && key !== "PORT") env[key] = value;
  }
  return {
    ...env,
    PORT: String(port),
    TINA4_DEBUG: "false",
    TINA4_SWAGGER_ENABLED: "true",
    TINA4_SWAGGER_SERVERS: "http://127.0.0.1",
    TINA4_OVERRIDE_CLIENT: "true",
    TINA4_NO_BROWSER: "true",
    TINA4_NO_AI_PORT: "true",
    TINA4_AUTO_MIGRATE: "false",
    TINA4_ALLOW_PRIVATE_REQUESTS: "true",
    TINA4_SECRET: "tina4-nodejs-shapes-ac1-secret-0123456789abcdef",
  };
}

async function boot(scratch: string): Promise<{ child: ChildProcess; port: number; log: () => string }> {
  mkdirSync(join(scratch, "src", "routes"), { recursive: true });
  writeFileSync(join(scratch, "package.json"), '{"type":"module"}');
  const port = await freePort();
  const path = join(scratch, "server.log");
  const fd = openSync(path, "w");
  const child = spawn(process.execPath, [TSX_CLI, APP], {
    cwd: scratch, detached: process.platform !== "win32", stdio: ["ignore", fd, fd], env: childEnv(port),
  });
  closeSync(fd);
  const log = () => readFileSync(path, "utf8");
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline && child.exitCode === null && !log().includes("shapes-no-shape-app: serving")) await sleep(100);
  return { child, port, log };
}

interface Answer {
  request: Record<string, unknown>;
  status: number;
  headers: [string, string][];
  body: string;
}

/** Send one recorded request over a fresh socket and keep everything it answered. */
function send(port: number, spec: any): Promise<Answer> {
  const path = String(spec.path).startsWith("the app's OpenAPI") ? "/swagger/openapi.json" : spec.path;
  const headers: Record<string, string> = { Accept: "application/json", "X-Request-ID": REQUEST_ID };
  let body: Buffer | undefined;
  if ("json" in spec) {
    body = Buffer.from(JSON.stringify(spec.json));
    headers["Content-Type"] = "application/json";
  } else if ("raw" in spec) {
    body = Buffer.from(spec.raw);
    headers["Content-Type"] = spec.content_type;
  } else if ("nested_list_depth" in spec) {
    body = Buffer.from("[".repeat(spec.nested_list_depth) + "]".repeat(spec.nested_list_depth));
    headers["Content-Type"] = "application/json";
  }
  if (body !== undefined) headers["Content-Length"] = String(body.length);
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, method: spec.method, path, headers, agent: false }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => {
        const kept: [string, string][] = [];
        for (let i = 0; i < res.rawHeaders.length; i += 2) {
          const name = res.rawHeaders[i].toLowerCase();
          if (!VOLATILE.has(name)) kept.push([name, res.rawHeaders[i + 1].replace(NONCE, "'nonce-*'")]);
        }
        resolve({ request: spec, status: res.statusCode ?? 0, headers: kept, body: Buffer.concat(chunks).toString("utf8") });
      });
      res.on("error", reject);
    });
    req.setTimeout(30_000, () => req.destroy(new Error(`no answer to ${spec.method} ${path}`)));
    req.on("error", reject);
    req.end(body);
  });
}

console.log("=== Shapes AC-1: an app with no shape answers as before (SHP-01) ===\n");

const scratch = mkdtempSync(join(tmpdir(), "shapes-node-ac1-"));
const live = await boot(scratch);
const answers: Answer[] = [];
try {
  assert("the app with no shape boots", live.child.exitCode === null, live.log().slice(-800));
  for (const spec of CASE.then.recorded_requests) answers.push(await send(live.port, spec));
} finally {
  if (live.child.pid && live.child.exitCode === null) {
    try { killProcessTree(live.child.pid); } catch { /* already gone */ }
  }
  await sleep(200);
  try { rmSync(scratch, { recursive: true, force: true }); } catch { /* a Windows handle may linger */ }
}

const target = process.env.TINA4_SHAPES_RECORD;
if (target) {
  // Run on the release before shapes to make the recording, never in CI.
  writeFileSync(target, Buffer.from(`${JSON.stringify({ nodejs: answers }, null, 1)}\n`, "utf8"));
  console.log(`  recorded ${answers.length} answers to ${target}`);
}

assert("the recording exists beside the suite", existsSync(RECORDING), RECORDING);
const recorded: Answer[] = existsSync(RECORDING) ? JSON.parse(readFileSync(RECORDING, "utf8")).nodejs : [];
assert(`all ${CASE.then.recorded_requests.length} requests were answered and recorded`,
  answers.length === CASE.then.recorded_requests.length && recorded.length === answers.length,
  `answered ${answers.length}, recorded ${recorded.length}`);
for (let i = 0; i < Math.min(answers.length, recorded.length); i++) {
  const now = answers[i];
  const before = recorded[i];
  const label = `${(now.request as any).method} ${(now.request as any).path} #${i + 1}`;
  assert(`${label} answers the same status`, now.status === before.status, `${now.status} != ${before.status}`);
  assert(`${label} sends the same headers in the same order`,
    JSON.stringify(now.headers) === JSON.stringify(before.headers),
    `now ${JSON.stringify(now.headers)} before ${JSON.stringify(before.headers)}`);
  assert(`${label} sends the same body bytes`, now.body === before.body,
    `now ${now.body.slice(0, 300)} before ${before.body.slice(0, 300)}`);
}

console.log(`\n  Results: ${pass} passed, ${fail} failed\n`);
process.exit(fail > 0 ? 1 : 0);
