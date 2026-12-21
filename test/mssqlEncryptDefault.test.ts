/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * A SQL Server login is never sent in clear text unless the app asks for it.
 *
 * The real adapter and the real driver, against a real socket that speaks the
 * first exchange of the TDS protocol: it records the encryption the client asks
 * for, agrees to it, and records whether TLS then starts. The session itself is
 * checked on a real server in databaseUrlOptionsContract.test.ts.
 *
 * Run with: npx tsx test/mssqlEncryptDefault.test.ts
 */
import net, { type AddressInfo } from "node:net";
import { MssqlAdapter } from "../packages/orm/src/index.ts";

let pass = 0;
let fail = 0;
function assert(name: string, condition: boolean, detail = ""): void {
  if (condition) { console.log(`  \x1b[32mPASS\x1b[0m ${name}`); pass++; } else { console.log(`  \x1b[31mFAIL\x1b[0m ${name} ${detail}`); fail++; }
}

const ASKED: Record<number, string> = { 0: "login only", 1: "on", 2: "not supported", 3: "required" };
interface Seen { asked: string; tls: boolean; clearLogin: boolean }
let seen: Seen;

/** VERSION and ENCRYPTION options, answering "encryption on" (or "not supported" to a client that cannot). */
function preloginReply(encryption: number): Buffer {
  const body = Buffer.from([0, 0, 11, 0, 6, 1, 0, 17, 0, 1, 0xff, 16, 0, 0, 0, 0, 0, encryption]);
  const header = Buffer.from([4, 1, 0, 8 + body.length, 0, 0, 1, 0]);
  return Buffer.concat([header, body]);
}

const server = net.createServer((socket) => {
  let greeted = false;
  socket.on("error", () => { /* the client hung up */ });
  socket.on("data", (packet) => {
    const body = packet.subarray(8);
    if (!greeted) {
      greeted = true;
      let asked = -1;
      for (let i = 0; body[i] !== 0xff && i < body.length; i += 5) if (body[i] === 1) asked = body[body.readUInt16BE(i + 1)];
      seen.asked = ASKED[asked] ?? String(asked);
      socket.write(preloginReply(asked === 2 ? 2 : 1));
      return;
    }
    if (body[0] === 0x16 && body[1] === 0x03) seen.tls = true;      // a TLS ClientHello
    if (packet[0] === 0x10) seen.clearLogin = true;                 // a LOGIN7 packet, readable
    socket.destroy();
  });
});
await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
const port = (server.address() as AddressInfo).port;

async function connect(config: unknown): Promise<Seen & { error: string }> {
  seen = { asked: "", tls: false, clearLogin: false };
  let error = "";
  const adapter = new MssqlAdapter(config as never);
  try { await adapter.connect(); } catch (e) { error = (e as Error).message; }
  try { await adapter.close(); } catch { /* never opened */ }
  return { ...seen, error };
}

const object = { host: "127.0.0.1", port, user: "u", password: "p", database: "d" };
for (const [name, config] of Object.entries({
  "a URL with no options": `mssql://u:p@127.0.0.1:${port}/d`,
  "a URL that names the host": `mssql://u:p@localhost:${port}/d`,
  "a config object with no options": object,
})) {
  const got = await connect(config);
  assert(`${name} asks for encryption and starts TLS before the login`,
    got.asked === "on" && got.tls && !got.clearLogin, JSON.stringify(got));
}
for (const [name, config] of Object.entries({
  "?encrypt=false": `mssql://u:p@127.0.0.1:${port}/d?encrypt=false`,
  "options.encrypt false": { ...object, options: { encrypt: false } },
})) {
  const got = await connect(config);
  assert(`${name} still turns encryption off`, got.asked === "not supported" && !got.tls, JSON.stringify(got));
}

server.close();
console.log(`\n  Results: ${pass} passed, ${fail} failed\n`);
process.exit(fail > 0 ? 1 : 0);
