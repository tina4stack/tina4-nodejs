/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * `generate` never overwrites a file that is already at its target path.
 *
 * The writer used to check `existsSync(path)` and then `writeFileSync(path)`:
 * a file created between the two (another generate, an editor save) was
 * overwritten (CodeQL js/file-system-race). It now creates the file with the
 * exclusive flag ('wx'), so the OS refuses to replace anything that exists at
 * the moment of the write, and EEXIST becomes the same "File already exists"
 * the check used to print.
 *
 * The real CLI in a child process, real files: a developer's own file at the
 * target path survives byte for byte, the run says so and exits 0, and a target
 * that does not exist is still created (the negative control).
 *
 * Run with: npx tsx test/generateNoClobber.test.ts
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { TSX_CLI } from "./_portableSpawn.ts";
import { exitOnceDrained } from "../packages/core/src/server.ts";

let pass = 0;
let fail = 0;
function assert(name: string, condition: boolean, detail = ""): void {
  if (condition) { pass++; console.log(`  \x1b[32mPASS\x1b[0m ${name}`); }
  else { fail++; console.log(`  \x1b[31mFAIL\x1b[0m ${name} ${detail}`); }
}

const cliBin = join(resolve(import.meta.dirname, ".."), "packages", "cli", "src", "bin.ts");
const childEnv = { ...process.env, TINA4_NO_BROWSER: "true" };

function cli(cwd: string, ...args: string[]): { code: number | null; out: string } {
  const r = spawnSync(process.execPath, [TSX_CLI, cliBin, ...args], {
    cwd, env: childEnv, encoding: "utf-8", timeout: 60_000,
  });
  return { code: r.status, out: (r.stdout ?? "") + (r.stderr ?? "") };
}

console.log("=== generate never overwrites an existing file ===\n");

const project = mkdtempSync(join(tmpdir(), "tina4-noclobber-"));
try {
  const target = join(project, "src", "validators", "create_user.ts");
  mkdirSync(join(project, "src", "validators"), { recursive: true });
  const mine = "// the developer's own validator - hands off\nexport const mine = true;\n";
  writeFileSync(target, mine);

  const run = cli(project, "generate", "validator", "CreateUser");
  assert("the developer's file is unchanged, byte for byte", readFileSync(target, "utf8") === mine);
  assert("the run says the file already exists", run.out.includes("File already exists"), run.out.slice(0, 400));
  assert("the run does not claim to have created it", !/Created .*create_user\.ts/.test(run.out), run.out.slice(0, 400));
  assert("an existing file is not an error (exit 0)", run.code === 0, `exit ${run.code}\n${run.out.slice(0, 400)}`);

  // NEGATIVE CONTROL: a target that does NOT exist is still created.
  const fresh = join(project, "src", "validators", "update_user.ts");
  const made = cli(project, "generate", "validator", "UpdateUser");
  assert("a target that does not exist is still created",
    made.code === 0 && existsSync(fresh) && readFileSync(fresh, "utf8") !== mine, made.out.slice(0, 400));
} finally {
  rmSync(project, { recursive: true, force: true });
}

console.log(`\nResults: ${pass} passed, ${fail} failed`);
exitOnceDrained(fail > 0 ? 1 : 0);
