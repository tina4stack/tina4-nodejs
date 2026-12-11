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
import { adapterTableExists, quoteIdentifier } from "./database.js";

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

/** Why an engine refuses the constraint opt-in, or nothing when it accepts it. */
const NO_FOREIGN_KEYS: Readonly<Record<string, string>> = {
  firebird: "Firebird (Tina4 keeps Firebird free of foreign keys)",
  mongodb: "MongoDB (it has no foreign keys)",
};

/** The action written for each engine: no clause for NO ACTION, RESTRICT spelled NO ACTION on MSSQL. */
const WRITTEN_ACTION: Readonly<Record<string, string>> = { "NO ACTION": "" };
const MSSQL_WRITTEN_ACTION: Readonly<Record<string, string>> = { ...WRITTEN_ACTION, "RESTRICT": "NO ACTION" };

const isForeignKey = (def: FieldDefinition | undefined): def is FieldDefinition => def?.type === "foreignKey";
const hasOnDelete = (def: FieldDefinition): boolean => def.onDelete !== undefined && def.onDelete !== null;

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

/** The SQL action of one field's onDelete, prefixed with where it was declared. */
function declaredAction(where: string, def: FieldDefinition): string {
  try {
    return normaliseOnDelete(def.onDelete);
  } catch (e) {
    throw new RangeError(`${where}: ${(e as Error).message}`);
  }
}

/** Throw when one foreignKey field's onDelete cannot be honoured. */
function validateOnDelete(where: string, def: FieldDefinition): void {
  if (!def.constraint) {
    throw new TypeError(
      `${where}: foreignKey onDelete needs constraint: true. Without it Tina4 relationships ` +
      "are read-side-only and emit no ON DELETE / REFERENCES clause. Add constraint: true, or enforce " +
      "referential integrity in your migration DDL instead.",
    );
  }
  const clearsColumn = declaredAction(where, def) === "SET NULL";
  if (clearsColumn && (def.required || def.primaryKey)) {
    throw new TypeError(
      `${where}: foreignKey onDelete "set null" cannot be used on a required (NOT NULL) ` +
      "column: the database would refuse to clear it.",
    );
  }
}

/**
 * Check every foreignKey field of a model's definition. Throws for an unknown
 * onDelete, for onDelete without `constraint: true` (it would be a phantom
 * cascade), and for "set null" on a required / primary key column.
 */
export function validateForeignKeyFields(model: string, fields: Record<string, FieldDefinition> | undefined): void {
  for (const [name, def] of Object.entries(fields ?? {})) {
    if (isForeignKey(def) && hasOnDelete(def)) validateOnDelete(`${model}.${name}`, def);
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

/** What planForeignKeys needs to know about one table. */
export interface ForeignKeyPlanInput {
  db: DatabaseAdapter;
  model: string;
  table: string;
  fields: Record<string, FieldDefinition>;
  /** Maps a field to its DB column. */
  column: (field: string) => string;
  /** Turns a referenced model name into its table and key, or null when unknown. */
  resolve: (model: string) => ForeignKeyTarget | null;
}

const engineOf = (db: DatabaseAdapter): string => (db.getDatabaseType?.() ?? "sqlite").toLowerCase();

/** Throw ForeignKeyNotSupportedError when the engine refuses the constraint opt-in. */
function requireForeignKeySupport(engine: string, where: string): void {
  const why = NO_FOREIGN_KEYS[engine];
  if (!why) return;
  throw new ForeignKeyNotSupportedError(
    `${where}: a foreignKey with constraint: true is not supported on ${why}. ` +
    "Drop constraint: true, or enforce the relationship yourself.",
  );
}

/** The referenced model's table and key, or a thrown Error naming the unregistered model. */
function referencedTarget(input: ForeignKeyPlanInput, where: string, def: FieldDefinition): ForeignKeyTarget {
  const ref = String(def.references ?? "");
  const target = input.resolve(ref);
  if (target) return target;
  throw new Error(
    `${where} references unknown model '${ref}': register it with ` +
    `BaseModel.registerModel("${ref}", ${ref}) before creating ${input.table}.`,
  );
}

/** ` ON DELETE <ACTION>`, or "" for the engine default (NO ACTION). */
function onDeleteClause(engine: string, def: FieldDefinition): string {
  if (!hasOnDelete(def)) return "";
  const action = normaliseOnDelete(def.onDelete);
  const written = (engine === "mssql" ? MSSQL_WRITTEN_ACTION : WRITTEN_ACTION)[action] ?? action;
  return written ? ` ON DELETE ${written}` : "";
}

/** Add one opted-in field's FOREIGN KEY clause (and the table it needs) to the plan. */
function planConstraint(input: ForeignKeyPlanInput, plan: ForeignKeyPlan, name: string, def: FieldDefinition): void {
  const where = `${input.model}.${name}`;
  const engine = engineOf(input.db);
  requireForeignKeySupport(engine, where);
  const target = referencedTarget(input, where, def);
  const q = (id: string): string => quoteIdentifier(input.db, id);
  plan.constraints.push(
    `FOREIGN KEY (${q(input.column(name))}) REFERENCES ${q(target.table)} (${q(target.primaryKey)})` +
    onDeleteClause(engine, def),
  );
  if (target.table !== input.table) plan.references.push(target.table);
}

/** True when the field's column gets the default idx_<table>_<column>. */
function wantsIndex(engine: string, def: FieldDefinition): boolean {
  return def.index !== false && !def.primaryKey && engine !== "mongodb";
}

/**
 * Plan the foreign key DDL of one table: the opt-in constraints and the default
 * indexes. Throws ForeignKeyNotSupportedError for a constraint on Firebird (or
 * MongoDB, which has no foreign keys at all), and an Error for an unknown
 * referenced model or one with a composite key.
 */
export function planForeignKeys(input: ForeignKeyPlanInput): ForeignKeyPlan {
  validateForeignKeyFields(input.model, input.fields);
  const engine = engineOf(input.db);
  const plan: ForeignKeyPlan = { constraints: [], references: [], indexColumns: [] };
  for (const [name, def] of Object.entries(input.fields)) {
    if (!isForeignKey(def)) continue;
    if (def.constraint) planConstraint(input, plan, name, def);
    if (wantsIndex(engine, def)) plan.indexColumns.push(input.column(name));
  }
  return plan;
}

/**
 * The tables a plan's constraints reference that do not exist yet. A REFERENCES
 * to a missing table fails the CREATE on PostgreSQL/MySQL/MSSQL and only fails
 * later, on the first insert, on SQLite, so createTable() checks first.
 */
export async function missingReferencedTables(db: DatabaseAdapter, plan: ForeignKeyPlan): Promise<string[]> {
  const missing: string[] = [];
  for (const ref of plan.references) {
    if (!(await adapterTableExists(db, ref))) missing.push(ref);
  }
  return missing;
}

/** The reason a table is not created while the tables it references are missing. */
export function missingTablesMessage(missing: string[]): string {
  return `it references ${missing.join(", ")}, which does not exist yet. ` +
    "Create the referenced model's table first (parents before children).";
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
