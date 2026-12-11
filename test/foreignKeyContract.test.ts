/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * ADR-0122 - foreign key columns are indexed by default; the constraint is opt-in.
 *
 * Shared fixture: tina4-documentation/plan/v3/fixtures/foreign_key_contract.json
 * (parity with tina4-python/tests/test_foreign_key_contract.py; the case names
 * are carried verbatim).
 *
 * Every engine case runs against the REAL engines the TINA4_TEST_* variables
 * name (a SQLite file, PostgreSQL, MySQL, MSSQL, Firebird). An index or a
 * constraint is proven by reading the engine's own catalogue and by the
 * engine's own refusal of an orphan insert or a restricted delete - never by
 * matching DDL text. The generator cases run the real CLI in a throwaway
 * project and apply what it wrote with the real migration runner. No mocks.
 *
 * Under TINA4_REQUIRE_SERVICES a missing PostgreSQL / MySQL / MSSQL / Firebird
 * coordinate is reported as a [needs:<engine>] skip, which the runner's gate
 * turns into a failure.
 *
 * Run with: npx tsx test/foreignKeyContract.test.ts
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import * as orm from "../packages/orm/src/index.ts";
import { BaseModel, Database, migrate, syncModels } from "../packages/orm/src/index.ts";
import { fkIndexName } from "../packages/orm/src/fkIndexName.ts";
import { TSX_CLI } from "./_portableSpawn.ts";
import { exitOnceDrained } from "../packages/core/src/server.ts";

const repoRoot = resolve(import.meta.dirname, "..");
const cliBin = join(repoRoot, "packages/cli/src/bin.ts");

let pass = 0;
let fail = 0;
let skipped = 0;

function check(name: string, condition: boolean, detail = ""): void {
  if (condition) {
    pass++;
    console.log(`  \x1b[32mPASS\x1b[0m ${name}`);
  } else {
    fail++;
    console.log(`  \x1b[31mFAIL\x1b[0m ${name} ${detail}`);
  }
}

function skip(name: string, reason: string): void {
  skipped++;
  console.log(`  \x1b[33mSKIP\x1b[0m ${name} - ${reason}`);
}

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

// ── Models (unique names so the model registry never collides) ──────────────
const PK = { type: "integer", primaryKey: true, autoIncrement: true } as const;

class FkcParent extends BaseModel {
  static tableName = "fkc_parent";
  static fields = { id: PK, name: { type: "string" } } as Record<string, orm.FieldDefinition>;
}
class FkcPlain extends BaseModel {
  static tableName = "fkc_plain";
  static fields = {
    id: PK, parent_id: { type: "foreignKey", references: "FkcParent", relatedName: "fkc_plains" },
  } as Record<string, orm.FieldDefinition>;
}
class FkcNoIndex extends BaseModel {
  static tableName = "fkc_noindex";
  static fields = {
    id: PK, parent_id: { type: "foreignKey", references: "FkcParent", relatedName: "fkc_noindexes", index: false },
  } as Record<string, orm.FieldDefinition>;
}
class FkcCascade extends BaseModel {
  static tableName = "fkc_cascade";
  static fields = {
    id: PK,
    parent_id: { type: "foreignKey", references: "FkcParent", relatedName: "fkc_cascades", constraint: true, onDelete: "cascade" },
  } as Record<string, orm.FieldDefinition>;
}
class FkcSetNull extends BaseModel {
  static tableName = "fkc_setnull";
  static fields = {
    id: PK,
    parent_id: { type: "foreignKey", references: "FkcParent", relatedName: "fkc_setnulls", constraint: true, onDelete: "set null" },
  } as Record<string, orm.FieldDefinition>;
}
class FkcRestrict extends BaseModel {
  static tableName = "fkc_restrict";
  static fields = {
    id: PK,
    parent_id: { type: "foreignKey", references: "FkcParent", relatedName: "fkc_restricts", constraint: true, onDelete: "restrict" },
  } as Record<string, orm.FieldDefinition>;
}
class FkcNoAction extends BaseModel {
  static tableName = "fkc_noaction";
  static fields = {
    id: PK, parent_id: { type: "foreignKey", references: "FkcParent", relatedName: "fkc_noactions", constraint: true },
  } as Record<string, orm.FieldDefinition>;
}
class FkcGhost extends BaseModel {
  static tableName = "fkc_ghost";
  static fields = { id: PK } as Record<string, orm.FieldDefinition>;
}
class FkcGhostChild extends BaseModel {
  static tableName = "fkc_ghost_child";
  static fields = {
    id: PK, ghost_id: { type: "foreignKey", references: "FkcGhost", relatedName: "fkc_ghost_children", constraint: true },
  } as Record<string, orm.FieldDefinition>;
}

