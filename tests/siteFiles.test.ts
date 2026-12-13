import { describe, expect, it } from 'vitest';

import { adPixelsInGtmContainer, fetchSiteFiles, isHtmlDocument, isSitemapXml, parseRobotsTxt, type TextFetcher, type TextResponse } from '../src/analyzers/siteFiles.js';

type Route = Partial<TextResponse> | Error | { delayMs: number; then: Partial<TextResponse> };

function fakeFetcher(routes: Record<string, Route>): TextFetcher & { calls: Array<{ url: string; at: number }> } {
    const calls: Array<{ url: string; at: number }> = [];
    const started = Date.now();
    const fn = (async (url: string) => {
        calls.push({ url, at: Date.now() - started });
        const route = routes[url];
        if (!route) return { status: 404, headers: { 'content-type': 'text/html' }, body: '<html>Not found</html>', url };
        if (route instanceof Error) throw route;
        const value = 'delayMs' in route ? (await new Promise((r) => setTimeout(r, route.delayMs)), route.then) : route;
        return { status: 200, headers: {}, body: '', url, ...value };
    }) as unknown as TextFetcher & { calls: Array<{ url: string; at: number }> };
    fn.calls = calls;
    return fn;
}

const ORIGIN = 'https://acme.com';
const txt = (body: string): Partial<TextResponse> => ({ status: 200, headers: { 'content-type': 'text/plain' }, body });
const xml = (body: string): Partial<TextResponse> => ({ status: 200, headers: { 'content-type': 'application/xml' }, body });

describe('robots.txt parsing', () => {
    it('reads Sitemap directives (absolute and relative) and ignores comments', () => {
        const robots = parseRobotsTxt(
            ['# hello', 'User-agent: *', 'Disallow: /wp-admin/', 'Allow: /wp-admin/admin-ajax.php', '', 'Sitemap: https://acme.com/sitemap_index.xml', 'sitemap: /news-sitemap.xml # news'].join('\n'),
            'https://acme.com/robots.txt',
        );
        expect(robots).toEqual({ sitemaps: ['https://acme.com/sitemap_index.xml', 'https://acme.com/news-sitemap.xml'], blocksAll: false });
    });

    it('detects a site that blocks all crawlers, but not when only one bot is blocked', () => {
        expect(parseRobotsTxt('User-agent: *\nDisallow: /', 'https://a.com/robots.txt').blocksAll).toBe(true);
        expect(parseRobotsTxt('User-agent: BadBot\nDisallow: /\n\nUser-agent: *\nDisallow:', 'https://a.com/robots.txt').blocksAll).toBe(false);
        expect(parseRobotsTxt('User-agent: *\nDisallow: /\nAllow: /public/', 'https://a.com/robots.txt').blocksAll).toBe(false);
        expect(parseRobotsTxt('User-agent: Googlebot\nUser-agent: *\nDisallow: /', 'https://a.com/robots.txt').blocksAll).toBe(true);
    });

    it('recognizes sitemaps and HTML soft-404 pages', () => {
        expect(isSitemapXml('<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>https://a.com/</loc></url></urlset>')).toBe(true);
        expect(isSitemapXml('<sitemapindex><sitemap><loc>x</loc></sitemap></sitemapindex>')).toBe(true);
        expect(isSitemapXml('<!DOCTYPE html><html><body>Page not found</body></html>')).toBe(false);
        expect(isHtmlDocument({ body: '<!doctype html><html></html>', headers: {} })).toBe(true);
        expect(isHtmlDocument({ body: 'User-agent: *', headers: { 'content-type': 'text/html; charset=utf-8' } })).toBe(true);
        expect(isHtmlDocument({ body: 'User-agent: *', headers: { 'content-type': 'text/plain' } })).toBe(false);
    });
});

