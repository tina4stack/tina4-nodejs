/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * Pack-install regression test for issue #32 — a REAL consumer install (NO mocks).
 *
 * The published `tina4-nodejs` package is the ONLY package on npm (its
 * `dependencies` is empty) and it ships raw `.ts` sources. Before 3.13.70 the
 * internal cross-package imports used the bare workspace specifier
 * `@tina4/{core,orm,frond,swagger}`, which only resolves in the monorepo via
 * `node_modules/@tina4/*` symlinks. A consumer install has no such symlinks, so
 * `import ... from "tina4-nodejs/orm"` threw ERR_MODULE_NOT_FOUND (#32).
 *
 * This test reproduces a genuine consumer:
 *   1. `npm pack` the repo into a temp dir -> the real tarball CI would publish.
 *   2. `npm install <tarball>` into a throwaway project OUTSIDE the monorepo, so
 *      there is NO @tina4/* symlink to lean on (a true consumer environment).
 *   3. Run a consumer script UNDER tsx (exactly how a scaffolded tina4-nodejs app
 *      runs) that imports all four published entrypoints, asserts the ORM surface
 *      (`getCollection` / `initDatabase`) loads, and drives `getFrond()` — the
 *      same lazy path `response.render()` uses — to prove the dynamic frond import
 *      resolves in a consumer.
 *
 * A green run here is the check that would have caught #32.
 * Run with: npx tsx test/packInstall.test.ts
 */
import { execFileSync } from "node:child_process";
import {
  mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync,
  statSync, copyFileSync, rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, relative } from "node:path";
import { TSX_CLI, npmCommand } from "./_portableSpawn.ts";

const __dirname = import.meta.dirname;
const rootDir = join(__dirname, "..");

// Consumer script source. Deliberately backtick-free so it can live inside this
// parent template literal without escaping. It imports the PUBLISHED specifiers
// (tina4-nodejs, tina4-nodejs/orm, tina4-nodejs/frond, tina4-nodejs/swagger) —
// never a relative path into the package internals.
const CONSUMER_SRC = `
import { getToken, getFrond } from "tina4-nodejs";
import { getCollection, initDatabase } from "tina4-nodejs/orm";
import { Frond } from "tina4-nodejs/frond";
import { generate } from "tina4-nodejs/swagger";

const checks: Array<[string, boolean]> = [];
checks.push(["import tina4-nodejs (core) -> getToken is fn", typeof getToken === "function"]);
checks.push(["import tina4-nodejs/orm -> getCollection is fn", typeof getCollection === "function"]);
checks.push(["import tina4-nodejs/orm -> initDatabase is fn", typeof initDatabase === "function"]);
checks.push(["import tina4-nodejs/frond -> Frond is fn", typeof Frond === "function"]);
checks.push(["import tina4-nodejs/swagger -> generate is fn", typeof generate === "function"]);

// Drive the dynamic frond import that lives inside response.ts (the exact code
// path response.render() takes): getFrond() lazily loads the Frond engine.
const frond = await getFrond();
const rendered = frond.renderString("Hello {{ who }}!", { who: "consumer" });
checks.push(["response getFrond() dynamic frond import + render", rendered === "Hello consumer!"]);

let ok = true;
for (const entry of checks) {
  const label = entry[0];
  const pass = entry[1];
  console.log((pass ? "PASS " : "FAIL ") + label);
  if (!pass) ok = false;
}
console.log(ok ? "CONSUMER_OK" : "CONSUMER_FAIL");
process.exit(ok ? 0 : 1);
`;

// Gallery-deploy consumer driver. The dev-admin "Deploy" button
// (POST /__dev/api/gallery/deploy -> handleGalleryDeploy) copies a gallery
// example's src/** verbatim into the consumer's own src/. Those files therefore
// MUST import the PUBLIC specifiers (tina4-nodejs, tina4-nodejs/orm) — a bare
// @tina4/* only resolves in the monorepo and reproduces #32 in the user's code.
// This drives the deployed DATABASE gallery handlers against a REAL node:sqlite
// DB (no mocks): create table -> insert -> list, asserting a genuine round-trip.
const GALLERY_DRIVER_SRC = `
import tablesHandler from "./src/routes/api/gallery/db/tables/get.ts";
import notesPost from "./src/routes/api/gallery/db/notes/post.ts";
import notesGet from "./src/routes/api/gallery/db/notes/get.ts";
import { exitOnceDrained } from "../packages/core/src/server.ts";

function capture() {
  const calls: Array<{ payload: unknown; status: number }> = [];
  const res: any = { json: (payload: unknown, status = 200) => { calls.push({ payload, status }); return res; } };
  return { calls, res };
}

const t = capture();
await (tablesHandler as any)({}, t.res);
const p = capture();
await (notesPost as any)({ body: { title: "gallery-row", body: "real sqlite" } }, p.res);
const g = capture();
await (notesGet as any)({}, g.res);

const tables = (t.calls[0]?.payload as any)?.tables ?? [];
const rows = g.calls[0]?.payload as any[];
const insertStatus = p.calls[0]?.status;
const ok =
  t.calls[0]?.status === 200 &&
  Array.isArray(tables) && tables.includes("gallery_notes") &&
  (insertStatus === 200 || insertStatus === 201) &&
  Array.isArray(rows) && rows.some((r) => r && r.title === "gallery-row");

console.log("GALLERY tables status " + t.calls[0]?.status + " -> " + JSON.stringify(tables));
console.log("GALLERY insert status " + insertStatus);
console.log("GALLERY list rows " + (Array.isArray(rows) ? rows.length : "n/a"));
console.log(ok ? "GALLERY_DEPLOY_OK" : "GALLERY_DEPLOY_FAIL");
process.exit(ok ? 0 : 1);
`;

// Recursively list every file under dir (mirrors handleGalleryDeploy's walk).
function walkFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...walkFiles(full));
    else out.push(full);
  }
  return out;
}