const MODELS: Record<string, typeof BaseModel> = {
  FkcParent, FkcPlain, FkcNoIndex, FkcCascade, FkcSetNull, FkcRestrict, FkcNoAction, FkcGhost, FkcGhostChild,
};
for (const [name, model] of Object.entries(MODELS)) BaseModel.registerModel(name, model);

const CHILDREN = ["fkc_plain", "fkc_noindex", "fkc_cascade", "fkc_setnull", "fkc_restrict",
  "fkc_noaction", "fkc_ghost_child", "fkc_book", "fkc_mig"];
const PARENTS = ["fkc_parent", "fkc_ghost", "fkc_author"];

// ── Engines ─────────────────────────────────────────────────────────────────
type Engine = "sqlite" | "postgres" | "mysql" | "mssql" | "firebird";
const ALL_ENGINES: Engine[] = ["sqlite", "postgres", "mysql", "mssql", "firebird"];
// --engine=<name> runs one engine only: CI's firebird job uses --engine=firebird,
// because Firebird is not provisioned in the main test job (by design, see
// test/_serviceGate.ts) and would only ever skip there.
const engineArg = process.argv.find((arg) => arg.startsWith("--engine="))?.slice("--engine=".length);
if (engineArg !== undefined && !ALL_ENGINES.includes(engineArg as Engine)) throw new Error(`Unknown engine: ${engineArg}`);
const ENGINES: Engine[] = engineArg === undefined ? ALL_ENGINES : [engineArg as Engine];
const URL_VARS: Record<Exclude<Engine, "sqlite">, string> = {
  postgres: "TINA4_TEST_PG_URL", mysql: "TINA4_TEST_MYSQL_URL",
  mssql: "TINA4_TEST_MSSQL_URL", firebird: "TINA4_TEST_FIREBIRD_URL",
};

const workDir = mkdtempSync(join(tmpdir(), "tina4-fkc-"));

function engineUrl(engine: Engine): string {
  if (engine === "sqlite") return `sqlite:///${join(workDir, "fkc.db").replace(/\\/g, "/")}`;
  return (process.env[URL_VARS[engine]] ?? "").trim();
}

async function run(db: Database, sql: string, params: unknown[] = []): Promise<boolean> {
  try {
    await db.execute(sql, params);
    return true;
  } catch {
    return false;
  }
}

async function rows(db: Database, sql: string, params: unknown[] = []): Promise<Record<string, unknown>[]> {
  const result = (await db.execute(sql, params)) as { records?: Record<string, unknown>[] };
  return result?.records ?? [];
}

const first = (row: Record<string, unknown>): unknown => Object.values(row)[0];

async function dropAll(db: Database, engine: Engine): Promise<void> {
  for (const table of [...CHILDREN, ...PARENTS]) {
    if (await db.tableExists(table)) await run(db, `DROP TABLE ${table}`);
  }
  if (engine === "firebird") {
    // A Firebird auto-increment key leaves its generator behind its table.
    for (const table of PARENTS.concat(CHILDREN)) {
      const seq = `GEN_${table}_ID`.toUpperCase();
      const found = await rows(db, "SELECT COUNT(*) AS n FROM RDB$GENERATORS WHERE RDB$GENERATOR_NAME = ?", [seq]);
      if (Number(first(found[0] ?? {}) ?? 0) > 0) await run(db, `DROP SEQUENCE "${seq}"`);
    }
  }
  if (await db.tableExists("tina4_migration")) {
    await run(db, "DELETE FROM tina4_migration WHERE migration_name LIKE ?", ["%fkc_%"]);
  }
}

