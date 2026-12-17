/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * The buffered state behind each response builder, and the one commit
 * (ADR-0050). response.ts selects representations into this state; the
 * dispatcher's finaliser calls commitResponse() once, after the after-hooks.
 */
import type { ServerResponse } from "node:http";
import type { Tina4Response } from "./types.js";
import { closeFd, streamFile, type OpenFile } from "./responseStreaming.js";

/** Marks a raw response whose body goes out in chunks, so no stage buffers it whole. */
export const UNBUFFERED_BODY = Symbol.for("tina4.response.unbuffered");

/** RFC 9110: these statuses carry no representation. */
const BODYLESS = new Set([204, 205, 304]);

/** The buffered state of one request's response builder. */
export interface BuilderState {
  raw: ServerResponse;
  /** The selected buffered representation, or null. */
  body: Buffer | null;
  /** An open regular file selected by file(): streamed at commit, never loaded. */
  file: OpenFile | null;
  /** True once a representation (possibly empty) has been selected. */
  selected: boolean;
  /** Counts every mutation, so dispatch can tell an untouched response (204). */
  touches: number;
  /** True once status() or a helper status chose the status. */
  statusChosen: boolean;
  /** True once the finaliser has started committing. */
  committed: boolean;
  /** The headers as they stood when the handler started, restored by resetResponse(). */
  snapshot: Record<string, string | number | string[]> | null;
}

const STATES = new WeakMap<object, BuilderState>();

/** A fresh state for a new builder over `raw`. */
export function newBuilderState(raw: ServerResponse): BuilderState {
  return { raw, body: null, file: null, selected: false, touches: 0, statusChosen: false, committed: false, snapshot: null };
}

/** Bind a builder to its state. */
export function bindState(res: Tina4Response, state: BuilderState): void {
  STATES.set(res, state);
}

function stateOf(res: Tina4Response | null | undefined): BuilderState | undefined {
  return res ? STATES.get(res) : undefined;
}

/** Close the file a state selected, if any, and forget it. */
export function closeFile(state: BuilderState): void {
  if (state.file === null) return;
  closeFd(state.file.fd);
  state.file = null;
}

/**
 * Has this response been answered: a representation selected on the builder,
 * or bytes already on the raw transport (a stream, or a stage that wrote raw)?
 * Every stage that used to ask `res.raw.writableEnded` asks this instead,
 * because helpers no longer write on call.
 */
export function isAnswered(res: Tina4Response): boolean {
  const raw = res.raw;
  return (stateOf(res)?.selected ?? false) || raw.writableEnded || raw.headersSent;
}

/** How many times the builder has been mutated (dispatch compares before/after the handler). */
export function responseTouches(res: Tina4Response): number {
  return stateOf(res)?.touches ?? 0;
}

/**
 * Remember the fields as they stand when the handler starts, so a failure
 * inside the handler can put them back (RT-J08: a serialization failure
 * commits nothing the handler set).
 */
export function markHandlerStart(res: Tina4Response): void {
  const state = stateOf(res);
  if (state) state.snapshot = { ...state.raw.getHeaders() } as Record<string, string | number | string[]>;
}

/**
 * Discard everything the handler selected before an error response replaces
 * it: the representation, an open file, and every field the handler set since
 * markHandlerStart(). Fields set before the handler (the request id, security
 * and CORS headers from middleware) stay.
 */
export function resetResponse(res: Tina4Response): void {
  const state = stateOf(res);
  if (!state || state.raw.headersSent) return;
  closeFile(state);
  state.body = null;
  state.selected = false;
  if (state.snapshot !== null) {
    for (const name of state.raw.getHeaderNames()) state.raw.removeHeader(name);
    for (const [name, value] of Object.entries(state.snapshot)) state.raw.setHeader(name, value);
  }
}

/**
 * Drop the selected representation so an error response can replace it: the
 * body, an open file and the fields that describe that body (Content-Type,
 * Content-Length, Content-Disposition). Every other field already set - a
 * cookie, the request id, security and CORS headers, anything the handler or
 * a hook added - stays, as it does in tina4-python, tina4-php and tina4-ruby.
 * A failed HANDLER is different: dispatch calls resetResponse() first, which
 * puts the fields back to their state before the handler ran.
 */
export function dropRepresentation(res: Tina4Response): void {
  const state = stateOf(res);
  if (!state || state.raw.headersSent) return;
  closeFile(state);
  state.body = null;
  state.selected = false;
  state.raw.removeHeader("Content-Type");
  state.raw.removeHeader("Content-Length");
  state.raw.removeHeader("Content-Disposition");
}

/** Mark the handler's untouched, empty response as 204 No Content (ADR-0050 amendment). */
export function selectNoContent(res: Tina4Response): void {
  const state = stateOf(res);
  if (!state) return;
  state.raw.statusCode = 204;
  state.body = Buffer.alloc(0);
  state.selected = true;
}

/** 204, 205 and 304: no representation, so none of its fields (validators kept). */
function commitBodyless(raw: ServerResponse, state: BuilderState): void {
  closeFile(state);
  raw.removeHeader("Content-Type");
  raw.removeHeader("Content-Length");
  raw.removeHeader("Content-Disposition");
  raw.end();
}

/** A file: its length came from the opened file, so no stage may buffer, gzip or hash it. */
async function commitFile(raw: ServerResponse, file: OpenFile): Promise<void> {
  (raw as unknown as Record<symbol, boolean>)[UNBUFFERED_BODY] = true;
  if ((raw.req?.method ?? "GET").toUpperCase() === "HEAD") {
    closeFd(file.fd);
    raw.end();
    return;
  }
  await streamFile(raw, file.fd, file.size);
}

/**
 * The finaliser's one commit (ADR-0050): runs once, after the after-hooks have
 * unwound, and applies the bodyless rules in one place.
 *
 *   204 / 205   no representation, no Content-Type, no Content-Length
 *   304         no representation, validators kept, no Content-Length
 *   HEAD        the GET's fields, no content (headStripIntercept drops the bytes)
 *   a file      streamed from the descriptor file() opened, in bounded chunks
 *   otherwise   the buffered bytes
 *
 * A response a stage already wrote raw, or a stream that committed on its
 * first chunk, is left alone. Code that hosts createResponse() outside
 * startServer() calls this after its handler.
 */
export async function commitResponse(res: Tina4Response): Promise<void> {
  const raw = res.raw;
  const state = stateOf(res);
  if (raw.writableEnded || raw.headersSent) {
    if (state) closeFile(state);
    return;
  }
  if (!state) {
    raw.end();
    return;
  }
  if (state.committed) return;
  state.committed = true;
  if (BODYLESS.has(raw.statusCode)) return commitBodyless(raw, state);

  const file = state.file;
  if (file !== null) {
    state.file = null;
    return commitFile(raw, file);
  }
  if (state.body !== null && state.body.length > 0) raw.end(state.body);
  else raw.end();
}
