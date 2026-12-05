/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * The documented sign-in and sign-out compile against the published types.
 *
 * `req.session.regenerate()` (sign-in) and `req.session.destroy()` (sign-out)
 * exist at runtime, but the Tina4Session type did not declare them, so a
 * TypeScript app that followed the documentation failed to typecheck. This
 * compiles a real handler with the real TypeScript compiler against
 * packages/core/src (the same settings as `npm run typecheck`) and requires
 * zero errors, then runs the same calls through TestClient.
 *
 * Run with: npx tsx test/sessionTypeSurface.test.ts
 */
import ts from "typescript";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { TestClient, Router } from "../packages/core/src/index.ts";

let passed = 0;
let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (ok) { passed++; console.log(`  PASS ${name}`); }
  else { failed++; console.error(`  FAIL ${name} ${detail}`); }
}

const core = resolve(import.meta.dirname, "../packages/core/src/index.ts").replace(/\\/g, "/");
const dir = mkdtempSync(join(tmpdir(), "tina4-session-type-"));
const file = join(dir, "signIn.ts");
writeFileSync(file, `
import type { Tina4Request, Tina4Response } from ${JSON.stringify(core)};

export function signIn(req: Tina4Request, res: Tina4Response) {
  const newId: string | null = req.session?.regenerate() ?? null;
  req.session?.set("user_id", 1);
  return res.json({ signedIn: newId !== null });
}

export function signOut(req: Tina4Request, res: Tina4Response) {
  req.session?.destroy();
  return res.json({ signedOut: true });
}
`);

console.log("=== Tina4Session type surface (Node) ===");
try {
  const program = ts.createProgram([file], {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    allowImportingTsExtensions: true,
    types: ["node"],
    strict: true,
    esModuleInterop: true,
    skipLibCheck: true,
    noEmit: true,
    typeRoots: [resolve(import.meta.dirname, "../node_modules/@types")],
  });
  const diagnostics = ts.getPreEmitDiagnostics(program)
    .filter((d) => d.file?.fileName.replace(/\\/g, "/") === file.replace(/\\/g, "/"));
  const messages = diagnostics.map((d) => ts.flattenDiagnosticMessageText(d.messageText, "\n"));
  check("the documented sign-in and sign-out typecheck", diagnostics.length === 0, messages.join(" | "));

  const router = new Router();
  router.post("/session-type/sign-in", async (req: any, res: any) => {
    const before = req.session.id;
    const after = req.session.regenerate();
    return res.json({ changed: after !== null && after !== before });
  }).noAuth().noCsrf();
  router.post("/session-type/sign-out", async (req: any, res: any) => {
    req.session.destroy();
    return res.json({ ok: true });
  }).noAuth().noCsrf();
  const client = new TestClient(router);
  const signIn = await client.post("/session-type/sign-in", { json: {} });
  check("regenerate() gives the session a new id at runtime",
    signIn.status === 200 && signIn.json()?.changed === true, `status=${signIn.status} body=${signIn.body}`);
  const signOut = await client.post("/session-type/sign-out", { json: {} });
  check("destroy() runs at runtime", signOut.status === 200, `status=${signOut.status} body=${signOut.body}`);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