/** Index names on table(column), read from the engine's catalogue. */
async function indexesOn(db: Database, engine: Engine, table: string, column: string): Promise<string[]> {
  let found: Record<string, unknown>[];
  if (engine === "sqlite") {
    found = await rows(db,
      "SELECT il.name AS n FROM pragma_index_list(?) il JOIN pragma_index_info(il.name) ii WHERE ii.name = ?",
      [table, column]);
  } else if (engine === "postgres") {
    found = await rows(db,
      "SELECT i.relname AS n FROM pg_index x JOIN pg_class i ON i.oid = x.indexrelid " +
      "JOIN pg_class t ON t.oid = x.indrelid JOIN pg_attribute a ON a.attrelid = t.oid " +
      "AND a.attnum = ANY(x.indkey) WHERE t.relname = ? AND a.attname = ? " +
      "AND t.relnamespace = to_regnamespace(current_schema())::oid", [table, column]);
  } else if (engine === "mysql") {
    found = await rows(db,
      "SELECT index_name AS n FROM information_schema.statistics WHERE " +
      "table_schema = DATABASE() AND table_name = ? AND column_name = ?", [table, column]);
  } else if (engine === "mssql") {
    found = await rows(db,
      "SELECT i.name AS n FROM sys.indexes i JOIN sys.index_columns ic ON " +
      "ic.object_id = i.object_id AND ic.index_id = i.index_id JOIN sys.columns c ON " +
      "c.object_id = ic.object_id AND c.column_id = ic.column_id " +
      "WHERE i.object_id = OBJECT_ID(?) AND c.name = ?", [table, column]);
  } else {
    found = await rows(db,
      "SELECT TRIM(s.RDB$INDEX_NAME) AS n FROM RDB$INDEX_SEGMENTS s JOIN RDB$INDICES i " +
      "ON i.RDB$INDEX_NAME = s.RDB$INDEX_NAME WHERE i.RDB$RELATION_NAME = ? " +
      "AND TRIM(s.RDB$FIELD_NAME) = ?", [table.toUpperCase(), column.toUpperCase()]);
  }
  return found.map((r) => String(first(r)).trim().toLowerCase()).sort();
}

/** ON DELETE rule of every FOREIGN KEY on table, from the engine's catalogue. */
async function fkDeleteRules(db: Database, engine: Engine, table: string): Promise<string[]> {
  let found: Record<string, unknown>[];
  if (engine === "sqlite") {
    found = await rows(db, "SELECT on_delete AS r FROM pragma_foreign_key_list(?)", [table]);
  } else if (engine === "firebird") {
    found = await rows(db,
      "SELECT TRIM(rc.RDB$DELETE_RULE) AS r FROM RDB$RELATION_CONSTRAINTS c " +
      "JOIN RDB$REF_CONSTRAINTS rc ON rc.RDB$CONSTRAINT_NAME = c.RDB$CONSTRAINT_NAME " +
      "WHERE c.RDB$RELATION_NAME = ? AND c.RDB$CONSTRAINT_TYPE = 'FOREIGN KEY'", [table.toUpperCase()]);
  } else {
    const scope = { postgres: "current_schema()", mysql: "DATABASE()", mssql: "SCHEMA_NAME()" }[engine];
    found = await rows(db,
      "SELECT rc.delete_rule AS r FROM information_schema.referential_constraints rc " +
      "JOIN information_schema.table_constraints tc ON tc.constraint_name = rc.constraint_name " +
      "AND tc.constraint_schema = rc.constraint_schema WHERE tc.table_name = ? " +
      `AND tc.constraint_type = 'FOREIGN KEY' AND tc.table_schema = ${scope}`, [table]);
  }
  return found.map((r) => String(first(r)).trim().toUpperCase());
}

async function count(db: Database, table: string, where = "1=1", params: unknown[] = []): Promise<number> {
  const found = await rows(db, `SELECT COUNT(*) AS c FROM ${table} WHERE ${where}`, params);
  return Number(first(found[0] ?? {}) ?? -1);
}

/** True when the engine accepted the row, false when it refused it. */
async function saved(model: BaseModel): Promise<boolean> {
  try {
    return Boolean(await model.save());
  } catch {
    return false;
  }
}

async function parentRow(name = "p"): Promise<number> {
  const parent = new FkcParent({ name }) as BaseModel & { id: number };
  if (!(await saved(parent))) throw new Error("the parent row was refused");
  return Number(parent.id);
}

async function withChildren(model: typeof BaseModel, n = 2): Promise<number> {
  await FkcParent.createTable();
  if ((await model.createTable()) !== true) throw new Error(`${model.name}.createTable() did not return true`);
  const id = await parentRow();
  for (let i = 0; i < n; i++) {
    if (!(await saved(new (model as any)({ parent_id: id })))) throw new Error("a child row was refused");
  }
  return id;
}

