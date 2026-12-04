/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * The CLI runs when it is started through a symlink, as `npx tina4nodejs` and
 * node_modules/.bin do (tina4nodejs#226).
 *
 * Node reports argv[1] as the link path but import.meta.url as the real file.
 * The entry guard compared the two literally, so it was false through the link:
 * the CLI printed nothing and exited 0.
 * Run with: npx tsx test/cliSymlinkEntrypoint.test.ts
 *
 * NO MOCKS: the CLI is built first, then the real dist/bin.js is started both
 * directly and through a symlink in a temp dir, with PATH holding only node.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { isEntrypoint } from "../packages/cli/src/bin.ts";
import { npmCommand } from "./_portableSpawn.ts";
import { SYMLINKS_PERMITTED, symlinkSkip } from "./_symlinkSupport.ts";
import { exitOnceDrained } from "../packages/core/src/server.ts";

const repoRoot = resolve(import.meta.dirname, "..");
const binPath = join(repoRoot, "packages/cli/dist/bin.js");
const binUrl = pathToFileURL(binPath).href;

let pass = 0;
let fail = 0;
function assert(name: string, condition: boolean, detail = ""): void {
  if (condition) {
    console.log(`  PASS ${name}`);
    pass++;
  } else {
    console.log(`  FAIL ${name}\n${detail}`);
    fail++;
  }
}

// ── Build the real CLI so the cases run what ships, not a stale dist ──
{
  const build = spawnSync(...npmCommand("run", "build", "-w", "packages/cli"), {
    cwd: repoRoot, encoding: "utf-8",
  });
  if (build.status !== 0 || !existsSync(binPath)) {
    console.log(`  FAIL build packages/cli\n${build.stdout}${build.stderr}`);
    console.log("\nResults: 0 passed, 1 failed");
    process.exit(1);
  }
}

const sandbox = mkdtempSync(join(tmpdir(), "tina4-symlink-entry-"));
const childHome = join(sandbox, "home");
mkdirSync(childHome);
// Only node on PATH: nothing global can answer in place of the CLI under test.
const childEnv = { ...process.env, HOME: childHome, USERPROFILE: childHome, PATH: dirname(process.execPath), TINA4_NO_BROWSER: "true" };

// ── isEntrypoint: the guard itself ──
{
  assert("isEntrypoint: the module's own real path is the entrypoint", isEntrypoint(binUrl, binPath));
  assert("isEntrypoint: no argv[1] is not the entrypoint", !isEntrypoint(binUrl, undefined));
  assert("isEntrypoint: another script is not the entrypoint",
    !isEntrypoint(binUrl, join(repoRoot, "packages/cli/src/commands/seed.ts")));
  let result: boolean | undefined;
  try { result = isEntrypoint(binUrl, join(sandbox, "does-not-exist.js")); } catch { result = undefined; }
  assert("isEntrypoint: a missing argv[1] is false and does not throw", result === false);
}

// ── The CLI itself, started the way a user starts it ──
function runHelp(entry: string): { code: number | null; out: string; err: string } {
  const r = spawnSync(process.execPath, [entry, "--help"], {
    cwd: sandbox, env: childEnv, encoding: "utf-8", timeout: 30_000, stdio: ["ignore", "pipe", "pipe"],
  });
  return { code: r.status, out: r.stdout ?? "", err: r.stderr ?? "" };
}

{
  const direct = runHelp(binPath);
  assert("direct: `node dist/bin.js --help` prints usage and exits 0",
    direct.code === 0 && direct.out.includes("Usage:"), `exit=${direct.code}\n${direct.err}`);
}

if (!SYMLINKS_PERMITTED) {
  console.log(symlinkSkip("`node <symlink>/tina4nodejs --help` prints usage and exits 0"));
} else {
  const linkDir = join(sandbox, "node_modules", ".bin");
  mkdirSync(linkDir, { recursive: true });
  const link = join(linkDir, "tina4nodejs");
  symlinkSync(binPath, link);
  const viaLink = runHelp(link);
  assert("symlink: `node <symlink>/tina4nodejs --help` prints usage and exits 0",
    viaLink.code === 0 && viaLink.out.includes("Usage:"),
    `exit=${viaLink.code} stdout=${JSON.stringify(viaLink.out.slice(0, 200))}\n${viaLink.err}`);
  assert("symlink: the guard accepts the link path as the entrypoint", isEntrypoint(binUrl, link));
}

try { rmSync(sandbox, { recursive: true, force: true }); } catch { /* best effort */ }
console.log(`\nResults: ${pass} passed, ${fail} failed`);
exitOnceDrained(fail > 0 ? 1 : 0);
