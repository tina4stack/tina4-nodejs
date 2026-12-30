# Task: The full Node suite runs green on Windows against the lab services

**Outcome:** on the Windows 11 maintainer box, `npx tsx test/run-all.ts` with
`TINA4_REQUIRE_SERVICES=1` and the tina4-lab services (tina4-documentation `lab/`)
finishes with zero failures, zero un-excused skips and no hang, and
`npm run typecheck` is clean - so any HEAD can be re-verified here before a merge.
Every Windows-only failure is fixed at its cause (framework bug -> framework fix),
never by a silent skip; a genuine OS/host limit is tagged `[needs:X]` and run by CI
Linux. Branch `fix/windows-test-suite` off `origin/v3`.

Measured on: Windows 11 Enterprise 10.0.26300, Node v25.2.1 (libuv 1.51.0, V8 14.1,
undici 7.16.0), a heavily shared host (~80% CPU from other suites), lab services
from `lab-env.sh nodejs`.

## Scope
- [x] Worktree off fresh origin/v3; npm ci; typecheck clean at base
- [x] Ghost tests: compare the runner's list with every test file on disk
- [x] HOME isolation: no suite run may write into the real home (coordinator stop-gap)
- [x] The libuv crash at process exit: find the cause, fix it in the framework and the suite
- [x] Port-takeover holder lookup (from W-python): exact local-port match
- [x] S3 coordinate: TINA4_TEST_S3_URL (ADR-0038 amendment, lab MinIO on 24115)
- [x] ODBC host driver not installed here: `[needs:odbc-driver]`
- [x] Every test dials services by canonical TINA4_TEST_* coordinates (test/_services.ts)
- [x] run-all: node + tsx CLI instead of `npx tsx` via cmd.exe (4 launches per file)
- [x] Parity items from W-php / W-python checked in Node (see Parity)
- [x] Merge origin/v3 (G1-G3, route lists) into the branch; the four new test files converted
- [x] Security parity (from W-ruby): dev-admin child processes take an argument array, never a
      shell string; the scaffold kind is validated (ed7785b8)
- [x] Final full run at HEAD with TINA4_REQUIRE_SERVICES=1: at ed7785b8, 24213 passed, 0 failed, 42 skipped (every one `[needs:X]`), 488 files, exit 0, 47m20s (vitest 235/235)
- [ ] `tina4 codeql` locally: NOT RUN - the codeql CLI is not installed on this box; GitHub's
      CodeQL check runs on the PR
- [x] Push, PR into v3: tina4stack/tina4-nodejs#263; CI Tests job green on Linux (24095 passed,
      0 failed at 57402a3a)

## Parity (items raised by the other workers, checked in Node on Windows)
| Item | Node result |
|------|-------------|
| netstat holder lookup matched `:<port>` anywhere | ✅ fixed (11b9047c) |
| port probe used 0.0.0.0, not the server's own host | ✅ fixed (f74ba93f) |
| a bind succeeds beside another LISTENING socket | ✅ Windows allows 127.0.0.1:P beside 0.0.0.0:P (measured); caught by the netstat overlap check in claimPort (f74ba93f). Cluster workers share the primary's handle, which claims first. |
| dev secret file replaced while open | n/a: Node appends to .env.local (O_APPEND), never replaces |
| takeover kill via `kill -15` no-op | n/a: process.kill(pid) is TerminateProcess on Windows; reclaim case passes |
| probe listened then closed (accepting early clients) | Node limit: net has no bind-without-listen; the probe runs in a child for microseconds |
| `2>/dev/null` / drive-blind `cd` in shell strings | ✅ init's printed `cd` fixed (2e322a98); no `/dev/null` in framework code |
| "which" helper missing .cmd/.bat | ✅ ai.ts used `which` itself (90dbe10d); CLI findOnPath already lists .exe/.cmd/.bat |
| dev-admin child process built from request input | ✅ already an argument array, no shell; scaffold kind now validated (ed7785b8) |

## Tests (real, no doubles; each new one mutation-proven)
- [x] ai.test home isolation (drop HOME/USERPROFILE assignment -> 3 red)
- [x] noStrayTestFiles (restore tests/test_testing.ts -> red)
- [x] mcpProtocolUnit `/` paths + .ts check (native paths -> 7 red; npx back -> 1 red)
- [x] gracefulShutdown: server that used fetch() exits 0 (bare process.exit -> red); drain
      contracts on Windows via Ctrl+Break (budget x100, no 1001, guard removed -> red)
