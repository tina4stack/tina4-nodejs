/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * The consumer `generate queue` writes stops when its service stops.
 * Run with: npx tsx test/queueConsumerStops.test.ts
 *
 * No mocks: the REAL generator writes the consumer, the test fills its AI-FILL
 * stub the way a developer edits the file, and the consumer runs on the REAL
 * ServiceRunner against the REAL file-backed Queue. It used to wrap
 * queue.consume(), an endless generator that never looks at the context, so
 * after ServiceRunner.stop() it went on taking jobs.
 *
 * The temp project lives inside the repo so the scaffold's
 * `import ... from "tina4-nodejs"` self-resolves to the built dist, the same
 * instance this test imports (see test/cli.test.ts, nodejs#32).
 *
 * Mirrors tina4-python tests/test_cli_generate.py
 * TestQueueGenerator::test_consumer_handles_a_job_then_stops_with_the_runner.
 */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { generate } from "../packages/cli/src/commands/generate.ts";
import { ServiceRunner, Queue } from "tina4-nodejs";
import { exitOnceDrained } from "../packages/core/src/server.ts";

const repoRoot = resolve(import.meta.dirname, "..");
const tmpDir = resolve(repoRoot, `.tmp_queue_consumer_stops_${process.pid}`);
rmSync(tmpDir, { recursive: true, force: true });
mkdirSync(tmpDir, { recursive: true });
process.env.TINA4_QUEUE_BACKEND = "file";
process.env.TINA4_QUEUE_PATH = join(tmpDir, "queue");
process.chdir(tmpDir);

let pass = 0;
let fail = 0;
function assert(name: string, condition: boolean, detail = ""): void {
  if (condition) {
    console.log(`  PASS ${name}`);
    pass++;
  } else {
    console.log(`  FAIL ${name} ${detail}`);
    fail++;
  }
}
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const seen: unknown[] = [];
(globalThis as Record<string, unknown>).__tina4QueueConsumerSeen = seen;

try {
  const quiet = console.log;
  console.log = () => {};
  try {
    await generate("queue", "send-email", []);
  } finally {
    console.log = quiet;
  }

  const path = join(tmpDir, "src/services/send_email_consumer.ts");
  const src = readFileSync(path, "utf8");
  const stub = src.match(/^\s*throw new Error\(.*$/m);
  assert("the scaffold ships an AI-FILL stub that throws", stub !== null);
  // Fill the stub the way a developer does: edit the generated file.
  writeFileSync(path, src.replace(stub![0],
    "  ((globalThis as Record<string, unknown>).__tina4QueueConsumerSeen as unknown[]).push(payload);"));
  const mod = await import(pathToFileURL(path).href);

  const name = mod.default.name as string;
  new Queue({ topic: "send-email" }).produce("send-email", { to: "a@b.c" });
  ServiceRunner.register(name, mod.default.handler, { daemon: true });
  ServiceRunner.start(name);

  for (let i = 0; i < 50 && seen.length === 0; i++) await wait(100);
  assert("the consumer handles a pushed job", JSON.stringify(seen) === JSON.stringify([{ to: "a@b.c" }]),
    JSON.stringify(seen));
  assert("the handled job left the queue", new Queue({ topic: "send-email" }).size("pending") === 0);

  ServiceRunner.stop(name);
  assert("the runner reports the service stopped", ServiceRunner.isRunning(name) === false);
  // A job pushed after the stop must stay queued: the loop has returned.
  new Queue({ topic: "send-email" }).produce("send-email", { to: "after-stop@b.c" });
  await wait(2500);
  assert("no job is taken after ServiceRunner.stop()", seen.length === 1, JSON.stringify(seen));
  assert("the job pushed after stop is still pending",
    new Queue({ topic: "send-email" }).size("pending") === 1);
  ServiceRunner.remove(name);
} catch (err) {
  assert("the scenario ran without throwing", false, String(err));
} finally {
  process.chdir(repoRoot);
  try { rmSync(tmpDir, { recursive: true, force: true }); } catch { /* best effort */ }
}

console.log(`\nResults: ${pass} passed, ${fail} failed`);
exitOnceDrained(fail > 0 ? 1 : 0);
