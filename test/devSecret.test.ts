/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * Dev-secret bootstrap (ensureDevSecret) — fail-safe defaults.
 * Mirrors tina4_python/tests/test_dev_secret.py. No DB needed.
 *
 * Rules under test (parity with the Python master):
 *   • TINA4_SECRET already set      → no-op (no generation, no file write).
 *   • dev (TINA4_DEBUG truthy), not CI, not production, blank secret
 *                                   → generate 64-hex secret, set process.env,
 *                                     write ONLY .env.local (never .env).
 *   • CI=true / TINA4_ENV=production / non-dev with a blank secret
 *                                   → DO NOT generate, DO NOT write (warning path).
 *   • .env.local write failure      → keep in-memory secret, never crash.
 *
 * Run with: npx tsx test/devSecret.test.ts
 */
import { ensureDevSecret } from "../packages/core/src/index.ts";
import { existsSync, readFileSync, writeFileSync, mkdtempSync, rmSync, statSync, chmodSync, symlinkSync, linkSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import { exitOnceDrained } from "../packages/core/src/server.ts";

let pass = 0;
let fail = 0;

function assert(name: string, condition: boolean, detail = "") {
  if (condition) {
    console.log(`  \x1b[32mPASS\x1b[0m ${name}`);
    pass++;
  } else {
    console.log(`  \x1b[31mFAIL\x1b[0m ${name} ${detail}`);
    fail++;
  }
}

/** Fresh temp cwd for a test (so .env.local lands in isolation). */
function tmpCwd(): string {
  return mkdtempSync(join(tmpdir(), "tina4-devsecret-"));
}

/** Reset the four env vars the bootstrap reads to a known-clean state. */
function clearEnv(): void {
  delete process.env.TINA4_SECRET;
  delete process.env.CI;
  delete process.env.TINA4_ENV;
  delete process.env.TINA4_DEBUG;
}

// Save any pre-existing values so the suite doesn't leak into sibling tests.
const SAVED = {
  TINA4_SECRET: process.env.TINA4_SECRET,
  CI: process.env.CI,
  TINA4_ENV: process.env.TINA4_ENV,
  TINA4_DEBUG: process.env.TINA4_DEBUG,
};

console.log("=== Dev Secret Bootstrap Tests ===\n");

// ── Dev generates ──────────────────────────────────────────
console.log("--- Dev generates a secret to .env.local ---");
{
  // Dev, not CI, not prod, blank secret → mints + writes .env.local only.
  clearEnv();
  process.env.TINA4_DEBUG = "true";
  const dir = tmpCwd();
  const secret = ensureDevSecret(dir);

  assert("dev: returns a 64-hex secret", typeof secret === "string" && /^[0-9a-f]{64}$/.test(secret as string), String(secret));
  assert("dev: sets process.env.TINA4_SECRET to the new value", process.env.TINA4_SECRET === secret);
  assert("dev: writes .env.local", existsSync(join(dir, ".env.local")));
  if (process.platform !== "win32") assert("dev: secret file is owner-only", (statSync(join(dir, ".env.local")).mode & 0o777) === 0o600);
  assert("dev: does NOT write .env", !existsSync(join(dir, ".env")));
  const body = existsSync(join(dir, ".env.local")) ? readFileSync(join(dir, ".env.local"), "utf-8") : "";
  assert("dev: .env.local contains the secret line", body.includes(`TINA4_SECRET=${secret}`), body);
  assert("dev: .env.local ends with a newline", body.endsWith("\n"), JSON.stringify(body));
  rmSync(dir, { recursive: true, force: true });
}

{
  // Appends to an existing .env.local without corrupting its last line
  // (existing content has NO trailing newline → bootstrap prepends one).
  clearEnv();
  process.env.TINA4_DEBUG = "true";
  const dir = tmpCwd();
  writeFileSync(join(dir, ".env.local"), "FOO=bar"); // no trailing newline
  chmodSync(join(dir, ".env.local"), 0o644);
  const secret = ensureDevSecret(dir);
  if (process.platform !== "win32") assert("append: existing secret file becomes owner-only", (statSync(join(dir, ".env.local")).mode & 0o777) === 0o600);
  const body = readFileSync(join(dir, ".env.local"), "utf-8");
  assert("append: preserves existing FOO=bar line intact", body.includes("FOO=bar\n"), JSON.stringify(body));
  assert("append: adds the secret on its own line", body.includes(`\nTINA4_SECRET=${secret}\n`), JSON.stringify(body));
  rmSync(dir, { recursive: true, force: true });
}

{
  // An existing TINA4_SECRET is left untouched — no generation, no write.
  clearEnv();
  process.env.TINA4_DEBUG = "true";
  process.env.TINA4_SECRET = "already-set-secret-0123456789abc";
  const dir = tmpCwd();
  const result = ensureDevSecret(dir);
  assert("already-set: returns null (no-op)", result === null);
  assert("already-set: TINA4_SECRET unchanged", process.env.TINA4_SECRET === "already-set-secret-0123456789abc");
  assert("already-set: no .env.local written", !existsSync(join(dir, ".env.local")));
  rmSync(dir, { recursive: true, force: true });
}

// ── CI / prod / non-dev never generate ─────────────────────
console.log("\n--- CI / production / non-dev do NOT generate ---");
{
  // CI=true with a blank secret → warning path, no generation, no file.
  clearEnv();
  process.env.TINA4_DEBUG = "true"; // dev flag on, but CI must veto generation
  process.env.CI = "true";
  const dir = tmpCwd();
  const result = ensureDevSecret(dir);
  assert("CI: returns null (no generation)", result === null);
  assert("CI: TINA4_SECRET still unset", process.env.TINA4_SECRET === undefined);
  assert("CI: no .env.local written", !existsSync(join(dir, ".env.local")));
  rmSync(dir, { recursive: true, force: true });
}

{
  // production → no generation, no file.
  clearEnv();
  process.env.TINA4_DEBUG = "true";
  process.env.TINA4_ENV = "production";
  const dir = tmpCwd();
  const result = ensureDevSecret(dir);
  assert("prod: returns null (no generation)", result === null);
  assert("prod: TINA4_SECRET still unset", process.env.TINA4_SECRET === undefined);
  assert("prod: no .env.local written", !existsSync(join(dir, ".env.local")));
  rmSync(dir, { recursive: true, force: true });
}

{
  // non-dev (debug off / unset) → no generation, no file.
  clearEnv();
  process.env.TINA4_DEBUG = "false";
  const dir = tmpCwd();
  const result = ensureDevSecret(dir);
  assert("non-dev: returns null (no generation)", result === null);
  assert("non-dev: TINA4_SECRET still unset", process.env.TINA4_SECRET === undefined);
  assert("non-dev: no .env.local written", !existsSync(join(dir, ".env.local")));
  rmSync(dir, { recursive: true, force: true });
}

// ── Never crashes on a write failure ───────────────────────
console.log("\n--- Never crashes when .env.local cannot be written ---");
{
  // Point cwd at a regular FILE so `<file>/.env.local` open raises → the
  // bootstrap must keep the in-memory secret and NOT throw.
  clearEnv();
  process.env.TINA4_DEBUG = "true";
  const dir = tmpCwd();
  const filePath = join(dir, "iam-a-file");
  writeFileSync(filePath, "x");
  let threw = false;
  let secret: string | null = null;
  try {
    secret = ensureDevSecret(filePath); // join(filePath, ".env.local") is unwritable
  } catch {
    threw = true;
  }
  assert("write-fail: did not throw (boot survives)", !threw);
  assert("write-fail: still returned an in-memory secret", typeof secret === "string" && /^[0-9a-f]{64}$/.test(secret as string), String(secret));
  assert("write-fail: in-memory secret set in process.env", process.env.TINA4_SECRET === secret);
  rmSync(dir, { recursive: true, force: true });
}

if (process.platform !== "win32") for (const linkKind of ["symlink", "hardlink"]) {
  clearEnv();
  process.env.TINA4_DEBUG = "true";
  const dir = tmpCwd();
  const target = join(dir, "untouched");
  writeFileSync(target, "original");
  (linkKind === "symlink" ? symlinkSync : linkSync)(target, join(dir, ".env.local"));
  const secret = ensureDevSecret(dir);
  assert(`${linkKind}: generated secret remains in memory`, typeof secret === "string");
  assert(`${linkKind}: target remains unchanged`, readFileSync(target, "utf-8") === "original");
  rmSync(dir, { recursive: true, force: true });
}

// The linked FIFO proves no path-based read happens before the guarded open.
if (process.platform !== "win32") {
  const dir = tmpCwd();
  const target = join(dir, "unrelated-pipe");
  execFileSync("mkfifo", [target]);
  symlinkSync(target, join(dir, ".env.local"));
  const authModule = new URL("../packages/core/src/auth.ts", import.meta.url).href;
  const code = `import {ensureDevSecret} from ${JSON.stringify(authModule)};
    delete process.env.TINA4_SECRET; delete process.env.CI; delete process.env.TINA4_ENV;
    process.env.TINA4_DEBUG = "true";
    if (!ensureDevSecret(${JSON.stringify(dir)})) process.exit(1);`;
  let finished = false;
  try {
    execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", code], { timeout: 5000, stdio: "pipe" });
    finished = true;
  } catch { /* A pre-read regression blocks and fails the bounded child. */ }
  assert("linked FIFO is refused before reading", finished);
  rmSync(dir, { recursive: true, force: true });
}

// Restore the original env so this test file doesn't leak.
clearEnv();
for (const [k, v] of Object.entries(SAVED)) {
  if (v !== undefined) process.env[k] = v;
}

console.log(`\n  Results: \x1b[32m${pass} passed\x1b[0m, \x1b[31m${fail} failed\x1b[0m`);
exitOnceDrained(fail > 0 ? 1 : 0);
