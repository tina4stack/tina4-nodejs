/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * Unified cache backend set — memory / file / database / redis / valkey /
 * memcached / mongodb. Mirrors the Python master
 * (tina4_python/tests/test_cache_backends.py and test_db_query_cache.py).
 *
 * The response/KV cache is ASYNC on Node: createBackend() returns a Promise and
 * every backend op (get/set/delete/clear/stats) is awaited. Network backends use
 * NATIVE async node:net clients (RESP / memcached text protocol) and the optional
 * mongodb driver — NO child process / execFileSync.
 *
 * Network backends SKIP when their service is unreachable, so CI without those
 * services stays green; locally (docker harness up) they run for real.
 *
 * Parallel isolation (the docker containers are shared with other agents):
 *   - redis  via DB index 3 (redis://localhost:6379/3)
 *   - valkey via DB index 3 (valkey://localhost:6380/3)
 *   - redis-auth on 6381 (requirepass s3cret), DB index 3
 *   - mongo db/collection: tina4_cache_node / cache
 *   - memcached: uniquely-prefixed keys + targeted delete (no flush_all)
 *
 * Run with: npx tsx test/cache-backends.test.ts
 */
import { createBackend } from "../packages/core/src/index.ts";
import * as fs from "node:fs";
import * as net from "node:net";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { exitOnceDrained } from "../packages/core/src/server.ts";
import { MEMCACHED, MONGO, REDIS, REDIS_AUTH, VALKEY } from "./_services.ts";

let pass = 0;
let fail = 0;
let skipped = 0;

function assert(name: string, condition: boolean, detail = "") {
  if (condition) {
    console.log(`  \x1b[32mPASS\x1b[0m ${name}`);
    pass++;
  } else {
    console.log(`  \x1b[31mFAIL\x1b[0m ${name} ${detail}`);
    fail++;
  }
}

function skip(name: string, reason: string) {
  console.log(`  \x1b[33mSKIP\x1b[0m ${name} (${reason})`);
  skipped++;
}

/** Async TCP reachability probe (native node:net, no child process). */
function reachable(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const s = net.createConnection({ host, port }, () => { s.destroy(); resolve(true); });
    s.on("error", () => resolve(false));
    const t = setTimeout(() => { try { s.destroy(); } catch {} resolve(false); }, 1000);
    if (t.unref) t.unref();
  });
}

/** Round-trip contract shared by every backend (mirrors Python's _roundtrip). */
async function roundtrip(b: any, expectName: string) {
  await b.clear();
  await b.set("k1", { v: 1, name: "Alice" }, 60);
  assert(`${expectName}: get round-trips object`, JSON.stringify(await b.get("k1")) === JSON.stringify({ v: 1, name: "Alice" }));
  assert(`${expectName}: miss returns undefined`, (await b.get("missing_xyz_123")) === undefined);
  const st = await b.stats();
  assert(`${expectName}: stats.backend === '${expectName}'`, st.backend === expectName, JSON.stringify(st));
  // Behavioural stats: the clear()+set()+get(hit)+get(miss) sequence above must
  // have advanced the real counters — not just defined the keys. One hit (k1)
  // and one miss (missing_xyz_123) were recorded, and k1 is stored at this point
  // (delete happens after stats()).
  assert(`${expectName}: stats.hits increments on a hit`, typeof st.hits === "number" && st.hits >= 1, JSON.stringify(st));
  assert(`${expectName}: stats.misses increments on a miss`, typeof st.misses === "number" && st.misses >= 1, JSON.stringify(st));
  assert(`${expectName}: stats.size reflects the stored key`, typeof st.size === "number" && st.size >= 1, JSON.stringify(st));
  assert(`${expectName}: delete returns true`, (await b.delete("k1")) === true);
  assert(`${expectName}: get after delete returns undefined`, (await b.get("k1")) === undefined);
}

