/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * Graceful shutdown: one budget, one state machine, LIFO hooks (ADR-0047).
 *
 * `TINA4_SHUTDOWN_TIMEOUT` is the TOTAL budget, counted on a monotonic clock
 * from the moment shutdown starts. It is split into a bounded drain and a
 * guaranteed cleanup reserve of `min(5s, timeout / 4)`, so a slow request can
 * never eat the time the hooks, the database close and the final log flush
 * need. A bad, zero or negative value is a configuration error that stops the
 * start and names the variable (ADR-0017 used to warn and fall back, and Node
 * took an explicit 0 as "close immediately").
 *
 * One coordinator per process walks
 *
 *     STARTING -> RUNNING -> QUIESCING -> DRAINING -> CLEANUP -> STOPPED
 *
 * exactly once. The server owns the listeners and the drain; the coordinator
 * owns the order around them: application hooks (`onShutdown`) run newest
 * first BEFORE any framework resource closes, framework resources close in
 * reverse registration order with logging last, and a hook or resource that
 * throws is logged while the next one still runs.
 *
 * Contract: tina4-documentation plan/v3/fixtures/shutdown_contract.json;
 * runner: test/shutdownContract.test.ts. Python is the reference
 * (tina4_python/core/shutdown.py).
 */
import { ShutdownLifecycle } from "./shutdownLifecycle.js";

export { ShutdownLifecycle, SHUTDOWN_STATES } from "./shutdownLifecycle.js";
export type { ShutdownState, ShutdownLog } from "./shutdownLifecycle.js";

export {
  SHUTDOWN_ENV,
  DEFAULT_SHUTDOWN_TIMEOUT_SECONDS,
  MAX_SHUTDOWN_RESERVE_SECONDS,
  ShutdownConfigError,
  resolveShutdownBudget,
  drainWholeSeconds,
} from "./shutdownBudget.js";
export type { ShutdownBudget } from "./shutdownBudget.js";

/** One registration; `remove()` takes back exactly that registration. */
export interface ShutdownHandle {
  remove(): void;
}

type Step = () => unknown;
interface Entry { name: string; call: Step; logging: boolean }

/**
 * The single lifecycle owner of one process (ADR-0047): the state machine
 * (ShutdownLifecycle) plus the hooks, the framework resources and the
 * cleanup that runs them.
 */
export class ShutdownCoordinator extends ShutdownLifecycle {
  private readonly hooks: Entry[] = [];
  private readonly closeables: Entry[] = [];
  private cleanup: Promise<void> | undefined;

  onShutdown(callback: Step): ShutdownHandle {
    if (typeof callback !== "function") throw new TypeError("onShutdown() needs a function");
    if (this.shuttingDown()) throw new Error("onShutdown() cannot register a hook once shutdown has begun");
    return this.add(this.hooks, { name: callback.name || "hook", call: callback, logging: false });
  }

  registerCloseable(name: string, close: Step, logging = false): ShutdownHandle {
    return this.add(this.closeables, { name, call: close, logging });
  }

  private add(list: Entry[], entry: Entry): ShutdownHandle {
    list.push(entry);
    return {
      // Identity, not equality: the same callback registered twice is two
      // registrations, and removing one leaves the other.
      remove: () => {
        const index = list.indexOf(entry);
        if (index !== -1) list.splice(index, 1);
      },
    };
  }

  /**
   * CLEANUP -> STOPPED, once. Hooks newest first, then framework resources in
   * reverse registration order, then the completed line, then logging. An
   * async step is awaited, bounded by what is left of the whole budget (at
   * least a moment after a forced drain); one still running then is abandoned
   * with a shutdown_timeout line and the rest still run.
   */
  runCleanup(): Promise<void> {
    return (this.cleanup ??= this.cleanupSteps());
  }

  /** Hooks newest first, then resources newest first, then logging (pinned last). */
  private orderedSteps(): [string, Entry][] {
    const steps: [string, Entry][] = [];
    for (const e of [...this.hooks].reverse()) steps.push(["hook", e]);
    for (const e of [...this.closeables].reverse()) if (!e.logging) steps.push(["resource", e]);
    for (const e of [...this.closeables].reverse()) if (e.logging) steps.push(["logging", e]);
    return steps;
  }

  private async cleanupSteps(): Promise<void> {
    if (this.state === "QUIESCING" || this.state === "DRAINING") this.enter("CLEANUP");
    let closed = 0;
    let completed = false;
    for (const [kind, entry] of this.orderedSteps()) {
      if (kind === "logging" && !completed) {
        this.complete(closed);
        completed = true;
      }
      if ((await this.runStep(kind, entry)) && kind !== "hook") closed++;
    }
    if (!completed) this.complete(closed);
    if (this.state !== "STOPPED") this.enter("STOPPED");
  }

  /** One cleanup step; true when it finished. A throw or an overrun is logged, never raised. */
  private async runStep(kind: string, entry: Entry): Promise<boolean> {
    try {
      const result = entry.call();
      if (result && typeof (result as Promise<unknown>).then === "function" && !(await this.bounded(result as Promise<unknown>))) {
        this.log("warning", `shutdown_timeout ${kind}=${entry.name} did not finish inside the cleanup reserve`);
        return false;
      }
      return true;
    } catch (err) {
      const e = err instanceof Error ? err : new Error(String(err));
      this.log("error", `shutdown_resource_error ${kind}=${entry.name} error=${e.name}: ${e.message}`);
      return false;
    }
  }

  private async bounded(pending: Promise<unknown>): Promise<boolean> {
    let timer: NodeJS.Timeout | undefined;
    const limit = Math.max(this.remainingMs(), 50);
    try {
      return await Promise.race([
        pending.then(() => true),
        new Promise<boolean>((done) => {
          timer = setTimeout(() => done(false), limit);
          timer.unref();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private complete(closed: number): void {
    this.log("info", `shutdown_completed elapsed_ms=${this.elapsedMs()} outcome=${this.outcome} resources_closed=${closed}`);
  }

  /** The whole lifecycle for a process with nothing to drain; false when already begun. */
  async shutdown(reason = "application"): Promise<boolean> {
    if (!this.begin(reason)) return false;
    this.enterDraining();
    await this.runCleanup();
    return true;
  }

}

let processCoordinator = new ShutdownCoordinator();

/**
 * This process's coordinator: what the server drives and onShutdown() feeds.
 * A process that already shut down (a test that starts several servers) gets
 * a fresh one.
 */
export function shutdownCoordinator(): ShutdownCoordinator {
  if (processCoordinator.state === "STOPPED") processCoordinator = new ShutdownCoordinator();
  return processCoordinator;
}

/**
 * Run `callback` (sync or async) when this process shuts down gracefully.
 * Hooks run once, newest first, before Tina4 closes its own resources (the
 * database is still open). Returns a handle whose remove() takes it back.
 */
export function onShutdown(callback: () => unknown): ShutdownHandle {
  return shutdownCoordinator().onShutdown(callback);
}

/** True once this process has begun its graceful shutdown. */
export function isShuttingDown(): boolean {
  return processCoordinator.shuttingDown();
}