/** Run one engine case; an exception is that case's failure, never the file's. */
async function engineCase(name: string, engine: Engine, body: () => Promise<[boolean, string]>): Promise<void> {
  try {
    const [ok, detail] = await body();
    check(`${name} [${engine}]`, ok, detail);
  } catch (e) {
    check(`${name} [${engine}]`, false, `threw: ${(e as Error).message}`);
  }
}

// ── The real CLI in a throwaway project ─────────────────────────────────────
function generate(project: string, model: string, fields: string): { status: number | null; output: string } {
  mkdirSync(project, { recursive: true });
  const out = spawnSync(process.execPath, [TSX_CLI, cliBin, "generate", "model", model, "--fields", fields], {
    cwd: project, encoding: "utf-8", env: { ...process.env, TINA4_NO_BROWSER: "true" }, timeout: 120_000,
  });
  return { status: out.status, output: `${out.stdout ?? ""}${out.stderr ?? ""}` };
}

const plainProject = join(workDir, "plain");
const actionProject = join(workDir, "action");
const restrictProject = join(workDir, "restrict");
const warnProject = join(workDir, "warn");
const badProject = join(workDir, "bad");

const gen = {
  warn: generate(warnProject, "FkcBook", "title:string,author_id:fk:FkcAuthor"),
  plainAuthor: generate(plainProject, "FkcAuthor", "name:string"),
  plainBook: generate(plainProject, "FkcBook", "title:string,author_id:fk:FkcAuthor"),
  actionAuthor: generate(actionProject, "FkcAuthor", "name:string"),
  actionBook: generate(actionProject, "FkcBook", "title:string,author_id:fk:FkcAuthor:cascade"),
  restrictAuthor: generate(restrictProject, "FkcAuthor", "name:string"),
  restrictBook: generate(restrictProject, "FkcBook", "title:string,author_id:fk:FkcAuthor:RESTRICT"),
  bad: generate(badProject, "FkcBad", "author_id:fk:FkcAuthor:explode"),
};

function readModel(project: string, model: string): string {
  const path = join(project, "src", "models", `${model}.ts`);
  return existsSync(path) ? readFileSync(path, "utf-8") : "";
}

/** Apply a generated project's migrations with the real runner on the bound engine. */
async function applyMigrations(project: string): Promise<number> {
  const result = await migrate(undefined, { migrationsDir: join(project, "migrations") });
  if (result.failed.length) throw new Error(`migration failed: ${result.failed.join(", ")}`);
  return result.applied.length;
}

// ── fk-on-delete-validation (the definition raises, no engine needed) ────────
/** The error a model definition raises when the ORM first reads it, or null. */
async function definitionError(name: string, field: Record<string, unknown>): Promise<Error | null> {
  const Model = class extends BaseModel {
    static tableName = `fkc_${name.toLowerCase()}`;
    static fields = { id: PK, parent_id: { type: "foreignKey", references: "FkcParent", ...field } } as Record<string, orm.FieldDefinition>;
  };
  Object.defineProperty(Model, "name", { value: name });
  try {
    BaseModel.registerModel(name, Model);
    return null;
  } catch (e) {
    return e as Error;
  }
}

async function validationCases(): Promise<void> {
  {
    const err = await definitionError("FkcExplode", { constraint: true, onDelete: "explode" });
    let accepted = true;
    let i = 0;
    for (const spelling of ["CASCADE", "set_null", "Set Null", "restrict", "no_action", "No Action"]) {
      if (await definitionError(`FkcSpelling${i++}`, { constraint: true, onDelete: spelling })) accepted = false;
    }
    check("unknown_on_delete_raises_at_definition",
      err instanceof Error && err.message.includes("cascade, set null, restrict, no action")
        && !("FkcExplode" in BaseModel._modelRegistry) && accepted,
      `err=${err?.message} accepted=${accepted}`);
  }
  {
    const err = await definitionError("FkcPhantom", { onDelete: "cascade" });
    check("on_delete_without_constraint_raises",
      err instanceof Error && err.message.includes("read-side-only"), `err=${err?.message}`);
  }
  {
    const err = await definitionError("FkcRequiredNull", { constraint: true, onDelete: "set null", required: true });
    const okCascade = await definitionError("FkcRequiredCascade", { constraint: true, onDelete: "cascade", required: true });
    check("set_null_on_required_column_raises",
      err instanceof Error && /set null/i.test(err.message) && okCascade === null,
      `err=${err?.message} cascade=${okCascade?.message}`);
  }
  {
    // createTable() reads the definition too: an unregistered model is refused there.
    const Model = class extends BaseModel {
      static tableName = "fkc_never";
      static fields = { id: PK, parent_id: { type: "foreignKey", references: "FkcParent", onDelete: "cascade" } } as Record<string, orm.FieldDefinition>;
    };
    let err: Error | null = null;
    try { await Model.createTable(); } catch (e) { err = e as Error; }
    check("on_delete_without_constraint_raises (createTable)",
      err instanceof Error && err.message.includes("read-side-only"), `err=${err?.message}`);
  }
}

