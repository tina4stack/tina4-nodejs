/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

import { Log } from "./logger.js";

/** TINA4_SESSION_TTL when it is unset, blank or not usable. */
export const DEFAULT_SESSION_TTL = 3600;

const warned = new Set<string>();

/**
 * The session lifetime in seconds, from TINA4_SESSION_TTL. The one reader of
 * the setting, so the stored deadline and the cookie never disagree:
 *
 *  - unset or blank: 3600;
 *  - a whole number of zero or more: that many seconds. 0 means the session
 *    never expires: the record keeps no deadline and the cookie carries no
 *    Max-Age, so the browser keeps it until it closes;
 *  - anything else (-1, abc, 1e3, 12.5): 3600, with one warning naming the
 *    setting. parseInt used to turn these into Max-Age=-1, Max-Age=NaN,
 *    Max-Age=1 and Max-Age=12.
 */
export function sessionTtl(): number {
  const raw = process.env.TINA4_SESSION_TTL;
  if (raw === undefined || raw.trim() === "") return DEFAULT_SESSION_TTL;
  const value = raw.trim();
  if (/^\d+$/.test(value)) return Number(value);
  if (!warned.has(raw)) {
    warned.add(raw);
    try {
      Log.warning(`TINA4_SESSION_TTL=${JSON.stringify(raw)} is not a whole number of seconds (0 or more); using ${DEFAULT_SESSION_TTL}`);
    } catch {
      // Logging must never break a request.
    }
  }
  return DEFAULT_SESSION_TTL;
}
