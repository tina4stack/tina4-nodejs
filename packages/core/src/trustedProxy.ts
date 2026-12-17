/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * Which upstream hops are allowed to speak for a client (ADR-0019, ADR-0049).
 *
 * X-Forwarded-For is written by whoever sends it. Reading it unconditionally
 * lets any client choose its own rate-limit bucket, and - worse - choose
 * SOMEONE ELSE'S, which is a starvation primitive against a third party. So
 * the forwarding headers are believed only when the raw socket peer is a proxy
 * the operator has explicitly declared.
 *
 * Configured by TINA4_TRUSTED_PROXIES: a comma list of exact addresses and/or
 * CIDR ranges, IPv4 and IPv6 ("10.0.0.0/8, 192.168.1.5, ::1, fd00::/8"), or a
 * JSON array of those strings. Empty or unset means trust NOTHING, which is the
 * secure default. An entry that is not exactly an address or a network stops
 * startup (ADR-0049 supersedes ADR-0019's skip-and-log).
 *
 * Zero-dependency: node: has no CIDR matcher or canonical IPv6 printer, so the
 * packing, prefix comparison and RFC 5952 text are done here over byte arrays.
 */

import { Log } from "./logger.js";

/** [packed network address, prefix bits] */
type Network = [Uint8Array, number];

/** TINA4_TRUSTED_PROXIES holds an entry that cannot work (ADR-0049). */
export class TrustedProxyConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TrustedProxyConfigError";
  }
}

// Parsed TINA4_TRUSTED_PROXIES, cached on the raw env string so a change is
// picked up but the parse does not run per request.
let cachedRaw: string | null = null;
let cachedNetworks: Network[] = [];

/** One IPv4 octet: no sign, no exponent, no zero padding ("010" is ambiguous). */
const OCTET = /^(0|[1-9][0-9]{0,2})$/;

function parseIpv4(value: string): Uint8Array | null {
  const parts = value.split(".");
  if (parts.length !== 4) return null;
  const bytes = new Uint8Array(4);
  for (let i = 0; i < 4; i++) {
    if (!OCTET.test(parts[i])) return null;
    const n = Number(parts[i]);
    if (n > 255) return null;
    bytes[i] = n;
  }
  return bytes;
}

function parseIpv6(value: string): Uint8Array | null {
  const halves = value.split("::");
  if (halves.length > 2) return null;
  const compressed = halves.length === 2;

  const expand = (chunk: string): string[] => (chunk === "" ? [] : chunk.split(":"));
  // A trailing IPv4 literal (::ffff:10.0.0.1) occupies the last two groups, and
  // only the address's very last group may be one.
  const toGroups = (source: string[], mayEndInIpv4: boolean): string[] | null => {
    const into: string[] = [];
    for (let i = 0; i < source.length; i++) {
      const part = source[i];
      if (part.includes(".")) {
        if (!mayEndInIpv4 || i !== source.length - 1) return null;
        const v4 = parseIpv4(part);
        if (!v4) return null;
        into.push(((v4[0] << 8) | v4[1]).toString(16), ((v4[2] << 8) | v4[3]).toString(16));
        continue;
      }
      if (!/^[0-9a-fA-F]{1,4}$/.test(part)) return null;
      into.push(part);
    }
    return into;
  };

  const head = toGroups(expand(halves[0]), !compressed);
  const tail = compressed ? toGroups(expand(halves[1]), true) : [];
  if (!head || !tail) return null;

  const missing = 8 - head.length - tail.length;
  // "::" stands for at least one group of zeros.
  if (compressed ? missing < 1 : missing !== 0) return null;
  const groups = [...head, ...Array(compressed ? missing : 0).fill("0"), ...tail];

  const bytes = new Uint8Array(16);
  for (let i = 0; i < 8; i++) {
    const n = parseInt(groups[i], 16);
    bytes[i * 2] = (n >> 8) & 0xff;
    bytes[i * 2 + 1] = n & 0xff;
  }
  return bytes;
}

/** An IPv4-mapped IPv6 address as its IPv4 bytes, so one client has one key. */
function unmapped(packed: Uint8Array): Uint8Array {
  if (packed.length !== 16) return packed;
  for (let i = 0; i < 10; i++) if (packed[i] !== 0) return packed;
  return packed[10] === 0xff && packed[11] === 0xff ? packed.slice(12) : packed;
}

/**
 * Exactly one IP address, or null (ADR-0049). For configuration and forwarded
 * headers: no brackets, ports, zone ids, blanks, hostnames or zero-padded
 * octets. IPv4-mapped IPv6 is unmapped.
 */
function strictAddress(value: string): Uint8Array | null {
  if (!value || value !== value.trim() || value.includes("%")) return null;
  const packed = value.includes(":") ? parseIpv6(value) : parseIpv4(value);
  return packed ? unmapped(packed) : null;
}

