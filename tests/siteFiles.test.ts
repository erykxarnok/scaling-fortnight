import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { adPixelsInGtmContainer, fetchSiteFiles, isSitemapXml, type TextFetcher } from '../src/analyzers/siteFiles.js';
import { RobotsRegistry } from '../src/crawl/robots.js';
import { createTextFetcher } from '../src/utils/http.js';
import { type MockSite, type MockWeb, startMockWeb } from './mockWeb.js';

const txt = (body: string) => ({ status: 200, headers: { 'content-type': 'text/plain' }, body });
const xml = (body: string) => ({ status: 200, headers: { 'content-type': 'application/xml' }, body });
const GTM_CONTAINER = '"function":"__awct","vtp_conversionId":"123456789"';

describe('side fetches against a real HTTP server', () => {
    let web: MockWeb;
    /** The GTM container is always requested over https; the mock speaks plain http, so rewrite that one prefix. */
    let fetch: TextFetcher;

    beforeAll(async () => {
        const sites: Record<string, MockSite> = {
            'files-ok.test': { '/robots.txt': txt('User-agent: *\nDisallow:\nSitemap: http://files-ok.test/sitemap_index.xml\n') },
            'files-redirect.test': {
                '/robots.txt': txt('User-agent: *\nDisallow:\n'),
                '/sitemap.xml': { status: 301, headers: { location: '/wp-sitemap.xml' } },
                '/wp-sitemap.xml': xml('<?xml version="1.0"?><urlset></urlset>'),
            },
            'files-missing.test': { '/sitemap.xml': { status: 200, headers: { 'content-type': 'text/html' }, body: '<!DOCTYPE html><html><body>Home</body></html>' } },
            'files-forbidden.test': { '/robots.txt': { status: 403, body: 'Forbidden' } },
            'files-down.test': { '/robots.txt': { status: 503, body: 'Service Unavailable' } },
            'files-root-blocked.test': { '/robots.txt': txt('User-agent: *\nDisallow: /\n') },
            'files-bot-only.test': { '/robots.txt': txt('User-agent: BadBot\nDisallow: /\n\nUser-agent: *\nDisallow:\n') },
            'files-concurrent.test': {
                '/robots.txt': txt('User-agent: *\nDisallow:\n'),
                '/sitemap.xml': xml('<urlset></urlset>'),
            },
            'www.googletagmanager.com': { '/gtm.js?id=GTM-ABC1234': { status: 200, headers: { 'content-type': 'application/javascript' }, body: GTM_CONTAINER } },
        };
        web = await startMockWeb(sites);
        const proxied = createTextFetcher(() => Promise.resolve(web.proxyUrl));
        fetch = (url, options) => proxied(url.replace('https://www.googletagmanager.com/', 'http://www.googletagmanager.com/'), options);
    });

    afterAll(async () => {
        await web.close();
    });

    const run = (host: string, gtmId: string | null = null) =>
        fetchSiteFiles(`http://${host}`, { fetch, robots: new RobotsRegistry({ fetch, enforce: true, timeoutMs: 5_000 }) }, { timeoutMs: 5_000, gtmId });

    it('counts a Sitemap: directive as a sitemap even when /sitemap.xml is missing', async () => {
        expect(await run('files-ok.test')).toMatchObject({
            hasRobotsTxt: true,
            hasSitemapXml: true,
            sitemapUrl: 'http://files-ok.test/sitemap_index.xml',
            robotsBlocksAll: false,
            robotsSitemaps: ['http://files-ok.test/sitemap_index.xml'],
            gtmInspected: false,
        });
    });

    it('follows a sitemap redirect and reports the final URL', async () => {
        expect(await run('files-redirect.test')).toMatchObject({ hasRobotsTxt: true, hasSitemapXml: true, sitemapUrl: 'http://files-redirect.test/wp-sitemap.xml' });
    });

    it('reports both as missing when robots.txt is absent and the sitemap is an HTML soft 404', async () => {
        expect(await run('files-missing.test')).toMatchObject({ hasRobotsTxt: false, hasSitemapXml: false, sitemapUrl: null, robotsBlocksAll: false });
    });

    it('reports unknown (null), never false, when robots.txt is forbidden or its server is down', async () => {
        for (const host of ['files-forbidden.test', 'files-down.test']) {
            expect(await run(host), host).toMatchObject({ hasRobotsTxt: null, hasSitemapXml: null, robotsBlocksAll: null });
        }
    });

    it('robotsBlocksAll is true when the homepage is disallowed for every crawler', async () => {
        expect(await run('files-root-blocked.test')).toMatchObject({ hasRobotsTxt: true, robotsBlocksAll: true });
    });

    it('robotsBlocksAll is false when only a specific bot is blocked', async () => {
        expect(await run('files-bot-only.test')).toMatchObject({ hasRobotsTxt: true, robotsBlocksAll: false });
    });

    it('fetches sitemap.xml and the GTM container concurrently, after robots.txt', async () => {
        // Structural check, not a timing check. The sitemap and GTM requests may only start once robots.txt has
        // been read (they must pass its rules), and then they must overlap. Each waits for the other to start,
        // so a sequential implementation can never finish. The guard turns that into a failure, not a hang.
        const proxied = createTextFetcher(() => Promise.resolve(web.proxyUrl));
        let started = 0;
        let releaseBoth!: () => void;
        const barrier = new Promise<void>((resolve) => {
            releaseBoth = resolve;
        });
        const barrierFetch: TextFetcher = (url, options) => {
            const side = url.endsWith('/sitemap.xml') || url.includes('gtm.js');
            const rewritten = url.replace('https://www.googletagmanager.com/', 'http://www.googletagmanager.com/');
            if (!side) return proxied(rewritten, options);
            started++;
            if (started === 2) releaseBoth();
            return barrier.then(() => proxied(rewritten, options));
        };

        let guard!: NodeJS.Timeout;
        const notConcurrent = new Promise<never>((_, reject) => {
            guard = setTimeout(() => reject(new Error('the sitemap and GTM requests never overlapped')), 10_000);
        });
        try {
            const result = await Promise.race([
                fetchSiteFiles('http://files-concurrent.test', { fetch: barrierFetch, robots: new RobotsRegistry({ fetch: barrierFetch, enforce: true, timeoutMs: 5_000 }) }, { timeoutMs: 5_000, gtmId: 'GTM-ABC1234' }),
                notConcurrent,
            ]);
            expect(started).toBe(2);
            expect(result).toMatchObject({ hasRobotsTxt: true, hasSitemapXml: true, gtmContainerId: 'GTM-ABC1234', gtmInspected: true, gtmAdPixels: ['Google Ads'] });
        } finally {
            clearTimeout(guard);
        }
    });
});

describe('sitemap and GTM helpers', () => {
    it('recognizes sitemaps and rejects HTML soft-404 pages', () => {
        expect(isSitemapXml('<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>https://a.com/</loc></url></urlset>')).toBe(true);
        expect(isSitemapXml('<sitemapindex><sitemap><loc>x</loc></sitemap></sitemapindex>')).toBe(true);
        expect(isSitemapXml('<!DOCTYPE html><html><body>Page not found</body></html>')).toBe(false);
    });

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
