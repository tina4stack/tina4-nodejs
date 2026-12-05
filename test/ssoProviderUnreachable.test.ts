/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * SSO configured while the identity provider cannot be reached, the same rule
 * in all four frameworks:
 *
 *   - Start-up: a configuration error, or a discovery document that is wrong
 *     (another issuer), still stops the start. A provider that merely cannot be
 *     reached logs one warning and the application serves.
 *   - Ordinary routes never contact the provider.
 *   - The SSO routes fetch discovery when first used; when that fails they
 *     answer 503 SSO_PROVIDER_UNAVAILABLE, and the fetch is retried at most
 *     once per 60 seconds. Signing out still ends the local session and
 *     returns to the application.
 *
 * Before, startServer() rejected while the provider was down, so the
 * application could not start at all. NO DOUBLES: a real discovery endpoint on
 * a real loopback socket (stopped and started on the same port), a REAL child
 * process booted through startServer(), real HTTP.
 *
 * Run with: npx tsx test/ssoProviderUnreachable.test.ts
 */
import http from "node:http";
import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { freePort } from "./freePort.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const INDEX = pathToFileURL(resolve(HERE, "../packages/core/src/index.ts")).href;
const TSX = resolve(HERE, "../node_modules/tsx/dist/cli.mjs");

let passed = 0;
let failed = 0;
function check(label: string, condition: boolean, detail = ""): void {
  if (condition) {
    passed++;
    console.log(`  \x1b[32mPASS\x1b[0m ${label}`);
  } else {
    failed++;
    console.log(`  \x1b[31mFAIL\x1b[0m ${label} ${detail}`);
  }
}

/** A real discovery endpoint on a fixed loopback port that can go down and come back. */
class Provider {
  hits = 0;
  private server: http.Server | null = null;
  constructor(readonly port: number, private readonly publishedIssuer?: string) {}
  get issuer(): string { return `http://127.0.0.1:${this.port}`; }
  start(): Promise<this> {
    this.server = http.createServer((req, res) => {
      if (req.url !== "/.well-known/openid-configuration") { res.writeHead(404).end(); return; }
      this.hits++;
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({
        issuer: this.publishedIssuer ?? this.issuer,
        authorization_endpoint: `${this.issuer}/authorize`,
        token_endpoint: `${this.issuer}/token`,
        introspection_endpoint: `${this.issuer}/introspect`,
      }));
    });
    return new Promise((ready) => this.server!.listen(this.port, "127.0.0.1", () => ready(this)));
  }
  stop(): Promise<void> {
    const server = this.server;
    this.server = null;
    if (!server) return Promise.resolve();
    server.closeAllConnections();
    return new Promise((done) => server.close(() => done()));
  }
}

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

function get(port: number, path: string, method = "GET"): Promise<{ status: number; location?: string; body: string }> {
  return new Promise((done, failRequest) => {
    const req = http.request({ host: "127.0.0.1", port, path, method, agent: false }, (res) => {
      let body = "";
      res.on("data", (chunk) => (body += chunk));
      res.on("end", () => done({ status: res.statusCode ?? 0, location: res.headers.location, body }));
    });
    req.setTimeout(20000, () => req.destroy(new Error("timeout")));
    req.on("error", failRequest);
    req.end();
  });
}

interface App { child: ChildProcess; port: number; log: string; exited: Promise<number | null> }

async function boot(provider: Provider): Promise<App> {
  const dir = mkdtempSync(join(tmpdir(), "tina4-sso-unreachable-"));
  mkdirSync(join(dir, "src/routes/hello"), { recursive: true });
  writeFileSync(join(dir, "package.json"), '{"type":"module"}');
  writeFileSync(join(dir, "src/routes/hello/get.ts"),
    "export default async function (req: any, res: any) { return res.json({ hello: true }); }\n");
  writeFileSync(join(dir, "boot.mts"),
    `const { startServer } = await import(${JSON.stringify(INDEX)});\n`
    + `await startServer({ port: Number(process.env.APP_PORT), host: "127.0.0.1", basePath: ${JSON.stringify(dir)} });\n`);
  const port = await freePort();
  const log = join(dir, "server.log");
  const fd = openSync(log, "a");
  const child = spawn(process.execPath, [TSX, join(dir, "boot.mts")], {
    cwd: dir, stdio: ["ignore", fd, fd],
    env: {
      ...process.env, APP_PORT: String(port), TINA4_DEBUG: "false", TINA4_NO_BROWSER: "true",
      TINA4_SECRET: "sso-unreachable-secret-0123456789abcdef",
      TINA4_SSO_ISSUER: provider.issuer, TINA4_SSO_CLIENT_ID: "tina4-app",
      TINA4_SSO_CLIENT_SECRET: "tina4-secret", TINA4_SSO_REDIRECT_URI: `http://127.0.0.1:${port}/auth/callback`,
    },
  });
  closeSync(fd);
  const exited = new Promise<number | null>((done) => child.on("exit", (code) => done(code)));
  return { child, port, log, exited };
}

