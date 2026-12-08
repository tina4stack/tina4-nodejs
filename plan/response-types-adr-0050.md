# Response types (ADR-0050) - Node port

Branch: `feature/response-types-adr-0050` (from `origin/v3`).
Spec: `tina4-documentation/plan/v3/fixtures/response_types_contract.json`,
`plan/v3/decisions/ADR-0050.md` (Accepted 2026-12-08, owner amendments),
`plan/v3/features/030-response-types.md`.

## Scope

- One buffered response: helpers select a representation and return the builder;
  `commitResponse()` runs once in the dispatch finaliser after the after-hooks.
- Strict JSON (`packages/core/src/responseJson.ts`), `ResponseSerializationError`
  with a bounded `$.path`; `BaseModel.toJson()` / `DatabaseResult.toJson()` use it.
- No markup sniffing; explicit `html()`, `text()`, `xml()`, `binary()`.
- `file(path, status, contentType, download, filename, root)`: ADR-0012
  confinement, streamed from the opened fd, 404 for directory/FIFO/missing.
- 204 only for an untouched response; 204/205/304 carry no representation fields.

## Parity

Python, PHP and Ruby are ported by separate workers against the same fixture.
Node-only notes: no naive datetime / Decimal / UUID types (fixture
`language_notes`); an object property holding `undefined` is an absent key;
MongoDB driver values are recognised by `_bsontype`.

## Tests

- [x] `test/responseTypesContract.test.ts` + `test/_responseTypesApp.ts`: every
  fixture case over real TCP (single process and cluster), real SQLite, real
  temp filesystem, real 64 MiB file with a slow reader; NODE-X01..X06 for the
  Node value types.
- [x] Watched red at origin/v3 (27 passed, 45 failed), green after.
- [x] Stale tests updated (listed in the PR body).
- [x] Full suite against the origin/v3 baseline, HOME/USERPROFILE isolated
  (Windows host, no external services): HEAD 23059 passed / 46 failed / 318
  skipped over 510 files; origin/v3 22986 / 46 / 318 over 509. The same 27
  failed files, the same failing cases and the same skips (all unreachable
  services, plus the docs.test 50 ms timing); +73 passed are the new suite.
  Typecheck exit 0.
- [x] Mutation table (PR body): 17 mutations, all 15 fixture witnesses plus
  NODE-X01/X04, every one killed.
- [x] Metrics gate as CI runs it (`tina4` 3.8.98): no regression.

## Bugs found on the way

- Framework values with only `toJSON()` (GIS `Point`, docstore `ObjectId`) would
  have raised: given `toResponseData()`.
- Raw MongoDB documents (driver ObjectId, Decimal128, Long) would have raised:
  normalised by `_bsontype`.
- `MessageLog` entries carry `data: undefined`: covered by the absent-key rule.

## Commits

- 94ced438 response: pin ADR-0050 with the response-types contract suite
- 46e6a292 response: buffer one response and serialise strict JSON (ADR-0050)
- (this commit) response: document the ADR-0050 migration