describe('fetchSiteFiles', () => {
    it('counts a Sitemap: directive in robots.txt as a sitemap even when /sitemap.xml is missing', async () => {
        const fetcher = fakeFetcher({ [`${ORIGIN}/robots.txt`]: txt('User-agent: *\nDisallow:\nSitemap: https://acme.com/sitemap_index.xml') });
        const result = await fetchSiteFiles(ORIGIN, fetcher, { timeoutMs: 5_000 });
        expect(result).toMatchObject({ hasRobotsTxt: true, hasSitemapXml: true, sitemapUrl: 'https://acme.com/sitemap_index.xml', robotsBlocksAll: false, gtmInspected: false });
    });

    it('validates /sitemap.xml content and reports the final URL after redirects', async () => {
        const fetcher = fakeFetcher({
            [`${ORIGIN}/robots.txt`]: txt('User-agent: *\nAllow: /'),
            [`${ORIGIN}/sitemap.xml`]: { ...xml('<?xml version="1.0"?><sitemapindex></sitemapindex>'), url: `${ORIGIN}/wp-sitemap.xml` },
        });
        expect(await fetchSiteFiles(ORIGIN, fetcher, { timeoutMs: 5_000 })).toMatchObject({ hasRobotsTxt: true, hasSitemapXml: true, sitemapUrl: `${ORIGIN}/wp-sitemap.xml` });
    });

    it('reports both missing when they 404 or are HTML soft-404s', async () => {
        const fetcher = fakeFetcher({ [`${ORIGIN}/sitemap.xml`]: { status: 200, headers: { 'content-type': 'text/html' }, body: '<!DOCTYPE html><html><body>Home</body></html>' } });
        expect(await fetchSiteFiles(ORIGIN, fetcher, { timeoutMs: 5_000 })).toMatchObject({ hasRobotsTxt: false, hasSitemapXml: false, sitemapUrl: null, robotsBlocksAll: false });
    });

    it('returns null (unknown) on timeouts, network errors and bot-protection statuses, never false', async () => {
        const fetcher = fakeFetcher({
            [`${ORIGIN}/robots.txt`]: Object.assign(new Error('Timed out'), { code: 'ETIMEDOUT' }),
            [`${ORIGIN}/sitemap.xml`]: { status: 403, headers: {}, body: 'Forbidden' },
        });
        expect(await fetchSiteFiles(ORIGIN, fetcher, { timeoutMs: 5_000 })).toMatchObject({ hasRobotsTxt: null, hasSitemapXml: null, robotsBlocksAll: null });
    });

    it('fetches robots.txt, sitemap.xml and the GTM container concurrently', async () => {
        // Concurrency is checked structurally, not by wall-clock time: every response waits until all three
        // requests are in flight. A sequential implementation never releases them, and the guard below fails
        // the test. The result therefore does not depend on how fast or how loaded the machine is.
        const responses: Record<string, Partial<TextResponse>> = {
            [`${ORIGIN}/robots.txt`]: txt('User-agent: *\nDisallow:'),
            [`${ORIGIN}/sitemap.xml`]: xml('<urlset></urlset>'),
            'https://www.googletagmanager.com/gtm.js?id=GTM-ABC1234': { status: 200, body: '"function":"__awct","vtp_conversionId":"123456789"' },
        };
        let started = 0;
        let allStarted!: () => void;
        const barrier = new Promise<void>((resolve) => {
            allStarted = resolve;
        });
        const fetcher = (async (url: string) => {
            started++;
            if (started === 3) allStarted();
            await barrier;
            return { status: 404, headers: {}, body: '', url, ...responses[url] };
        }) as unknown as TextFetcher;

        let guard!: NodeJS.Timeout;
        const notConcurrent = new Promise<never>((_, reject) => {
            guard = setTimeout(() => reject(new Error('the three side fetches never overlapped')), 10_000);
        });
        try {
            const result = await Promise.race([fetchSiteFiles(ORIGIN, fetcher, { timeoutMs: 5_000, gtmId: 'GTM-ABC1234' }), notConcurrent]);
            expect(started).toBe(3);
            expect(result).toMatchObject({ hasRobotsTxt: true, hasSitemapXml: true, gtmContainerId: 'GTM-ABC1234', gtmInspected: true, gtmAdPixels: ['Google Ads'] });
        } finally {
            clearTimeout(guard);
        }
    });
});

describe('GTM container scanning', () => {
    it('finds ad pixels configured inside a JSON-escaped GTM container', () => {
        const container = [
            '{"resource":{"tags":[{"function":"__awct","vtp_conversionId":"987654321"},',
            '{"function":"__html","vtp_html":"\\u003Cscript\\u003E!function(f,b,e,v){}(window,document,\'script\',\'https:\\/\\/connect.facebook.net\\/en_US\\/fbevents.js\');fbq(\\"init\\",\\"112233\\");\\u003C\\/script\\u003E"},',
            '{"function":"__html","vtp_html":"\\u003Cscript\\u003Ettq.load(\\"CABC\\");\\u003C\\/script\\u003E"},',
            '{"function":"__baut","vtp_tagId":"5551234"}]}}',
        ].join('');
        expect(adPixelsInGtmContainer(container)).toEqual(['Google Ads', 'Meta Pixel', 'TikTok Pixel', 'Microsoft Ads (UET)']);
    });

    it('finds nothing in a GA4-only container', () => {
        expect(adPixelsInGtmContainer('{"resource":{"tags":[{"function":"__googtag","vtp_tagId":"G-ABC123"},{"function":"__gaawe"}]}} if(a.indexOf("AW-")===0){}')).toEqual([]);
    });
});
