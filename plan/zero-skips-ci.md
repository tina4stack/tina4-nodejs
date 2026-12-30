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
- [x] CI green with 0 skipped in `test` and `windows` (run 52617988783 at
      c31b2aaa: test 25666 passed / 0 failed / 0 skipped; windows 12 / 0 / 0;
      graph then still 1 `[needs:ultipa]`, closed below)
- [x] graph job 0 skipped in CI with the live Ultipa cases on the lab: run
      52657736531 at 083c8d27, graph job 162958173939 48 passed / 0 failed /
      0 skipped (neo4j, memgraph, arango 13 each; driver-only connect-timeout
      passed; notice "13 live Ultipa cases are not selected in CI"); test
      25666 / 0 / 0; windows 12 / 0 / 0
- [x] Declared-vs-run audit (files on disk vs the runner's list; per-file counts):
      531 files on disk = 513 run-all lines + 17 vitest suites + graph.test.ts
      (graph job). None never runs. Five all-Firebird files reported
      "0 passed" in the baseline (firebirdColumnCase, firebirdMigrationLedger,
      firebirdPrimaryKey, firebirdProviderContract, firebirdRollback). No
      `.skip`/`.todo`/`.only` in any vitest suite. test/freePort.ts is a helper
      without the `_` prefix (not collected, imported by suites).
- [x] graph job's `[needs:ultipa]` skip (owner ruling: lab-only, as
      tina4-python#446 `ultipa_lab` and tina4-php#506): `graph.test.ts
      --exclude-engine=ultipa` in CI reports the live block on a LAB-ONLY line
      (not a skip); the job prints a notice with the count and fails on any
      skip; `tina4-ultipa` joins the driver check so the driver-only
      connect-timeout case cannot skip; the lab's `npm test` passes no argument
      and still runs Ultipa. WSL: flag deselects, no flag selects, a misspelt
      engine exits 1.
- [ ] Found, not fixed: Windows
      halves of platform-branched suites (healthContract and
      rawTcpServiceContract Ctrl+Break drains, cliDelegatedCommands `.cmd`
      client, initCdHint cmd.exe, browserOpenGate rundll32, responseTypesContract
      junction) run in no CI job; the windows job is where they would go.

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
- [x] Every Firebird-reading file green against a live Firebird (WSL + lab
      Firebird 5.0.2): 0 Firebird skips, 0 failures; Linux counts unchanged by
      the split (gracefulShutdown 31, batchSpawn 16)
- [x] The same in CI: run 52613483212, `test` job 162809438385 Grand Total
      25666 passed, 0 failed, 0 skipped across 531 files; Firebird files all
      ran (firebirdUrl 12, firebirdRollback 8, firebirdProviderContract 10 ...)
- [x] Windows-only files green on the windows runner: run 52617988783, job
      162824935380, batchSpawnWindows 3 passed + gracefulShutdownWindows 9
      passed, 0 failed, 0 skipped (the first run's guard failed on Git Bash's
      missing /dev/stderr; fixed in c31b2aaa)

## Bugs
- [x] CI guard bug (mine, not the framework): the windows job piped through
      `tee /dev/stderr`, which Git Bash on the Windows runner does not have;
      output now goes to a log file and the exit code comes from node.
- No framework bug found: every newly enabled Firebird case and the Windows
  cases passed on their first real run.

## Commits
- a1eb2a78  ci: run every test with zero skips (PR #322)
- c31b2aaa  ci: read the windows suites' output from a file
- 3930a070  plan: record the zero-skips CI results
- 083c8d27  ci: run the live Ultipa cases on the lab only

## Status: Complete (the Windows-branch coverage above is open, with its reason)
