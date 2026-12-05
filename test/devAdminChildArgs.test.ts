/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * Dev-dashboard requests that start a child process cannot start a second one.
 *
 * Two dashboard endpoints hand request fields to a child process:
 *   POST /__dev/api/deps/install   { package, dev }  -> npm install <package>
 *   POST /__dev/api/scaffold/run   { kind, name }    -> npx tina4nodejs generate <kind> <name>
 * Both pass an ARGUMENT ARRAY, never a shell string (on Windows npm/npx are .cmd
 * files, run through cmd.exe with every argument escaped - test/batchSpawn.test.ts
 * proves the escaping). And each field must look like what it is before any child
 * starts: a package name, a lower-case generator kind, an identifier. A field
 * carrying a command separator is refused with 400, nothing is spawned, and the
 * marker the second command would have written never appears. (Parity with the
 * Ruby fix for a shell-string dependency install.)
 *
 * Run with: npx tsx test/devAdminChildArgs.test.ts
 */
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exitOnceDrained } from "../packages/core/src/server.ts";

process.env.TINA4_SECRET = "dev-admin-child-args-secret-0123456789";
process.env.TINA4_DEBUG = "true";
delete process.env.TINA4_API_KEY;
const project = mkdtempSync(join(tmpdir(), "tina4-devchild-"));
process.chdir(project);

const { Router, TestClient, DevAdmin } = await import("../packages/core/src/index.ts");

let pass = 0;
let fail = 0;
function assert(name: string, condition: boolean, detail = ""): void {
  if (condition) { pass++; console.log(`  \x1b[32mPASS\x1b[0m ${name}`); }
  else { fail++; console.log(`  \x1b[31mFAIL\x1b[0m ${name} ${detail}`); }
}

console.log("=== Dev dashboard: request fields never become a second command ===\n");

const router = new Router();
DevAdmin.register(router);
const client = new TestClient(router);
const marker = join(project, "second-command-ran.txt");

// A second command after `&` (cmd.exe) / `;` (sh), then a pipe, then a subshell.
const crafted = [
  `left-pad&echo ran>"${marker}"`,
  `left-pad;echo ran>"${marker}"`,
  `left-pad|echo ran>"${marker}"`,
  `left-pad$(echo ran>"${marker}")`,
];

for (const value of crafted) {
  const res = await client.post("/__dev/api/deps/install", { json: { package: value } });
  assert(`deps/install refuses a package name carrying ${JSON.stringify(value.slice(8, 9))}`,
    res.status === 400 && res.text().includes("invalid package name"), `got ${res.status} ${res.text().slice(0, 200)}`);
}

for (const value of crafted) {
  const kind = value.replace(/^left-pad/, "route");
  const res = await client.post("/__dev/api/scaffold/run", { json: { kind, name: "Widget" } });
  assert(`scaffold/run refuses a generator kind carrying ${JSON.stringify(kind.slice(5, 6))}`,
    res.status === 400, `got ${res.status} ${res.text().slice(0, 200)}`);
  const named = await client.post("/__dev/api/scaffold/run", { json: { kind: "route", name: value } });
  assert(`scaffold/run refuses a name carrying ${JSON.stringify(value.slice(8, 9))}`,
    named.status === 400, `got ${named.status} ${named.text().slice(0, 200)}`);
}

assert("no second command ever ran (the marker it would write does not exist)", !existsSync(marker));

process.chdir(tmpdir());
rmSync(project, { recursive: true, force: true });

console.log(`\n  Results: \x1b[32m${pass} passed\x1b[0m, \x1b[31m${fail} failed\x1b[0m`);
exitOnceDrained(fail > 0 ? 1 : 0);
