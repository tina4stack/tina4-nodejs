/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * Identity-checked port takeover, shared by the CLI and the runtime paths.
 *
 * `tina4 serve` reclaims a busy port so the edit-restart loop does not fail with
 * "address already in use". The convenience has a sharp edge: "whatever is
 * listening" is not always the old Tina4 server, and before this module BOTH
 * takeover paths (the CLI `killProcessOnPort` and the runtime bind-failure
 * `killPort`) SIGTERM'd whatever held the port, with NO check that the victim was
 * a Tina4 dev server -- a foreign holder (another dev server, a database, a stray
 * listener) was killed.
 *
 * This is the ONE takeover implementation both paths call (TAKEOVER-DEC-02), so
 * the runtime path can never again be a weaker twin of the CLI path. It adds:
 *
 *  - Identity (TAKEOVER-DEC-01): a Tina4 dev server writes a per-port PID file
 *    (`data/.tina4-serve-<port>.pid`) when it binds and removes it on clean exit.
 *    Takeover only signals a holder whose PID matches that file; a holder with no
 *    matching Tina4 PID file is REFUSED, never killed.
 *  - Dev gate + opt-out (TAKEOVER-DEC-03): takeover runs only in dev
 *    (`TINA4_DEBUG` truthy) and only when not opted out (`TINA4_NO_TAKEOVER` /
 *    `tina4 serve --no-kill`). A production bind never kills a port holder.
 *  - The existing PID safety filter and container guard, unchanged, on top.
 *
 * Refusing is always safe (the developer frees the port by hand); over-killing
 * was the bug this fixes.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync, mkdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { isIP } from "node:net";

export const TAKEOVER_NOTHING = "nothing";
export const TAKEOVER_KILLED = "killed";
export const TAKEOVER_REFUSED_FOREIGN = "refused_foreign";
export const TAKEOVER_REFUSED_OPTOUT = "refused_optout";
export const TAKEOVER_REFUSED_PROD = "refused_prod";
export const TAKEOVER_SKIPPED_CONTAINER = "skipped_container";
/** Statuses that mean a holder was left running on purpose. */
export const TAKEOVER_REFUSALS = [
  TAKEOVER_REFUSED_FOREIGN,
  TAKEOVER_REFUSED_OPTOUT,
  TAKEOVER_REFUSED_PROD,
];

export interface TakeoverResult {
  status: string;
  port: number;
  killed: number[];
  message: string;
}

function isTruthy(value: string | undefined): boolean {
  return ["true", "1", "yes", "on"].includes(String(value ?? "").trim().toLowerCase());
}

/** Dev mode = TINA4_DEBUG truthy. Takeover runs only in dev. */
export function isDev(): boolean {
  return isTruthy(process.env.TINA4_DEBUG);
}

/** True when takeover is disabled via TINA4_NO_TAKEOVER. */
export function noTakeoverOptedOut(): boolean {
  return isTruthy(process.env.TINA4_NO_TAKEOVER);
}

/**
 * True when this process is running inside a container. Reclaiming a port makes
 * sense on a dev machine; inside a container the server IS the container, so
 * there is no stale sibling to reclaim from.
 */
export function inContainer(): boolean {
  if (existsSync("/.dockerenv") || existsSync("/run/.containerenv")) return true;
  try {
    const blob = readFileSync("/proc/1/cgroup", "utf-8");
    return blob.includes("docker") || blob.includes("containerd") || blob.includes("kubepods");
  } catch {
    return false;
  }
}

/**
 * The PIDs from `lsof -ti` output that are safe to signal.
 *
 * Pure so the safety rule can be tested directly. A non-numeric field parses to
 * NaN/0, and signalling PID 0 hits EVERY process in the caller's own process
 * group -- the server kills itself. Accept only all-digit tokens; never PID 0
 * (our group), PID 1 (init), ourselves, or our own process group. This is the
 * PID-SAFETY gate only; whether a survivor is a Tina4 server is the SEPARATE
 * identity check in takeOverPort().
 */