/**
 * Pack a SOCKET PEER address to its bytes, unmapping IPv4-in-IPv6. Only the
 * transport's own peer is read this leniently (the "[::1]" bracket form and an
 * IPv6 zone id are stripped); configuration and forwarded headers go through
 * strictAddress, which refuses both.
 *
 * A peer arriving as ::ffff:10.0.0.1 must match an allow-list entry of
 * 10.0.0.0/8 - dual-stack listeners hand out the mapped form routinely, and
 * Node's socket.remoteAddress is a common source of it.
 */
export function packAddress(value: string): Uint8Array | null {
  let address = (value ?? "").trim();
  if (address.startsWith("[")) {
    const close = address.indexOf("]");
    if (close !== -1) address = address.slice(1, close);
  }
  const pct = address.indexOf("%");
  if (pct !== -1) address = address.slice(0, pct);
  if (address === "") return null;
  const packed = address.includes(":") ? parseIpv6(address) : parseIpv4(address);
  return packed ? unmapped(packed) : null;
}

/** The canonical text of packed bytes: dotted IPv4, or RFC 5952 IPv6 (compressed, lower case). */
export function formatAddress(packed: Uint8Array): string {
  if (packed.length === 4) return Array.from(packed).join(".");
  const groups: number[] = [];
  for (let i = 0; i < 16; i += 2) groups.push((packed[i] << 8) | packed[i + 1]);
  // The longest run of two or more zero groups becomes "::" (the first on a tie).
  let bestStart = -1;
  let bestLength = 1;
  for (let i = 0; i < 8;) {
    if (groups[i] !== 0) { i++; continue; }
    let end = i;
    while (end < 8 && groups[end] === 0) end++;
    if (end - i > bestLength) { bestStart = i; bestLength = end - i; }
    i = end;
  }
  const hex = groups.map((g) => g.toString(16));
  if (bestStart === -1) return hex.join(":");
  return `${hex.slice(0, bestStart).join(":")}::${hex.slice(bestStart + bestLength).join(":")}`;
}

/** The canonical text of a socket peer address, or "" when it is not one. */
export function canonicalIp(value: string): string {
  const packed = packAddress(value);
  return packed ? formatAddress(packed) : "";
}

/** A CIDR entry ("10.0.0.0/8") as a network, or null when it is malformed. */
function parseCidr(head: string, suffix: string): Network | null {
  if (strictAddress(head) === null || !/^[0-9]+$/.test(suffix)) return null;
  // A CIDR keeps the family it was written in (as a network it is not unmapped).
  const packed = head.includes(":") ? parseIpv6(head) : parseIpv4(head);
  const bits = Number(suffix);
  if (!packed || bits > packed.length * 8) return null;
  // A CIDR with host bits set names its network: 10.0.0.5/8 is 10.0.0.0/8.
  return [packed.map((byte, i) => byte & ((0xff << (8 - Math.max(0, Math.min(8, bits - i * 8)))) & 0xff)), bits];
}

/** One trusted-proxy entry as a network, or null when it is malformed. */
function parseEntry(entry: string): Network | null {
  if (typeof entry !== "string" || entry === "" || entry.includes("%")) return null;
  const slash = entry.indexOf("/");
  if (slash !== -1) return parseCidr(entry.slice(0, slash), entry.slice(slash + 1));
  const address = strictAddress(entry);
  return address ? [address, address.length * 8] : null;
}

/** A parsed network as its canonical text, e.g. "10.0.0.0/8" or "fd00::/8". */
export function formatNetwork(network: Network): string {
  return `${formatAddress(network[0])}/${network[1]}`;
}

/**
 * Parse TINA4_TRUSTED_PROXIES. Throws TrustedProxyConfigError naming the setting.
 *
 * A comma list ("10.0.0.0/8, 192.168.1.5, ::1, fd00::/8") or a JSON array of
 * strings. Empty or unset means trust nothing. Every entry must be an exact
 * address or a CIDR range: an empty member, a port, brackets, a zone id, a
 * hostname, a zero-padded octet, an out-of-range prefix or a value mixing the
 * two forms stops startup, because a silently skipped entry leaves a real
 * proxy untrusted and looks like the whole site over-limiting.
 */
