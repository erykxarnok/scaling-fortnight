import { describe, expect, it } from 'vitest';

import { checkLink, checkLinks, type LinkFetcher, networkErrorToStatus, selectLinksToCheck } from '../src/analyzers/linkChecker.js';
import { RobotsBlockedError } from '../src/crawl/robots.js';

const netError = (code: string): Error => Object.assign(new Error(code), { code });

/** Fake network: url -> { HEAD, GET } behaviour. */
function fakeFetcher(routes: Record<string, { HEAD?: number | Error; GET?: number | Error; headers?: Record<string, string> }>): LinkFetcher & { calls: string[] } {
    const calls: string[] = [];
    const fn = (async (url: string, method: 'HEAD' | 'GET') => {
        calls.push(`${method} ${url}`);
        const route = routes[url];
        const outcome = route?.[method] ?? route?.GET ?? 200;
        if (outcome instanceof Error) throw outcome;
        return { status: outcome, headers: route?.headers ?? {} };
    }) as unknown as LinkFetcher & { calls: string[] };
    fn.calls = calls;
    return fn;
}

describe('checkLink', () => {
    it('returns null for healthy links without a GET', async () => {
        const f = fakeFetcher({ 'https://a.com/ok': { HEAD: 200 } });
        expect(await checkLink('https://a.com/ok', f, 1000)).toBeNull();
        expect(f.calls).toEqual(['HEAD https://a.com/ok']);
    });

    it('falls back to GET when HEAD is rejected with 405/403', async () => {
        const f = fakeFetcher({ 'https://a.com/x': { HEAD: 405, GET: 200 }, 'https://a.com/y': { HEAD: 403, GET: 200 } });
        expect(await checkLink('https://a.com/x', f, 1000)).toBeNull();
        expect(await checkLink('https://a.com/y', f, 1000)).toBeNull();
        expect(f.calls).toContain('GET https://a.com/x');
    });

    it('confirms 404/410/5xx with GET before flagging', async () => {
        const f = fakeFetcher({
            'https://a.com/404': { HEAD: 404, GET: 404 },
            'https://a.com/410': { HEAD: 410, GET: 410 },
            'https://a.com/502': { HEAD: 502, GET: 502 },
            'https://a.com/head-only-404': { HEAD: 404, GET: 200 },
        });
        expect(await checkLink('https://a.com/404', f, 1000)).toBe(404);
        expect(await checkLink('https://a.com/410', f, 1000)).toBe(410);
        expect(await checkLink('https://a.com/502', f, 1000)).toBe(502);
        expect(await checkLink('https://a.com/head-only-404', f, 1000)).toBeNull();
    });

    it('never flags bot-protection statuses or challenges', async () => {
        const f = fakeFetcher({
            'https://a.com/403': { HEAD: 403, GET: 403 },
            'https://a.com/429': { HEAD: 429, GET: 429 },
            'https://a.com/401': { HEAD: 401, GET: 401 },
            'https://a.com/cf': { HEAD: 503, GET: 503, headers: { 'cf-mitigated': 'challenge' } },
        });
        for (const url of ['https://a.com/403', 'https://a.com/429', 'https://a.com/401', 'https://a.com/cf']) {
            expect(await checkLink(url, f, 1000), url).toBeNull();
        }
    });

    it('flags DNS failures and refused connections but not timeouts', async () => {
        const f = fakeFetcher({
            'https://gone.example/': { HEAD: netError('ENOTFOUND') },
            'https://refused.example/': { HEAD: netError('ECONNREFUSED'), GET: netError('ECONNREFUSED') },
            'https://slow.example/': { HEAD: netError('ETIMEDOUT'), GET: netError('ETIMEDOUT') },
        });
        expect(await checkLink('https://gone.example/', f, 1000)).toBe('DNS_FAILURE');
        expect(f.calls.filter((c) => c.includes('gone.example'))).toEqual(['HEAD https://gone.example/']);
        expect(await checkLink('https://refused.example/', f, 1000)).toBe('CONNECTION_REFUSED');
        expect(await checkLink('https://slow.example/', f, 1000)).toBeNull();
    });

    it('maps error codes, including nested causes', () => {
        expect(networkErrorToStatus({ cause: { code: 'ENOTFOUND' } })).toBe('DNS_FAILURE');
        expect(networkErrorToStatus(new Error('boom'))).toBeNull();
    });
});

describe('selectLinksToCheck', () => {
    it('dedupes, puts internal links first, skips social domains and already-crawled pages, and caps', () => {
        const links = [
            { url: 'https://partner.com/a', foundOnPage: 'https://a.com/', internal: false },
            { url: 'https://a.com/x', foundOnPage: 'https://a.com/', internal: true },
            { url: 'https://a.com/x/', foundOnPage: 'https://a.com/about', internal: true },
            { url: 'https://www.linkedin.com/company/a', foundOnPage: 'https://a.com/', internal: false },
            { url: 'https://m.facebook.com/a', foundOnPage: 'https://a.com/', internal: false },
            { url: 'https://a.com/contact', foundOnPage: 'https://a.com/', internal: true },
            { url: 'https://a.com/y', foundOnPage: 'https://a.com/', internal: true },
        ];
        expect(selectLinksToCheck(links, 10, new Set(['https://a.com/contact'])).map((l) => l.url)).toEqual([
            'https://a.com/x',
            'https://a.com/y',
            'https://partner.com/a',
        ]);
        expect(selectLinksToCheck(links, 1)).toHaveLength(1);
        expect(selectLinksToCheck(links, 0)).toEqual([]);
    });
});

describe('checkLinks', () => {
    it('checks with bounded concurrency, keeps input order and never throws', async () => {
        let inFlight = 0;
        let peak = 0;
        const fetcher: LinkFetcher = async (url) => {
            inFlight++;
            peak = Math.max(peak, inFlight);
            await new Promise((r) => setTimeout(r, 5));
            inFlight--;
            if (url.endsWith('/boom')) throw new Error('unexpected');
            return { status: url.includes('dead') ? 404 : 200, headers: {} };
        };
        const links = ['ok1', 'dead1', 'ok2', 'boom', 'dead2', 'ok3'].map((p) => ({ url: `https://a.com/${p}`, foundOnPage: 'https://a.com/', internal: true }));
        const result = await checkLinks(links, { maxLinks: 50, timeoutMs: 1000, concurrency: 2, fetcher });
        expect(peak).toBeLessThanOrEqual(2);
        expect(result.checkedCount).toBe(6);
        expect(result.brokenLinks).toEqual([
            { url: 'https://a.com/dead1', status: 404, foundOnPage: 'https://a.com/' },
            { url: 'https://a.com/dead2', status: 404, foundOnPage: 'https://a.com/' },
        ]);
    });
});

describe('links that robots.txt forbids', () => {
    it('are neither checked nor reported as broken; they are counted as skipped', async () => {
        const fetcher: LinkFetcher = async (url) => {
            if (url.includes('/forbidden')) {
                throw new RobotsBlockedError({ url, allowed: false, reason: 'disallowed', detail: 'robots.txt disallows this URL' });
            }
            return { status: 200, headers: {} };
        };
        const links = [
            { url: 'https://a.test/ok', foundOnPage: 'https://a.test/', internal: true },
            { url: 'https://a.test/forbidden', foundOnPage: 'https://a.test/', internal: true },
        ];
        expect(await checkLinks(links, { maxLinks: 10, timeoutMs: 1000, fetcher })).toEqual({ brokenLinks: [], checkedCount: 1, skippedByRobots: 1 });
    });
});
