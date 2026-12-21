/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * A line break in a mail field never leaves its header
 * (mail_line_break_contract.json). Every send goes through the real Messenger to
 * a real local SMTP listener that records each byte it is sent.
 *
 * Run with: npx tsx test/mailLineBreakContract.test.ts
 */
import net, { type AddressInfo } from "node:net";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Messenger } from "../packages/core/src/index.ts";

for (const name of ["TINA4_DEBUG", "TINA4_MAIL_REDIRECT_TO", "TINA4_MAIL_HOST"]) delete process.env[name];
const FIXTURE = JSON.parse(readFileSync(join(import.meta.dirname, "fixtures", "mail_line_break_contract.json"), "utf8"));

let pass = 0;
let fail = 0;
function assert(name: string, condition: boolean, detail = ""): void {
  if (condition) { console.log(`  \x1b[32mPASS\x1b[0m ${name}`); pass++; } else { console.log(`  \x1b[31mFAIL\x1b[0m ${name} ${detail}`); fail++; }
}

let received = "";
const server = net.createServer((socket) => {
  let inData = false;
  let pending = "";
  socket.on("error", () => { /* the client hung up */ });
  socket.write("220 ready\r\n");
  socket.on("data", (chunk) => {
    received += chunk.toString();
    pending += chunk.toString();
    for (let end = pending.indexOf("\r\n"); end >= 0; end = pending.indexOf("\r\n")) {
      const line = pending.slice(0, end);
      pending = pending.slice(end + 2);
      if (inData) {
        if (line === ".") { inData = false; socket.write("250 queued\r\n"); }
      } else if (/^DATA/i.test(line)) { inData = true; socket.write("354 go\r\n"); } else socket.write(/^QUIT/i.test(line) ? "221 bye\r\n" : "250 ok\r\n");
    }
  });
});
await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
const port = (server.address() as AddressInfo).port;

const NAMES: Record<string, string> = { reply_to: "replyTo", from_address: "fromAddress", from_name: "fromName" };
function deliver(field: string, value: string, attachments?: string[]) {
  const mailer: Record<string, unknown> = { host: "127.0.0.1", port, encryption: "none", fromAddress: "a@b.test", fromName: "Shop" };
  const m: Record<string, any> = { to: "v@x.test", subject: "Hello" };
  const key = NAMES[field] ?? field;
  if (key.startsWith("from")) mailer[key] = value;
  else if (key === "header_value") m.headers = { "X-Note": value };
  else if (key === "header_name") m.headers = { [value]: "one" };
  else m[key] = value;
  return new Messenger(mailer).send(m.to, m.subject, "the body", false, undefined, m.cc, m.bcc, m.replyTo, attachments, m.headers);
}

const problems: string[] = [];
for (const kase of FIXTURE.refused) {
  for (const lineBreak of FIXTURE.breaks) {
    const answer = await deliver(kase.field, `${kase.value}${lineBreak}X-Injected: 1`);
    if (answer.success || !answer.message?.includes(kase.refusal) || !answer.message.includes("line break")) {
      problems.push(`${kase.field} ${JSON.stringify(lineBreak)} ${JSON.stringify(answer)}`);
    }
  }
}
assert("a line break in any field refuses the send before connecting", problems.length === 0 && received === "",
  `${problems.join("; ")} wire=${JSON.stringify(received).slice(0, 300)}`);

if (process.platform !== "win32") {
  // Windows cannot hold such a file name.
  const dir = mkdtempSync(join(tmpdir(), "tina4-mail-"));
  const path = join(dir, "a.txt\r\nX-Injected: 1");
  writeFileSync(path, "x");
  const answer = await deliver("subject", "Hello", [path]);
  assert("an attachment name with a line break is refused",
    !answer.success && Boolean(answer.message?.includes("an attachment file name")) && received === "", JSON.stringify(answer));
  rmSync(dir, { recursive: true, force: true });
}

const sent: string[] = [];
for (const kase of FIXTURE.accepted) {
  const answer = await deliver("header_value", kase.header_value);
  const wire = received.split("\r\n");
  if (!answer.success || !kase.wire.every((line: string) => wire.includes(line))) sent.push(JSON.stringify({ answer, wire }).slice(0, 500));
}
assert("a folded header value and plain values still send", sent.length === 0, sent.join("; "));

server.close();
console.log(`\n  Results: ${pass} passed, ${fail} failed\n`);
process.exit(fail > 0 ? 1 : 0);