// ── the index name (a pure function, no engine) ─────────────────────────────
function indexNameCases(): void {
  // The long name is pinned to the value tina4-python's fk_index_name() gives
  // for the same input, so all four frameworks name the same index.
  const long = fkIndexName("app.a_very_long_table_name_for_the_foreign_key_contract_checks", "parent_id");
  check("fk_column_is_indexed_by_default (index name)",
    fkIndexName("app.posts", "author_id") === "idx_app_posts_author_id"
      && long === "idx_app_a_very_long_table_name_for_the_foreign_key_con_dd0c08ef" && long.length === 63,
    `short=${fkIndexName("app.posts", "author_id")} long=${long}`);
}

// ── generator cases that need no engine ─────────────────────────────────────
function generatorFileCases(): void {
  const book = readModel(plainProject, "FkcBook");
  check("generated_fk_migration_indexes_without_constraint (model file)",
    gen.plainBook.status === 0 && book.includes('author_id: { type: "foreignKey" as const, references: "FkcAuthor" }'),
    `status=${gen.plainBook.status} model=${book}`);
  check("generated_fk_migration_indexes_without_constraint (warns when the parent has no migration)",
    gen.warn.output.includes("no migration creates it yet") && !gen.plainBook.output.includes("no migration creates it yet"),
    `warn=${gen.warn.output} plain=${gen.plainBook.output}`);
  const action = readModel(actionProject, "FkcBook");
  check("generated_fk_migration_with_action_adds_constraint (model file)",
    gen.actionBook.status === 0
      && action.includes('author_id: { type: "foreignKey" as const, references: "FkcAuthor", constraint: true, onDelete: "cascade" }'),
    `status=${gen.actionBook.status} model=${action}`);
  const migrations = join(badProject, "migrations");
  check("generated_fk_with_unknown_action_writes_nothing",
    gen.bad.status !== 0 && gen.bad.output.includes("unknown foreign key action 'explode'")
      && !existsSync(join(badProject, "src", "models", "FkcBad.ts"))
      && (!existsSync(migrations) || readdirSync(migrations).length === 0),
    `status=${gen.bad.status} output=${gen.bad.output}`);
}

