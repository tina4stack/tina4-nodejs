/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * Regression for #232: `generate <what> reports/sales` failed with ENOENT
 * because parent folders were never created, and a route was left
 * half-scaffolded.
 * Run with: npx tsx test/cliGenerateNested.test.ts
 *
 * Contract (identical in all four frameworks):
 *  - `generate route` takes a nested name (it is a URL path): the folders it
 *    needs are created, and the co-emitted test is written.
 *  - Every other generator whose name becomes an identifier refuses a nested
 *    name BEFORE writing anything, with a clear message and a non-zero exit.
 *  - A name with an empty, `.` or `..` segment, or a backslash, is refused.
 *  - A generate that fails part-way rolls back: the tree is exactly as before.
 *  - `--dry-run` reports a target that cannot be written instead of promising it.
 *
 * Real CLI subprocesses against real temp projects, and the emitted nested
 * route tests are run with real tsx. No mocks. The project lives inside the
 * repo so the emitted `import "tina4-nodejs"` self-resolves.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { TSX_CLI } from "./_portableSpawn.ts";
import { exitOnceDrained } from "../packages/core/src/server.ts";

let pass = 0;
let fail = 0;
function assert(label: string, ok: boolean, detail = ""): void {
  if (ok) { pass++; console.log(`  \x1b[32mPASS\x1b[0m ${label}`); }
  else { fail++; console.log(`  \x1b[31mFAIL\x1b[0m ${label} ${detail}`); }
}

const repoRoot = resolve(import.meta.dirname, "..");
const cliBin = join(repoRoot, "packages/cli/src/bin.ts");
const baseDir = join(repoRoot, `.tmp_nested_${process.pid}`);
const childEnv = { ...process.env, TINA4_NO_BROWSER: "true" };
delete childEnv.TINA4_API_KEY;

function cli(cwd: string, ...args: string[]) {
  const r = spawnSync(process.execPath, [TSX_CLI, cliBin, ...args], {
    cwd, env: childEnv, encoding: "utf-8", timeout: 60_000,
  });
  return { code: r.status, out: (r.stdout ?? "") + (r.stderr ?? ""), stdout: r.stdout ?? "" };
}

/** Every file AND folder under `dir`, relative, sorted: the whole tree. */
function tree(dir: string, rel = ""): string[] {
  const out: string[] = [];
  for (const name of readdirSync(join(dir, rel)).sort()) {
    const r = rel ? `${rel}/${name}` : name;
    out.push(r);
    if (statSync(join(dir, r)).isDirectory()) out.push(...tree(dir, r));
  }
  return out;
}

function fresh(id: string): string {
  const d = join(baseDir, id);
  mkdirSync(join(d, "data"), { recursive: true });
  return d;
}

function runTest(cwd: string, rel: string): boolean {
  const r = spawnSync(process.execPath, [TSX_CLI, join(cwd, rel)], {
    cwd, env: childEnv, encoding: "utf-8", timeout: 60_000,
  });
  return /(\d+) passed, 0 failed/.test(r.stdout ?? "");
}

rmSync(baseDir, { recursive: true, force: true });
mkdirSync(baseDir, { recursive: true });

