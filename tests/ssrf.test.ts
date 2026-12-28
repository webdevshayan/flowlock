import { describe, expect, it } from "vitest";
import {
  blockedRange,
  parseHostnameAsIp,
  parseIpAddress,
  assertPublicUrl,
} from "@/lib/ssrf";
import { SsrfError } from "@/lib/errors";

/** A resolver that must never be reached in these tests. */
const mustNotResolve = async (hostname: string): Promise<string[]> => {
  throw new Error(`resolver should not have been called for ${hostname}`);
};

const publicResolver = async (): Promise<string[]> => ["93.184.216.34"];

describe("parseIpAddress: IPv4 forms and canonicalization", () => {
  it("parses dotted quads", () => {
    expect(parseIpAddress("127.0.0.1")).toEqual({ kind: "ipv4", octets: [127, 0, 0, 1] });
    expect(parseIpAddress("8.8.8.8")).toEqual({ kind: "ipv4", octets: [8, 8, 8, 8] });
  });

  it("canonicalizes hex form 0x7f000001 (regression)", () => {
    expect(parseIpAddress("0x7f000001")).toEqual({ kind: "ipv4", octets: [127, 0, 0, 1] });
  });

  it("canonicalizes decimal form 2130706433", () => {
    expect(parseIpAddress("2130706433")).toEqual({ kind: "ipv4", octets: [127, 0, 0, 1] });
  });

  it("canonicalizes octal and mixed forms", () => {
    expect(parseIpAddress("0177.0.0.1")).toEqual({ kind: "ipv4", octets: [127, 0, 0, 1] });
    expect(parseIpAddress("0x7f.1")).toEqual({ kind: "ipv4", octets: [127, 0, 0, 1] });
    expect(parseIpAddress("127.1")).toEqual({ kind: "ipv4", octets: [127, 0, 0, 1] });
  });

  it("rejects malformed IPv4", () => {
    expect(parseIpAddress("256.1.1.1")).toBeNull();
    expect(parseIpAddress("1.2.3.4.5")).toBeNull();
    expect(parseIpAddress("a.b.c.d")).toBeNull();
    expect(parseIpAddress("")).toBeNull();
  });
});

describe("parseIpAddress: IPv6 (16-bit group regressions)", () => {
  it("parses ::1", () => {
    expect(parseIpAddress("::1")).toEqual({
      kind: "ipv6",
      groups: [0, 0, 0, 0, 0, 0, 0, 1],
    });
  });

  it("parses full 8-group addresses", () => {
    expect(parseIpAddress("2001:0db8:0000:0000:0000:0000:0000:0001")).toEqual({
      kind: "ipv6",
      groups: [0x2001, 0x0db8, 0, 0, 0, 0, 0, 1],
    });
  });

  it("parses compressed forms", () => {
    expect(parseIpAddress("fc00::5")).toEqual({
      kind: "ipv6",
      groups: [0xfc00, 0, 0, 0, 0, 0, 0, 5],
    });
    expect(parseIpAddress("fe80::")).toEqual({
      kind: "ipv6",
      groups: [0xfe80, 0, 0, 0, 0, 0, 0, 0],
    });
    expect(parseIpAddress("::")).toEqual({
      kind: "ipv6",
      groups: [0, 0, 0, 0, 0, 0, 0, 0],
    });
  });

  it("parses IPv4-mapped tails (::ffff:10.0.0.1) — dotted-quad tail regression", () => {
    expect(parseIpAddress("::ffff:10.0.0.1")).toEqual({
      kind: "ipv6",
      groups: [0, 0, 0, 0, 0, 0xffff, 0x0a00, 0x0001],
    });
    expect(parseIpAddress("0:0:0:0:0:ffff:127.0.0.1")).toEqual({
      kind: "ipv6",
      groups: [0, 0, 0, 0, 0, 0xffff, 0x7f00, 1],
    });
    expect(parseIpAddress("64:ff9b::10.0.0.1")).toEqual({
      kind: "ipv6",
      groups: [0x0064, 0xff9b, 0, 0, 0, 0, 0x0a00, 0x0001],
    });
  });

  it("rejects malformed IPv6", () => {
    expect(parseIpAddress(":::")).toBeNull();
    expect(parseIpAddress("1::2::3")).toBeNull();
    expect(parseIpAddress("12345::")).toBeNull();
    expect(parseIpAddress("1:2:3:4:5:6:7:8:9")).toBeNull();
    expect(parseIpAddress("gggg::1")).toBeNull();
  });

  it("strips zone ids", () => {
    expect(parseIpAddress("fe80::1%eth0")).toEqual({
      kind: "ipv6",
      groups: [0xfe80, 0, 0, 0, 0, 0, 0, 1],
    });
  });
});

