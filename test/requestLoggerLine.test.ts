/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * One request is one line of the request log, whatever its path holds. A real
 * server in a child process, a real request, and what the process printed.
 *
 * Run with: npx tsx test/requestLoggerLine.test.ts
 */
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { TSX_LOADER_URL, killProcessTree } from "./_portableSpawn.ts";
import { freePort } from "./freePort.ts";

const dir = mkdtempSync(join(tmpdir(), "tina4-request-log-"));
const core = pathToFileURL(join(import.meta.dirname, "..", "packages", "core", "src", "index.ts")).href;
writeFileSync(join(dir, "package.json"), '{"type":"module"}');
writeFileSync(join(dir, "server.ts"), `
import { startServer, get, MiddlewareRunner, RequestLogger } from ${JSON.stringify(core)};
MiddlewareRunner.use(RequestLogger);
get("/{name}", (_req: any, res: any) => res.text("ok"));
await startServer({ port: Number(process.env.PORT), host: "127.0.0.1", basePath: ${JSON.stringify(dir)} } as never);
console.log("request-log-app: serving");
`);

const port = await freePort();
const child = spawn(process.execPath, ["--import", TSX_LOADER_URL, join(dir, "server.ts")], {
  cwd: dir, detached: process.platform !== "win32", stdio: ["ignore", "pipe", "pipe"],
  env: {
    ...process.env, PORT: String(port), TINA4_DEBUG: "false", TINA4_OVERRIDE_CLIENT: "true", TINA4_NO_BROWSER: "true",
    TINA4_NO_AI_PORT: "true", TINA4_AUTO_MIGRATE: "false", TINA4_SECRET: "tina4-nodejs-request-log-secret-0123456789ab",
  },
});
let output = "";
for (const stream of [child.stdout, child.stderr]) stream!.on("data", (chunk) => { output += chunk; });
const until = async (text: string): Promise<void> => {
  const deadline = Date.now() + 60_000;
  while (!output.includes(text) && Date.now() < deadline && child.exitCode === null) await new Promise((r) => setTimeout(r, 50));
};
await until("request-log-app: serving");
const answer = await fetch(`http://127.0.0.1:${port}/x%0D%0AFORGED%1B[31m`);
await until("FORGED");
await new Promise((r) => setTimeout(r, 200));
try { killProcessTree(child.pid!); } catch { /* already gone */ }

const lines = output.split(/\r\n|\r|\n/);
const ok = answer.status === 200
  && lines.some((line) => line.includes("/x\\u000d\\u000aFORGED\\u001b[31m"))
  && !lines.some((line) => line.startsWith("FORGED"));
console.log(ok ? "  \x1b[32mPASS\x1b[0m a line break in the path stays on the request's own log line"
  : `  \x1b[31mFAIL\x1b[0m a line break in the path stays on the request's own log line ${JSON.stringify(output.slice(-600))}`);
await new Promise((r) => setTimeout(r, 200));
try { rmSync(dir, { recursive: true, force: true }); } catch { /* a Windows handle may linger */ }
console.log(`\n  Results: ${ok ? 1 : 0} passed, ${ok ? 0 : 1} failed\n`);
process.exit(ok ? 0 : 1);
