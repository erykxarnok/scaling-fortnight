/**
 * Private-network guard (SSRF protection).
 *
 * The Actor fetches URLs that come from its input and from the pages it reads (links, redirects, robots.txt
 * sitemaps, tag manager containers). None of those may reach loopback, private, link-local (including the cloud
 * metadata address 169.254.169.254) or other reserved addresses.
 *
 * Two layers:
 * 1. `assertPublicTarget(url)` runs before every request, including every redirect hop. It rejects IP literals in
 *    non-public ranges and `localhost` names. The WHATWG URL parser has already normalized tricks such as
 *    `http://2130706433/`, `http://0x7f.1/` and `http://[::ffff:127.0.0.1]/` into canonical addresses.
 * 2. `guardedLookup` replaces the HTTP client's DNS lookup when requests go out directly (no proxy). Every address a
 *    hostname resolves to is checked at connection time, so a name that resolves to a private address, or that
 *    changes its answer between two lookups (DNS rebinding), is refused before a socket is opened.
 *
 * With a proxy, the proxy resolves hostnames in its own network, so only layer 1 applies.
 */
import dns, { type LookupAddress } from 'node:dns';
import { BlockList, isIP } from 'node:net';

import http2Wrapper from 'http2-wrapper';

export const PRIVATE_NETWORK_CODE = 'EPRIVATENET';
/** Prefix of every human-readable reason produced for a blocked address. */
export const PRIVATE_NETWORK_REASON = 'Blocked: private or reserved network address';

export class PrivateNetworkError extends Error {
    readonly code = PRIVATE_NETWORK_CODE;

    constructor(
        readonly host: string,
        readonly address: string,
    ) {
        super(address === host ? `${PRIVATE_NETWORK_REASON} (${address})` : `${PRIVATE_NETWORK_REASON} (${host} resolves to ${address})`);
        this.name = 'PrivateNetworkError';
    }
}

const blocked = new BlockList();
// IPv4 special-purpose ranges (IANA registry, RFC 6890 and updates). Everything here is not globally reachable.
for (const [net, prefix] of [
    ['0.0.0.0', 8], // "this network"
    ['10.0.0.0', 8], // private
    ['100.64.0.0', 10], // carrier-grade NAT
    ['127.0.0.0', 8], // loopback
    ['169.254.0.0', 16], // link-local, including the cloud metadata service
    ['172.16.0.0', 12], // private
    ['192.0.0.0', 24], // IETF protocol assignments
    ['192.0.2.0', 24], // documentation
    ['192.88.99.0', 24], // 6to4 relay anycast (deprecated)
    ['192.168.0.0', 16], // private
    ['198.18.0.0', 15], // benchmarking
    ['198.51.100.0', 24], // documentation
    ['203.0.113.0', 24], // documentation
    ['224.0.0.0', 4], // multicast
    ['240.0.0.0', 4], // reserved, including broadcast 255.255.255.255
] as const) {
    blocked.addSubnet(net, prefix, 'ipv4');
}
// IPv6 special-purpose ranges. IPv4-mapped and NAT64 addresses are checked through their embedded IPv4 address.
for (const [net, prefix] of [
    ['::', 96], // unspecified, loopback and deprecated IPv4-compatible addresses
    ['100::', 64], // discard
    ['2001::', 23], // IETF protocol assignments, including Teredo
    ['2001:db8::', 32], // documentation
    ['2002::', 16], // 6to4 (can embed any IPv4 address)
    ['fc00::', 7], // unique local
    ['fe80::', 10], // link-local
    ['fec0::', 10], // site-local (deprecated)
    ['ff00::', 8], // multicast
] as const) {
    blocked.addSubnet(net, prefix, 'ipv6');
}

