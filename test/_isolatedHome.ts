/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * Give this test process a throwaway home directory.
 *
 * The AI installer writes the Tina4 skills into BOTH the project and the user's
 * global `~/.claude/skills` (ai.ts installSkills). A test that drove it with the
 * real home rewrote 38 files in a developer's own ~/.claude/skills during a
 * full-suite run. `os.homedir()` reads HOME on POSIX and USERPROFILE on Windows
 * at CALL time, so pointing both at a temp dir before the installer runs keeps
 * every "global" write inside the sandbox.
 *
 * Returns the sandbox home and the real one, so a test can prove the real home
 * was left alone (see {@link snapshotTree}).
 */
import { mkdtempSync, readdirSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

export function isolateHome(prefix = "tina4-home-"): { home: string; realHome: string } {
  const realHome = homedir();
  const home = mkdtempSync(join(tmpdir(), prefix));
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  return { home, realHome };
}

/**
 * Every file under `dir` with its size and mtime, as one comparable string
 * (empty when `dir` does not exist). Symlinked directories are not followed.
 */
export function snapshotTree(dir: string): string {
  const lines: string[] = [];
  const walk = (d: string): void => {
    let entries;
    try {
      entries = readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) {
        try {
          const s = statSync(p);
          lines.push(`${p}\t${s.size}\t${s.mtimeMs}`);
        } catch {
          /* vanished mid-walk */
        }
      }
    }
  };
  walk(dir);
  return lines.sort().join("\n");
}
