/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * The TLS options a SQL Server connection opens with, shared by the MSSQL
 * adapter and the database session handler (packages/core/src/sessionHandlers),
 * so both encrypt by default and both honour the URL's `encrypt` and
 * `trustServerCertificate` options. It imports the logger directly, not the
 * core index, so the session handler can use it without an import cycle.
 */
import { Log } from "../../../core/src/logger.js";
import { isIP } from "node:net";

/**
 * The URL's `encrypt` / `trustServerCertificate` options (ADR-0113, already
 * checked to be `true` or `false`) as tedious options. An absent option leaves
 * the adapter's default in place.
 */
export function mssqlTlsFromOptions(options: Record<string, string>): Record<string, boolean> {
  const tls: Record<string, boolean> = {};
  for (const key of ["encrypt", "trustServerCertificate"]) {
    if (options[key] !== undefined) tls[key] = options[key] === "true";
  }
  return tls;
}

/** Hosts already warned about, so a pool or a reconnect logs one line. */
const uncheckedCertificate = new Set<string>();

/**
 * The TLS options one connection is opened with: encrypted unless the app says
 * `encrypt: false`.
 *
 * The adapter used to pass `encrypt: false`, which tells SQL Server this client
 * cannot encrypt at all, so the login and its password crossed the network in
 * clear text. The certificate is not checked unless the app asks for it: a stock
 * SQL Server presents one it signed itself, so checking by default would refuse
 * most servers. That is said once per host in the log.
 */
export function mssqlTlsDefaults(host: string, given: Record<string, unknown>): Record<string, unknown> {
  const tls: Record<string, unknown> = { encrypt: true, trustServerCertificate: true, ...given };
  if (tls.encrypt === false || tls.trustServerCertificate !== true) return tls;
  if (given.trustServerCertificate === undefined && !uncheckedCertificate.has(host)) {
    uncheckedCertificate.add(host);
    Log.warning(
      `SQL Server connection to ${host} is encrypted, but the server's certificate is not checked. `
      + "Set trustServerCertificate=false to check it, or true to accept it without this warning.",
    );
  }
  // tedious sends the host as the TLS server name, and Node refuses an IP address
  // there. The name is not compared with anything while the certificate is
  // unchecked, so an IP host gets a neutral one.
  if (isIP(host) !== 0 && tls.serverName === undefined) tls.serverName = "sqlserver";
  return tls;
}