/** Expands an IPv6 address (any valid textual form, without brackets or zone) into 8 numeric groups. */
function ipv6Groups(address: string): number[] | null {
    let text = address.toLowerCase();
    const dotted = /(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(text);
    if (dotted) {
        const o = dotted[1]!.split('.').map(Number);
        text = `${text.slice(0, -dotted[1]!.length)}${((o[0]! << 8) | o[1]!).toString(16)}:${((o[2]! << 8) | o[3]!).toString(16)}`;
    }
    const halves = text.split('::');
    if (halves.length > 2) return null;
    const head = halves[0] ? halves[0].split(':') : [];
    const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
    const fill = halves.length === 2 ? 8 - head.length - tail.length : 0;
    const groups = [...head, ...Array<string>(Math.max(fill, 0)).fill('0'), ...tail].map((g) => parseInt(g, 16));
    return groups.length === 8 && groups.every((g) => Number.isInteger(g) && g >= 0 && g <= 0xffff) ? groups : null;
}

function embeddedIpv4(groups: number[]): string {
    return [groups[6]! >> 8, groups[6]! & 0xff, groups[7]! >> 8, groups[7]! & 0xff].join('.');
}

/** True only for a globally routable unicast address. Anything that cannot be parsed counts as not public. */
export function isPublicAddress(address: string): boolean {
    const ip = address.replace(/^\[|\]$/g, '').replace(/%.*$/, '');
    const family = isIP(ip);
    if (family === 4) return !blocked.check(ip, 'ipv4');
    if (family !== 6) return false;
    const groups = ipv6Groups(ip);
    if (!groups) return false;
    const firstFive = groups.slice(0, 5).every((g) => g === 0);
    // ::ffff:a.b.c.d (IPv4-mapped) and 64:ff9b::a.b.c.d (NAT64) reach the embedded IPv4 address.
    if (firstFive && groups[5] === 0xffff) return isPublicAddress(embeddedIpv4(groups));
    if (groups[0] === 0x64 && groups[1] === 0xff9b && groups.slice(2, 6).every((g) => g === 0)) return isPublicAddress(embeddedIpv4(groups));
    return !blocked.check(ip, 'ipv6');
}

/** True for `localhost` and any name under `.localhost` (RFC 6761: always loopback). */
function isLocalhostName(hostname: string): boolean {
    const h = hostname.toLowerCase().replace(/\.$/, '');
    return h === 'localhost' || h.endsWith('.localhost');
}

/**
 * Throws PrivateNetworkError when the URL's host is a non-public IP literal or a localhost name.
 * Hostnames are not resolved here; `guardedLookup` checks them at connection time.
 */
export function assertPublicTarget(url: string): void {
    const hostname = new URL(url).hostname;
    const bare = hostname.replace(/^\[|\]$/g, '');
    if (isLocalhostName(bare)) throw new PrivateNetworkError(bare, bare);
    if (isIP(bare) && !isPublicAddress(bare)) throw new PrivateNetworkError(bare, bare);
}

/** True when the target would be refused by `assertPublicTarget`. */
export function isPrivateTarget(url: string): boolean {
    try {
        assertPublicTarget(url);
        return false;
    } catch (error) {
        return error instanceof PrivateNetworkError;
    }
}

type LookupCallback = (error: NodeJS.ErrnoException | null, address?: string | LookupAddress[], family?: number) => void;
type BaseLookup = (hostname: string, options: dns.LookupAllOptions, callback: (error: NodeJS.ErrnoException | null, addresses: LookupAddress[]) => void) => void;

/**
 * Creates a drop-in replacement for `dns.lookup` that refuses hostnames resolving to any non-public address.
 * Every address is checked, not only the first, so a record set that mixes public and private addresses is refused.
 * `baseLookup` is the resolver to wrap (the system resolver by default).
 */
export function createGuardedLookup(baseLookup: BaseLookup = dns.lookup as unknown as BaseLookup) {
    return function guardedLookup(hostname: string, options: number | dns.LookupOptions | LookupCallback, callback?: LookupCallback): void {
        const cb = (typeof options === 'function' ? options : callback) as LookupCallback;
        const opts: dns.LookupOptions = typeof options === 'number' ? { family: options } : typeof options === 'object' && options ? options : {};
        if (isLocalhostName(hostname)) {
            process.nextTick(() => cb(new PrivateNetworkError(hostname, hostname)));
            return;
        }
        baseLookup(hostname, { ...opts, all: true }, (error, addresses) => {
            if (error) return cb(error);
            const list = Array.isArray(addresses) ? addresses : [];
            const bad = list.find((a) => !isPublicAddress(a.address));
            if (bad) return cb(new PrivateNetworkError(hostname, bad.address));
            if (list.length === 0) return cb(Object.assign(new Error(`getaddrinfo ENOTFOUND ${hostname}`), { code: 'ENOTFOUND' }));
            if (opts.all) return cb(null, list);
            return cb(null, list[0]!.address, list[0]!.family);
        });
    };
}

/** The guarded lookup over the system resolver. */
export const guardedLookup = createGuardedLookup();

/** How the HTTP clients apply the guard. `null` means the guard is off (tests and trusted local networks only). */
export interface NetworkGuard {
    /** Throws PrivateNetworkError for a non-public IP literal or localhost name. */
    assertTarget(url: string): void;
    /** DNS lookup to install in the HTTP client when no proxy is used. */
    lookup: ReturnType<typeof createGuardedLookup>;
}

export const DEFAULT_NETWORK_GUARD: NetworkGuard = { assertTarget: assertPublicTarget, lookup: guardedLookup };

type ResolveProtocol = ReturnType<typeof http2Wrapper.auto.createResolveProtocol>;
const resolveProtocolByGuard = new WeakMap<NetworkGuard, ResolveProtocol>();

/**
 * got-scraping options that route every DNS lookup of a direct (proxy-less) request through the guard.
 *
 * `dnsLookup` covers the request itself, over HTTP/1.1 and HTTP/2. got-scraping also opens a TLS connection of its
 * own before an https request, to negotiate the protocol (ALPN), and that connection ignores `dnsLookup`. It uses
 * `options.resolveProtocol` when one is set, so an init hook (which runs before got-scraping's own request hooks)
 * sets one whose connections use the guarded lookup too. Without it, the probe would connect to a private address
 * before the guarded request was refused.
 */
export function guardedClientOptions(guard: NetworkGuard): { dnsLookup: NetworkGuard['lookup']; hooks: { init: Array<(raw: unknown, options: unknown) => void> } } {
    let resolveProtocol = resolveProtocolByGuard.get(guard);
    if (!resolveProtocol) {
        const base = http2Wrapper.auto.createResolveProtocol(new Map(), new Map());
        resolveProtocol = (options) => base({ ...options, lookup: guard.lookup } as Parameters<ResolveProtocol>[0]);
        resolveProtocolByGuard.set(guard, resolveProtocol);
    }
    const protocol = resolveProtocol;
    return {
        dnsLookup: guard.lookup,
        hooks: {
            init: [
                (_raw, options) => {
                    (options as { resolveProtocol?: ResolveProtocol }).resolveProtocol = protocol;
                },
            ],
        },
    };
}

/** True when the error (or its cause) is a PrivateNetworkError, also after the HTTP client has wrapped it. */
export function isPrivateNetworkError(error: unknown): boolean {
    const err = error as { code?: string; message?: string; cause?: { code?: string } } | undefined;
    return err?.code === PRIVATE_NETWORK_CODE || err?.cause?.code === PRIVATE_NETWORK_CODE || String(err?.message ?? '').includes(PRIVATE_NETWORK_REASON);
}
