/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * Foreign key field rules (tina4: ADR-0122).
 *
 * A `foreignKey` field is indexed by default (`index: false` opts out) and gets
 * a real FOREIGN KEY constraint only with `constraint: true`. `onDelete` is
 * real only alongside the opt-in; these checks run the first time the ORM reads
 * a model's fields (registerModel, relationship wiring, createTable).
 */
import type { DatabaseAdapter, FieldDefinition } from "./types.js";
import { quoteIdentifier } from "./database.js";

/**
 * A `constraint: true` foreign key on an engine Tina4 keeps free of foreign
 * keys (Firebird; MongoDB has none at all). Thrown by createTable(), not
 * logged: a silently missing constraint means a cascade that never happens
 * (ADR-0122 decision 5).
 */
export class ForeignKeyNotSupportedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ForeignKeyNotSupportedError";
  }
}

/** The ON DELETE actions a foreign key may ask for, keyed by the normalised spelling. */
export const ON_DELETE_ACTIONS: Readonly<Record<string, string>> = {
  "cascade": "CASCADE",
  "set null": "SET NULL",
  "restrict": "RESTRICT",
  "no action": "NO ACTION",
};

/**
 * `"cascade"` / `"set_null"` / `"Set Null"` -> the SQL keyword. Any letter case,
 * `_` read as a space. Throws a RangeError naming the accepted values otherwise.
 */
export function normaliseOnDelete(value: unknown): string {
  const key = String(value).replaceAll("_", " ").toLowerCase().split(/\s+/).filter(Boolean).join(" ");
  const action = ON_DELETE_ACTIONS[key];
  if (!action) {
    throw new RangeError(
      `foreignKey onDelete=${JSON.stringify(value)} is not supported; use one of: cascade, set null, restrict, no action`,
    );
  }
  return action;
}

/**
 * Check every foreignKey field of a model's definition. Throws for an unknown
 * onDelete, for onDelete without `constraint: true` (it would be a phantom
 * cascade), and for "set null" on a required / primary key column.
 */
export function validateForeignKeyFields(model: string, fields: Record<string, FieldDefinition> | undefined): void {
  for (const [name, def] of Object.entries(fields ?? {})) {
    if (def?.type !== "foreignKey" || def.onDelete === undefined || def.onDelete === null) continue;
    if (!def.constraint) {
      throw new TypeError(
        `${model}.${name}: foreignKey onDelete needs constraint: true. Without it Tina4 relationships ` +
        "are read-side-only and emit no ON DELETE / REFERENCES clause. Add constraint: true, or enforce " +
        "referential integrity in your migration DDL instead.",
      );
    }
    let action: string;
    try {
      action = normaliseOnDelete(def.onDelete);
    } catch (e) {
      throw new RangeError(`${model}.${name}: ${(e as Error).message}`);
    }
    if (action === "SET NULL" && (def.required || def.primaryKey)) {
      throw new TypeError(
        `${model}.${name}: foreignKey onDelete "set null" cannot be used on a required (NOT NULL) ` +
        "column: the database would refuse to clear it.",
      );
    }
  }
}

/** The referenced side of a constraint: its table and its single primary key column. */
export interface ForeignKeyTarget {
  table: string;
  primaryKey: string;
}

/** What a table's foreign key fields add to its DDL (ADR-0122). */
export interface ForeignKeyPlan {
  /** Table-level `FOREIGN KEY (...) REFERENCES ... [ON DELETE ...]` clauses. */
  constraints: string[];
  /** Tables those clauses reference, other than the table itself. */
  references: string[];
  /** DB columns that get `idx_<table>_<column>`. */
  indexColumns: string[];
}

/**
 * Plan the foreign key DDL of one table: the opt-in constraints and the default
 * indexes. Throws ForeignKeyNotSupportedError for a constraint on Firebird (or
 * MongoDB, which has no foreign keys at all), and an Error for an unknown
 * referenced model or one with a composite key. `resolve` turns a referenced
 * model name into its table and key; `column` maps a field to its DB column.
 */
export function planForeignKeys(opts: {
  db: DatabaseAdapter;
  model: string;
  table: string;
  fields: Record<string, FieldDefinition>;
  column: (field: string) => string;
  resolve: (model: string) => ForeignKeyTarget | null;
}): ForeignKeyPlan {
  const { db, model, table, fields, column } = opts;
  validateForeignKeyFields(model, fields);
  const engine = (db.getDatabaseType?.() ?? "sqlite").toLowerCase();
  const plan: ForeignKeyPlan = { constraints: [], references: [], indexColumns: [] };
  for (const [name, def] of Object.entries(fields)) {
    if (def?.type !== "foreignKey") continue;
    const col = column(name);
    if (def.constraint) {
      if (engine === "firebird" || engine === "mongodb") {
        const why = engine === "firebird"
          ? "Firebird (Tina4 keeps Firebird free of foreign keys)"
          : "MongoDB (it has no foreign keys)";
        throw new ForeignKeyNotSupportedError(
          `${model}.${name}: a foreignKey with constraint: true is not supported on ${why}. ` +
          "Drop constraint: true, or enforce the relationship yourself.",
        );
      }
      const ref = String(def.references ?? "");
      const target = opts.resolve(ref);
      if (!target) {
        throw new Error(
          `${model}.${name} references unknown model '${ref}': register it with ` +
          `BaseModel.registerModel("${ref}", ${ref}) before creating ${table}.`,
        );
      }
      let action: string | null = def.onDelete === undefined || def.onDelete === null ? null : normaliseOnDelete(def.onDelete);
      if (action === "NO ACTION") action = null;               // every engine's default: no clause
      if (action === "RESTRICT" && engine === "mssql") action = "NO ACTION";  // MSSQL has no RESTRICT
      let clause = `FOREIGN KEY (${quoteIdentifier(db, col)}) REFERENCES ` +
        `${quoteIdentifier(db, target.table)} (${quoteIdentifier(db, target.primaryKey)})`;
      if (action) clause += ` ON DELETE ${action}`;
      plan.constraints.push(clause);
      if (target.table !== table) plan.references.push(target.table);
    }
    if (def.index !== false && !def.primaryKey && engine !== "mongodb") plan.indexColumns.push(col);
  }
  return plan;
}

/** The single primary key column of a field map, or a thrown Error for a composite key. */
export function singlePrimaryKey(model: string, fields: Record<string, FieldDefinition>, column: (field: string) => string): string {
  const keys = Object.entries(fields).filter(([, d]) => d?.primaryKey).map(([n]) => n);
  if (keys.length > 1) {
    throw new Error(
      `${model} has a composite primary key; a foreignKey constraint needs a single-column key.`,
    );
  }
  return column(keys[0] ?? "id");
}