- [x] rawTcpServiceContract drain on Ctrl+Break (SIGBREAK untrapped -> red)
- [x] portTakeoverContract P0..P9 (substring match -> red)
- [x] databaseDrivers MSSQL URL options + encoded password (old parseUrl -> red)
- [x] kafkaErrorCodes idle broker loss (old connect -> file dies, red)
- [x] mqttAuthTls over mqtts://127.0.0.1 (servername IP -> red)
- [x] portClaimHost (0.0.0.0-only probe -> 2 red on Windows)
- [x] aiPipInstall, real isolated pip install (old `which` -> 2 red)
- [x] initCdHint, run in cmd.exe from another drive (old `cd` -> red)
- [x] devAdminChildArgs: crafted package/kind/name refused, no second command (kind check
      removed -> 4 red)

## Bugs
- [x] Libuv abort at exit (`Assertion failed: !(handle->flags & UV_HANDLE_CLOSING),
      src\win\async.c`). CAUSE: process.exit() while V8 tiers up undici's WebAssembly
      HTTP parser on a background thread (after a few fetch() calls); the finished job
      posts to the platform's already-closing async handle. Pure-Node repro: 3 fetches +
      exit -> 6/6 abort; `--no-wasm-dynamic-tiering` / `--liftoff-only` /
      `--single-threaded` -> 0/6; natural exit -> 0/8. Upstream nodejs/node#56645.
      Fixed by exiting once the loop drains: framework `exitOnceDrained()` (server.ts)
      for the handled-signal shutdown, and every test file's final exit.
- [x] Framework: handled Ctrl+Break/SIGINT of a server that had used fetch() exited
      127 / 0xC0000409, not 0 (server.ts gracefulShutdown).
- [x] Framework: MCP file_write reported `src\routes\x` on Windows and its `src/` test never
      matched, so nothing was ever syntax-checked (mcp.ts).
- [x] Framework: MCP .ts check ran `npx --no-install tsc` via cmd.exe; a timeout killed only
      cmd.exe and left npx/tsc holding the project dir (mcp.ts).
- [x] Framework: port-takeover netstat lookup matched `:<port>` anywhere (portTakeover.ts).
- [x] Framework: the boot port check probed 0.0.0.0, not the server's host (server.ts,
      portTakeover.ts).
- [x] Framework: MssqlAdapter string URL took `?options` as part of the database name and
      never decoded userinfo (adapters/mssql.ts) - not Windows-specific.
- [x] Framework: Kafka worker sockets had no error listener between requests; a broker
      dropping an idle connection crashed the app (kafkaBackend.ts) - not Windows-specific.
- [x] Framework: MQTT client and Kafka worker sent an IP as TLS servername; Node 25 refuses
      (mqtt.ts, kafkaBackend.ts) - not Windows-specific.
- [x] Framework: `which` probes in ai.ts never found pip/mdview on Windows.
- [x] Framework: init's printed `cd` did not change drive in cmd.exe (cli init.ts).
- [x] Suite: ai.test wrote the real ~/.claude/skills and could pip-install tina4-ai.
- [x] Suite: two ghost test files (packages/core/src/mcp.test.ts, 76 cases, shipped in
      the npm package; tests/test_testing.ts, dead since 3.13.99).
- [x] Suite: run-all's TMPDIR sandbox never applied on Windows (os.tmpdir() reads TEMP/TMP).
- [x] Suite: ~25 files dialled services by hard-coded ports / runtime names; on this box
      6379/27017 belong to another project (cache-backends wrote into its Redis).
- [x] Suite: timing assumptions on a loaded host (Mongo queue delay 3s, session ttl 2s,
      connect-timeout including a cold driver import, a one-sample search timing, the first
      loop-block line, a 5s browser-open window).
- [x] Suite: memcached's own clock drifts (9-375s measured) on Docker Desktop: the
      absolute-exptime cases are `[needs:memcached-clock-in-sync]` beyond 2s of drift.
      Superseded 2026-12-30: the framework stamps an absolute exptime on memcached's own
      clock (`stats` time), so the cases assert the lifetime to 2s with no skip path.
- [x] Suite: Node 25's rmSync does not retry EPERM on Windows; removeDirRetrying() waits for a
      killed child's handles (test/_tempDir.ts).
