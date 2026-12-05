/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * Where the live test services are: the canonical TINA4_TEST_* coordinates
 * (ADR-0038, test/fixtures/test_env_contract.json), each with CI's address as
 * the fallback.
 *
 * A test that dials a service by a hard-coded port, or by a RUNTIME name such
 * as TINA4_SESSION_REDIS_PORT / TINA4_MONGO_URI, only works where the service
 * happens to sit on its default port - CI. The lab puts every service on its
 * own port (so suites of four frameworks can share one machine), and there
 * those tests dialled nothing, or another project's server. Read the
 * coordinate here; set the framework's runtime variables FROM it.
 */

function env(name: string): string | undefined {
  const v = (process.env[name] ?? "").trim();
  return v === "" ? undefined : v;
}

export interface HostPort {
  host: string;
  port: number;
  /**
   * The database index from the coordinate URL's path (redis://h:p/4), else 3 -
   * the index these suites always used. The lab gives each framework its own
   * index so four suites can share one Redis; _HOST/_PORT carry no index.
   */
  db: number;
}

function hostPort(urlName: string, hostName: string, portName: string, fallback: Omit<HostPort, "db">): HostPort {
  const url = env(urlName);
  if (url) {
    const u = new URL(url);
    const db = /^\/(\d+)$/.exec(u.pathname)?.[1];
    return { host: u.hostname, port: Number(u.port || fallback.port), db: db === undefined ? 3 : Number(db) };
  }
  return { host: env(hostName) ?? fallback.host, port: Number(env(portName) ?? fallback.port), db: 3 };
}

/** Redis (no auth). */
export const REDIS: HostPort = hostPort("TINA4_TEST_REDIS_URL", "TINA4_TEST_REDIS_HOST", "TINA4_TEST_REDIS_PORT", { host: "127.0.0.1", port: 6379 });
/** Redis with a password (s3cret): CI's redis-auth container. */
export const REDIS_AUTH: HostPort = hostPort("TINA4_TEST_REDIS_AUTH_URL", "", "", { host: "127.0.0.1", port: 6381 });
/** Valkey. */
export const VALKEY: HostPort = hostPort("TINA4_TEST_VALKEY_URL", "TINA4_TEST_VALKEY_HOST", "TINA4_TEST_VALKEY_PORT", { host: "127.0.0.1", port: 6380 });
/** memcached. */
export const MEMCACHED: HostPort = hostPort("TINA4_TEST_MEMCACHED_URL", "TINA4_TEST_MEMCACHED_HOST", "TINA4_TEST_MEMCACHED_PORT", { host: "127.0.0.1", port: 11211 });
/** MongoDB. */
export const MONGO: HostPort = hostPort("TINA4_TEST_MONGO_URI", "TINA4_TEST_MONGO_HOST", "TINA4_TEST_MONGO_PORT", { host: "127.0.0.1", port: 27017 });
/** MongoDB as a URI (no database path). */
export const MONGO_URI = `mongodb://${MONGO.host}:${MONGO.port}`;
/** RabbitMQ (AMQP URL, with credentials). */
export const RABBITMQ_URL = env("TINA4_TEST_RABBITMQ_URL") ?? "amqp://guest:guest@localhost:5672";
/** Kafka bootstrap, host:port. */
export const KAFKA_BROKERS = env("TINA4_TEST_KAFKA_URL") ?? "localhost:9092";

/** PostgreSQL / MySQL connection URLs. */
export const PG_URL = env("TINA4_TEST_PG_URL") ?? "postgres://tina4:tina4@127.0.0.1:55432/tina4_node";
export const MYSQL_URL = env("TINA4_TEST_MYSQL_URL") ?? "mysql://tina4:tina4@127.0.0.1:3306/tina4_test";
