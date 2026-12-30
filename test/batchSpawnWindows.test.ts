/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * batchSpawn.ts on Windows: a real `.cmd` through a real cmd.exe, with hostile
 * arguments that must arrive verbatim and never be executed.
 *
 * No mocks: a real batch file on disk, a real PATH, a real cmd.exe child.
 *
 * Windows only. The CI `windows` job runs this file; the Linux `test` job lists
 * it in TINA4_RELOCATED_TESTS. On any other OS it reports a [needs:os=win32] skip
 * and runs nothing. The resolver and the non-batch spawn path run on every
 * platform in test/batchSpawn.test.ts.
 *
 * Mutation proof:
 *  - escapeBatchArgument(): caret-escape once instead of twice -> the batch
 *    file's %* re-parse runs the `&` argument and the marker file appears.
 *
 * Run with: npx tsx test/batchSpawnWindows.test.ts
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { execFileSyncAllowingBatch, spawnSyncAllowingBatch } from "../packages/core/src/batchSpawn.ts";
import { exitOnceDrained } from "../packages/core/src/server.ts";

let pass = 0;
let fail = 0;
function assert(name: string, condition: boolean, detail = ""): void {
  if (condition) {
    pass += 1;
    console.log(`  \x1b[32m+\x1b[0m ${name}`);
  } else {
    fail += 1;
    console.log(`  \x1b[31m-\x1b[0m ${name}${detail ? ` -- ${detail}` : ""}`);
  }
}

// The cmd.exe metacharacters, a quote, a trailing backslash, %VAR% expansion,
// and delayed-expansion bangs. Any of them obeyed would create the marker.
function hostileArgs(marker: string): string[] {
  return [
    "with space", `a&echo pwned>"${marker}"`, `a|echo pwned>"${marker}"`, "100%", "%PATH%",
    'quote"inside', "trailing\\", "caret^x", "<lt>", "(paren)", "!bang!", "", "semi;colon,comma",
  ];
}

const PRINT_ARGV = "process.stdout.write(JSON.stringify(process.argv.slice(2)))";

console.log("\n  batchSpawn on Windows: a real batch file through cmd.exe\n");

if (process.platform !== "win32") {
  console.log("  \x1b[33mSKIP\x1b[0m [needs:os=win32] batch-file round trip needs cmd.exe");
} else {
  // The batch file lives in a directory whose name has a space and an `&`, so
  // the command head is escaped too, not just the arguments.
  const root = mkdtempSync(join(tmpdir(), "tina4 batch&spawn "));
  const savedPath = process.env.PATH;
  try {
    const bin = join(root, "bin dir");
    mkdirSync(bin, { recursive: true });
    const script = join(root, "print-argv.js");
    writeFileSync(script, PRINT_ARGV);
    const echo = join(bin, "echo-args.cmd");
    writeFileSync(echo, `@"${process.execPath}" "${script}" %*\r\n`);

    const marker = join(root, "INJECTED-batch.txt");
    const args = hostileArgs(marker);
    const result = spawnSyncAllowingBatch(echo, args, { encoding: "utf-8" });
    assert("a .cmd gets every hostile argument verbatim",
      result.status === 0 && String(result.stdout) === JSON.stringify(args),
      `status=${result.status} error=${result.error} stdout=${result.stdout} stderr=${result.stderr}`);
    assert("and none of them is executed", !existsSync(marker));

    process.env.PATH = `${bin}${delimiter}${savedPath}`;
    try {
      const out = execFileSyncAllowingBatch("echo-args", ["x y", "a&b"]);
      assert("a bare name resolves to the .cmd and runs it", out === JSON.stringify(["x y", "a&b"]), out);
    } finally {
      process.env.PATH = savedPath;
    }
  } finally {
    process.env.PATH = savedPath;
    rmSync(root, { recursive: true, force: true });
  }
}

console.log(`\n  Results: \x1b[32m${pass} passed\x1b[0m, \x1b[31m${fail} failed\x1b[0m`);
exitOnceDrained(fail > 0 ? 1 : 0);
