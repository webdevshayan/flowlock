/**
 * SSRF guard for the http.request node.
 *
 * Rules:
 * - Only http: and https: schemes are allowed.
 * - The target host is resolved (or parsed, when it is an IP literal) and
 *   every resulting address must be public. Any blocked address, or a DNS
 *   resolution failure, rejects the request (fail-closed).
 * - Blocked ranges: 127.0.0.0/8, 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16,
 *   169.254.0.0/16, 0.0.0.0/8, ::1, :: (unspecified), fc00::/7, fe80::/10,
 *   IPv4-mapped IPv6 (::ffff:0:0/96) and NAT64 (64:ff9b::/96) translations
 *   of the blocked IPv4 ranges.
 */

import { SsrfError } from "./errors";

export type DnsResolver = (hostname: string) => Promise<string[]>;

interface Ipv4Address {
  kind: "ipv4";
  /** Four octets, each 0-255. */
  octets: [number, number, number, number];
}

interface Ipv6Address {
  kind: "ipv6";
  /** Eight 16-bit groups. */
  groups: [number, number, number, number, number, number, number, number];
}

type IpAddress = Ipv4Address | Ipv6Address;

const MAX_U32 = 0xffff_ffff;

/**
 * Parse an IP address literal. Accepts:
 * - strict dotted-quad IPv4 ("127.0.0.1")
 * - WHATWG-style IPv4 forms ("0x7f000001", "2130706433", "127.1", "0x7f.1")
 * - IPv6 ("::1", "fc00::1", "::ffff:10.0.0.1", "64:ff9b::10.0.0.1")
 * Returns null for anything that is not a valid IP literal (i.e. a domain).
 */
export function parseIpAddress(input: string): IpAddress | null {
  const trimmed = input.trim();
  if (trimmed === "") return null;
  // A colon means IPv6.
  if (trimmed.includes(":")) return parseIpv6(trimmed);
  // IPv4 (possibly in a non-dotted WHATWG form).
  if (/^[0-9.xXa-fA-F]+$/.test(trimmed)) return parseIpv4(trimmed);
  return null;
}

function parseIpv4Number(token: string, max: number): number | null {
  if (token === "") return null;
  let value: number;
  if (token.length >= 2 && token.startsWith("0x")) {
    if (!/^[0-9a-fA-F]+$/.test(token.slice(2))) return null;
    value = Number.parseInt(token.slice(2), 16);
  } else if (token.length >= 2 && token.startsWith("0")) {
    if (!/^[0-7]+$/.test(token)) return null;
    value = Number.parseInt(token.slice(1), 8);
  } else {
    if (!/^[0-9]+$/.test(token)) return null;
    value = Number.parseInt(token, 10);
  }
  if (!Number.isFinite(value) || value > max) return null;
  return value;
}

function parseIpv4(input: string): Ipv4Address | null {
  // WHATWG IPv4 parser: 1-4 dot-separated parts, each decimal/hex/octal,
  // where the last part may carry the remaining 8-24 bits.
  if (input.includes("::") || input.includes(":")) return null;
  const parts = input.split(".");
  if (parts.length < 1 || parts.length > 4) return null;
  const numbers: number[] = [];
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i] as string;
    if (part === "" && parts.length > 1 && i === parts.length - 1) return null;
    // All parts except the last must fit in 8 bits; the last carries the rest.
    const isLast = i === parts.length - 1;
    const value = parseIpv4Number(part, isLast ? MAX_U32 : 255);
    if (value === null) return null;
    numbers.push(value);
  }
  if (numbers.length === 4) {
    return {
      kind: "ipv4",
      octets: [numbers[0] as number, numbers[1] as number, numbers[2] as number, numbers[3] as number],
    };
  }
  if (numbers[numbers.length - 1] === undefined) return null;
  const last = numbers[numbers.length - 1] as number;
  if (last > Math.pow(256, 5 - numbers.length) - 1) return null;
  let packed = last;
  for (let i = 0; i < numbers.length - 1; i++) {
    const n = numbers[i] as number;
    if (n > 255) return null;
    packed = packed + n * Math.pow(256, 3 - i);
  }
  return {
    kind: "ipv4",
    octets: [
      Math.floor(packed / 16777216) % 256,
      Math.floor(packed / 65536) % 256,
      Math.floor(packed / 256) % 256,
      packed % 256,
    ],
  };
}