async function main() {
  console.log("=== Unified Cache Backend Tests ===\n");

  // ── Local backends — always available ───────────────────────────
  console.log("--- Local backends ---");

  await roundtrip(await createBackend({ backend: "memory" }), "memory");

  {
    const dir = mkdtempSync(join(tmpdir(), "tina4_cache_node_file_"));
    await roundtrip(await createBackend({ backend: "file", cacheDir: dir }), "file");
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }

  {
    const dbDir = mkdtempSync(join(tmpdir(), "tina4_cache_node_db_"));
    const dbFile = join(dbDir, "tina4_cache_node_db.db");
    await roundtrip(await createBackend({ backend: "database", cacheUrl: `sqlite:///${dbFile}` }), "database");
    try { fs.rmSync(dbDir, { recursive: true, force: true }); } catch {}
  }

  // ── Factory edge cases ──────────────────────────────────────────
  console.log("\n--- Factory edge cases ---");

  {
    // An unrecognised TINA4_CACHE_BACKEND throws, naming the valid set. It used
    // to fall through to memory, so a typo (redsi) produced a running app with
    // a per-process cache while the operator believed it was Redis. Same
    // contract the session layer already settled on.
    let message = "";
    try {
      await createBackend({ backend: "redsi" });
    } catch (e: any) {
      message = String(e?.message ?? "");
    }
    assert("cache_backend_unknown_name_raises",
      message.includes("redsi") && message.includes("memory, file, redis"), message || "(did not throw)");
    assert("cache_backend_known_names_do_not_raise",
      (await createBackend({ backend: "memory" })).name() === "memory");
  }

  {
    // A configured backend whose service is unreachable degrades to the file
    // backend (a real working cache), not a silent no-op.
    const dir = mkdtempSync(join(tmpdir(), "tina4_cache_node_fallback_"));
    const b = await createBackend({ backend: "redis", cacheUrl: "redis://localhost:6399", cacheDir: dir });
    assert("unreachable backend falls back to file", b.name() === "file");
    await b.set("k", { v: 1 }, 60);
    assert("file fallback is a real cache (round-trips)", JSON.stringify(await b.get("k")) === JSON.stringify({ v: 1 }));
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }

  // ── Credential parsing — verified without a live server ─────────
  // Credentials come from the URL (user:pass@) or TINA4_CACHE_USERNAME /
  // TINA4_CACHE_PASSWORD (parity with TINA4_DATABASE_USERNAME / _PASSWORD).
  console.log("\n--- Credential parsing ---");

  // parseCacheUrl is internal, so we assert its observable effect against the
  // LIVE redis-auth server (6381, requirepass s3cret): each authenticated URL
  // credential shape must actually parse the user:pass, drive AUTH, connect as
  // 'redis', and round-trip a value. A dead-port form must still fall back to
  // 'file'. This proves the parsed credentials were applied, not just that the
  // URL was syntactically swallowed.
  if (await reachable(REDIS_AUTH.host, REDIS_AUTH.port)) {
    // (1) password-only form: redis://:s3cret@host
    const bPwOnly = await createBackend({ backend: "redis", cacheUrl: `redis://:s3cret@${REDIS_AUTH.host}:${REDIS_AUTH.port}/${REDIS_AUTH.db}` });
    assert("cred URL redis://:pass@ authenticates (name === redis)", bPwOnly.name() === "redis");
    await bPwOnly.set("cred_pwonly", { v: 1 }, 60);
    assert("cred URL redis://:pass@ round-trips after AUTH",
      JSON.stringify(await bPwOnly.get("cred_pwonly")) === JSON.stringify({ v: 1 }));

    // (2) user:pass form: redis://default:s3cret@host (redis default ACL user).
    const bUserPass = await createBackend({ backend: "redis", cacheUrl: `redis://default:s3cret@${REDIS_AUTH.host}:${REDIS_AUTH.port}/${REDIS_AUTH.db}` });
    assert("cred URL redis://default:pass@ authenticates (name === redis)", bUserPass.name() === "redis");
    await bUserPass.set("cred_userpass", { v: 2 }, 60);
    assert("cred URL redis://default:pass@ round-trips after AUTH",
      JSON.stringify(await bUserPass.get("cred_userpass")) === JSON.stringify({ v: 2 }));

    // (3) dead-port form still falls back to a real file cache (no creds applied).
    const dir = mkdtempSync(join(tmpdir(), "tina4_cred_dead_"));
    const bDead = await createBackend({ backend: "redis", cacheUrl: "redis://:s3cret@127.0.0.1:6399/3", cacheDir: dir });
    assert("cred URL on dead port falls back to file", bDead.name() === "file");
    await bDead.set("cred_dead", { v: 3 }, 60);
    assert("cred URL dead-port file fallback round-trips",
      JSON.stringify(await bDead.get("cred_dead")) === JSON.stringify({ v: 3 }));
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  } else {
    skip("credential URL forms authenticate", `redis-auth not running on ${REDIS_AUTH.host}:${REDIS_AUTH.port}`);
  }

  {
    // Env-var credentials fill the gap left by a URL that carries none. Point a
    // bare URL (no inline user:pass) at the LIVE redis-auth server (6381,
    // requirepass s3cret) and prove the env var actually drove AUTH: the right
    // password connects + round-trips; a WRONG one fails the handshake and
    // degrades to the file backend. !threw against a dead port proved nothing.
    const prevU = process.env.TINA4_CACHE_USERNAME;
    const prevP = process.env.TINA4_CACHE_PASSWORD;
    // redis-auth only has `requirepass` (no ACL user), so leave USERNAME unset —
    // an AUTH with a username would target a non-existent ACL user.
    delete process.env.TINA4_CACHE_USERNAME;
    if (await reachable(REDIS_AUTH.host, REDIS_AUTH.port)) {
      // Right env password → authenticates, connects as redis, round-trips.
      process.env.TINA4_CACHE_PASSWORD = "s3cret";
      const bGood = await createBackend({ backend: "redis", cacheUrl: `redis://${REDIS_AUTH.host}:${REDIS_AUTH.port}/${REDIS_AUTH.db}` });
      assert("env TINA4_CACHE_PASSWORD drives AUTH (name === redis)", bGood.name() === "redis");
      await bGood.set("cred_env_good", { v: 7 }, 60);
      assert("env-credential backend round-trips after AUTH",
        JSON.stringify(await bGood.get("cred_env_good")) === JSON.stringify({ v: 7 }));

      // Wrong env password → failed handshake → file fallback (a real cache).
      const dir = mkdtempSync(join(tmpdir(), "tina4_cred_env_bad_"));
      process.env.TINA4_CACHE_PASSWORD = "wrongpass";
      const bBad = await createBackend({ backend: "redis", cacheUrl: `redis://${REDIS_AUTH.host}:${REDIS_AUTH.port}/${REDIS_AUTH.db}`, cacheDir: dir });
      assert("wrong env password fails AUTH and falls back to file", bBad.name() === "file");
      await bBad.set("cred_env_bad", { v: 8 }, 60);
      assert("env-credential bad-auth file fallback round-trips",
        JSON.stringify(await bBad.get("cred_env_bad")) === JSON.stringify({ v: 8 }));
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
    } else {
      skip("env-var credentials drive AUTH", `redis-auth not running on ${REDIS_AUTH.host}:${REDIS_AUTH.port}`);
    }
    if (prevU === undefined) delete process.env.TINA4_CACHE_USERNAME; else process.env.TINA4_CACHE_USERNAME = prevU;
    if (prevP === undefined) delete process.env.TINA4_CACHE_PASSWORD; else process.env.TINA4_CACHE_PASSWORD = prevP;
  }

  // ── Network backends — skip when unreachable (async native clients) ──
  console.log("\n--- Network backends (skip when unreachable) ---");

  if (await reachable(REDIS.host, REDIS.port)) {
    await roundtrip(await createBackend({ backend: "redis", cacheUrl: `redis://${REDIS.host}:${REDIS.port}/${REDIS.db}` }), "redis");
  } else {
    skip("redis backend", `redis not running on ${REDIS.host}:${REDIS.port}`);
  }

  if (await reachable(VALKEY.host, VALKEY.port)) {
    await roundtrip(await createBackend({ backend: "valkey", cacheUrl: `valkey://${VALKEY.host}:${VALKEY.port}/${VALKEY.db}` }), "valkey");
  } else {
    skip("valkey backend", `valkey not running on ${VALKEY.host}:${VALKEY.port}`);
  }

  // ── A Redis cache reconnects after its server comes back (regression) ──
  // The shared RESP client kept its first connect promise for life, so once the
  // server went away every later cache call failed until the process restarted.
  // NO MOCK: a REAL relay in front of the REAL Redis is cut, then reopened on
  // the same port.
  if (await reachable(REDIS.host, REDIS.port)) {
    const relayed = new Set<net.Socket>();
    const openRelay = (port = 0): Promise<net.Server> => new Promise((resolve) => {
      const server = net.createServer((client) => {
        const upstream = net.connect({ host: REDIS.host, port: REDIS.port });
        for (const s of [client, upstream]) {
          relayed.add(s);
          s.on("error", () => { client.destroy(); upstream.destroy(); });
          s.on("close", () => { relayed.delete(s); client.destroy(); upstream.destroy(); });
        }
        client.pipe(upstream);
        upstream.pipe(client);
      });
      server.listen(port, "127.0.0.1", () => resolve(server));
    });
    const cutRelay = async (server: net.Server): Promise<void> => {
      const closed = new Promise((r) => server.close(r));
      for (const s of relayed) s.destroy();
      await closed;
    };
    let relay = await openRelay();
    const relayPort = (relay.address() as net.AddressInfo).port;
    const b = await createBackend({ backend: "redis", cacheUrl: `redis://127.0.0.1:${relayPort}/${REDIS.db}` });
    await b.set("reconnect_k", { v: 1 }, 60);
    const before = JSON.stringify(await b.get("reconnect_k"));
    await cutRelay(relay);
    const during = await b.get("reconnect_k");
    relay = await openRelay(relayPort);
    await b.set("reconnect_k", { v: 2 }, 60);
    const after = JSON.stringify(await b.get("reconnect_k"));
    assert("redis cache reconnects after its server comes back",
      b.name() === "redis" && before === '{"v":1}' && during === undefined && after === '{"v":2}',
      `${b.name()}: ${before} -> ${String(during)} -> ${after}`);
    await b.delete("reconnect_k");
    await cutRelay(relay);
  } else {
    skip("redis cache reconnects after its server comes back", `redis not running on ${REDIS.host}:${REDIS.port}`);
  }

  if (await reachable(MEMCACHED.host, MEMCACHED.port)) {
    await roundtrip(await createBackend({ backend: "memcached", cacheUrl: `memcached://${MEMCACHED.host}:${MEMCACHED.port}` }), "memcached");
  } else {
    skip("memcached backend", `memcached not running on ${MEMCACHED.host}:${MEMCACHED.port}`);
  }

  if (await reachable(MONGO.host, MONGO.port)) {
    // mongodb driver is OPTIONAL; if absent the backend no-ops → file fallback.
    const mongo = await createBackend({ backend: "mongodb", cacheUrl: `mongodb://${MONGO.host}:${MONGO.port}/tina4_cache_node/cache` });
    if (mongo.name() === "mongodb") {
      await roundtrip(mongo, "mongodb");
    } else {
      skip("mongodb backend", "mongodb driver not installed — fell back to file");
    }
  } else {
    skip("mongodb backend", `mongodb not running on ${MONGO.host}:${MONGO.port}`);
  }

  // ── Authenticated redis (redis-auth, 6381, requirepass s3cret) ──
  console.log("\n--- Authenticated redis (6381) ---");

  if (await reachable(REDIS_AUTH.host, REDIS_AUTH.port)) {
    // Real authenticated round-trip — must connect (not fall back to file).
    const b = await createBackend({ backend: "redis", cacheUrl: `redis://:s3cret@${REDIS_AUTH.host}:${REDIS_AUTH.port}/${REDIS_AUTH.db}` });
    assert("auth redis connects (name === redis)", b.name() === "redis");
    await roundtrip(b, "redis");

    // Wrong password → graceful fallback to file, not a no-op.
    const dir = mkdtempSync(join(tmpdir(), "tina4_cache_node_badauth_"));
    const bad = await createBackend({ backend: "redis", cacheUrl: `redis://:wrongpass@${REDIS_AUTH.host}:${REDIS_AUTH.port}/${REDIS_AUTH.db}`, cacheDir: dir });
    assert("wrong password falls back to file", bad.name() === "file");
    await bad.set("k", { v: 1 }, 60);
    assert("bad-auth file fallback round-trips", JSON.stringify(await bad.get("k")) === JSON.stringify({ v: 1 }));
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  } else {
    skip("authenticated redis", `redis-auth not running on ${REDIS_AUTH.host}:${REDIS_AUTH.port}`);
  }

  // ── Persistent DB cache → unified async backend (distributed) ──
  // Node's read path (db.fetch → fetchAsync) is ASYNC, so the persistent
  // DB-query cache now routes through the unified backend: TINA4_DB_CACHE_BACKEND
  // selects memory (default, in-process) / file / redis / valkey / memcached /
  // mongodb / database. A network backend distributes cross-instance with global
  // write-invalidation (full parity with Python/PHP/Ruby).
  console.log("\n--- Persistent DB cache → unified async backend (distributed) ---");

  await persistentBackendDistributed();

  // ── memcached scoping (regression) ───────────────────────────────────────
// Two bugs, both from memcached having no KEYS/prefix scan:
//   size  read the GLOBAL curr_items, counting every other tenant's keys.
//   clear did NOTHING here (Python was worse - it sent flush_all and wiped the
//         whole shared server), so a cleared cache still served its own keys.
// NO MOCK: a second REAL client writes to the same REAL server.
if (await reachable(MEMCACHED.host, MEMCACHED.port)) {
  console.log("\n--- memcached scoping (regression) ---");
  const net = await import("node:net");

  const raw = (payload: string, terminator: string): Promise<string> =>
    new Promise((resolve, reject) => {
      const sock = net.createConnection({ host: MEMCACHED.host, port: MEMCACHED.port });
      let buf = "";
      sock.on("connect", () => sock.write(payload));
      sock.on("data", (c) => {
        buf += c.toString("utf-8");
        if (buf.includes(terminator)) { sock.destroy(); resolve(buf); }
      });
      sock.on("error", reject);
    });

  const b = await createBackend({ backend: "memcached", cacheUrl: `memcached://${MEMCACHED.host}:${MEMCACHED.port}` });
  await b.clear();
  assert("memcached: a cleared backend reports 0", (await b.stats()).size === 0);

  for (let i = 0; i < 6; i++) await raw(`set other:tenant:${i} 0 60 5\r\nhello\r\n`, "STORED\r\n");
  assert("memcached: size ignores ANOTHER tenant's keys", (await b.stats()).size === 0,
    `got ${(await b.stats()).size}`);

  await b.set("mine", { a: 1 }, 60);
  assert("memcached: size counts OUR entry", (await b.stats()).size === 1);

  // clear must actually remove our key...
  await b.clear();
  assert("memcached: clear REALLY removes our entry", (await b.get("mine")) === undefined);
  assert("memcached: clear leaves size at 0", (await b.stats()).size === 0);

  // ...and must NOT touch anyone else's.
  const survived = await raw("get other:tenant:0\r\n", "END\r\n");
  assert("memcached: clear does NOT wipe another tenant's keys", survived.includes("hello"), survived.slice(0, 40));

  for (let i = 0; i < 6; i++) await raw(`delete other:tenant:${i}\r\n`, "\r\n");
}

console.log(`\n${"=".repeat(50)}`);
  console.log(`  Results: \x1b[32m${pass} passed\x1b[0m, \x1b[31m${fail} failed\x1b[0m, \x1b[33m${skipped} skipped\x1b[0m`);
  console.log(`${"=".repeat(50)}\n`);
  process.exit(fail > 0 ? 1 : 0);
}

