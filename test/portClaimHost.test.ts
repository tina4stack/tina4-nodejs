/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * The boot-time port check probes the SERVER'S OWN host (parity: Python's
 * free-port probe, found by the Python worker).
 *
 * claimPort() used to probe 0.0.0.0 whatever host the server was about to bind:
 *   - Linux: a stale listener on 127.0.0.2:P made a free 127.0.0.1:P read as
 *     "held", and the server refused to start;
 *   - Windows: the OS lets a 127.0.0.1:P listener bind beside a 0.0.0.0:P one
 *     (and the reverse), so a stale server on 127.0.0.2:P / 127.0.0.1:P went
 *     unseen - the new server crashed on the real bind, or silently SHARED the
 *     port with the stale one.
 * Every holder here is a REAL listener in a child process that reports its own
 * PID; a "held" port must make claimPort() refuse with the takeover message
 * (the holder is not a Tina4 dev server), a free one must let a real bind in.
 *
 * Run with: npx tsx test/portClaimHost.test.ts
 */
import { spawn, type ChildProcess } from "node:child_process";
import net from "node:net";
import { claimPort } from "../packages/core/src/server.ts";
import { exitOnceDrained } from "../packages/core/src/server.ts";

process.env.TINA4_NO_BROWSER = "true";
delete process.env.TINA4_NO_TAKEOVER;

let pass = 0;
let fail = 0;
function assert(name: string, ok: boolean, detail = ""): void {
  if (ok) { pass++; console.log(`  \x1b[32mPASS\x1b[0m ${name}`); }
  else { fail++; console.log(`  \x1b[31mFAIL\x1b[0m ${name} ${detail}`); }
}

const children: ChildProcess[] = [];
process.on("exit", () => { for (const c of children) { try { c.kill(); } catch { /* gone */ } } });

/** A port free on every address this test uses. */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once("error", reject);
    s.listen(0, "0.0.0.0", () => {
      const port = (s.address() as net.AddressInfo).port;
      s.close(() => resolve(port));
    });
  });
}

/** A real listener on host:port in its own process; resolves once bound. */
async function holder(host: string, port: number): Promise<ChildProcess> {
  const child = spawn(process.execPath, ["-e",
    "const s=require('net').createServer(c=>c.destroy());"
    + "s.on('error',e=>{process.stdout.write('ERR '+e.code+'\\n');process.exit(2)});"
    + "s.listen(Number(process.argv[2]),process.argv[1],()=>process.stdout.write('READY '+process.pid+'\\n'));"
    + "setInterval(()=>{},1<<30);", host, String(port)], { stdio: ["ignore", "pipe", "ignore"] });
  children.push(child);
  const line = await new Promise<string>((resolve) => {
    let out = "";
    child.stdout!.on("data", (b) => { out += String(b); if (out.includes("\n")) resolve(out); });
    setTimeout(() => resolve(out || "TIMEOUT"), 10_000);
  });
  if (!line.startsWith("READY")) throw new Error(`holder on ${host}:${port} did not bind: ${line.trim()}`);
  return child;
}

function stop(child: ChildProcess): Promise<void> {
  return new Promise((resolve) => {
    if (child.exitCode !== null) return resolve();
    child.once("exit", () => resolve());
    child.kill();
  });
}

function claimOutcome(port: number, host: string): string {
  try {
    claimPort(port, host);
    return "claimed";
  } catch (err) {
    return (err as Error).message;
  }
}

function canBind(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.once("error", () => resolve(false));
    s.listen(port, host, () => s.close(() => resolve(true)));
  });
}

console.log("=== claimPort probes the server's own host ===\n");

// 1. A stale listener on the SAME specific address is seen.
{
  const port = await freePort();
  const h = await holder("127.0.0.2", port);
  const out = claimOutcome(port, "127.0.0.2");
  assert("a stale listener on the server's own host (127.0.0.2) is seen as held",
    out.includes("non-Tina4") || out.includes("in use"), `claimPort said: ${out}`);
  await stop(h);
}

// 2. A listener on ANOTHER specific address does not block this one.
{
  const port = await freePort();
  const h = await holder("127.0.0.2", port);
  const out = claimOutcome(port, "127.0.0.1");
  assert("a listener on 127.0.0.2 does not make 127.0.0.1 held", out === "claimed", `claimPort said: ${out}`);
  assert("...and the real bind on 127.0.0.1 then succeeds", await canBind("127.0.0.1", port));
  await stop(h);
}

// 3. A wildcard listener collides with a specific bind, and the reverse -
//    the case Windows itself does not refuse.
{
  const port = await freePort();
  const h = await holder("0.0.0.0", port);
  const out = claimOutcome(port, "127.0.0.1");
  assert("a stale 0.0.0.0 listener makes 127.0.0.1 held", out.includes("non-Tina4") || out.includes("in use"),
    `claimPort said: ${out}`);
  await stop(h);
}
{
  const port = await freePort();
  const h = await holder("127.0.0.1", port);
  const out = claimOutcome(port, "0.0.0.0");
  assert("a stale 127.0.0.1 listener makes 0.0.0.0 held (no silent port sharing)",
    out.includes("non-Tina4") || out.includes("in use"), `claimPort said: ${out}`);
  await stop(h);
}

// 4. NEGATIVE CONTROL: a free port is claimed.
{
  const port = await freePort();
  assert("a free port is claimed on 127.0.0.1", claimOutcome(port, "127.0.0.1") === "claimed");
}

console.log(`\nResults: ${pass} passed, ${fail} failed`);
exitOnceDrained(fail > 0 ? 1 : 0);
