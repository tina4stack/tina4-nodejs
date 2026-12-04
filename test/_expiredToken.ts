/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * A token that has already expired, for tests.
 *
 * getToken always stamps its own exp, and a lifetime of 0 or less now means the
 * configured default lifetime, so an expired token is minted an hour in the past
 * with a one-minute lifetime. Signed exactly as getToken signs (same secret and
 * algorithm resolution), so only its expiry makes it invalid.
 */
import { getToken } from "../packages/core/src/auth.ts";

export function expiredToken(payload: Record<string, unknown>, secret?: string): string {
  const realNow = Date.now;
  const mintedAt = realNow() - 3600 * 1000;
  Date.now = () => mintedAt;
  try {
    return secret === undefined ? getToken(payload, 1) : getToken(payload, secret, 1);
  } finally {
    Date.now = realNow;
  }
}