describe("blockedRange: every required range", () => {
  const blockedV4: Array<[string, string]> = [
    ["127.0.0.0", "127.0.0.0/8 (IPv4 loopback)"],
    ["127.0.0.1", "127.0.0.0/8 (IPv4 loopback)"],
    ["127.255.255.254", "127.0.0.0/8 (IPv4 loopback)"],
    ["10.0.0.0", "10.0.0.0/8 (private)"],
    ["10.1.2.3", "10.0.0.0/8 (private)"],
    ["10.255.255.255", "10.0.0.0/8 (private)"],
    ["172.16.0.0", "172.16.0.0/12 (private)"],
    ["172.16.0.1", "172.16.0.0/12 (private)"],
    ["172.31.255.255", "172.16.0.0/12 (private)"],
    ["192.168.0.0", "192.168.0.0/16 (private)"],
    ["192.168.1.50", "192.168.0.0/16 (private)"],
    ["192.168.255.255", "192.168.0.0/16 (private)"],
    ["169.254.0.1", "169.254.0.0/16 (link-local / cloud metadata)"],
    ["169.254.169.254", "169.254.0.0/16 (link-local / cloud metadata)"],
    ["0.0.0.0", "0.0.0.0/8 (this network)"],
    ["0.1.2.3", "0.0.0.0/8 (this network)"],
  ];

  for (const [address, range] of blockedV4) {
    it(`blocks ${address}`, () => {
      const ip = parseIpAddress(address);
      expect(ip).not.toBeNull();
      expect(blockedRange(ip as NonNullable<ReturnType<typeof parseIpAddress>>)).toBe(range);
    });
  }

  it("does not over-block private-range boundaries", () => {
    // 172.16/12 ends at 172.31.255.255; 172.32.0.0+ is public.
    expect(blockedRange(parseIpAddress("172.32.0.1") as NonNullable<ReturnType<typeof parseIpAddress>>)).toBeNull();
    // 169.254/16 ends at 169.254.255.255; 169.255.0.0 is public.
    expect(blockedRange(parseIpAddress("169.255.0.1") as NonNullable<ReturnType<typeof parseIpAddress>>)).toBeNull();
    expect(blockedRange(parseIpAddress("8.8.8.8") as NonNullable<ReturnType<typeof parseIpAddress>>)).toBeNull();
    expect(blockedRange(parseIpAddress("93.184.216.34") as NonNullable<ReturnType<typeof parseIpAddress>>)).toBeNull();
  });

  const blockedV6: Array<[string, string]> = [
    ["::1", "::1 (IPv6 loopback)"],
    ["::", ":: (unspecified)"],
    ["fc00::1", "fc00::/7 (IPv6 unique local)"],
    ["fd00::1", "fc00::/7 (IPv6 unique local)"],
    ["fdff:ffff::1", "fc00::/7 (IPv6 unique local)"],
    ["fe80::1", "fe80::/10 (IPv6 link-local)"],
    ["febf::1", "fe80::/10 (IPv6 link-local)"],
    ["::ffff:10.0.0.1", "10.0.0.0/8 (private)"],
    ["::ffff:127.0.0.1", "127.0.0.0/8 (IPv4 loopback)"],
    ["::ffff:169.254.169.254", "169.254.0.0/16 (link-local / cloud metadata)"],
    ["64:ff9b::10.0.0.1", "10.0.0.0/8 (private)"],
    ["64:ff9b::ac10:fe01", "172.16.0.0/12 (private)"],
  ];

  for (const [address, range] of blockedV6) {
    it(`blocks ${address}`, () => {
      const ip = parseIpAddress(address);
      expect(ip).not.toBeNull();
      expect(blockedRange(ip as NonNullable<ReturnType<typeof parseIpAddress>>)).toBe(range);
    });
  }

  it("fc00::/7 boundary: fe00:: and above are not blocked", () => {
    // fc00::/7 covers fc00-fdff only. Regression: masks must operate on
    // whole 16-bit groups.
    expect(blockedRange(parseIpAddress("fe00::1") as NonNullable<ReturnType<typeof parseIpAddress>>)).toBeNull();
    expect(blockedRange(parseIpAddress("3ffe::1") as NonNullable<ReturnType<typeof parseIpAddress>>)).toBeNull();
    expect(blockedRange(parseIpAddress("2001:db8::1") as NonNullable<ReturnType<typeof parseIpAddress>>)).toBeNull();
  });

  it("fe80::/10 boundary: fec0:: and above are not blocked", () => {
    expect(blockedRange(parseIpAddress("fec0::1") as NonNullable<ReturnType<typeof parseIpAddress>>)).toBeNull();
  });

  it("does not translate NAT64 unless the prefix matches exactly", () => {
    expect(blockedRange(parseIpAddress("64:ff9b:1::10.0.0.1") as NonNullable<ReturnType<typeof parseIpAddress>>)).toBeNull();
  });
});

