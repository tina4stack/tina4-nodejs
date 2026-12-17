/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

// The foreign key index name, shared by createTable() and the CLI generator
// (tina4: ADR-0122). Dependency-free so the CLI can import it without the ORM.
import { createHash } from "node:crypto";

/** PostgreSQL and Firebird cap identifiers at 63 characters (MySQL at 64). */
const MAX_INDEX_NAME = 63;

/**
 * `idx_<table>_<column>`, a dot in the table becoming `_`.
 *
 * A name past 63 characters keeps its first 54, then `_` and the first 8 hex
 * characters of the SHA-1 of the full name, so it stays unique and is spelled
 * the same by all four frameworks.
 */
export function fkIndexName(table: string, column: string): string {
  const name = `idx_${table.replaceAll(".", "_")}_${column}`;
  if (name.length <= MAX_INDEX_NAME) return name;
  const digest = createHash("sha1").update(name, "utf8").digest("hex").slice(0, 8);
  return `${name.slice(0, 54)}_${digest}`;
}

