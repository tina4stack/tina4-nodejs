/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * The readiness check registry (ADR-0046).
 *
 * Readiness answers "can this instance serve its workload now". Every
 * registered check runs on each readiness request, all of them started
 * together against ONE deadline (TINA4_READINESS_TIMEOUT); a check that has
 * not answered by then is an error. Liveness never reads this registry.
 *
 * A check passes only when it returns, or resolves to, exactly `true`.
 * `false`, a throw, a rejection or any other value (a malformed result) is an
 * error, and nothing about WHY reaches the wire: exception text can carry a
 * host or a credential, and the probe is unauthenticated.
 *
 *     import { Readiness } from "tina4-nodejs";
 *
 *     Readiness.register("payments", async () => (await payments.ping()) === "pong");
 *     Readiness.unregister("database");   // downgrade an optional dependency
 *
 * This module imports nothing from the rest of the framework on purpose: the
 * ORM imports it to register the framework `database` check, and esbuild
 * bundles @tina4/core and @tina4/orm separately, so the registry state lives on
 * `globalThis` under a Symbol.for key - one registry per process however many
 * bundles carry this file (the defaultRouter does the same).
 */

/** What owns a check: the framework (an activated adapter) or the application. */
export type ReadinessOwner = "framework" | "application";

/**
 * A readiness check. It receives the milliseconds left before the readiness
 * deadline, so a check that does I/O can bound its own driver timeouts to it.
 */
export type ReadinessCheck = (remainingMs: number) => unknown;

/** One check's result on the wire: exactly these two keys. */
export interface ReadinessCheckResult {
  status: "ok" | "error";
  latency_ms: number;
}

/** A check name: lowercase letters, digits, '_' and '-', starting with a letter. */
export const READINESS_NAME_PATTERN = /^[a-z][a-z0-9_-]*$/;

interface Entry {
  check: ReadinessCheck;
  owner: ReadinessOwner;
}

interface RegistryState {
  checks: Map<string, Entry>;
  /** Framework checks the application removed: never registered again. */
  downgraded: Set<string>;
  /** A check still running from an earlier request, by name (single-flight). */
  inflight: Map<string, Promise<unknown>>;
}

const STATE_KEY = Symbol.for("tina4.readiness.registry");

function registry(): RegistryState {
  const holder = globalThis as unknown as Record<symbol, RegistryState | undefined>;
  let state = holder[STATE_KEY];
  if (!state) {
    state = { checks: new Map(), downgraded: new Set(), inflight: new Map() };
    holder[STATE_KEY] = state;
  }
  return state;
}

/** Ascending byte order: check names are ASCII, so UTF-16 order is byte order. */
function byName(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

const TIMED_OUT = Symbol("tina4.readiness.timedOut");

export class Readiness {
  /** Register an application check. A duplicate or invalid name throws. */
  static register(name: string, check: ReadinessCheck): void {
    Readiness.add(name, check, "application");
  }

  /**
   * Register a framework-owned check once, unless the application downgraded
   * it with unregister(). An adapter calls this every time it opens a
   * connection; the first registration stands.
   * @internal
   */
  static _registerFramework(name: string, check: ReadinessCheck): void {
    const state = registry();
    if (state.checks.has(name) || state.downgraded.has(name)) return;
    Readiness.add(name, check, "framework");
  }

  private static add(name: string, check: ReadinessCheck, owner: ReadinessOwner): void {
    if (typeof name !== "string" || !READINESS_NAME_PATTERN.test(name)) {
      throw new Error(
        `readiness check name ${JSON.stringify(name)} is not valid: use lowercase letters, `
        + `digits, '_' and '-', starting with a letter`,
      );
    }
    if (typeof check !== "function") {
      throw new TypeError(`readiness check "${name}" must be a function`);
    }
    const state = registry();
    if (state.checks.has(name)) {
      throw new Error(`readiness check "${name}" is already registered`);
    }
    state.checks.set(name, { check, owner });
  }

  /**
   * Remove a check. Removing a framework check DOWNGRADES that dependency: it
   * is never registered again, so its outage no longer withdraws traffic.
   * Returns whether a check was removed.
   */
  static unregister(name: string): boolean {
    const state = registry();
    const entry = state.checks.get(name);
    if (!entry) return false;
    state.checks.delete(name);
    if (entry.owner === "framework") state.downgraded.add(name);
    return true;
  }

  /** `[{name, owner}]` sorted by name. Never the check itself. */
  static list(): Array<{ name: string; owner: ReadinessOwner }> {
    const state = registry();
    return [...state.checks.keys()].sort(byName).map((name) => ({ name, owner: state.checks.get(name)!.owner }));
  }

  /** Remove every application check; framework checks stay. */
  static clearApplicationChecks(): void {
    const state = registry();
    for (const [name, entry] of [...state.checks]) {
      if (entry.owner === "application") state.checks.delete(name);
    }
  }

  /** Forget everything, framework checks and downgrades included. @internal (tests) */
  static _reset(): void {
    const state = registry();
    state.checks.clear();
    state.downgraded.clear();
    state.inflight.clear();
  }

  /**
   * Run every check together against ONE deadline of `timeoutSeconds`.
   *
   * Resolves `{ready, checks}`, where checks maps each name, in ascending
   * order, to `{status, latency_ms}`. Never rejects.
   */
  static async run(timeoutSeconds: number): Promise<{ ready: boolean; checks: Record<string, ReadinessCheckResult> }> {
    const state = registry();
    const entries = [...state.checks.entries()].sort(([a], [b]) => byName(a, b));
    const deadline = performance.now() + timeoutSeconds * 1000;
    const results = await Promise.all(entries.map(([name, entry]) => Readiness.runOne(name, entry, deadline)));
    const checks: Record<string, ReadinessCheckResult> = {};
    entries.forEach(([name], index) => { checks[name] = results[index]; });
    return { ready: results.every((result) => result.status === "ok"), checks };
  }

  private static async runOne(name: string, entry: Entry, deadline: number): Promise<ReadinessCheckResult> {
    const started = performance.now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<typeof TIMED_OUT>((resolve) => {
      timer = setTimeout(() => resolve(TIMED_OUT), Math.max(0, deadline - started));
    });
    let ok = false;
    try {
      const result = await Promise.race([Readiness.invoke(name, entry.check, deadline - started), expired]);
      ok = result === true;
    } catch {
      ok = false; // every failure is just "error" on the wire
    } finally {
      clearTimeout(timer);
    }
    const latency = Math.round(performance.now() - started);
    return { status: ok ? "ok" : "error", latency_ms: Math.max(0, latency) };
  }

  /**
   * Start a check, or JOIN the run of it still pending from an earlier
   * request. A dependency that hangs would otherwise gain one more pending
   * probe (a socket, a pooled connection) per readiness request.
   */
  private static invoke(name: string, check: ReadinessCheck, remainingMs: number): Promise<unknown> {
    const state = registry();
    const pending = state.inflight.get(name);
    if (pending) return pending;
    let run: Promise<unknown>;
    try {
      run = Promise.resolve(check(Math.max(0, remainingMs)));
    } catch (error) {
      return Promise.reject(error);
    }
    state.inflight.set(name, run);
    const settle = (): void => {
      if (state.inflight.get(name) === run) state.inflight.delete(name);
    };
    run.then(settle, settle);
    return run;
  }
}