try {
  // ── Positive: a nested route ──────────────────────────────────────────────
  {
    const d = fresh("route_nested");
    const r = cli(d, "generate", "route", "reports/sales");
    assert("route reports/sales: exit 0", r.code === 0, r.out);
    for (const f of ["get.ts", "post.ts", "[id]/get.ts", "[id]/put.ts", "[id]/delete.ts"]) {
      assert(`route reports/sales: src/routes/api/reports/sales/${f} written`,
        existsSync(join(d, "src/routes/api/reports/sales", f)));
    }
    assert("route reports/sales: the co-emitted test is written (flattened name)",
      existsSync(join(d, "tests/reports_sales.test.ts")));
    assert("route reports/sales: the co-emitted test passes (real tsx)",
      existsSync(join(d, "tests/reports_sales.test.ts")) && runTest(d, "tests/reports_sales.test.ts"));
  }

  // ── Positive: nested route bound to a model (import depth) ───────────────
  {
    const d = fresh("route_nested_model");
    assert("model Sale generates", cli(d, "generate", "model", "Sale").code === 0);
    const r = cli(d, "generate", "route", "reports/sales", "--model", "Sale");
    assert("route reports/sales --model Sale: exit 0", r.code === 0, r.out);
    const get = readFileSync(join(d, "src/routes/api/reports/sales/get.ts"), "utf-8");
    const getId = readFileSync(join(d, "src/routes/api/reports/sales/[id]/get.ts"), "utf-8");
    // src/routes/api/reports/sales -> src is 4 levels up; [id]/ one more.
    assert("model import climbs 4 folders from the list file", get.includes("from \"../../../../models/Sale.js\""));
    assert("model import climbs 5 folders from the [id] file", getId.includes("from \"../../../../../models/Sale.js\""));
    assert("the nested route's secure gate test passes (real tsx, real DB)",
      runTest(d, "tests/reports_sales.test.ts"));
  }

  // ── Regression: a flat route is unchanged ────────────────────────────────
  {
    const d = fresh("route_flat");
    const r = cli(d, "generate", "route", "sales");
    assert("flat route sales: exit 0", r.code === 0, r.out);
    assert("flat route sales: files + test written",
      existsSync(join(d, "src/routes/api/sales/get.ts")) && existsSync(join(d, "tests/sales.test.ts")));
  }

  // ── Negative: identifier generators refuse a nested name, writing nothing ─
  const REFUSED: Array<[string, string]> = [
    ["model", "reports/Sale"], ["crud", "reports/Sale"], ["migration", "reports/add_sale"],
    ["middleware", "reports/Sale"], ["test", "reports/sales"], ["form", "reports/Sale"],
    ["view", "reports/Sale"], ["service", "reports/Sale"], ["validator", "reports/Sale"],
    ["seeder", "reports/Sale"],
  ];
  for (const [what, name] of REFUSED) {
    const d = fresh(`refuse_${what}`);
    const before = tree(d);
    const r = cli(d, "generate", what, name);
    assert(`${what} ${name}: refused with a non-zero exit`, r.code !== 0 && r.code !== null, `exit=${r.code}`);
    assert(`${what} ${name}: the message says nested names are not supported`,
      /nested names .* are not supported/.test(r.out) && /Nothing was written/.test(r.out), r.out);
    assert(`${what} ${name}: nothing written (tree unchanged)`,
      JSON.stringify(tree(d)) === JSON.stringify(before), tree(d).join(","));
  }

  // ── Negative: unsafe route names ─────────────────────────────────────────
  for (const bad of ["../escape", "a/../b", "a//b", "a/", "a\\b", "C:/x"]) {
    const d = fresh(`bad_${Buffer.from(bad).toString("hex")}`);
    const before = tree(d);
    const r = cli(d, "generate", "route", bad);
    assert(`route ${JSON.stringify(bad)}: refused`, r.code !== 0 && r.code !== null, `exit=${r.code} ${r.out}`);
    assert(`route ${JSON.stringify(bad)}: nothing written`, JSON.stringify(tree(d)) === JSON.stringify(before));
  }

  // ── Positive: the slug-flattening generators still take a nested name ────
  for (const [what, name, file] of [
    ["queue", "reports/sale", "src/services/reports_sale_consumer.ts"],
    ["websocket", "reports/sales", "src/routes/ws_reports_sales.ts"],
    ["listener", "reports/sale", "src/listeners/reports_sale.ts"],
  ]) {
    const d = fresh(`slug_${what}`);
    const r = cli(d, "generate", what, name);
    assert(`${what} ${name}: still works (flat slug)`, r.code === 0 && existsSync(join(d, file)), r.out);
  }

  // ── Rollback: a failure part-way leaves nothing behind ───────────────────
  {
    const d = fresh("rollback");
    writeFileSync(join(d, "tests"), "i am a file where the tests folder should go");
    const before = tree(d);
    const r = cli(d, "generate", "route", "reports/sales");
    assert("route with a blocked tests/ target: exit non-zero", r.code !== 0 && r.code !== null, r.out);
    assert("the failure is explained", /Nothing was written/.test(r.out) && /tests/.test(r.out), r.out);
    assert("no route file or folder is left behind (tree identical to before)",
      JSON.stringify(tree(d)) === JSON.stringify(before), tree(d).join(","));
    assert("src/ was not created", !existsSync(join(d, "src")));

    // The same blocked target under --dry-run is reported, not promised.
    const dry = cli(d, "generate", "route", "reports/sales", "--dry-run", "--json");
    assert("--dry-run reports the unwritable test target (non-zero)", dry.code !== 0 && dry.code !== null, dry.out);
    assert("--dry-run wrote nothing", JSON.stringify(tree(d)) === JSON.stringify(before));
  }

  // ── Dry-run on a good nested route lists the test file and writes nothing ─
  {
    const d = fresh("dry_ok");
    const before = tree(d);
    const r = cli(d, "generate", "route", "reports/sales", "--dry-run", "--json");
    assert("--dry-run nested route: exit 0", r.code === 0, r.out);
    let env: { test_paths?: string[]; resolution?: { test_paths?: string[] } } = {};
    try { env = JSON.parse(r.stdout); } catch { /* asserted below */ }
    const paths = env.test_paths ?? env.resolution?.test_paths ?? [];
    assert("--dry-run lists the co-emitted test path", paths.includes("tests/reports_sales.test.ts"), r.stdout);
    assert("--dry-run wrote nothing", JSON.stringify(tree(d)) === JSON.stringify(before));
  }
} finally {
  rmSync(baseDir, { recursive: true, force: true });
}

console.log(`\n  ${pass} passed, ${fail} failed`);
exitOnceDrained(fail > 0 ? 1 : 0);