function parseIpv6GroupsCore(
  head: string[],
  tail: string[],
  dottedQuadTail: [number, number] | null
): [number, number, number, number, number, number, number, number] | null {
  const groups: number[] = [];
  for (const g of head) {
    const v = parseGroup16(g);
    if (v === null) return null;
    groups.push(v);
  }
  const tailGroups: number[] = [];
  for (const g of tail) {
    const v = parseGroup16(g);
    if (v === null) return null;
    tailGroups.push(v);
  }
  if (dottedQuadTail !== null) tailGroups.push(dottedQuadTail[0], dottedQuadTail[1]);
  const total = groups.length + tailGroups.length;
  if (total > 8) return null;
  const compressed = 8 - total;
  if (compressed < 0) return null;
  const result: number[] = [];
  result.push(...groups);
  for (let i = 0; i < compressed; i++) result.push(0);
  result.push(...tailGroups);
  return [result[0] as number, result[1] as number, result[2] as number, result[3] as number, result[4] as number, result[5] as number, result[6] as number, result[7] as number];
}

function parseGroup16(token: string): number | null {
  if (token === "" || token.length > 4) return null;
  if (!/^[0-9a-fA-F]+$/.test(token)) return null;
  return Number.parseInt(token, 16);
}

/**
 * Parse a dotted-quad tail of an IPv6 address (e.g. the "10.0.0.1" in
 * "::ffff:10.0.0.1") into two 16-bit groups, or null when invalid.
 */
function parseDottedQuadTail(input: string): [number, number] | null {
  const parts = input.split(".");
  if (parts.length !== 4) return null;
  const octets: number[] = [];
  for (const part of parts) {
    const v = parseIpv4Number(part, 255);
    if (v === null) return null;
    octets.push(v);
  }
  const hi = ((octets[0] as number) << 8) | (octets[1] as number);
  const lo = ((octets[2] as number) << 8) | (octets[3] as number);
  return [hi, lo];
}

function parseIpv6(input: string): Ipv6Address | null {
  // Strip a zone id ("fe80::1%eth0") — zones are never valid targets here.
  const percent = input.indexOf("%");
  const candidate = percent === -1 ? input : input.slice(0, percent);
  if (candidate === "" || candidate.includes(":::")) return null;
  const doubleColon = candidate.indexOf("::");
  if (doubleColon !== -1) {
    // Only one "::" is allowed.
    if (candidate.indexOf("::", doubleColon + 1) !== -1) return null;
    const headPart = candidate.slice(0, doubleColon);
    const tailPart = candidate.slice(doubleColon + 2);
    if (headPart === "" && tailPart === "") {
      return { kind: "ipv6", groups: [0, 0, 0, 0, 0, 0, 0, 0] };
    }
    const head = headPart === "" ? [] : headPart.split(":");
    const tailSplit = splitIpv6Tail(tailPart);
    if (tailSplit === null) return null;
    const groups = parseIpv6GroupsCore(head, tailSplit.groups, tailSplit.dottedQuad);
    return groups === null ? null : { kind: "ipv6", groups };
  }
  // No "::" — must be a full 8-group address (possibly with a dotted tail).
  const tailSplit = splitIpv6Tail(candidate);
  if (tailSplit === null) return null;
  const groups = parseIpv6GroupsCore(tailSplit.groups, [], tailSplit.dottedQuad);
  return groups === null ? null : { kind: "ipv6", groups };
}

function splitIpv6Tail(
  tail: string
): { groups: string[]; dottedQuad: [number, number] | null } | null {
  if (tail === "") return { groups: [], dottedQuad: null };
  const lastColon = tail.lastIndexOf(":");
  if (lastColon === -1) {
    // Tail is either one group or a dotted quad.
    if (tail.includes(".")) {
      const quad = parseDottedQuadTail(tail);
      return quad === null ? null : { groups: [], dottedQuad: quad };
    }
    return { groups: [tail], dottedQuad: null };
  }
  const headOfTail = tail.slice(0, lastColon);
  const finalPart = tail.slice(lastColon + 1);
  const groups = headOfTail.split(":");
  if (finalPart === "") {
    return { groups: [...groups, ""], dottedQuad: null };
  }
  if (finalPart.includes(".")) {
    const quad = parseDottedQuadTail(finalPart);
    if (quad === null) return null;
    if (groups.some((g) => g.includes("."))) return null;
    return { groups, dottedQuad: quad };
  }
  return { groups: [...groups, finalPart], dottedQuad: null };
}

