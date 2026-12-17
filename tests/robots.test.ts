import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { RobotsBlockedError, RobotsRegistry } from '../src/crawl/robots.js';
import { ROBOTS_PRODUCT_TOKEN } from '../src/crawl/identity.js';
import { createTextFetcher, type TextFetcher } from '../src/utils/http.js';
import { type MockSite, type MockWeb, startMockWeb } from './mockWeb.js';

const txt = (body: string) => ({ status: 200, headers: { 'content-type': 'text/plain' }, body });

/** Generic rules: only the `*` group applies to the product token. */
const GENERIC = [
    'User-agent: *',
    'Disallow: /wp-admin/',
    'Disallow: /private',
    'Allow: /private/press',
    'Sitemap: http://robots-generic.test/sitemap.xml',
    'Sitemap: http://elsewhere.test/sitemap.xml',
    '',
].join('\n');

/** A specific group for our product token replaces the `*` group for us (RFC 9309 section 2.2.1). */
const SPECIFIC = ['User-agent: *', 'Disallow: /wp-admin/', '', 'User-agent: WebsiteOpportunityFinder', 'Disallow: /no-bot/', ''].join('\n');

describe('robots.txt registry against a real HTTP server', () => {
    let web: MockWeb;
    let proxied: TextFetcher;

    beforeAll(async () => {
        const sites: Record<string, MockSite> = {
            'robots-generic.test': { '/robots.txt': txt(GENERIC) },
            'robots-specific.test': { '/robots.txt': txt(SPECIFIC) },
            'robots-html.test': { '/robots.txt': { status: 200, headers: { 'content-type': 'text/html' }, body: '<!DOCTYPE html><html><body>Welcome</body></html>' } },
            'robots-none.test': {},
            'robots-forbidden.test': { '/robots.txt': { status: 403, body: 'Forbidden' } },
            'robots-limited.test': { '/robots.txt': { status: 429, body: 'Slow down' } },
            'robots-broken.test': { '/robots.txt': { status: 503, body: 'Service Unavailable' } },
            'robots-moved.test': {
                '/robots.txt': { status: 301, headers: { location: '/robots-v2.txt' } },
                '/robots-v2.txt': txt('User-agent: *\nDisallow: /secret\n'),
            },
            'robots-loop.test': { '/robots.txt': { status: 301, headers: { location: '/robots.txt' } } },
            'robots-cache.test': { '/robots.txt': txt('User-agent: *\nDisallow: /x\n') },
            'robots-enforce-off.test': { '/robots.txt': txt('User-agent: *\nDisallow: /\n') },
        };
        web = await startMockWeb(sites);
        proxied = createTextFetcher(() => Promise.resolve(web.proxyUrl));
    });

    afterAll(async () => {
        await web.close();
    });

    const registry = (enforce = true): RobotsRegistry => new RobotsRegistry({ fetch: proxied, enforce, timeoutMs: 5_000 });

    it('classifies every robots.txt status the way RFC 9309 section 2.3.1 requires', async () => {
        const r = registry();
        const states: Record<string, string> = {
            'robots-generic.test': 'present',
            'robots-html.test': 'absent', // HTML soft 404
            'robots-none.test': 'absent', // 404
            'robots-forbidden.test': 'unavailable', // other 4xx: no restrictions
            'robots-limited.test': 'unreachable', // 429 is treated as unreachable
            'robots-broken.test': 'unreachable', // 5xx: complete disallow
            'robots-loop.test': 'unreachable', // redirect loop
            'robots-moved.test': 'present', // redirects are followed for robots.txt
        };
        for (const [host, expected] of Object.entries(states)) {
            expect((await r.file(`http://${host}`)).state, host).toBe(expected);
        }
    });

    it('reports a host that refuses connections as host-unreachable, not as a robots failure', async () => {
        // Guard off: this test is about a refused connection, and 127.0.0.1 would otherwise be refused before connecting.
        const direct = new RobotsRegistry({ fetch: createTextFetcher(undefined, undefined, null), enforce: true, timeoutMs: 5_000 });
        const file = await direct.file('http://127.0.0.1:1');
        expect(file).toMatchObject({ state: 'host-unreachable', error: 'Connection refused' });
        expect(await direct.decide('http://127.0.0.1:1/anything')).toMatchObject({ allowed: true, reason: 'host-unreachable' });
    });

    it('applies generic rules: prefix matches, and the longest match wins with Allow on ties', async () => {
        const r = registry();
        expect((await r.decide('http://robots-generic.test/wp-admin/options.php')).allowed).toBe(false);
        expect((await r.decide('http://robots-generic.test/private/report')).allowed).toBe(false);
        expect((await r.decide('http://robots-generic.test/private/press/kit')).allowed).toBe(true); // longer Allow wins
        expect((await r.decide('http://robots-generic.test/about')).allowed).toBe(true);
    });

    it('a specific group for our product token replaces the * group for us', async () => {
        const r = registry();
        expect(await r.decide('http://robots-specific.test/no-bot/page')).toMatchObject({ allowed: false, reason: 'disallowed' });
        // The `*` rule for /wp-admin/ does not apply to us, because we have our own group.
        expect(await r.decide('http://robots-specific.test/wp-admin/x')).toMatchObject({ allowed: true, reason: 'allowed' });
    });

    it('reads Sitemap directives on the same host only', async () => {
        const file = await registry().file('http://robots-generic.test');
        expect(file.sitemaps).toEqual(['http://robots-generic.test/sitemap.xml']);
    });

    it('treats missing, forbidden and unreachable robots files as the RFC requires', async () => {
        const r = registry();
        expect(await r.decide('http://robots-none.test/x')).toMatchObject({ allowed: true, reason: 'no-robots' });
        expect(await r.decide('http://robots-forbidden.test/x')).toMatchObject({ allowed: true, reason: 'no-robots' });
        const broken = await r.decide('http://robots-broken.test/x');
        expect(broken).toMatchObject({ allowed: false, reason: 'unreachable' });
        expect(broken.detail).toMatch(/could not be fetched.*complete disallow/);
    });

    it('fetches each origin once per run, even when many URLs are checked concurrently', async () => {
        const r = registry();
        const before = web.requests.filter((q) => q.url === 'http://robots-cache.test/robots.txt').length;
        await Promise.all(['/a', '/x', '/x/y', '/b', '/c'].map((p) => r.decide(`http://robots-cache.test${p}`)));
        await r.decide('http://robots-cache.test/x');
        const after = web.requests.filter((q) => q.url === 'http://robots-cache.test/robots.txt').length;
        expect(after - before).toBe(1);
    });

    it('gate() throws RobotsBlockedError and never requests a forbidden URL', async () => {
        const r = registry();
        const url = 'http://robots-generic.test/private/report-2026';
        const error = await r.gate(url).catch((e: unknown) => e);
        expect(error).toBeInstanceOf(RobotsBlockedError);
        expect((error as RobotsBlockedError).verdict).toMatchObject({ url, allowed: false, reason: 'disallowed' });
        expect(web.requests.some((q) => q.url === url)).toBe(false);
    });

    it('with enforcement off, nothing is blocked and robots.txt is not requested for decisions', async () => {
        const r = registry(false);
        const before = web.requests.filter((q) => q.url.startsWith('http://robots-enforce-off.test')).length;
        expect(await r.decide('http://robots-enforce-off.test/anything')).toMatchObject({ allowed: true, reason: 'not-enforced' });
        await r.gate('http://robots-enforce-off.test/anything'); // does not throw
        expect(web.requests.filter((q) => q.url.startsWith('http://robots-enforce-off.test')).length).toBe(before);
    });

    it('uses the product token for matching, independent of the configured User-Agent header', () => {
        expect(ROBOTS_PRODUCT_TOKEN).toBe('WebsiteOpportunityFinder');
    });
});
