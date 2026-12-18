# Task: Clear the open Dependabot alerts before 3.13.171

**Outcome:** the mongodb and tedious ranges admit only patched releases, the lockfile resolves
patched versions wherever a registry release allows it, and every Mongo, MSSQL and packaging suite
is green against the real lab. Node-only: the alerts are on this repo's manifests and lockfile.

## Scope
- [x] Read the open alerts (28: tar 23, mongodb 4, tedious 1; scope and manifest per alert)
- [x] `mongodb` floor `^6.0.0` -> `^7.9.0` (root optional peer, root devDependency, `@tina4/orm`)
- [x] `tedious` `^19.2.1 || ^20.4.4` -> `^20.4.4` (root optional peer, `@tina4/orm`)
- [x] `tar` (via `odbc` -> `@mapbox/node-pre-gyp@2.0.3`): lockfile 7.5.22 -> 7.5.24, in range
- [x] `tar` 8: `@mapbox/node-pre-gyp` pinned to upstream's 3.0.0 commit through `overrides` (see Bugs);
  lockfile tar 7.5.24 -> 8.1.9, `npm audit` 0 vulnerabilities
- [ ] Swap the git pin for `"@mapbox/node-pre-gyp": "^3.0.0"` once 3.0.0 is on npm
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
- [x] tar 8 cannot be forced alone. An `overrides` entry for tar breaks `@mapbox/node-pre-gyp@2.0.3`:
  its install calls `tar.extract()` as a stream ("extract needs input or file", reproduced on
  odbc 2.6.0 on 2026-12-18), the `odbc` install fails, and npm drops the optional `odbc` package, so
  the ODBC suites would lose their driver. Upstream ported every tar call site
  (mapbox/node-pre-gyp#1032) and tagged v3.0.0, but its npm publish fails with E404 on the PUT (a
  credential problem on their side), so 3.0.0 is not on the registry. Fixed by overriding
  `@mapbox/node-pre-gyp` to `git+https://github.com/mapbox/node-pre-gyp.git#785b0bd`, the exact
  commit upstream's release job tried to publish as 3.0.0 (`lib/` identical to the v3.0.0 tag, no
  `prepare` or `install` script). Proven on Windows with SSH disabled: npm fetches it over HTTPS,
  node-pre-gyp 3.0.0 unpacks odbc's prebuilt `napi-v8/odbc.node` through tar 8.1.9, and the module
  loads. Licence inventory: tar 8.1.9 and node-pre-gyp 3.0.0 reviewed, tar 7's five dependencies
  removed.

## Commits
- 8b09d53d  deps: raise the mongodb and tedious floors and lift tar (security update) (#312)
- 3c9454fa  deps: pin node-pre-gyp 3.0.0 so odbc installs through tar 8

## Status: Complete; one follow-up stays open: swap the git pin for ^3.0.0 once it is on npm
