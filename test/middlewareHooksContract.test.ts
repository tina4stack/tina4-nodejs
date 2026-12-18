/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * ADR-0123: a middleware without a hook never opens a route.
 *
 * Case names are plan/v3/fixtures/middleware_hooks_contract.json's. Every case
 * boots the real server in a child process and talks to it over a real socket.
 *
 * Run with: npx tsx test/middlewareHooksContract.test.ts
 */
import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TSX_CLI, killProcessTree } from "./_portableSpawn.ts";
import { freePort } from "./freePort.ts";

const APP = join(import.meta.dirname, "_middlewareHooksContractApp.ts");
const SCRATCH = mkdtempSync(join(tmpdir(), "tina4-mw-hooks-"));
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

async function boot(mode: string): Promise<{ child: ChildProcess; port: number; log: () => string }> {
  const dir = join(SCRATCH, mode);
  mkdirSync(join(dir, "src", "routes"), { recursive: true });
  writeFileSync(join(dir, "package.json"), '{"type":"module"}');
  const port = await freePort();
  const path = join(dir, "server.log");
  const fd = openSync(path, "w");
  const child = spawn(process.execPath, [TSX_CLI, APP], {
    cwd: dir, detached: process.platform !== "win32", stdio: ["ignore", fd, fd],
    env: {
      ...process.env, PORT: String(port), TEST_MODE: mode, TINA4_OVERRIDE_CLIENT: "true", TINA4_NO_BROWSER: "true",
      TINA4_NO_AI_PORT: "true", TINA4_AUTO_MIGRATE: "false", TINA4_DEBUG: "false",
      TINA4_SECRET: "tina4-nodejs-middleware-hooks-secret-0123456789",
    },
  });
  closeSync(fd);
  const log = () => readFileSync(path, "utf8");
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline && child.exitCode === null && !log().includes("middleware-hooks-app: serving")) await sleep(100);
  return { child, port, log };
}

function stop(child: ChildProcess): void {
  if (child.pid && child.exitCode === null) {
    try { killProcessTree(child.pid); } catch { /* already gone */ }
  }
}

async function refusedBoot(name: string, mode: string, wanted: string[]): Promise<void> {
  const { child, log } = await boot(mode);
  const output = log();
  const code = child.exitCode;
  stop(child);
  assert(name, code !== null && code !== 0 && wanted.every((text) => output.includes(text)), `exit=${code} output=${output.slice(-800)}`);
}

await refusedBoot("a global middleware class without a hook stops the boot", "global",
  ["Middleware Guard (global) has no static before* or after* hook", "its static methods are: check."]);
await refusedBoot("a route middleware class without a hook stops the boot and names the route", "route",
  ["Middleware Guard (GET /admin) has no static before* or after* hook"]);

const live = await boot("fine");
try {
  const ask = (path: string) => fetch(`http://127.0.0.1:${live.port}${path}`, { headers: { accept: "application/json" } });
  const fine = await ask("/fine");
  const body = await fine.text();
  assert("a before hook an after hook or an inherited hook is enough to boot",
    fine.status === 200 && fine.headers.get("x-after") === "ran" && body === "fine", `${fine.status} ${body} ${live.log().slice(-800)}`);

  const attached = await (await ask("/attach")).text();
  const late = await ask("/late");
  const answer = await late.text();
  assert("a class without a hook attached after the boot refuses its requests",
    attached === "attached" && late.status === 500 && !answer.includes("the page") && answer.includes("INTERNAL_SERVER_ERROR"),
    `${attached} ${late.status} ${answer}`);
} finally {
  stop(live.child);
  await sleep(200);
  try { rmSync(SCRATCH, { recursive: true, force: true }); } catch { /* a Windows handle may linger */ }
}

console.log(`\n  Results: ${pass} passed, ${fail} failed\n`);
process.exit(fail > 0 ? 1 : 0);