export function selectablePids(lsofOutput: string, me: number, myGroup?: number): number[] {
  const pids: number[] = [];
  for (const token of lsofOutput.split(/\s+/)) {
    if (!/^\d+$/.test(token)) continue; // never coerce junk into a PID
    const pid = Number(token);
    if (pid <= 1 || pid === me) continue; // 0 = our group, 1 = init, me = suicide
    if (myGroup !== undefined && pid === myGroup) continue;
    if (!pids.includes(pid)) pids.push(pid);
  }
  return pids;
}

export function runtimeDir(baseDir?: string): string {
  return baseDir ?? join(process.cwd(), "data");
}

export function pidfilePath(port: number, baseDir?: string): string {
  return join(runtimeDir(baseDir), `.tina4-serve-${port}.pid`);
}

/** Record THIS process as the Tina4 dev server on `port` (best-effort). */
export function writePidfile(port: number, baseDir?: string, pid?: number): void {
  try {
    mkdirSync(runtimeDir(baseDir), { recursive: true });
    writeFileSync(pidfilePath(port, baseDir), String(pid ?? process.pid));
  } catch {
    /* identity is a convenience; never let it break the server */
  }
}

/** The PID a Tina4 dev server recorded for `port`, or null if none/garbage. */
export function readPidfile(port: number, baseDir?: string): number | null {
  try {
    const token = readFileSync(pidfilePath(port, baseDir), "utf-8").trim();
    return /^\d+$/.test(token) ? Number(token) : null;
  } catch {
    return null;
  }
}

/** Drop the PID file for `port` (clean shutdown, or after reclaiming it). */
export function removePidfile(port: number, baseDir?: string): void {
  try {
    unlinkSync(pidfilePath(port, baseDir));
  } catch {
    /* ignore */
  }
}

/**
 * The PID tokens `netstat -ano` reports for sockets whose LOCAL port is `port`.
 *
 * A row is `Proto  Local  Foreign  State  PID` (UDP rows have no state). Only
 * the local address counts, compared by its last `:` field - IPv6 rows read
 * `[::]:5123` - and only LISTENING/ESTABLISHED rows. The old test,
 * `line.includes(":5123")`, also matched listeners on 51230-51239 and any
 * connection whose FOREIGN end was 5123, so a free port read as "held by a
 * non-Tina4 process" and takeover refused it.
 */
export function netstatHolders(netstatOutput: string, port: number): string[] {
  const tokens: string[] = [];
  for (const line of netstatOutput.split(/\r?\n/)) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 5 || !/^TCP/i.test(parts[0])) continue;
    const local = parts[1];
    if (local.slice(local.lastIndexOf(":") + 1) !== String(port)) continue;
    if (parts[3] !== "LISTENING" && parts[3] !== "ESTABLISHED") continue;
    const pid = parts[parts.length - 1];
    if (/^\d+$/.test(pid)) tokens.push(pid);
  }
  return tokens;
}

/** The address family of a bind host: 4, 6, or 0 for a name. */
function familyOf(host: string): 0 | 4 | 6 {
  if (host === "localhost") return 4;
  const v = isIP(host.replace(/^\[|\]$/g, ""));
  return v === 4 ? 4 : v === 6 ? 6 : 0;
}

function isWildcard(addr: string): boolean {
  return addr === "0.0.0.0" || addr === "::" || addr === "";
}

/**
 * Would binding `host`:`port` collide with a socket already LISTENING there,
 * by the rules Linux enforces in the kernel? Windows does not: it lets a
 * listener on 127.0.0.1:P bind beside one on 0.0.0.0:P (and the reverse), so a
 * stale server kept answering its address while the new one "started" fine.
 * Read from `netstat -ano` LISTENING rows (local address column).
 *
 * Same address -> collide. A wildcard (0.0.0.0 for IPv4, :: for both, since a
 * Node "::" listener is dual-stack) on either side -> collide within the
 * family. Two different specific addresses (127.0.0.1 vs 127.0.0.2) coexist.
 */
