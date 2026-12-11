/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

import { Log } from "./logger.js";
import { resolveShutdownBudget, type ShutdownBudget } from "./shutdownBudget.js";

export const SHUTDOWN_STATES = ["STARTING", "RUNNING", "QUIESCING", "DRAINING", "CLEANUP", "STOPPED"] as const;
export type ShutdownState = (typeof SHUTDOWN_STATES)[number];

/** Where the coordinator writes its lifecycle lines (Log by default). */
export interface ShutdownLog {
  info(message: string): void;
  warning(message: string): void;
  error(message: string): void;
}

const now = (): number => performance.now() / 1000;

/**
 * The state machine and budget clock behind ShutdownCoordinator: each state
 * entered once, the monotonic start, the drain and total deadlines, and the
 * lifecycle log lines. A broken log sink never stops the shutdown.
 */
export class ShutdownLifecycle {
  budget: ShutdownBudget | undefined;
  state: ShutdownState = "STARTING";
  readonly history: ShutdownState[] = ["STARTING"];
  reason: string | undefined;
  outcome: "drained" | "forced" = "drained";
  protected startedAt: number | undefined;

  constructor(budget?: ShutdownBudget, private readonly sink?: ShutdownLog) {
    this.budget = budget;
  }

  protected enter(state: ShutdownState): void {
    this.state = state;
    this.history.push(state);
  }

  markRunning(): void {
    if (this.state === "STARTING") this.enter("RUNNING");
  }

  shuttingDown(): boolean {
    return this.state !== "STARTING" && this.state !== "RUNNING";
  }

  resolvedBudget(): ShutdownBudget {
    return (this.budget ??= resolveShutdownBudget());
  }

  /** Monotonic seconds the drain must end by. */
  drainDeadline(): number {
    return (this.startedAt ?? now()) + this.resolvedBudget().drainSeconds;
  }

  /** Monotonic seconds the whole shutdown must end by. */
  deadline(): number {
    return (this.startedAt ?? now()) + this.resolvedBudget().timeoutSeconds;
  }

  /** Milliseconds left until the drain deadline (never negative). */
  drainRemainingMs(): number {
    return Math.max(0, (this.drainDeadline() - now()) * 1000);
  }

  /** Milliseconds left of the whole budget (never negative). */
  remainingMs(): number {
    return Math.max(0, (this.deadline() - now()) * 1000);
  }

  /**
   * Enter QUIESCING. True only for the request that started shutdown.
   * `elapsedSeconds` is budget already spent before Tina4 heard about it.
   */
  begin(reason = "application", elapsedSeconds = 0): boolean {
    if (this.shuttingDown()) return false;
    this.reason = reason;
    this.startedAt = now() - elapsedSeconds;
    this.enter("QUIESCING");
    const b = this.resolvedBudget();
    this.log("info", 
      `shutdown_started reason=${reason} pid=${process.pid} timeout_seconds=${b.timeoutSeconds} ` +
        `drain_seconds=${b.drainSeconds} reserve_seconds=${b.reserveSeconds}`,
    );
    return true;
  }

  enterDraining(): void {
    if (this.state === "QUIESCING") this.enter("DRAINING");
  }

  /** The drain deadline passed with work still in flight. */
  drainTimedOut(remaining = ""): void {
    this.outcome = "forced";
    this.log("warning", `shutdown_timeout elapsed_ms=${this.elapsedMs()} ${remaining}`.trimEnd());
  }

  protected elapsedMs(): number {
    return Math.round((now() - (this.startedAt ?? now())) * 1000);
  }

  protected log(level: "info" | "warning" | "error", message: string): void {
    try { (this.sink ?? Log)[level](message); } catch { /* keep shutting down */ }
  }
}
