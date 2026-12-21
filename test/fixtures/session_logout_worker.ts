/*
 * Copyright (c) 2026 Code Infinity
 * SPDX-License-Identifier: MPL-2.0
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */

/**
 * One process of test/sessionLogoutContract.test.ts. The store comes from the
 * environment, as it does for an application.
 */
import { createInterface } from "node:readline";
import { Session } from "../../packages/core/src/session.ts";

const [mode, list, slotSeconds] = process.argv.slice(2);
const print = (value: unknown) => new Promise<void>((done) => process.stdout.write(`${JSON.stringify(value)}\n`, () => done()));

function resume(sessionId: string): Session | null {
  const session = new Session();
  session.start(sessionId);
  return session.get("user") === "alice" ? session : null;
}

if (mode === "seed") {
  const ids: (string | null)[] = [];
  for (let i = 0; i < Number(list); i++) {
    const session = new Session();
    session.start();
    session.set("user", "alice");
    if (!session.save()) throw new Error("the session was not stored");
    ids.push(session.getSessionId());
  }
  await print(ids);
  process.exit(0);
}

const ids = list.split(",");
if (mode === "read") {
  await print(ids.filter((id) => resume(id) !== null));
  process.exit(0);
}

const slot = Number(slotSeconds) * 1000;
const until = (moment: number) => new Promise<void>((done) => setTimeout(done, Math.max(0, moment - Date.now())));
resume("0".repeat(32)); // load everything before the clock starts
process.stdout.write("READY\n");
const start = await new Promise<number>((done) => {
  createInterface({ input: process.stdin }).once("line", (line) => done(Number(line) * 1000));
});
let saves = 0;
for (const [index, id] of ids.entries()) {
  const begins = start + index * slot;
  if (mode === "logout") {
    await until(begins + slot / 2);
    resume(id)?.destroy();
    continue;
  }
  await until(begins);
  while (Date.now() < begins + slot) {
    const session = resume(id);
    if (!session) break;
    session.set("saves", ++saves);
    session.save();
  }
}
await print(saves);
process.exit(0);
