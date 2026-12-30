/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * What the shapes contract app's handlers share: the call counter, and clean
 * data written in the fixture's canonical form (dates as UTC to the
 * millisecond, which res.json would trim). A helper, not a suite.
 */
import { Shape } from "../packages/core/src/shapes/index.ts";

export const CALLS = { n: 0 };

export function canonicalData(value: unknown): unknown {
  if (value instanceof Shape) return canonicalData(value.toDict());
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map(canonicalData);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, canonicalData(item)]));
  }
  return value ?? null;
}
