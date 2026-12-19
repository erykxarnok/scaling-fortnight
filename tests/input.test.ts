import { describe, expect, it } from 'vitest';

import { DEFAULTS, parseInput, wantsProxy } from '../src/input.js';
import { DEFAULT_USER_AGENT } from '../src/crawl/identity.js';

describe('parseInput', () => {
    it('applies defaults for empty input', () => {
        expect(parseInput(null)).toEqual({ websites: [], startUrls: [], ...DEFAULTS, proxyConfiguration: undefined });
    });

    it('clamps numeric ranges and coerces numeric strings', () => {
        const input = parseInput({ maxPagesPerSite: 99, maxLinksToCheckPerSite: -4, requestTimeoutSecs: '30', maxConcurrency: 0 });
        expect(input).toMatchObject({ maxPagesPerSite: 15, maxLinksToCheckPerSite: 0, requestTimeoutSecs: 30, maxConcurrency: 1 });
    });

    it('accepts websites as strings, newline lists and {url} objects', () => {
        const input = parseInput({ websites: ['a.com', 'b.com\nc.com', { url: 'd.com' }, 42, ''] });
        expect(input.websites).toEqual(['a.com', 'b.com', 'c.com', 'd.com']);
    });

    it('keeps valid startUrls sources only', () => {
        const input = parseInput({ startUrls: [{ url: 'https://x.com' }, { requestsFromUrl: 'https://list.txt' }, { foo: 1 }, 'y.com'] });
        expect(input.startUrls).toEqual([{ url: 'https://x.com' }, { requestsFromUrl: 'https://list.txt' }, { url: 'y.com' }]);
    });

    it('accepts the four business modes and falls back to local-service', () => {
        expect(parseInput({ businessMode: 'ecommerce' }).businessMode).toBe('ecommerce');
        expect(parseInput({ businessMode: ' B2B-SaaS ' }).businessMode).toBe('b2b-saas');
        expect(parseInput({ businessMode: 'general' }).businessMode).toBe('general');
        expect(parseInput({ businessMode: 'restaurants' }).businessMode).toBe('local-service');
        expect(parseInput({ businessMode: 42 }).businessMode).toBe('local-service');
        expect(parseInput({}).businessMode).toBe('local-service');
    });

    it('detects whether a proxy is requested', () => {
        expect(wantsProxy({ useApifyProxy: false })).toBe(false);
        expect(wantsProxy({ useApifyProxy: true })).toBe(true);
        expect(wantsProxy({ proxyUrls: ['http://p:1'] })).toBe(true);
        expect(wantsProxy(undefined)).toBe(false);
    });
});

describe('crawler identity and etiquette inputs', () => {
    it('enforces robots.txt by default; only the JSON value false turns it off', () => {
        expect(parseInput({}).respectRobotsTxt).toBe(true);
        expect(parseInput({ respectRobotsTxt: true }).respectRobotsTxt).toBe(true);
        expect(parseInput({ respectRobotsTxt: false }).respectRobotsTxt).toBe(false);
        expect(parseInput({ respectRobotsTxt: 'false' }).respectRobotsTxt).toBe(true);
        expect(parseInput({ respectRobotsTxt: 0 }).respectRobotsTxt).toBe(true);
    });

    it('identifies the crawler by default and accepts a sanitized custom User-Agent', () => {
        expect(parseInput({}).userAgent).toBe(DEFAULT_USER_AGENT);
        expect(parseInput({ userAgent: 'Acme-Audit/2.0 (+https://acme.example/bot)' }).userAgent).toBe('Acme-Audit/2.0 (+https://acme.example/bot)');
        expect(parseInput({ userAgent: '   ' }).userAgent).toBe(DEFAULT_USER_AGENT);
        expect(parseInput({ userAgent: 'Bot\r\nX-Evil: 1' }).userAgent).toBe('Bot X-Evil: 1');
    });
});
