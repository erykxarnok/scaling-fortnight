import type { LookupAddress } from 'node:dns';

import { describe, expect, it } from 'vitest';

import { unreachableSignals, buildDatasetRow } from '../src/analyzers/aggregate.js';
import { scoreSite } from '../src/analyzers/scorer.js';
import { assertPublicTarget, createGuardedLookup, isPrivateTarget, isPublicAddress, PrivateNetworkError } from '../src/crawl/networkGuard.js';
import { describeError, isHostUnreachableReason, isPrivateNetworkReason } from '../src/utils/errors.js';
import { normalizeAndDedupe } from '../src/utils/url.js';
import { targetFor } from './helpers.js';

describe('isPublicAddress', () => {
    it.each([
        '0.0.0.0',
        '10.1.2.3',
        '100.64.0.1',
        '127.0.0.1',
        '127.255.255.254',
        '169.254.169.254',
        '172.16.0.1',
        '172.31.255.255',
        '192.0.0.8',
        '192.0.2.10',
        '192.168.1.1',
        '198.18.0.1',
        '198.51.100.7',
        '203.0.113.9',
        '224.0.0.1',
        '240.0.0.1',
        '255.255.255.255',
    ])('refuses the IPv4 address %s', (ip) => {
        expect(isPublicAddress(ip)).toBe(false);
    });

    it.each([
        '::',
        '::1',
        '::ffff:127.0.0.1',
        '::ffff:7f00:1',
        '::ffff:a9fe:a9fe', // 169.254.169.254, IPv4-mapped
        '64:ff9b::a9fe:a9fe', // 169.254.169.254, NAT64
        '64:ff9b::10.0.0.1',
        'fc00::1',
        'fd12:3456::1',
        'fe80::1',
        'fe80::1%eth0',
        'fec0::1',
        'ff02::1',
        '2001:db8::1',
        '2001::1', // Teredo
        '2002:7f00:1::1', // 6to4 of 127.0.0.1
        '100::1',
        '[::1]',
    ])('refuses the IPv6 address %s', (ip) => {
        expect(isPublicAddress(ip)).toBe(false);
    });

    it.each(['8.8.8.8', '1.1.1.1', '93.184.215.14', '172.32.0.1', '100.128.0.1', '2606:4700:4700::1111', '2a00:1450:4001:80b::200e', '::ffff:8.8.8.8', '64:ff9b::808:808'])(
        'allows the public address %s',
        (ip) => {
            expect(isPublicAddress(ip)).toBe(true);
        },
    );

    it('treats anything that is not an IP address as not public', () => {
        expect(isPublicAddress('example.com')).toBe(false);
        expect(isPublicAddress('')).toBe(false);
        expect(isPublicAddress('1.2.3')).toBe(false);
    });
});

describe('assertPublicTarget', () => {
    it.each([
        'http://127.0.0.1/',
        'http://127.0.0.1:8080/admin',
        'http://169.254.169.254/latest/meta-data/',
        'http://10.0.0.5/',
        'https://192.168.1.1/',
        'http://2130706433/', // 127.0.0.1 in decimal, normalized by the URL parser
        'http://0x7f.0.0.1/', // hexadecimal octet
        'http://0177.0.0.1/', // octal octet
        'http://127.1/', // short form
        'http://[::1]/',
        'http://[::ffff:127.0.0.1]/',
        'http://[fd00::1]:8443/',
        'http://localhost/',
        'http://LOCALHOST./',
        'http://api.localhost/',
    ])('refuses %s before any connection', (url) => {
        expect(() => assertPublicTarget(url)).toThrow(PrivateNetworkError);
        expect(isPrivateTarget(url)).toBe(true);
    });

    it('allows public IP literals and hostnames (hostnames are checked at connection time)', () => {
        for (const url of ['http://8.8.8.8/', 'https://example.com/', 'https://intranet.example.com/', 'http://[2606:4700:4700::1111]/']) {
            expect(() => assertPublicTarget(url)).not.toThrow();
            expect(isPrivateTarget(url)).toBe(false);
        }
    });
});

/** A resolver that answers every name with the given addresses, as a DNS server under someone else's control could. */
function resolverAnswering(addresses: string[]) {
    const calls: string[] = [];
    const base = (hostname: string, _options: unknown, callback: (error: NodeJS.ErrnoException | null, addresses: LookupAddress[]) => void): void => {
        calls.push(hostname);
        callback(
            null,
            addresses.map((address) => ({ address, family: address.includes(':') ? 6 : 4 })),
        );
    };
    return { base, calls };
}

function lookupOnce(lookup: ReturnType<typeof createGuardedLookup>, hostname: string, options: object | number = {}): Promise<{ error: Error | null; address?: unknown; family?: number }> {
    return new Promise((resolve) => {
        lookup(hostname, options as never, (error, address, family) => resolve({ error, address, family }));
    });
}