async function ready(app: App): Promise<boolean> {
  const deadline = Date.now() + 30000;
  let finished = false;
  app.exited.then(() => { finished = true; });
  while (Date.now() < deadline && !finished) {
    try {
      if ((await get(app.port, "/hello")).status === 200) return true;
    } catch { /* not listening yet */ }
    await sleep(150);
  }
  return false;
}

async function stopApp(app: App): Promise<void> {
  if (app.child.exitCode === null) app.child.kill("SIGKILL"); // our own child, by its handle
  await app.exited;
}

console.log("=== SSO while the identity provider is unreachable ===\n");

// 1. Down at start-up: the application starts and serves, with one warning.
{
  const provider = new Provider(await freePort());
  const app = await boot(provider);
  try {
    check("the application starts and serves while the provider is down", await ready(app), readFileSync(app.log, "utf8"));
    const warnings = readFileSync(app.log, "utf8").split("identity provider could not be reached at start-up").length - 1;
    check("start-up logs one warning", warnings === 1, `got ${warnings}`);
  } finally { await stopApp(app); }
}

// 2. Ordinary routes never contact the provider; sign-in fetches discovery on first use.
{
  const provider = new Provider(await freePort());
  const app = await boot(provider);
  try {
    await ready(app);
    await provider.start();
    for (let i = 0; i < 3; i++) await get(app.port, "/hello");
    check("ordinary routes never contact the provider", provider.hits === 0, `hits=${provider.hits}`);
    const login = await get(app.port, "/auth/login");
    check("sign-in fetches discovery on first use", login.status === 302
      && (login.location ?? "").startsWith(`${provider.issuer}/authorize?`) && provider.hits === 1,
      `status=${login.status} hits=${provider.hits} ${login.body}`);
    await get(app.port, "/auth/login");
    check("the discovery document is cached once fetched", provider.hits === 1, `hits=${provider.hits}`);
  } finally { await stopApp(app); await provider.stop(); }
}

// 3. Sign-in answers 503 while the provider is down, and retries at most once a minute.
{
  const provider = new Provider(await freePort());
  const app = await boot(provider);
  try {
    await ready(app);
    const login = await get(app.port, "/auth/login");
    let code = "";
    try { code = JSON.parse(login.body).code; } catch { /* reported below */ }
    check("sign-in answers 503 SSO_PROVIDER_UNAVAILABLE while the provider is down",
      login.status === 503 && code === "SSO_PROVIDER_UNAVAILABLE", `status=${login.status} ${login.body}`);
    const logout = await get(app.port, "/auth/logout", "POST");
    check("signing out still returns to the application", logout.status === 302 && logout.location === "/",
      `status=${logout.status} location=${logout.location} ${logout.body}`);
    await provider.start();
    const again = await get(app.port, "/auth/login");
    check("no new fetch within 60 seconds of a failed one", again.status === 503 && provider.hits === 0,
      `status=${again.status} hits=${provider.hits}`);
    check("ordinary routes still serve", (await get(app.port, "/hello")).status === 200);
  } finally { await stopApp(app); await provider.stop(); }
}

// 4. A wrong discovery document still stops the start.
{
  const wrong = await new Provider(await freePort(), "https://another-issuer.example").start();
  const app = await boot(wrong);
  try {
    const code = await Promise.race([app.exited, sleep(30000).then(() => "still running")]);
    check("a wrong discovery document still stops the start",
      code !== "still running" && code !== 0
        && readFileSync(app.log, "utf8").includes("OIDC discovery issuer does not exactly match configuration")
        && wrong.hits === 1,
      `exit=${code} hits=${wrong.hits} ${readFileSync(app.log, "utf8").slice(-400)}`);
  } finally { await stopApp(app); await wrong.stop(); }
}

console.log(`\nResults: ${passed} passed, ${failed} failed\n`);
process.exit(failed > 0 ? 1 : 0);