export function netstatListenerOverlaps(netstatOutput: string, host: string, port: number): boolean {
  const want = host === "localhost" ? "127.0.0.1" : host.replace(/^\[|\]$/g, "");
  return netstatOutput.split(/\r?\n/).some((line) => {
    const addr = listeningAddress(line, port);
    return addr !== null && bindsCollide(addr, want);
  });
}

/** The local address of a LISTENING TCP row on `port`, or null for any other row. */
function listeningAddress(line: string, port: number): string | null {
  const parts = line.trim().split(/\s+/);
  if (parts.length < 5 || !/^TCP/i.test(parts[0]) || parts[3] !== "LISTENING") return null;
  const local = parts[1];
  const sep = local.lastIndexOf(":");
  if (local.slice(sep + 1) !== String(port)) return null;
  return local.slice(0, sep).replace(/^\[|\]$/g, "");
}

/** Would binds on these two addresses (same port) collide, by Linux's rules? */
function bindsCollide(a: string, b: string): boolean {
  if (a === b || a === "::" || b === "::") return true;
  if (!isWildcard(a) && !isWildcard(b)) return false;
  const fa = familyOf(a);
  const fb = familyOf(b);
  return fa === fb || fa === 0 || fb === 0;
}

/** Raw lsof/netstat PID tokens for whatever holds `port`. */
function portHolders(port: number): string[] {
  if (process.platform === "win32") {
    try {
      return netstatHolders(execFileSync("netstat", ["-ano"], { encoding: "utf-8", timeout: 5000 }), port);
    } catch {
      return [];
    }
  }
  try {
    return execFileSync("lsof", ["-ti", `:${port}`], { encoding: "utf-8", timeout: 5000 })
      .split(/\s+/)
      .filter(Boolean);
  } catch {
    return [];
  }
}

/**
 * Is `port` held for a server about to bind `host`? Probed on the SERVER'S OWN
 * host with the same net.listen the server uses: probing 0.0.0.0 whatever the
 * host refused a free 127.0.0.1:P on Linux whenever anything held P on another
 * address, and on Windows (which allows a specific bind beside a wildcard one)
 * missed a stale listener the new server would silently share the port with -
 * so there the LISTENING table is consulted too.
 */
export function portHeldFor(host: string, port: number): boolean {
  if (probeBind(host, port) === "held") return true;
  if (process.platform !== "win32") return false;
  try {
    return netstatListenerOverlaps(
      execFileSync("netstat", ["-ano", "-p", "TCP"], { encoding: "utf-8", timeout: 5000 })
        + execFileSync("netstat", ["-ano", "-p", "TCPv6"], { encoding: "utf-8", timeout: 5000 }),
      host,
      port,
    );
  } catch {
    return false; // no netstat: the real bind decides, as before
  }
}