/** Convert a 16-bit group pair into IPv4 octets. */
function groupsToOctets(hi: number, lo: number): [number, number, number, number] {
  return [Math.floor(hi / 256) % 256, hi % 256, Math.floor(lo / 256) % 256, lo % 256];
}

/**
 * Decide whether an address must be blocked. Returns the matched range name
 * ("loopback", "private", ...) or null when the address is public.
 * IPv4-mapped and NAT64 IPv6 forms are translated to IPv4 first.
 */
export function blockedRange(address: IpAddress): string | null {
  if (address.kind === "ipv6") {
    const g = address.groups;
    const isZero = (n: number): boolean => n === 0;
    // :: (unspecified) and ::1 (loopback)
    if (g.every(isZero)) return ":: (unspecified)";
    if (g.slice(0, 7).every(isZero) && g[7] === 1) return "::1 (IPv6 loopback)";
    // IPv4-mapped ::ffff:0:0/96 → translate to IPv4.
    if (g.slice(0, 5).every(isZero) && g[5] === 0xffff) {
      const octets = groupsToOctets(g[6] as number, g[7] as number);
      return blockedRange({ kind: "ipv4", octets });
    }
    // NAT64 64:ff9b::/96 → translate to IPv4.
    if (
      g[0] === 0x0064 &&
      g[1] === 0xff9b &&
      g.slice(2, 6).every(isZero)
    ) {
      const octets = groupsToOctets(g[6] as number, g[7] as number);
      return blockedRange({ kind: "ipv4", octets });
    }
    // fc00::/7 — mask the first 7 bits of the first 16-bit group.
    if ((g[0] & 0xfe00) === 0xfc00) return "fc00::/7 (IPv6 unique local)";
    // fe80::/10 — IPv6 link-local.
    if ((g[0] & 0xffc0) === 0xfe80) return "fe80::/10 (IPv6 link-local)";
    return null;
  }
  const [a, b] = address.octets;
  if (a === 0) return "0.0.0.0/8 (this network)";
  if (a === 127) return "127.0.0.0/8 (IPv4 loopback)";
  if (a === 10) return "10.0.0.0/8 (private)";
  if (a === 172 && b >= 16 && b <= 31) return "172.16.0.0/12 (private)";
  if (a === 192 && b === 168) return "192.168.0.0/16 (private)";
  if (a === 169 && b === 254) return "169.254.0.0/16 (link-local / cloud metadata)";
  return null;
}

/**
 * Parse a hostname into an IP literal, or null when it is a domain name.
 * Bracketed IPv6 ("[::1]") is unwrapped first.
 */
export function parseHostnameAsIp(hostname: string): IpAddress | null {
  let candidate = hostname;
  if (candidate.startsWith("[") && candidate.endsWith("]")) {
    candidate = candidate.slice(1, -1);
  }
  return parseIpAddress(candidate);
}

/**
 * Resolve a URL and assert that every address it can connect to is public.
 * DNS failures are fatal (fail-closed). Returns the validated URL object.
 */
export async function assertPublicUrl(
  rawUrl: string,
  resolveDns: DnsResolver
): Promise<URL> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new SsrfError(`invalid URL: ${JSON.stringify(rawUrl)}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new SsrfError(`blocked scheme ${url.protocol}: only http and https are allowed`);
  }
  const hostname = url.hostname;
  if (hostname === "") throw new SsrfError("URL has no hostname");

  const literal = parseHostnameAsIp(hostname);
  if (literal !== null) {
    const range = blockedRange(literal);
    if (range !== null) {
      throw new SsrfError(`blocked target address ${hostname} (${range})`);
    }
    return url;
  }

  let addresses: string[];
  try {
    addresses = await resolveDns(hostname);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new SsrfError(`DNS resolution failed for ${hostname} (fail-closed): ${detail}`);
  }
  if (addresses.length === 0) {
    throw new SsrfError(`DNS resolution returned no addresses for ${hostname} (fail-closed)`);
  }
  for (const address of addresses) {
    const ip = parseIpAddress(address);
    if (ip === null) {
      throw new SsrfError(`DNS returned an unparseable address ${address} (fail-closed)`);
    }
    const range = blockedRange(ip);
    if (range !== null) {
      throw new SsrfError(
        `${hostname} resolves to blocked address ${address} (${range})`
      );
    }
  }
  return url;
}
