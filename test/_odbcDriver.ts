/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * Is the ODBC DRIVER named in a DSN installed on this host?
 *
 * The driver (unixODBC + psqlodbc on CI, the psqlODBC MSI on Windows) is a host
 * install, not a service the lab can provide. When it is missing, the driver
 * manager answers IM002 ("Data source name not found and no default driver
 * specified") and no ODBC case can run here. Callers tag those cases
 * [needs:odbc-driver] so the gate excuses them on this host; CI installs the
 * driver and runs them. Any OTHER connect error is not excused: this returns
 * null and the case fails loud as before.
 */
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

/** The IM002 message when the DSN's driver is missing, else null. */
export async function odbcDriverMissing(dsn: string): Promise<string | null> {
  let odbc: { connect(dsn: string): Promise<{ close(): Promise<void> }> };
  try {
    odbc = require("odbc");
  } catch {
    return null; // no odbc package: the caller's own missing-package path reports it
  }
  try {
    const conn = await odbc.connect(dsn);
    try { await conn.close(); } catch { /* already gone */ }
    return null;
  } catch (err) {
    const e = err as { message?: string; odbcErrors?: Array<{ state?: string; message?: string }> };
    const im002 = (e.odbcErrors ?? []).find((x) => x.state === "IM002");
    return im002 ? (im002.message ?? e.message ?? "IM002") : null;
  }
}

/** The SKIP reason for a case that needs the missing driver. */
export function odbcDriverSkipReason(detail: string): string {
  return `[needs:odbc-driver] the DSN's ODBC driver is not installed on this host (IM002: ${detail})`;
}