let passed = 0;
let failed = 0;
function assert(label: string, condition: boolean, detail = ""): void {
  if (condition) {
    passed++;
    console.log(`  \x1b[32mPASS\x1b[0m ${label}`);
  } else {
    failed++;
    console.log(`  \x1b[31mFAIL\x1b[0m ${label}${detail ? " — " + detail : ""}`);
  }
}

console.log("\n=== Pack-Install Regression (#32) — real npm pack + install, no mocks ===\n");

// Static guard (#32 class): gallery examples are copied verbatim into a
// consumer's src/ by the deploy handler, so NONE may reference a bare @tina4/*
// specifier — that only resolves in the monorepo and throws ERR_MODULE_NOT_FOUND
// in the user's app. Scan the real shipped source (import, import type, dynamic
// import, and example text a user copies alike).
{
  const galleryDir = join(rootDir, "packages", "core", "gallery");
  const bareSpecifier = /@tina4\/(core|orm|frond|swagger)/;
  const offenders = existsSync(galleryDir)
    ? walkFiles(galleryDir)
        .filter((f) => f.endsWith(".ts"))
        .filter((f) => bareSpecifier.test(readFileSync(f, "utf-8")))
        .map((f) => relative(rootDir, f))
    : [];
  assert(
    "no gallery example references a bare @tina4/* specifier (deploy copies them verbatim, #32)",
    offenders.length === 0,
    offenders.join(", "),
  );
}