// ── engine cases ────────────────────────────────────────────────────────────
async function engineCases(engine: Engine, db: Database): Promise<void> {
  const constraintEngine = engine !== "firebird";

  // fk-index-by-default
  await dropAll(db, engine);
  await engineCase("fk_column_is_indexed_by_default", engine, async () => {
    const a = await FkcParent.createTable();
    const b = await FkcPlain.createTable();
    const idx = await indexesOn(db, engine, "fkc_plain", "parent_id");
    return [a === true && b === true && same(idx, ["idx_fkc_plain_parent_id"]), `create=${a}/${b} indexes=${JSON.stringify(idx)}`];
  });

  await dropAll(db, engine);
  await engineCase("index_false_creates_no_index", engine, async () => {
    await FkcParent.createTable();
    const b = await FkcNoIndex.createTable();
    const exists = await db.tableExists("fkc_noindex");
    const idx = await indexesOn(db, engine, "fkc_noindex", "parent_id");
    return [b === true && exists && same(idx, []), `create=${b} exists=${exists} indexes=${JSON.stringify(idx)}`];
  });

  await dropAll(db, engine);
  await engineCase("create_index_if_not_exists_is_idempotent_in_migrations", engine, async () => {
    const folder = join(workDir, `migrations_${engine}`);
    mkdirSync(folder, { recursive: true });
    const stamp = `${Date.now()}${ENGINES.indexOf(engine)}`;
    const indexSql = "CREATE INDEX IF NOT EXISTS idx_fkc_mig_parent_id ON fkc_mig (parent_id);\n";
    writeFileSync(join(folder, `${stamp}1_fkc_mig_table.sql`),
      "CREATE TABLE fkc_mig (id INTEGER PRIMARY KEY AUTOINCREMENT, parent_id INTEGER);\n" + indexSql);
    writeFileSync(join(folder, `${stamp}2_fkc_mig_again.sql`), indexSql);
    const result = await migrate(undefined, { migrationsDir: folder });
    const idx = await indexesOn(db, engine, "fkc_mig", "parent_id");
    return [result.applied.length === 2 && result.failed.length === 0 && same(idx, ["idx_fkc_mig_parent_id"]),
      `applied=${JSON.stringify(result.applied)} failed=${JSON.stringify(result.failed)} indexes=${JSON.stringify(idx)}`];
  });

  // fk-constraint-opt-in
  await dropAll(db, engine);
  await engineCase("default_field_emits_no_constraint", engine, async () => {
    await FkcParent.createTable();
    await FkcPlain.createTable();
    const rules = await fkDeleteRules(db, engine, "fkc_plain");
    // The engine accepts an orphan: nothing references fkc_parent.
    const orphan = await saved(new (FkcPlain as any)({ parent_id: 999999 }));
    const n = await count(db, "fkc_plain", "parent_id = ?", [999999]);
    return [same(rules, []) && orphan && n === 1, `rules=${JSON.stringify(rules)} orphan=${orphan} count=${n}`];
  });

  if (constraintEngine) {
    await dropAll(db, engine);
    await engineCase("opted_in_constraint_refuses_orphan_insert", engine, async () => {
      await FkcParent.createTable();
      const made = await FkcCascade.createTable();
      const rules = await fkDeleteRules(db, engine, "fkc_cascade");
      const orphan = await saved(new (FkcCascade as any)({ parent_id: 999999 }));
      const none = await count(db, "fkc_cascade");
      const id = await parentRow();
      const real = await saved(new (FkcCascade as any)({ parent_id: id }));
      const one = await count(db, "fkc_cascade", "parent_id = ?", [id]);
      return [made === true && same(rules, ["CASCADE"]) && orphan === false && none === 0 && real && one === 1,
        `made=${made} rules=${JSON.stringify(rules)} orphan=${orphan} none=${none} real=${real} one=${one}`];
    });

    await dropAll(db, engine);
    await engineCase("on_delete_cascade_deletes_children", engine, async () => {
      const id = await withChildren(FkcCascade);
      const deleted = await run(db, "DELETE FROM fkc_parent WHERE id = ?", [id]);
      const left = await count(db, "fkc_cascade");
      return [deleted && left === 0, `deleted=${deleted} children left=${left}`];
    });

    await dropAll(db, engine);
    await engineCase("on_delete_set_null_clears_the_reference", engine, async () => {
      const id = await withChildren(FkcSetNull);
      const rules = await fkDeleteRules(db, engine, "fkc_setnull");
      const deleted = await run(db, "DELETE FROM fkc_parent WHERE id = ?", [id]);
      const all = await count(db, "fkc_setnull");
      const nulls = await count(db, "fkc_setnull", "parent_id IS NULL");
      return [same(rules, ["SET NULL"]) && deleted && all === 2 && nulls === 2,
        `rules=${JSON.stringify(rules)} deleted=${deleted} rows=${all} nulls=${nulls}`];
    });

    await dropAll(db, engine);
    await engineCase("on_delete_restrict_refuses_parent_delete", engine, async () => {
      const id = await withChildren(FkcRestrict);
      const rules = await fkDeleteRules(db, engine, "fkc_restrict");
      // MSSQL has no RESTRICT; Tina4 writes NO ACTION, which it checks at once.
      const want = engine === "mssql" ? ["NO ACTION"] : ["RESTRICT"];
      const deleted = await run(db, "DELETE FROM fkc_parent WHERE id = ?", [id]);
      const parents = await count(db, "fkc_parent", "id = ?", [id]);
      const children = await count(db, "fkc_restrict", "parent_id = ?", [id]);
      return [same(rules, want) && deleted === false && parents === 1 && children === 2,
        `rules=${JSON.stringify(rules)} deleted=${deleted} parents=${parents} children=${children}`];
    });

    await dropAll(db, engine);
    await engineCase("on_delete_default_no_action_refuses_parent_delete", engine, async () => {
      const id = await withChildren(FkcNoAction);
      const rules = await fkDeleteRules(db, engine, "fkc_noaction");
      const deleted = await run(db, "DELETE FROM fkc_parent WHERE id = ?", [id]);
      const parents = await count(db, "fkc_parent", "id = ?", [id]);
      const children = await count(db, "fkc_noaction", "parent_id = ?", [id]);
      return [same(rules, ["NO ACTION"]) && deleted === false && parents === 1 && children === 2,
        `rules=${JSON.stringify(rules)} deleted=${deleted} parents=${parents} children=${children}`];
    });

    await dropAll(db, engine);
    await engineCase("missing_referenced_table_fails_clearly", engine, async () => {
      const ghostBefore = await db.tableExists("fkc_ghost");
      const refused = await FkcGhostChild.createTable();
      const childMade = await db.tableExists("fkc_ghost_child");
      // Parents first, and it works.
      const parent = await FkcGhost.createTable();
      const child = await FkcGhostChild.createTable();
      const rules = await fkDeleteRules(db, engine, "fkc_ghost_child");
      return [!ghostBefore && refused === false && !childMade && parent === true && child === true && same(rules, ["NO ACTION"]),
        `ghostBefore=${ghostBefore} refused=${refused} childMade=${childMade} parent=${parent} child=${child} rules=${JSON.stringify(rules)}`];
    });
  }

  if (engine === "mysql") {
    await dropAll(db, engine);
    await engineCase("mysql_constraint_leaves_exactly_one_index", engine, async () => {
      await FkcParent.createTable();
      await FkcCascade.createTable();
      const rules = await fkDeleteRules(db, engine, "fkc_cascade");
      // InnoDB made its own index for the constraint; it drops it once ours exists.
      const idx = await indexesOn(db, engine, "fkc_cascade", "parent_id");
      return [same(rules, ["CASCADE"]) && same(idx, ["idx_fkc_cascade_parent_id"]),
        `rules=${JSON.stringify(rules)} indexes=${JSON.stringify(idx)}`];
    });
  }

  if (engine === "firebird") {
    await dropAll(db, engine);
    await engineCase("firebird_constraint_raises_at_create_table", engine, async () => {
      await FkcParent.createTable();
      let err: Error | null = null;
      try { await FkcCascade.createTable(); } catch (e) { err = e as Error; }
      const created = await db.tableExists("fkc_cascade");
      // Raised before the table-exists check: an existing table changes nothing.
      await db.execute("CREATE TABLE fkc_cascade (id INTEGER NOT NULL PRIMARY KEY, parent_id INTEGER)");
      let again: Error | null = null;
      try { await FkcCascade.createTable(); } catch (e) { again = e as Error; }
      // The index still applies on Firebird without the constraint.
      const plain = await FkcPlain.createTable();
      const idx = await indexesOn(db, engine, "fkc_plain", "parent_id");
      return [err instanceof orm.ForeignKeyNotSupportedError && err.message.includes("Firebird") && !created
          && again instanceof orm.ForeignKeyNotSupportedError && plain === true && same(idx, ["idx_fkc_plain_parent_id"]),
        `err=${err?.name}:${err?.message} created=${created} again=${again?.name} plain=${plain} indexes=${JSON.stringify(idx)}`];
    });
  }

  // Node's third DDL path: server boot's syncModels() creates discovered models'
  // tables. It applies the same rules, parents first, whatever the order found.
  await dropAll(db, engine);
  await engineCase("sync_models_applies_the_same_foreign_key_rules", engine, async () => {
    const discovered = (models: Array<typeof BaseModel>) => models.map((m) => ({
      definition: { tableName: m.tableName, className: m.name, fields: m.fields },
      filePath: "", modelClass: m,
    }));
    await syncModels(discovered([FkcCascade, FkcPlain, FkcParent]) as any);
    const plainIdx = await indexesOn(db, engine, "fkc_plain", "parent_id");
    const plainRules = await fkDeleteRules(db, engine, "fkc_plain");
    const cascadeMade = await db.tableExists("fkc_cascade");
    if (!constraintEngine) {
      // A constraint Firebird will not hold: logged, and that table is not created.
      return [!cascadeMade && same(plainIdx, ["idx_fkc_plain_parent_id"]) && same(plainRules, []),
        `cascadeMade=${cascadeMade} plain indexes=${JSON.stringify(plainIdx)} rules=${JSON.stringify(plainRules)}`];
    }
    const rules = await fkDeleteRules(db, engine, "fkc_cascade");
    const idx = await indexesOn(db, engine, "fkc_cascade", "parent_id");
    return [cascadeMade && same(rules, ["CASCADE"]) && same(idx, ["idx_fkc_cascade_parent_id"])
        && same(plainIdx, ["idx_fkc_plain_parent_id"]) && same(plainRules, []),
      `rules=${JSON.stringify(rules)} indexes=${JSON.stringify(idx)} plain=${JSON.stringify(plainIdx)}/${JSON.stringify(plainRules)}`];
  });

  // fk-generated-migration
  await dropAll(db, engine);
  await engineCase("generated_fk_migration_indexes_without_constraint", engine, async () => {
    const applied = await applyMigrations(plainProject);
    const idx = await indexesOn(db, engine, "fkc_book", "author_id");
    const rules = await fkDeleteRules(db, engine, "fkc_book");
    return [applied === 2 && same(idx, ["idx_fkc_book_author_id"]) && same(rules, []),
      `applied=${applied} indexes=${JSON.stringify(idx)} rules=${JSON.stringify(rules)}`];
  });

  if (constraintEngine) {
    await dropAll(db, engine);
    await engineCase("generated_fk_migration_with_action_adds_constraint", engine, async () => {
      const applied = await applyMigrations(actionProject);
      const rules = await fkDeleteRules(db, engine, "fkc_book");
      const idx = await indexesOn(db, engine, "fkc_book", "author_id");
      const orphan = await run(db, "INSERT INTO fkc_book (title, author_id) VALUES (?, ?)", ["orphan", 999999]);
      return [applied === 2 && same(rules, ["CASCADE"]) && same(idx, ["idx_fkc_book_author_id"]) && orphan === false,
        `applied=${applied} rules=${JSON.stringify(rules)} indexes=${JSON.stringify(idx)} orphan=${orphan}`];
    });

    // The same migration file with RESTRICT applies everywhere: MSSQL has no
    // RESTRICT, so its DDL translation writes NO ACTION (checked at once).
    await dropAll(db, engine);
    await engineCase("generated_fk_migration_with_action_adds_constraint (restrict)", engine, async () => {
      const applied = await applyMigrations(restrictProject);
      const rules = await fkDeleteRules(db, engine, "fkc_book");
      const want = engine === "mssql" ? ["NO ACTION"] : ["RESTRICT"];
      return [applied === 2 && same(rules, want), `applied=${applied} rules=${JSON.stringify(rules)}`];
    });
  }

  await dropAll(db, engine);
}

