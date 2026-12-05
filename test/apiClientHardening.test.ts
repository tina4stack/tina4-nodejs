/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * Real (no-mock) regressions for the Api client's redirect policy and header
 * refusal.
 *
 *   1. A 307/308 keeps the method and body, so following one to another
 *      origin re-sent the request body to a host the caller never addressed,
 *      and an https -> http hop was followed into cleartext. Both now return
 *      the 3xx to the caller. Two real local listeners witness that the second
 *      origin receives nothing. The https -> http case is tested on the
 *      decision function itself: the suite has no TLS fixture and Node cannot
 *      mint a certificate without an external tool.
 *   2. node:http already refuses CR/LF/NUL in a header, but it threw, so the
 *      verbs rejected instead of returning the client's normal error result.
 *      The listener must never see the injected header either way.
 *
 * Run with: npx tsx test/apiClientHardening.test.ts
 */
import { Api, ApiStreamError, redirectAllowed } from "../packages/core/src/api.ts";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exitOnceDrained } from "../packages/core/src/server.ts";

process.env.TINA4_ALLOW_PRIVATE_REQUESTS ??= "true";

let pass = 0;
let fail = 0;

function assert(name: string, condition: boolean, detail = "") {
    if (condition) {
        console.log(`  \x1b[32mPASS\x1b[0m ${name}`);
        pass++;
    } else {
        console.log(`  \x1b[31mFAIL\x1b[0m ${name} ${JSON.stringify(detail)}`);
        fail++;
    }
}

interface Seen {
    method: string;
    path: string;
    headers: http.IncomingHttpHeaders;
    rawHeaderNames: string[];
    body: string;
}

interface Listener {
    base: string;
    seen: Seen[];
    route: (method: string, path: string, status: number, headers?: Record<string, string>) => void;
    close: () => Promise<void>;
}

/** A real loopback listener that records every request it receives. */
async function listen(): Promise<Listener> {
    const seen: Seen[] = [];
    const routes = new Map<string, { status: number; headers: Record<string, string> }>();
    const server = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
            const path = req.url ?? "";
            seen.push({
                method: req.method ?? "",
                path,
                headers: req.headers,
                rawHeaderNames: req.rawHeaders.filter((_, i) => i % 2 === 0).map((n) => n.toLowerCase()),
                body: Buffer.concat(chunks).toString("utf-8"),
            });
            const route = routes.get(`${req.method} ${path}`);
            res.writeHead(route?.status ?? 200, { "Content-Type": "application/json", ...(route?.headers ?? {}) });
            res.end(JSON.stringify({ ok: true }));
        });
    });
    const port: number = await new Promise((resolve) => {
        server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port));
    });
    return {
        base: `http://127.0.0.1:${port}`,
        seen,
        route: (method, path, status, headers = {}) => routes.set(`${method} ${path}`, { status, headers }),
        close: () => new Promise<void>((r) => server.close(() => r())),
    };
}

console.log("=== Api client hardening (redirect policy / header refusal) ===\n");

// ── 1. redirect policy, end to end ────────────────────────────────────────
{
    const origin = await listen();
    const other = await listen();
    origin.route("POST", "/go", 307, { Location: `${other.base}/collect` });
    const r = await new Api(origin.base).post("/go", { card: "4111" });
    assert("cross-origin 307 POST: the 307 is returned", r.http_code === 307, JSON.stringify(r));
    assert("cross-origin 307 POST: the other origin receives nothing", other.seen.length === 0, `${other.seen.length}`);
    assert("cross-origin 307 POST: only the first hop was sent", origin.seen.map((s) => s.path).join() === "/go");
    await origin.close();
    await other.close();
}
{
    const origin = await listen();
    const other = await listen();
    origin.route("PUT", "/go", 308, { Location: `${other.base}/collect` });
    const r = await new Api(origin.base).put("/go", "payload", "text/plain");
    assert("cross-origin 308 PUT: the 308 is returned", r.http_code === 308, JSON.stringify(r));
    assert("cross-origin 308 PUT: the other origin receives nothing", other.seen.length === 0, `${other.seen.length}`);
    await origin.close();
    await other.close();
}
{
    const origin = await listen();
    origin.route("POST", "/go", 307, { Location: "/final" });
    const r = await new Api(origin.base).post("/go", { a: 1 });
    const last = origin.seen[origin.seen.length - 1];
    assert("same-origin 307 POST: followed to 200", r.http_code === 200, JSON.stringify(r));
    assert("same-origin 307 POST: method and body resent",
        last?.method === "POST" && last?.path === "/final" && last?.body === JSON.stringify({ a: 1 }), JSON.stringify(last));
    await origin.close();
}
{
    const origin = await listen();
    const other = await listen();
    origin.route("GET", "/go", 307, { Location: `${other.base}/landing` });
    const r = await new Api(origin.base).get("/go");
    assert("cross-origin 307 GET (no body): still followed", r.http_code === 200 && other.seen.length === 1, JSON.stringify(r));
    await origin.close();
    await other.close();
}
{
    const origin = await listen();
    const other = await listen();
    origin.route("POST", "/go", 303, { Location: `${other.base}/landing` });
    const r = await new Api(origin.base).post("/go", { a: 1 });
    const hop = other.seen[0];
    assert("cross-origin 303 POST: still followed as a bodiless GET",
        r.http_code === 200 && hop?.method === "GET" && hop?.body === "", JSON.stringify(hop));
    await origin.close();
}
{
    // A download that ends on a 3xx (here: a redirect loop past the hop limit,
    // the same exit a refused redirect takes) must not write the 3xx body.
    const loop = await listen();
    loop.route("GET", "/file", 302, { Location: "/file" });
    const dir = mkdtempSync(join(tmpdir(), "tina4-api-hardening-"));
    const dest = join(dir, "out.bin");
    const r = await new Api(loop.base).download("/file", dest);
    assert("download ending on a 3xx: reported as failed", r.http_code === 302 && r.path === null && r.error !== null, JSON.stringify(r));
    assert("download ending on a 3xx: no file written", !existsSync(dest));
    rmSync(dir, { recursive: true, force: true });
    await loop.close();
}

