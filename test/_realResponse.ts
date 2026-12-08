/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * A REAL response builder (createResponse) over a real node:http
 * ServerResponse, for suites that call a stage or a handler directly and read
 * what it selected. Since ADR-0050 a helper only selects; nothing is written
 * until the dispatch finaliser commits, so the builder's own readers
 * (getStatus, getHeader, getBody) are the truth here, not a captured socket.
 * Nothing is faked: the ServerResponse is Node's, it is simply never committed.
 */
import http from "node:http";
import net from "node:net";
import { createResponse } from "../packages/core/src/response.ts";
import type { Tina4Response } from "../packages/core/src/types.ts";

export function realResponse(): Tina4Response {
  const raw = new http.ServerResponse(new http.IncomingMessage(new net.Socket()));
  return createResponse(raw);
}
