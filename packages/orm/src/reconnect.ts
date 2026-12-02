/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

import type { ConnectHook, DatabaseAdapter } from "./types.js";

/**
 * Whether a statement that hit a dropped connection is run again, once, on the
 * new one (ADR-0110, tina4-python#337). TINA4_DB_RECONNECT_RETRY=false turns
 * the silent re-run off: the connection still heals, but the caller sees the
 * error, so an app that keeps per-request session state can restore it first.
 */
export function reconnectRetryEnabled(): boolean {
  return ["true", "1", "yes", "on"].includes((process.env.TINA4_DB_RECONNECT_RETRY ?? "true").trim().toLowerCase());
}

/** Run every connect hook on `adapter`, in the order they were added. */
export async function runConnectHooks(adapter: DatabaseAdapter, hooks: readonly ConnectHook[]): Promise<void> {
  for (const hook of hooks) {
    await hook(adapter);
  }
}
