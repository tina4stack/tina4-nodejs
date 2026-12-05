/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * Option 8 of `tina4nodejs ai` (and `ai --all`) installs tina4-ai with pip.
 *
 * It found pip with `execSync("which pip3")`. cmd.exe has no `which`, so on
 * Windows the probe always failed and the installer printed "Python/pip not
 * available" with pip on PATH - the package was never installed there. onPath()
 * scans PATH itself (PATHEXT on Windows).
 *
 * The install is REAL and ISOLATED: PIP_TARGET points pip at a temp directory,
 * so the suite never installs into the developer's Python, and HOME is a
 * sandbox. Needs pip on PATH and PyPI; without pip it is a tagged skip.
 *
 * Run with: npx tsx test/aiPipInstall.test.ts
 */
import { mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { isolateHome } from "./_isolatedHome.ts";
import { installSelected, onPath } from "../packages/core/src/ai.ts";
import { exitOnceDrained } from "../packages/core/src/server.ts";

let pass = 0;
let fail = 0;
function assert(name: string, ok: boolean, detail = ""): void {
  if (ok) { pass++; console.log(`  \x1b[32mPASS\x1b[0m ${name}`); }
  else { fail++; console.log(`  \x1b[31mFAIL\x1b[0m ${name} ${detail}`); }
}

console.log("=== ai: tina4-ai installs through pip, found without `which` ===\n");

const { home } = isolateHome("tina4-aipip-home-");
const originalPath = process.env.PATH ?? "";

/** The directory holding pip3 (or pip) on the ORIGINAL PATH, found by scanning it. */
function pipDir(): string | null {
  const exts = process.platform === "win32" ? [".exe", ".cmd", ".bat"] : [""];
  for (const dir of originalPath.split(delimiter)) {
    if (!dir) continue;
    for (const name of ["pip3", "pip"]) {
      for (const ext of exts) {
        try { if (statSync(join(dir, name + ext)).isFile()) return dir; } catch { /* keep looking */ }
      }
    }
  }
  return null;
}

const nodeDir = dirname(process.execPath);
const pip = pipDir();
const project = mkdtempSync(join(tmpdir(), "tina4-aipip-proj-"));

// NEGATIVE: with no pip on PATH nothing is installed, and the probe says so.
{
  const target = mkdtempSync(join(tmpdir(), "tina4-aipip-none-"));
  process.env.PATH = nodeDir;
  process.env.PIP_TARGET = target;
  assert("onPath finds nothing called pip3 on a node-only PATH", !onPath("pip3") && !onPath("pip"));
  installSelected(project, "8");
  assert("without pip, nothing lands in the target", readdirSync(target).length === 0);
  rmSync(target, { recursive: true, force: true });
}

if (pip === null) {
  console.log("  SKIP tina4-ai pip install - [needs:pip] no pip3/pip on this host's PATH");
} else {
  const target = mkdtempSync(join(tmpdir(), "tina4-aipip-target-"));
  process.env.PATH = [nodeDir, pip].join(delimiter);
  process.env.PIP_TARGET = target;
  assert("onPath finds pip on PATH (PATHEXT-aware on Windows)", onPath("pip3") || onPath("pip"));
  installSelected(project, "8");
  const landed = readdirSync(target);
  assert(
    "option 8 really installs tina4-ai (into the isolated PIP_TARGET)",
    landed.some((n) => /^tina4_ai/i.test(n)),
    `target holds: ${JSON.stringify(landed)}`,
  );
  rmSync(target, { recursive: true, force: true });
}

process.env.PATH = originalPath;
delete process.env.PIP_TARGET;
rmSync(project, { recursive: true, force: true });
rmSync(home, { recursive: true, force: true });

console.log(`\nResults: ${pass} passed, ${fail} failed`);
exitOnceDrained(fail > 0 ? 1 : 0);