- [x] Framework: dev-admin scaffold/run passed the request's generator kind to npx unchecked.
- [ ] Not fixed (noted): MongoDB queue/session calls each spawn a node child (1-2.4s on
      this host) - a performance cost, not a correctness bug.
- [ ] Not fixed (noted): tedious 19.2.2 passes an IP host as TLS servername; Node 25
      refuses, so MSSQL encrypt=true to an IP cannot connect (driver bug, upstream).

## `[needs:X]` left on this Windows box (CI Linux runs each)
- posix-signals: SIGTERM/SIGINT/SIGHUP as such (gracefulShutdown x3); every drain
  contract runs here via Ctrl+Break.
- posix-async-pipes: process.exit() pipe truncation negative (runnerExitFlush).
- posix-mode-bits: 0775 directory mode (sqlitePathContract).
- symlinks: symlink cases (EPERM; Developer Mode is off on this box).
- odbc-driver: psqlODBC is not installed on this host (odbcProviderContract,
  executeReturnsRows, sqlCrudWritePath).
- mongo/redis/rabbitmq/kafka-default-port: "default config" cases dial the built-in
  endpoint; the lab uses its own ports and 6379/27017 here are another project's.
- tedious-ip-servername: MSSQL encrypt=true to 127.0.0.1 on Node 25.
- ultipa: not provisioned (graph.test).

## Commits
- 34061d41  test: keep every suite write out of the real home directory
- eb0255b9  fix(mcp): file_write syntax-checks on Windows; run the two ghost test files
- 6fdeb9d3  fix(server): a handled shutdown exits once the loop drains (Windows exit 127)
- 11b9047c  fix(takeover): Windows holder lookup matches the local port exactly
- 4011164d  test(s3): read the canonical TINA4_TEST_S3_URL instead of a fixed :9100
- 97567079  test: end every test file with exitOnceDrained(), not process.exit()
- ee328abd  test(odbc): tag the cases [needs:odbc-driver] when the host has no driver
- a50b8c9d  test: run the shutdown drain contracts on Windows via Ctrl+Break
- 265f7daa  test: fix the exitOnceDrained import landing inside child-program strings
- 96dc22e6  fix(mssql): a URL's query string is options, not part of the database name
- 0be1d5d1  test(run-all): run each file with node + tsx's CLI, not `npx tsx` in a shell
- 51b9521f  test: dial every live service by its canonical TINA4_TEST_* coordinate
- 17a81450  fix(kafka): an idle broker connection that drops no longer crashes the app
- 9a60d2f9  test(cache): cache-backends dials the lab coordinates; memcached clock skew
- ff28fe6a  test(mssql): tag encrypt=true cases when Node refuses tedious's IP servername
- a330eb9f  test(connect-timeout): load the drivers before the bound's clock starts
- e652c990  fix(tls): never send an IP address as the TLS servername (mqtt, kafka)
- aeb1bddc  test: close the SQLite handles migrationContract opens; exact MCP path
- f74ba93f  fix(server): the boot port check probes the server's own host
- 90dbe10d  fix(ai): find pip and mdview without `which`, so tina4-ai installs on Windows
- 2e322a98  fix(cli): init's "cd" next step changes drive on Windows and survives spaces
- 8e71a225  test: cache/db-cache redis and MQTT cases read their canonical coordinates
- 9669e137  test(memcached): tag the absolute-exptime cases when memcached's clock drifts
- 3787a279  test: use the redis/valkey database index from the coordinate URL
- 7c38cf03  refactor(takeover): split the netstat overlap check to keep complexity under the gate
- 5b9c85dc  test(docs): judge search speed on the best of five runs, not one sample
- ab4593ed  test(port-probe): on Windows a held port is refused by the LISTENING check
- dc8a617e  test(mssql): never log a driver error that can carry the live password
- 6ac44304  test: two vitest timing assumptions that broke on a loaded Windows host
- ccede557  test: retry temp-dir removal after killing a server child on Windows
- eec7c874  Merge origin/v3 into fix/windows-test-suite
- 57402a3a  test: the four test files merged from v3 end with exitOnceDrained() too
- da1fc71a  test: removeDirRetrying() - rmSync's maxRetries does not retry EPERM on Node 25/Windows
- a85c62ee  test(mssql): print nothing derived from the password-bearing URL
- ed7785b8  fix(dev-admin): validate the scaffold generator kind before it reaches a child process

## Status: Complete (local); PR #263 awaiting review
