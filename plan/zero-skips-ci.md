# Task: zero skips in CI (tina4-nodejs)

**Outcome:** every CI job ends with 0 skipped. Every case runs in a job that
provides what it needs: Firebird in the `test` job, the Windows-only cases in a
new `windows` job. The `test` job fails on any skip, excused or not.

Baseline: PR #319 `test` job 162595849654, `Grand Total: 25510 passed, 0 failed,
46 skipped`.

## Scope
- [x] Group the 46 skips from the CI log: 44 `[needs:firebird]` (3 of them the
      `firebirdUrl` 53050 ghost), 2 `[needs:os=win32]`
- [x] Provision Firebird 5.0.2 in the `test` job (lab image + WireCrypt), set
      `TINA4_TEST_FIREBIRD_URL`; drop the separate `firebird` job, whose
      hand-picked files now all run in `test` under the gate
- [x] `firebirdUrl.test.ts`: read only `TINA4_TEST_FIREBIRD_URL` (no 53050
      fallback, no probe that turns a wire error into a skip, URL credentials)
- [x] Split the Windows-only cases into `batchSpawnWindows.test.ts` and
      `gracefulShutdownWindows.test.ts` (shared harness `_shutdownHarness.ts`)
- [x] `windows` job (windows-2025) runs `WINDOWS_ONLY_TESTS` with a
      no-silent-skip guard; the `test` job relocates the same list
- [x] `test` job fails when Grand Total reports any skip
- [ ] CI green with 0 skipped in `test` and `windows`
- [ ] Declared-vs-run audit (files on disk vs the runner's list; per-file counts)

## Parity
| Item | Python | PHP | Ruby | Node |
|------|--------|-----|------|------|
| Firebird in the main CI job | dedicated job | dedicated job | dedicated job | ✅ main job |

CI layout only; no cross-framework contract changes (ADR-0069 gate rules are
untouched). Siblings keep their dedicated Firebird jobs.

## Tests (real, no mocks)
- [x] firebirdUrl live cases run against the lab Firebird (12 passed, 0 skipped);
      new negative: a wrong path without the override does not connect
- [x] Mutation: ignore `TINA4_DATABASE_FIREBIRD_PATH` in the adapter -> the
      override case goes red; restored -> green
- [ ] Every Firebird-reading file green against a live Firebird (WSL + lab, then CI)
- [ ] Windows-only files green on the windows runner

## Bugs
- (log here)

## Commits
- (hash  description)

## Status: In Progress