async function main(): Promise<void> {
  console.log("=== ADR-0122 foreign key contract ===\n");
  await validationCases();
  indexNameCases();
  generatorFileCases();

  for (const engine of ENGINES) {
    const url = engineUrl(engine);
    if (!url) {
      skip(`foreign key contract [${engine}]`, `[needs:${engine}] ${URL_VARS[engine as Exclude<Engine, "sqlite">]} not set`);
      continue;
    }
    let db: Database;
    try {
      db = await Database.create(url, undefined, undefined, 1);
    } catch (e) {
      check(`connect [${engine}]`, false, (e as Error).message);
      continue;
    }
    try {
      await engineCases(engine, db);
    } finally {
      db.close();
    }
  }
}

try {
  await main();
} catch (err) {
  check("foreign key contract suite ran without error", false, (err as Error).stack ?? String(err));
}
try { rmSync(workDir, { recursive: true, force: true }); } catch { /* best effort */ }

console.log(`\n${"=".repeat(50)}`);
console.log(`  Results: \x1b[32m${pass} passed\x1b[0m, \x1b[31m${fail} failed\x1b[0m, \x1b[33m${skipped} skipped\x1b[0m`);
console.log(`${"=".repeat(50)}\n`);

exitOnceDrained(fail > 0 ? 1 : 0);