async function persistentBackendDistributed() {
  const { initDatabase, closeDatabase, CachedDatabaseAdapter } = await import("../packages/orm/src/index.ts");

  // Save + pin env: persistent mode + a NETWORK DB-cache backend selection.
  const saved: Record<string, string | undefined> = {
    TINA4_DB_CACHE: process.env.TINA4_DB_CACHE,
    TINA4_AUTO_CACHING: process.env.TINA4_AUTO_CACHING,
    TINA4_DB_CACHE_BACKEND: process.env.TINA4_DB_CACHE_BACKEND,
    TINA4_DB_CACHE_URL: process.env.TINA4_DB_CACHE_URL,
  };

  // ── (a) Default memory backend: persistent layer stays in-process ──
  // No backend env set → memory → behaviour unchanged (in-process, fast).
  process.env.TINA4_DB_CACHE = "true";
  delete process.env.TINA4_AUTO_CACHING;
  delete process.env.TINA4_DB_CACHE_BACKEND;
  delete process.env.TINA4_DB_CACHE_URL;
  try {
    const dbDir = mkdtempSync(join(tmpdir(), "tina4_cache_node_persist_mem_"));
    const dbFile = join(dbDir, "tina4_cache_node_persist_mem.db");
    const url = `sqlite:///${dbFile}`;
    closeDatabase();
    const db = await initDatabase({ url });
    await db.execute("CREATE TABLE t (id INTEGER PRIMARY KEY, n TEXT)");
    await db.execute("INSERT INTO t (n) VALUES ('x'), ('y')");
    db.cacheClear();

    const adapter = (db as any).getNextAdapter?.() ?? null;
    assert("persistent(memory): wrapped adapter present", adapter instanceof CachedDatabaseAdapter);
    assert("persistent(memory): mode is 'persistent'", db.cacheStats().mode === "persistent", JSON.stringify(db.cacheStats()));
    assert("persistent(memory): default backend reports 'memory'", db.cacheStats().backend === "memory", JSON.stringify(db.cacheStats()));

    const r1 = await db.fetch("SELECT * FROM t ORDER BY id");
    const rows1 = (r1 as any[]) ?? [];
    assert("persistent(memory): first read returns rows", rows1.length === 2 && rows1[0].n === "x" && rows1[1].n === "y", JSON.stringify(rows1));
    assert("persistent(memory): in-process cache populated after read", db.cacheStats().size >= 1, JSON.stringify(db.cacheStats()));
    await db.fetch("SELECT * FROM t ORDER BY id");
    assert("persistent(memory): second read is an in-process hit", db.cacheStats().hits >= 1, JSON.stringify(db.cacheStats()));
    await db.execute("INSERT INTO t (n) VALUES ('z')");
    assert("persistent(memory): write flushes in-process cache (size 0)", db.cacheStats().size === 0, JSON.stringify(db.cacheStats()));

    db.cacheClear();
    closeDatabase();
    try { fs.rmSync(dbDir, { recursive: true, force: true }); } catch {}
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  }

  // ── (b) Redis backend: persistent layer routes through the backend ──
  // Now that the read path is async, a network backend is the AUTHORITATIVE
  // store — db.cacheStats() reports 'redis' and the read flows through it.
  // Self-skip when redis is unreachable.
  if (!(await reachable(REDIS.host, REDIS.port))) {
    skip("persistent DB cache via redis", `redis not running on ${REDIS.host}:${REDIS.port}`);
    return;
  }
  process.env.TINA4_DB_CACHE = "true";
  delete process.env.TINA4_AUTO_CACHING;
  process.env.TINA4_DB_CACHE_BACKEND = "redis";
  process.env.TINA4_DB_CACHE_URL = `redis://${REDIS.host}:${REDIS.port}/${REDIS.db}`;
  try {
    const dbDir = mkdtempSync(join(tmpdir(), "tina4_cache_node_persist_redis_"));
    const dbFile = join(dbDir, "tina4_cache_node_persist_redis.db");
    const url = `sqlite:///${dbFile}`;
    closeDatabase();
    const db = await initDatabase({ url });
    await db.execute("CREATE TABLE t (id INTEGER PRIMARY KEY, n TEXT)");
    await db.execute("INSERT INTO t (n) VALUES ('x'), ('y')");
    db.cacheClear();
    await new Promise((r) => setTimeout(r, 40)); // let the async clear settle

    assert("persistent(redis): mode is 'persistent'", db.cacheStats().mode === "persistent", JSON.stringify(db.cacheStats()));
    assert("persistent(redis): reports backend 'redis' (distributed)", db.cacheStats().backend === "redis", JSON.stringify(db.cacheStats()));

    const sql = "SELECT * FROM t ORDER BY id";
    const r1 = await db.fetch(sql); // MISS → query DB, store in redis
    const rows1 = (r1 as any[]) ?? [];
    assert("persistent(redis): first read returns rows", rows1.length === 2 && rows1[0].n === "x" && rows1[1].n === "y", JSON.stringify(rows1));
    await new Promise((r) => setTimeout(r, 40));
    const r2 = await db.fetch(sql); // HIT from redis
    assert("persistent(redis): second read still returns rows", ((r2 as any[]) ?? []).length === 2);
    assert("persistent(redis): second read is a redis HIT (hits >= 1)", db.cacheStats().hits >= 1, JSON.stringify(db.cacheStats()));

    // A write invalidates the shared redis backend, so the next read re-queries.
    await db.execute("INSERT INTO t (n) VALUES ('z')");
    await new Promise((r) => setTimeout(r, 40));
    const r3 = await db.fetch(sql);
    assert("persistent(redis): write invalidates shared backend (3 rows)", ((r3 as any[]) ?? []).length === 3, JSON.stringify(r3));

    db.cacheClear();
    closeDatabase();
    try { fs.rmSync(dbDir, { recursive: true, force: true }); } catch {}
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  }
}

main().catch((e) => {
  console.error("Test harness error:", e);
  exitOnceDrained(1);
});