describe("assertPublicUrl with IP-literal hostnames", () => {
  const blockedUrls = [
    "http://127.0.0.1/x",
    "http://10.0.0.1/x",
    "http://172.16.0.9/x",
    "http://192.168.1.1/x",
    "http://169.254.169.254/latest/meta-data/",
    "http://0.0.0.0/x",
    "http://0x7f000001/x",
    "http://2130706433/x",
    "http://[::1]/x",
    "http://[fc00::1]/x",
    "http://[fd12::5]/x",
    "http://[fe80::1]/x",
    "http://[::ffff:10.0.0.1]/x",
    "http://[::ffff:0.0.0.0]/x",
    "http://[64:ff9b::10.0.0.1]/x",
  ];

  for (const url of blockedUrls) {
    it(`rejects ${url}`, async () => {
      await expect(assertPublicUrl(url, mustNotResolve)).rejects.toThrowError(SsrfError);
    });
  }

  it("URL canonicalization routes 0x7f000001 to the blocked loopback range", async () => {
    await expect(assertPublicUrl("http://0x7f000001/x", mustNotResolve)).rejects.toThrowError(
      /blocked target address 127\.0\.0\.1 \(127\.0\.0\.0\/8/
    );
  });

  const publicUrls = ["http://8.8.8.8/x", "https://93.184.216.34/x", "http://172.32.0.1/x", "http://[2001:db8::1]/x"];

  for (const url of publicUrls) {
    it(`allows ${url}`, async () => {
      await expect(assertPublicUrl(url, mustNotResolve)).resolves.toBeInstanceOf(URL);
    });
  }

  it("rejects non-http schemes", async () => {
    await expect(assertPublicUrl("ftp://example.com/x", mustNotResolve)).rejects.toThrowError(/blocked scheme ftp/);
    await expect(assertPublicUrl("file:///etc/passwd", mustNotResolve)).rejects.toThrowError(/blocked scheme file:/);
  });

  it("rejects unparseable URLs", async () => {
    await expect(assertPublicUrl("not a url", mustNotResolve)).rejects.toThrowError(/invalid URL/);
    await expect(assertPublicUrl("http://[invalid]/x", mustNotResolve)).rejects.toThrowError(SsrfError);
  });
});

describe("assertPublicUrl with DNS-resolved hostnames", () => {
  it("rejects hostnames resolving into a blocked range (incl. metadata)", async () => {
    const metadataResolver = async (): Promise<string[]> => ["169.254.169.254"];
    await expect(assertPublicUrl("http://metadata.internal/x", metadataResolver)).rejects.toThrowError(
      /resolves to blocked address 169\.254\.169\.254/
    );
  });

  it("rejects hostnames with any blocked address among several", async () => {
    const resolver = async (): Promise<string[]> => ["93.184.216.34", "::ffff:10.0.0.1"];
    await expect(assertPublicUrl("http://mixed6.example/x", resolver)).rejects.toThrowError(
      /resolves to blocked address ::ffff:10\.0\.0\.1/
    );
  });

  it("rejects IPv6-blocked resolutions (fc00::/7 on resolved addresses)", async () => {
    const resolver = async (): Promise<string[]> => ["fd00::7"];
    await expect(assertPublicUrl("http://v6.internal/x", resolver)).rejects.toThrowError(
      /resolves to blocked address fd00::7/
    );
  });

  it("allows fully public resolutions", async () => {
    const resolver = async (): Promise<string[]> => ["93.184.216.34", "2606:2800:220:1:248:1893:25c8:1946"];
    await expect(assertPublicUrl("https://example.com/x", resolver)).resolves.toBeInstanceOf(URL);
  });

  it("fails closed on DNS errors and empty answers", async () => {
    const throwing = async (): Promise<string[]> => {
      throw new Error("ENOTFOUND");
    };
    await expect(assertPublicUrl("https://nope.example/x", throwing)).rejects.toThrowError(
      /DNS resolution failed.*fail-closed.*ENOTFOUND/
    );
    const empty = async (): Promise<string[]> => [];
    await expect(assertPublicUrl("https://nope.example/x", empty)).rejects.toThrowError(/fail-closed/);
  });

  it("does not call DNS for IP literals (no rebinding via literal)", async () => {
    let called = 0;
    const counting = async (): Promise<string[]> => {
      called += 1;
      return ["93.184.216.34"];
    };
    await expect(assertPublicUrl("http://127.0.0.1/x", counting)).rejects.toThrowError(SsrfError);
    expect(called).toBe(0);
    await expect(assertPublicUrl("http://8.8.8.8/x", counting)).resolves.toBeInstanceOf(URL);
    expect(called).toBe(0);
  });
});

describe("parseHostnameAsIp", () => {
  it("unwraps bracketed IPv6", () => {
    expect(parseHostnameAsIp("[::1]")).toEqual({ kind: "ipv6", groups: [0, 0, 0, 0, 0, 0, 0, 1] });
  });

  it("returns null for domains", () => {
    expect(parseHostnameAsIp("example.com")).toBeNull();
    expect(parseHostnameAsIp("metadata.google.internal")).toBeNull();
  });

  it("never treats localhost as a domain shortcut (DNS handles it)", () => {
    expect(parseHostnameAsIp("localhost")).toBeNull();
  });
});

describe("publicResolver sanity", () => {
  it("resolver helper works", async () => {
    expect(await publicResolver()).toEqual(["93.184.216.34"]);
  });
});