/** A real synchronous pause, so the OS can reclaim the port -- no subprocess. */
function sleepSync(ms: number): void {
  if (ms <= 0) return;
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// Listens on argv host:port and exits 0 once bound, PROBE_HELD when the bind
// fails with EADDRINUSE, and PROBE_OTHER on any other bind error. A child
// process, because takeOverPort is synchronous and a Node bind is not. The host
// and port arrive as argv, never interpolated into the code.
const PROBE_HELD = 3;
const PROBE_OTHER = 4;
const BIND_PROBE = 'const s = require("node:net").createServer();'
  + `s.on("error", (e) => process.exit(e && e.code === "EADDRINUSE" ? ${PROBE_HELD} : ${PROBE_OTHER}));`
  + 's.listen({ host: process.argv[1], port: Number(process.argv[2]) }, () => s.close(() => process.exit(0)));';

/** What a bind probe learned about a port. */
export type BindProbe = "free" | "held" | "unknown";

/**
 * Try a plain TCP listener on `host`:`port` (the same net.listen the server
 * uses) and report what happened.
 *
 * Only a bind that fails with EADDRINUSE is "held". A probe that times out,
 * cannot start, or hits any other bind error (EACCES, EADDRNOTAVAIL) is
 * "unknown": it says nothing about whether something holds the port, so the
 * caller must not report the port as in use. The real bind then decides, and
 * it fails loudly with the true error. A probe is a child `node`, so on a slow
 * host (arm64 under emulation, a small board, a CPU-throttled container) the
 * child alone can take longer than the timeout to start.
 */
export function probeBind(host: string, port: number, timeout = 5000): BindProbe {
  try {
    execFileSync(process.execPath, ["-e", BIND_PROBE, host, String(port)], { stdio: "ignore", timeout });
    return "free";
  } catch (err) {
    return (err as { status?: number | null }).status === PROBE_HELD ? "held" : "unknown";
  }
}

/**
 * The result to return before any holder lookup, or null to carry on.
 *
 * Takeover is refused when opted out or outside dev mode. Before a bind, the
 * caller passes the host it will bind: unless a probe sees that port held,
 * there is nothing to refuse and nothing to say (an inconclusive probe leaves
 * the decision to the real bind).
 */
function refusal(port: number, dev: boolean, noTakeover: boolean, host?: string): TakeoverResult | null {
  if (dev && !noTakeover) return null;
  if (host !== undefined && probeBind(host, port) !== "held") {
    return { status: TAKEOVER_NOTHING, port, killed: [], message: "" };
  }
  if (noTakeover) {
    return { status: TAKEOVER_REFUSED_OPTOUT, port, killed: [], message:
      `Port ${port} is in use and takeover is disabled (TINA4_NO_TAKEOVER/--no-kill) `
      + `-- free it or choose another port.` };
  }
  return { status: TAKEOVER_REFUSED_PROD, port, killed: [], message:
    `Port ${port} is in use; takeover is disabled outside dev mode `
    + `-- free it or choose another port.` };
}

/**
 * Reclaim `port` ONLY from an identity-confirmed Tina4 dev server. The single
 * guarded path for both the CLI (`tina4 serve`) and the runtime bind-failure
 * fallback. `dev`/`noTakeover` are passed in so this stays pure and directly
 * testable; callers resolve them from isDev() / noTakeoverOptedOut().
 * Before a bind, the caller passes the `host` it will bind, so a free port is
 * reported as nothing rather than refused as "in use".
 */
export function takeOverPort(
  port: number,
  dev: boolean,
  noTakeover: boolean,
  baseDir?: string,
  grace = 500,
  host?: string,
): TakeoverResult {
  const make = (status: string, killed: number[] = [], message = ""): TakeoverResult => ({
    status,
    port,
    killed,
    message,
  });

  const early = refusal(port, dev, noTakeover, host);
  if (early !== null) return early;
  if (inContainer()) return make(TAKEOVER_SKIPPED_CONTAINER);

  const tokens = portHolders(port);
  if (tokens.length === 0) return make(TAKEOVER_NOTHING);

  const holders = selectablePids(tokens.join(" "), process.pid);
  if (holders.length === 0) return make(TAKEOVER_NOTHING);

  const recorded = readPidfile(port, baseDir);
  const tina4Holders = recorded === null ? [] : holders.filter((pid) => pid === recorded);
  if (tina4Holders.length === 0) {
    return make(TAKEOVER_REFUSED_FOREIGN, [],
      `Port ${port} is held by a non-Tina4 process -- free it or choose another port.`);
  }

  const killed: number[] = [];
  for (const pid of tina4Holders) {
    try {
      process.kill(pid, "SIGTERM");
      killed.push(pid);
    } catch {
      /* already gone or no permission */
    }
  }
  if (killed.length === 0) return make(TAKEOVER_NOTHING);

  removePidfile(port, baseDir);
  sleepSync(grace);
  return make(TAKEOVER_KILLED, killed,
    `Reclaimed port ${port} from Tina4 dev server (PID: ${killed.join(", ")}).`);
}
