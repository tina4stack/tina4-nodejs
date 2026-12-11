/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * The shutdown budget (ADR-0047). `TINA4_SHUTDOWN_TIMEOUT` is the TOTAL budget,
 * split into a bounded drain and a guaranteed cleanup reserve of
 * `min(5s, timeout / 4)`. A bad, zero or negative value is a
 * ShutdownConfigError naming the variable, which stops the start. The
 * coordinator lives in shutdown.ts.
 */

export const SHUTDOWN_ENV = "TINA4_SHUTDOWN_TIMEOUT";
export const DEFAULT_SHUTDOWN_TIMEOUT_SECONDS = 30;
export const MAX_SHUTDOWN_RESERVE_SECONDS = 5;

// Plain decimal seconds, nothing else: the same grammar in all four frameworks.
// Number() alone would also take "1e3", "0x10", "Infinity" and "" (as 0).
const DECIMAL = /^[0-9]+(?:\.[0-9]+)?$/;

/** TINA4_SHUTDOWN_TIMEOUT holds a value that cannot be a shutdown budget. */
export class ShutdownConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ShutdownConfigError";
  }
}

export interface ShutdownBudget {
  timeoutSeconds: number;
  reserveSeconds: number;
  drainSeconds: number;
}

/** Trim ASCII space, tab, CR and LF only (a loop: an anchored regex here backtracks polynomially). */
function trimAsciiWhitespace(value: string): string {
  const blank = (c: string): boolean => c === " " || c === "\t" || c === "\r" || c === "\n";
  let start = 0;
  let end = value.length;
  while (start < end && blank(value[start])) start++;
  while (end > start && blank(value[end - 1])) end--;
  return value.slice(start, end);
}

/**
 * Split TINA4_SHUTDOWN_TIMEOUT into the drain and the cleanup reserve.
 * `raw` defaults to the environment; unset or blank selects 30 seconds.
 * Throws ShutdownConfigError naming the variable for anything that is not a
 * plain positive decimal number of seconds.
 */
export function resolveShutdownBudget(raw: string | null | undefined = process.env[SHUTDOWN_ENV]): ShutdownBudget {
  const text = trimAsciiWhitespace(raw ?? "");
  let timeout = DEFAULT_SHUTDOWN_TIMEOUT_SECONDS;
  if (text !== "") {
    if (!DECIMAL.test(text) || Number(text) <= 0) {
      throw new ShutdownConfigError(
        `${SHUTDOWN_ENV}=${JSON.stringify(raw)} is not valid: set it to a positive number of seconds ` +
          `(for example 30 or 7.5), or leave it unset for ${DEFAULT_SHUTDOWN_TIMEOUT_SECONDS}.`,
      );
    }
    timeout = Number(text);
  }
  const reserve = Math.min(MAX_SHUTDOWN_RESERVE_SECONDS, timeout / 4);
  return { timeoutSeconds: timeout, reserveSeconds: reserve, drainSeconds: timeout - reserve };
}

/** The drain for a knob that takes whole seconds: rounded UP, never 0. */
export function drainWholeSeconds(budget: ShutdownBudget): number {
  return Math.max(1, Math.ceil(budget.drainSeconds));
}