describe('guarded DNS lookup', () => {
    it('refuses a name that resolves to a private address, naming the address', async () => {
        const { base } = resolverAnswering(['10.0.0.7']);
        const { error } = await lookupOnce(createGuardedLookup(base), 'internal.example.com');
        expect(error).toBeInstanceOf(PrivateNetworkError);
        expect(error?.message).toBe('Blocked: private or reserved network address (internal.example.com resolves to 10.0.0.7)');
    });

    it('refuses a record set that mixes public and private addresses', async () => {
        const { base } = resolverAnswering(['93.184.215.14', '169.254.169.254']);
        const { error } = await lookupOnce(createGuardedLookup(base), 'mixed.example.com');
        expect(error).toBeInstanceOf(PrivateNetworkError);
        expect(error?.message).toMatch(/169\.254\.169\.254/);
    });

    it('returns the first address, or all of them, in the form dns.lookup callers expect', async () => {
        const { base } = resolverAnswering(['93.184.215.14', '2606:2800:21f:cb07:6820:80da:af6b:8b2c']);
        const lookup = createGuardedLookup(base);
        expect(await lookupOnce(lookup, 'example.com')).toEqual({ error: null, address: '93.184.215.14', family: 4 });
        expect(await lookupOnce(lookup, 'example.com', 4)).toEqual({ error: null, address: '93.184.215.14', family: 4 });
        const all = await lookupOnce(lookup, 'example.com', { all: true });
        expect(all.error).toBeNull();
        expect(all.address).toHaveLength(2);
    });

    it('refuses localhost names without asking the resolver', async () => {
        const { base, calls } = resolverAnswering(['93.184.215.14']);
        const { error } = await lookupOnce(createGuardedLookup(base), 'db.localhost');
        expect(error).toBeInstanceOf(PrivateNetworkError);
        expect(calls).toEqual([]);
    });

    it('passes resolver errors through unchanged', async () => {
        const failing = (_h: string, _o: unknown, cb: (e: NodeJS.ErrnoException | null, a: LookupAddress[]) => void): void =>
            cb(Object.assign(new Error('getaddrinfo ENOTFOUND nope.invalid'), { code: 'ENOTFOUND' }), []);
        const { error } = await lookupOnce(createGuardedLookup(failing), 'nope.invalid');
        expect((error as NodeJS.ErrnoException).code).toBe('ENOTFOUND');
    });
});

describe('private addresses in the input', () => {
    it('are skipped before crawling, never charged, and listed separately from invalid URLs', () => {
        const result = normalizeAndDedupe([
            'http://169.254.169.254/latest/meta-data/',
            '127.0.0.1:8080',
            'http://10.0.0.5',
            'http://2130706433/',
            'example.com',
            '8.8.8.8',
            'not a url',
        ]);
        expect(result.targets.map((t) => t.domain)).toEqual(['example.com', '8.8.8.8']);
        expect(result.privateAddresses).toEqual(['http://169.254.169.254/latest/meta-data/', '127.0.0.1:8080', 'http://10.0.0.5', 'http://2130706433/']);
        expect(result.invalid).toEqual(['not a url']);
    });
});

describe('private-address reporting', () => {
    const reason = 'Blocked: private or reserved network address (intranet.example.com resolves to 10.0.0.7)';

    it('describes the error once, even after the HTTP client has wrapped it', () => {
        const wrapped = Object.assign(new Error(`RequestError: ${reason}`), { code: 'EPRIVATENET' });
        expect(describeError(wrapped)).toBe(reason);
        expect(describeError(new PrivateNetworkError('intranet.example.com', '10.0.0.7'))).toBe(reason);
        expect(isPrivateNetworkReason(reason)).toBe(true);
        // robots.txt treats it like a host that cannot be reached: the request that follows reports the real error.
        expect(isHostUnreachableReason(reason)).toBe(true);
    });

    it('scores the site 0 as not audited, never as a +35 "site down" lead', () => {
        const target = targetFor('intranet.example.com');
        const signals = unreachableSignals({
            target,
            finalUrl: null,
            status: null,
            error: reason,
            blocked: false,
            responseTimeMs: null,
            httpsFallbackReason: null,
            robotsStatus: 'host-unreachable',
            privateAddress: true,
        });
        const score = scoreSite(signals, 'local-service');
        expect(score.opportunityScore).toBe(0);
        expect(score.issues.map((i) => i.code)).toEqual(['PRIVATE_ADDRESS']);
        const row = buildDatasetRow(target, signals, score, new Date('2026-12-17T00:00:00Z'), 'local-service');
        expect(row.pitchSummary).toBe('Not audited: the website resolves to a private or reserved network address, which the Actor never requests.');
        expect(row.recommendedServices).toBe('');
        expect(row.errorMessage).toBe(reason);
    });
});