export function parseTrustedProxies(raw: string | undefined): Network[] {
  const text = (raw ?? "").trim();
  if (text === "") return [];
  let entries: unknown;
  if (text.startsWith("[")) {
    try {
      entries = JSON.parse(text);
    } catch {
      entries = null;
    }
    if (!Array.isArray(entries) || !entries.every((e) => typeof e === "string")) {
      throw new TrustedProxyConfigError(
        `TINA4_TRUSTED_PROXIES=${JSON.stringify(raw)} is not valid: a list must be a JSON array of `
        + 'address or CIDR strings, e.g. ["10.0.0.0/8", "fd00::/8"].',
      );
    }
  } else {
    entries = text.split(",").map((entry) => entry.trim());
  }
  return (entries as string[]).map((entry) => {
    const network = parseEntry(entry);
    if (!network) {
      throw new TrustedProxyConfigError(
        `TINA4_TRUSTED_PROXIES=${JSON.stringify(raw)} is not valid: ${JSON.stringify(entry)} is not an IP address or `
        + "CIDR range. Use exact addresses or networks, e.g. 10.0.0.0/8, 192.168.1.5, fd00::/8 "
        + "(no ports, brackets, zone ids or empty entries).",
      );
    }
    return network;
  });
}

/**
 * The configured trusted-proxy networks, parsed once per distinct config value.
 *
 * Startup validates the setting (an invalid one stops the boot); this is the
 * per-request read. Should the environment be changed to an invalid value
 * after startup, nothing is trusted - the safe reading - and that is logged once.
 */
export function trustedProxyNetworks(): Network[] {
  const raw = process.env.TINA4_TRUSTED_PROXIES ?? "";
  if (raw === cachedRaw) return cachedNetworks;
  let networks: Network[];
  try {
    networks = parseTrustedProxies(raw);
  } catch (error) {
    Log.error(`${(error as Error).message} Trusting no proxy.`);
    networks = [];
  }
  cachedRaw = raw;
  cachedNetworks = networks;
  return networks;
}

/** Do the first `bits` bits of two packed addresses agree? */
function prefixMatches(candidate: Uint8Array, network: Uint8Array, bits: number): boolean {
  const wholeBytes = Math.floor(bits / 8);
  for (let i = 0; i < wholeBytes; i++) {
    if (candidate[i] !== network[i]) return false;
  }
  const remainder = bits % 8;
  if (remainder === 0) return true;
  const mask = (0xff << (8 - remainder)) & 0xff;
  return (candidate[wholeBytes] & mask) === (network[wholeBytes] & mask);
}

function covered(packed: Uint8Array, networks: Network[]): boolean {
  return networks.some(([network, bits]) => network.length === packed.length && prefixMatches(packed, network, bits));
}

/** Is this address a configured trusted proxy? */
export function isTrustedProxy(address: string): boolean {
  const networks = trustedProxyNetworks();
  if (networks.length === 0 || !address) return false;
  const packed = packAddress(address);
  return packed !== null && covered(packed, networks);
}

/** Reset the parsed cache. Test hook - config normally changes only at boot. */
export function resetTrustedProxyCache(): void {
  cachedRaw = null;
  cachedNetworks = [];
}

function headerText(value: string | string[] | undefined): string {
  // A repeated header arrives as an array; joined, it is one comma list.
  return Array.isArray(value) ? value.join(",") : (value ?? "");
}

/**
 * Resolve the canonical client IP (ADR-0049), or "" when the peer is unknown.
 *
 * X-Forwarded-For is consulted only when the raw socket peer is listed in
 * TINA4_TRUSTED_PROXIES; otherwise the peer IS the client.
 *
 * From a trusted peer every comma member must be exactly one IP address. One
 * malformed member (empty, a port, brackets, a zone id, a hostname) voids the
 * whole chain and the peer is used, so a malformed value can never choose a
 * rate-limit bucket. For a valid chain the RIGHTMOST hop that is not itself a
 * trusted proxy wins (a client can prepend; the proxy appends); when every hop
 * is trusted, the leftmost. With no X-Forwarded-For, one valid X-Real-IP is
 * used. Every result is canonical: IPv6 compressed lower case, IPv4-mapped
 * unmapped.
 */
export function resolveClientIp(
  headers: Record<string, string | string[] | undefined>,
  peer: string,
): string {
  const peerIp = packAddress(peer);
  if (!peerIp) return "";
  const networks = trustedProxyNetworks();
  if (networks.length === 0 || !covered(peerIp, networks)) return formatAddress(peerIp);

  const forwarded = headerText(headers["x-forwarded-for"]);
  if (forwarded.trim() !== "") {
    const hops = forwarded.split(",").map((member) => strictAddress(member.trim()));
    if (hops.some((hop) => hop === null)) return formatAddress(peerIp);
    for (let i = hops.length - 1; i >= 0; i--) {
      if (!covered(hops[i]!, networks)) return formatAddress(hops[i]!);
    }
    return formatAddress(hops[0]!);
  }

  const realIp = headerText(headers["x-real-ip"]).trim();
  if (realIp !== "") {
    const parsed = strictAddress(realIp);
    return formatAddress(parsed ?? peerIp);
  }
  return formatAddress(peerIp);
}
