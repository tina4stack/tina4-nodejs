/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

import type { Tina4Response } from "./types.js";

/**
 * The status a relay answers with: the upstream's own when a response may
 * carry it (200 through 599, ADR-0050), else 502 - the upstream answered with
 * something this side cannot pass on.
 */
export function relayStatus(status: number): number {
  return Number.isInteger(status) && status >= 200 && status <= 599 ? status : 502;
}

/**
 * Relay a drained upstream (proxied) response to the client UNTOUCHED: its
 * bytes, its status and its Content-Type, selected on the builder and
 * committed once by the dispatch finaliser (ADR-0050).
 *
 * The body is never parsed and re-serialised. Parsing a JSON body would round
 * an integer past 2^53, change its spacing and key order, and could now fail
 * the strict JSON rule for a body that was valid when it left the upstream.
 * An upstream Content-Type that is not a media type is relayed as
 * application/octet-stream, the type a body without one has (RFC 9110 8.3).
 * Shared by the dev-admin supervisor proxy and the feedback agent proxy so
 * both pass a backend response through identically.
 */
export async function relayUpstreamResponse(res: Tina4Response, upstream: Response): Promise<void> {
  const body = new Uint8Array(await upstream.arrayBuffer());
  const status = relayStatus(upstream.status);
  const type = upstream.headers.get("content-type");
  if (type !== null) {
    try {
      res.binary(body, status, type);
      return;
    } catch (err) {
      if (!(err instanceof TypeError)) throw err;
    }
  }
  res.binary(body, status);
}