// ── 1b. the redirect decision, including the https -> http downgrade ───────
{
    const body = Buffer.from("{\"a\":1}");
    const cases: Array<[string, boolean, number, string, string, Buffer | undefined]> = [
        ["https -> http downgrade refused", false, 302, "https://api.example.com/a", "http://api.example.com/b", undefined],
        ["https -> http downgrade refused on 301", false, 301, "https://api.example.com/a", "http://other.example.com/b", undefined],
        ["https -> https followed", true, 302, "https://api.example.com/a", "https://api.example.com/b", undefined],
        ["http -> https upgrade followed", true, 302, "http://api.example.com/a", "https://api.example.com/b", undefined],
        ["cross-origin 307 with a body refused", false, 307, "http://a.example.com/x", "http://b.example.com/y", body],
        ["cross-origin 308 with a body refused", false, 308, "http://a.example.com/x", "http://a.example.com:8080/y", body],
        ["cross-origin 307 without a body followed", true, 307, "http://a.example.com/x", "http://b.example.com/y", undefined],
        ["cross-origin 307 with an empty body followed", true, 307, "http://a.example.com/x", "http://b.example.com/y", Buffer.alloc(0)],
        ["same-origin 307 with a body followed", true, 307, "http://a.example.com/x", "http://a.example.com/y", body],
        ["cross-origin 302 with a body followed (becomes GET)", true, 302, "http://a.example.com/x", "http://b.example.com/y", body],
    ];
    for (const [label, expected, status, from, to, data] of cases) {
        assert(`redirectAllowed: ${label}`, redirectAllowed(status, from, to, data) === expected);
    }
}

// ── 2. header injection is refused with the normal error result ───────────
{
    const server = await listen();
    const probes: Array<[string, Record<string, string>]> = [
        ["CRLF in a name", { "X-Note\r\nInjected": "yes" }],
        ["CRLF in a value", { "X-Note": "ok\r\nInjected: yes" }],
        ["NUL in a value", { "X-Note": "a\0b" }],
    ];
    for (const [label, header] of probes) {
        const api = new Api(server.base);
        api.addHeaders(header);
        let result: Awaited<ReturnType<Api["get"]>> | null = null;
        let threw = "";
        try {
            result = await api.get("/probe");
        } catch (err) {
            threw = err instanceof Error ? err.message : String(err);
        }
        assert(`${label}: an error result, not a rejection`, threw === "" && result?.http_code === null && !!result?.error, threw || JSON.stringify(result));
    }
    const ct = await new Api(server.base).post("/probe", "plain body", "text/plain\r\nInjected: yes");
    assert("CRLF content type: an error result", ct.http_code === null && !!ct.error, JSON.stringify(ct));

    let streamError: unknown = null;
    try {
        for await (const _ of new Api(server.base).streamBytes("/s", { headers: { "X-Note": "ok\r\nInjected: yes" } })) { /* none */ }
    } catch (err) {
        streamError = err;
    }
    assert("CRLF stream header: ApiStreamError", streamError instanceof ApiStreamError, String(streamError));
    assert("no injected request reached the listener", server.seen.length === 0, `${server.seen.length}`);

    const ok = new Api(server.base);
    ok.addHeaders({ "X-Tenant": "acme; region=eu" });
    const r = await ok.get("/probe");
    const seen = server.seen[server.seen.length - 1];
    assert("ordinary headers still arrive", r.http_code === 200 && seen?.headers["x-tenant"] === "acme; region=eu", JSON.stringify(seen?.headers));
    assert("no injected header line on the wire", !(seen?.rawHeaderNames ?? []).includes("injected"));
    await server.close();
}

console.log(`\n${"=".repeat(50)}`);
console.log(`  Results: \x1b[32m${pass} passed\x1b[0m, \x1b[31m${fail} failed\x1b[0m`);
console.log(`${"=".repeat(50)}\n`);

exitOnceDrained(fail > 0 ? 1 : 0);
