/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * The request path a route is matched against, and the decoding of the
 * parameters it captures. Its own module so every path-based gate that runs
 * BEFORE the router (the /__dev gate) can test the same path the router
 * matches, without importing the router.
 */

/**
 * The two escapes that stay encoded while a path is matched: an encoded "/"
 * must stay inside its segment (`/f/a%2Fb` is ONE segment, so it can never
 * reach `/f/{x}/{y}`), and an encoded "%" must not become the start of a new
 * escape (`%252F` is the text `%2F`, never a slash).
 */
const KEPT_ESCAPES = /(%2[fF]|%25)/;

/** A run of one or more percent-escapes, decoded together as UTF-8. */
const ESCAPE_RUN = /(?:%[0-9A-Fa-f]{2})+/g;

/**
 * Decode every well-formed percent-escape in `text` as UTF-8. Never throws:
 * an invalid UTF-8 sequence becomes U+FFFD and a malformed escape ("%A",
 * "%zz") stays as written. "+" is a literal plus in a path, never a space.
 * Same result as Python's `unquote` / PHP's `rawurldecode`.
 */
export function decodePercent(text: string): string {
  if (!text.includes("%")) return text;
  return text.replace(ESCAPE_RUN, (run) => Buffer.from(run.replace(/%/g, ""), "hex").toString("utf8"));
}

/**
 * The form of a request path that route patterns are matched against.
 *
 * `path` is the path as the URL parser left it, still percent-encoded. Every
 * escape is decoded EXCEPT %2F and %25, so a literal route reads naturally
 * (`/caf%C3%A9` reaches `/café`, `/two%20words` reaches `/two words`) while an
 * encoded slash can never cross a segment boundary. Each captured parameter
 * is then decoded exactly once by {@link decodePercent}. Same rule as
 * tina4-php and tina4-python.
 */
export function matchablePath(path: string): string {
  if (!path.includes("%")) return path;
  return path
    .split(KEPT_ESCAPES)
    .map((piece, i) => (i % 2 ? piece : decodePercent(piece)))
    .join("");
}
