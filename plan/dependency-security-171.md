# Task: Clear the open Dependabot alerts before 3.13.171

**Outcome:** the mongodb and tedious ranges admit only patched releases, the lockfile resolves
patched versions wherever a registry release allows it, and every Mongo, MSSQL and packaging suite
is green against the real lab. Node-only: the alerts are on this repo's manifests and lockfile.

## Scope
- [x] Read the open alerts (28: tar 23, mongodb 4, tedious 1; scope and manifest per alert)
- [x] `mongodb` floor `^6.0.0` -> `^7.9.0` (root optional peer, root devDependency, `@tina4/orm`)
- [x] `tedious` `^19.2.1 || ^20.4.4` -> `^20.4.4` (root optional peer, `@tina4/orm`)
- [x] `tar` (via `odbc` -> `@mapbox/node-pre-gyp@2.0.3`): lockfile 7.5.22 -> 7.5.24, in range
- [ ] `tar` 8: blocked on `@mapbox/node-pre-gyp` 3.0.0 reaching npm (see Bugs)
- [x] Driver 7 breaking changes checked against the Mongo code (adapter, queue, session, cache, DocStore)
- [x] Licence inventory: 8 version moves, each reviewed from its registry tarball
- [x] CHANGELOG security lines with the migration notes

## Parity
| Item | Python | PHP | Ruby | Node |
|------|--------|-----|------|------|
| these alerts | n/a | n/a | n/a | this PR |

## Tests (real, no mocks)
- [x] `test/zeroDependencyInstall.test.ts` asserts the published `mongodb` and `tedious` ranges (mutation-proven)
- [x] Every Mongo / DocStore / MSSQL / packaging test file green on the lab (Mongo 7 standalone): 86 files, 0 failed
- [x] Mongo suites green on the lab's Mongo 8 replica set (`TINA4_LAB_MONGO_RS=1`): 50 files, 0 failed
- [x] Full suite on CI: 25359 passed, 0 failed, 46 skipped; the skip set matches v3 at 030db249 line for line (44 firebird, 2 os=win32)
- [x] Full suite native on the lab (Windows 11, Node 25.2.1): 25396 passed; ssoContract failed only because the lab Keycloak was down, green once it was recreated; 47 host-tagged skips

## Bugs
- [ ] tar 8 cannot be used yet. Forcing it with an `overrides` entry breaks `@mapbox/node-pre-gyp@2.0.3`:
  its install calls `tar.extract()` as a stream ("extract needs input or file"), the `odbc` install
  fails, and npm drops the optional `odbc` package, so the ODBC suites would lose their driver.
  Upstream tagged v3.0.0 (tar ^8.1.2) on 2026-12-16 but has not published it to npm. When it lands:
  add `"@mapbox/node-pre-gyp": "^3.0.0"` to `overrides`, prove `odbc` installs its prebuilt binary,
  and the remaining 22 tar alerts close.

## Commits
- 8b09d53d  deps: raise the mongodb and tedious floors and lift tar (security update) (#312)

## Status: Complete for this PR; the tar 8 item stays open until node-pre-gyp 3.0.0 is on npm
