import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createTextFetcher, fetchFollowingRedirects, RedirectLoopError, type TextFetcher } from '../src/utils/http.js';
import { type MockSite, type MockWeb, startMockWeb } from './mockWeb.js';

describe('redirect chains are walked hop by hop, with a gate before every request', () => {
    let web: MockWeb;
    let fetch: TextFetcher;

    beforeAll(async () => {
        const sites: Record<string, MockSite> = {
            'chain.test': {
                '/a': { status: 301, headers: { location: '/b' } },
                '/b': { status: 302, headers: { location: 'c' } }, // relative to /b
                '/c': { status: 200, body: '<html>arrived</html>' },
                '/start': { status: 301, headers: { location: '/private/home' } },
                '/private/home': { status: 200, body: '<html>secret</html>' },
                '/loop': { status: 301, headers: { location: '/loop' } },
                '/noloc': { status: 302 },
                '/ua': { status: 200, body: '<html>ua</html>' },
            },
        };
        web = await startMockWeb(sites);
        const proxied = createTextFetcher(() => Promise.resolve(web.proxyUrl));
        fetch = proxied;
    });

    afterAll(async () => {
        await web.close();
    });

    const hop = (url: string) => fetch(url, { timeoutMs: 5_000, maxBytes: 10_000 });

    it('follows relative redirects and checks every URL in the chain, in order', async () => {
        const gated: string[] = [];
        const { response, url } = await fetchFollowingRedirects(
            'http://chain.test/a',
            hop,
            async (u) => {
                gated.push(u);
            },
        );
        expect(response.status).toBe(200);
        expect(url).toBe('http://chain.test/c');
        expect(gated).toEqual(['http://chain.test/a', 'http://chain.test/b', 'http://chain.test/c']);
    });

    it('a gate that refuses a redirect target stops the chain before that target is requested', async () => {
        const refused = 'http://chain.test/private/home';
        const error = await fetchFollowingRedirects('http://chain.test/start', hop, async (u) => {
            if (u === refused) throw new Error('blocked by the gate');
        }).catch((e: unknown) => e);
        expect((error as Error).message).toBe('blocked by the gate');
        expect(web.requests.some((q) => q.url === refused)).toBe(false);
    });

    it('stops redirect loops with RedirectLoopError after the hop limit', async () => {
        const before = web.requests.filter((q) => q.url === 'http://chain.test/loop').length;
        await expect(fetchFollowingRedirects('http://chain.test/loop', hop, async () => undefined, 5)).rejects.toBeInstanceOf(RedirectLoopError);
        // Five redirects are followed, so six requests are made before the sixth response is judged a loop.
        expect(web.requests.filter((q) => q.url === 'http://chain.test/loop').length - before).toBe(6);
    });

    it('returns a 3xx response without a Location header as the final response', async () => {
        const { response } = await fetchFollowingRedirects('http://chain.test/noloc', hop, async () => undefined);
        expect(response.status).toBe(302);
        expect(response.headers.location).toBeUndefined();
    });

    it('sends the configured User-Agent with every request, and none by default', async () => {
        await createTextFetcher(() => Promise.resolve(web.proxyUrl), 'Probe-UA/1.0 (+https://example.org/probe)')('http://chain.test/ua', { timeoutMs: 5_000, maxBytes: 1000 });
        await createTextFetcher(() => Promise.resolve(web.proxyUrl))('http://chain.test/ua', { timeoutMs: 5_000, maxBytes: 1000 });
        const seen = web.requests.filter((q) => q.url === 'http://chain.test/ua').map((q) => q.userAgent);
        expect(seen[0]).toBe('Probe-UA/1.0 (+https://example.org/probe)');
        expect(seen[1]).not.toBe('Probe-UA/1.0 (+https://example.org/probe)');
    });
});