const workDir = mkdtempSync(join(tmpdir(), "tina4-pack-"));
try {
  // 1) Build the real tarball CI would publish.
  let tarball = "";
  try {
    execFileSync(...npmCommand("pack", "--pack-destination", workDir), {
      cwd: rootDir,
      encoding: "utf-8",
      timeout: 120_000,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const tgz = readdirSync(workDir).find((f) => f.endsWith(".tgz")) || "";
    tarball = tgz ? join(workDir, tgz) : "";
    assert("npm pack produced a tarball", !!tarball && existsSync(tarball), tarball || "no .tgz emitted");
  } catch (err) {
    assert("npm pack produced a tarball", false, (err as Error).message);
  }

  if (tarball) {
    // 2) Throwaway consumer project OUTSIDE the monorepo (no @tina4/* symlinks).
    const appDir = join(workDir, "app");
    mkdirSync(appDir, { recursive: true });
    writeFileSync(
      join(appDir, "package.json"),
      JSON.stringify(
        { name: "tina4-consumer-test", version: "0.0.0", private: true, type: "module" },
        null,
        2,
      ),
    );

    // 3) Install the tarball. The drivers are optional PEER dependencies
    //    (ADR-0067), which npm does not install, so a plain install is already
    //    the one-package, network-free install (zeroDependencyInstall.test.ts
    //    pins that count).
    let installed = false;
    try {
      execFileSync(
        ...npmCommand(
          "install", tarball,
          "--no-audit", "--no-fund", "--ignore-scripts", "--prefer-offline",
        ),
        { cwd: appDir, encoding: "utf-8", timeout: 120_000, stdio: ["ignore", "pipe", "pipe"] },
      );
      installed = existsSync(join(appDir, "node_modules", "tina4-nodejs"));
      assert("npm install <tarball> into throwaway app", installed);
    } catch (err) {
      assert("npm install <tarball> into throwaway app", false, (err as Error).message);
    }

    // 4) Prove this is a genuine consumer env: there is NO @tina4/* on disk, so
    //    every internal import MUST have resolved via the relative-path fix.
    assert(
      "consumer node_modules has NO @tina4/* (relative imports only)",
      !existsSync(join(appDir, "node_modules", "@tina4")),
    );

    if (installed) {
      // 5) Run the consumer under the monorepo's tsx (how a real tina4-nodejs app
      //    runs). Resolution of bare `tina4-nodejs` walks up from the script dir,
      //    landing in the throwaway's node_modules — never the monorepo.
      const consumer = join(appDir, "consumer.ts");
      writeFileSync(consumer, CONSUMER_SRC);
      assert("monorepo tsx runner is available", existsSync(TSX_CLI), TSX_CLI);

      let stdout = "";
      let ran = false;
      try {
        stdout = execFileSync(process.execPath, [TSX_CLI, consumer], {
          cwd: appDir,
          encoding: "utf-8",
          timeout: 60_000,
          env: { ...process.env },
          stdio: ["ignore", "pipe", "pipe"],
        });
        ran = true;
      } catch (err) {
        const e = err as { stdout?: string; stderr?: string; message?: string };
        stdout = (e.stdout || "") + (e.stderr || "") + (e.message || "");
      }

      // Surface the consumer's own output for a legible failure.
      for (const line of stdout.split("\n")) {
        if (line.trim()) console.log(`    [consumer] ${line}`);
      }

      assert("consumer script ran to completion (exit 0)", ran, "child process exited non-zero");
      assert(
        "consumer: import tina4-nodejs (core) resolves",
        stdout.includes("PASS import tina4-nodejs (core)"),
      );
      assert(
        "consumer: import tina4-nodejs/orm resolves (issue #32)",
        stdout.includes("PASS import tina4-nodejs/orm -> getCollection") &&
          stdout.includes("PASS import tina4-nodejs/orm -> initDatabase"),
      );
      assert(
        "consumer: import tina4-nodejs/frond resolves",
        stdout.includes("PASS import tina4-nodejs/frond"),
      );
      assert(
        "consumer: import tina4-nodejs/swagger resolves",
        stdout.includes("PASS import tina4-nodejs/swagger"),
      );
      assert(
        "consumer: dynamic frond import via getFrond() + real render",
        stdout.includes("PASS response getFrond()"),
      );
      assert("consumer overall CONSUMER_OK", stdout.includes("CONSUMER_OK"));

      // Gallery-deploy end-to-end (#32 residual): deploy the DATABASE gallery
      // exactly as handleGalleryDeploy does — copy the installed package's
      // gallery/database/src/** into the app's src/** — then run the deployed
      // handlers against a REAL node:sqlite DB. This exercises the dynamic
      // `await import("tina4-nodejs/orm")` the gallery makes AND a real
      // create-table -> insert -> list round-trip. Before the fix this threw
      // "Cannot find package '@tina4/orm'"; the whole gallery example was a 500.
      const gallerySrc = join(
        appDir, "node_modules", "tina4-nodejs",
        "packages", "core", "gallery", "database", "src",
      );
      if (existsSync(gallerySrc)) {
        for (const srcFile of walkFiles(gallerySrc)) {
          const dest = join(appDir, "src", relative(gallerySrc, srcFile));
          mkdirSync(dirname(dest), { recursive: true });
          copyFileSync(srcFile, dest);
        }
        // The framework auto-creates data/ on startup; we invoke handlers
        // directly, so create it here for the sqlite file the gallery opens.
        mkdirSync(join(appDir, "data"), { recursive: true });
        writeFileSync(join(appDir, "gallery-driver.ts"), GALLERY_DRIVER_SRC);

        let gout = "";
        let gran = false;
        try {
          gout = execFileSync(process.execPath, [TSX_CLI, join(appDir, "gallery-driver.ts")], {
            cwd: appDir,
            encoding: "utf-8",
            timeout: 60_000,
            env: { ...process.env },
            stdio: ["ignore", "pipe", "pipe"],
          });
          gran = true;
        } catch (err) {
          const e = err as { stdout?: string; stderr?: string; message?: string };
          gout = (e.stdout || "") + (e.stderr || "") + (e.message || "");
        }
        for (const line of gout.split("\n")) {
          if (line.trim()) console.log(`    [gallery] ${line}`);
        }
        assert("deployed database gallery ran to completion (exit 0)", gran);
        assert(
          "deployed gallery: no ERR_MODULE_NOT_FOUND / missing @tina4/* (#32)",
          !gout.includes("ERR_MODULE_NOT_FOUND") && !gout.includes("Cannot find package"),
        );
        assert(
          "deployed gallery: real sqlite round-trip (create -> insert -> list)",
          gout.includes("GALLERY_DEPLOY_OK"),
        );
      } else {
        assert("installed package ships the database gallery example", false, gallerySrc);
      }
    }
  }
} finally {
  try {
    rmSync(workDir, { recursive: true, force: true });
  } catch {
    /* best-effort cleanup */
  }
}

console.log(
  `\n  Pack-Install Test Results: \x1b[32m${passed} passed\x1b[0m, \x1b[31m${failed} failed\x1b[0m`,
);
exitOnceDrained(failed > 0 ? 1 : 0);
