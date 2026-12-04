/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * `tina4nodejs init <name>` ends with "Next steps: cd <path>". That line must
 * really take the developer to the project when typed in their shell.
 *
 * It printed `cd C:\...\app` unquoted. In cmd.exe, `cd` to a path on ANOTHER
 * drive does not change drive, so the next step (`npm install`) ran in the old
 * directory. The hint is now `pushd "<path>"` on Windows (changes drive in
 * cmd.exe and PowerShell) and `cd "<path>"` elsewhere. This test runs the
 * printed line in the platform's real shell - from a directory on another
 * drive where one exists - and checks where the shell ends up.
 *
 * Run with: npx tsx test/initCdHint.test.ts
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, parse } from "node:path";
import { changeDirectoryHint } from "../packages/cli/src/commands/init.ts";
import { exitOnceDrained } from "../packages/core/src/server.ts";

let pass = 0;
let fail = 0;
function assert(name: string, ok: boolean, detail = ""): void {
  if (ok) { pass++; console.log(`  \x1b[32mPASS\x1b[0m ${name}`); }
  else { fail++; console.log(`  \x1b[31mFAIL\x1b[0m ${name} ${detail}`); }
}

console.log("=== init: the next-steps line takes you to the project ===\n");

const base = mkdtempSync(join(tmpdir(), "tina4-init-cd-"));
const project = join(base, "my app"); // a space, as under "C:\Users\Jane Doe"
mkdirSync(project);
const want = realpathSync(project).toLowerCase();

try {
  const hint = changeDirectoryHint(project);
  let landed: string;
  if (process.platform === "win32") {
    // Start the shell on a DIFFERENT drive when the machine has one, so a hint
    // that cannot change drive is caught; otherwise from the drive root.
    const projectDrive = parse(project).root.toUpperCase();
    const other = ["C:\\", "D:\\", "E:\\"].find((d) => d !== projectDrive && existsSync(d));
    const startIn = other ?? projectDrive;
    landed = execFileSync(process.env.comspec || "cmd.exe", ["/d", "/s", "/c", `"${hint} && cd"`], {
      cwd: startIn, encoding: "utf8", windowsVerbatimArguments: true,
    }).trim();
    console.log(`  (cmd.exe started in ${startIn}${other ? ", another drive" : ""})`);
  } else {
    landed = execFileSync("/bin/sh", ["-c", `${hint} && pwd -P`], { cwd: "/", encoding: "utf8" }).trim();
  }
  assert("the printed line leaves the shell in the project directory",
    landed.toLowerCase() === want, `hint=${JSON.stringify(hint)} landed=${JSON.stringify(landed)} want=${JSON.stringify(want)}`);
} finally {
  rmSync(base, { recursive: true, force: true });
}

console.log(`\nResults: ${pass} passed, ${fail} failed`);
exitOnceDrained(fail > 0 ? 1 : 0);
