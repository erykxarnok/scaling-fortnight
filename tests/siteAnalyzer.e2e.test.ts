import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { ProxyConfiguration } from '@crawlee/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { SiteAnalyzer } from '../src/analyzers/siteAnalyzer.js';
import type { DatasetOutput, SiteTarget } from '../src/types.js';
import { createTextFetcher } from '../src/utils/http.js';
import { fixture, targetFor } from './helpers.js';
import { type MockWeb, startMockWeb } from './mockWeb.js';
import { schemaErrors } from './schema.js';

type Route = { status: number; body?: string; headers?: Record<string, string>; delayMs?: number };

const servers: Server[] = [];

async function serve(routes: Record<string, Route>): Promise<string> {
    const server = createServer((req, res) => {
        const route = routes[req.url ?? '/'] ?? { status: 404, body: '<html><body>Not found</body></html>' };
        const send = (): void => {
            res.writeHead(route.status, { 'content-type': 'text/html; charset=utf-8', ...route.headers });
            res.end(req.method === 'HEAD' ? undefined : (route.body ?? ''));
        };
        if (route.delayMs) setTimeout(send, route.delayMs);
        else send();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    servers.push(server);
    return `127.0.0.1:${(server.address() as AddressInfo).port}`;
}

const target = (hostPort: string, scheme = 'http', inferred = false): SiteTarget => ({ ...targetFor(`${scheme}://${hostPort}/`), schemeWasInferred: inferred });

const html = (body: string, head = '<meta name="viewport" content="width=device-width"><title>T</title>'): string => `<!DOCTYPE html><html><head>${head}</head><body>${body}</body></html>`;
const NOW = (): Date => new Date('2026-11-26T12:00:00Z');

describe('SiteAnalyzer (end-to-end on local servers)', () => {
    let analyzer: SiteAnalyzer;
    let fullSite: string;
    let notFoundSite: string;
    let downSite: string;
    let blockedSite: string;
    let redirectSite: string;

    beforeAll(async () => {
        fullSite = await serve({
            '/': { status: 200, body: fixture('modern-site.html').replace(/<a href="\/about-us\/">About<\/a>/, '<a href="/about-us/">About</a><a href="/missing-page">Old gallery</a>') },
            '/contact/': { status: 200, body: fixture('contact-page.html') },
            '/services/': { status: 500, body: 'oops' },
            '/about-us/': { status: 200, body: html('<h1>About</h1><a href="/team-gone">Team</a>') },
            // /get-a-quote, /missing-page, /team-gone, /robots.txt and /sitemap.xml -> default 404
        });
        notFoundSite = await serve({});
        downSite = await serve({ '/': { status: 503, body: 'Service Unavailable' } });
        blockedSite = await serve({ '/': { status: 403, body: 'Forbidden' } });
        redirectSite = await serve({
            '/': { status: 301, headers: { location: '/home' } },
            '/home': { status: 200, body: fixture('outdated-site.html') },
        });

        // These sites are real servers on 127.0.0.1, reached directly, so the private-network guard is opted out here.
        // tests/networkGuard.e2e.test.ts covers the guard itself.
        analyzer = new SiteAnalyzer({ maxPagesPerSite: 5, checkBrokenLinks: true, maxLinksToCheckPerSite: 20, requestTimeoutSecs: 5, maxConcurrency: 5, now: NOW, allowPrivateNetworks: true });
        analyzer.start();
    });

    afterAll(async () => {
        await analyzer.close();
        await Promise.all(servers.map((s) => new Promise((r) => s.close(r))));
    });

    it('crawls homepage + priority pages, aggregates signals and finds broken links', async () => {
        const row = await analyzer.analyze(target(fullSite));
        expect(row).toMatchObject({
            isReachable: true,
            httpStatus: 200,
            usesHttps: false,
            hasHsts: false,
            hasMobileViewport: true,
            bookingProviders: 'Calendly',
            hasQuoteForm: true,
            hasContactForm: true,
            chatProviders: 'Intercom',
            contactPhones: '+1 512 555 0100',
            contactEmails: 'hello@acmeplumbing.com',
            facebookUrl: 'https://www.facebook.com/acmeplumbing',
            detectedPlatform: 'WordPress',
            hasRobotsTxt: false,
            hasSitemapXml: false,
            businessMode: 'local-service',
            businessName: 'Acme Plumbing',
        });
        // homepage + /contact/ + /about-us/ analyzed; /get-a-quote (404) and /services/ (500) failed
        expect(row.pagesAnalyzed).toBe(3);
        expect(row.htmlSizeKb).toBeGreaterThan(1);
        const broken = Object.fromEntries(row.brokenLinks.map((b) => [new URL(b.url).pathname, b.status]));
        expect(broken).toMatchObject({ '/get-a-quote': 404, '/services/': 500, '/missing-page': 404, '/team-gone': 404 });
        expect(row.brokenLinks.find((b) => b.url.endsWith('/team-gone'))?.foundOnPage).toMatch(/\/about-us\/$/);
        expect(row.brokenLinksCount).toBe(4);
        expect(row.brokenLinks.some((b) => b.url.includes('facebook'))).toBe(false);
        // No HTTPS (20) + 4 broken links (15) + no LocalBusiness schema (10) + no sitemap (5) = 50
        expect(row.issues.map((i) => i.code)).toEqual(['NO_HTTPS', 'BROKEN_LINKS', 'NO_LOCAL_BUSINESS_SCHEMA', 'NO_SITEMAP']);
        expect(row.opportunityScore).toBe(50);
        expect(row.pitchSummary).toBe('Medium-priority local business redesign/CRO lead: missing HTTPS, 4 broken links found, no LocalBusiness schema, and no XML sitemap.');
        expect(schemaErrors(row)).toEqual([]);
    });

    it('falls back from HTTPS to HTTP and records why', async () => {
        const row = await analyzer.analyze(target(fullSite, 'https', true));
        expect(row.isReachable).toBe(true);
        expect(row.finalUrl).toBe(`http://${fullSite}/`);
        expect(row.issues.find((i) => i.code === 'NO_HTTPS')?.evidence).toMatch(/HTTPS attempt failed: SSL\/TLS error|SSL certificate error/);
    });

    it('follows redirects and scores an outdated site highly', async () => {
        const row = await analyzer.analyze(target(redirectSite));
        expect(row).toMatchObject({ finalUrl: `http://${redirectSite}/home`, hasMobileViewport: false, copyrightYear: 2017, outdatedCopyright: true, detectedPlatform: 'Joomla' });
        expect(row.priorityTier).toBe('High');
        expect(row.opportunityScore).toBe(100);
    });

    it('reports a 404 homepage as unreachable', async () => {
        const row = await analyzer.analyze(target(notFoundSite));
        expect(row).toMatchObject({ isReachable: false, httpStatus: 404, opportunityScore: 35, pagesAnalyzed: 0, hasRobotsTxt: null, recommendedServices: 'Website Recovery & Hosting' });
        expect(row.issues[0]?.code).toBe('SITE_UNREACHABLE');
    });

    it('reports a 5xx homepage (after one retry) with the exact status', async () => {
        const row = await analyzer.analyze(target(downSite));
        expect(row).toMatchObject({ isReachable: false, httpStatus: 503, opportunityScore: 35 });
        expect(row.pitchSummary).toContain('HTTP 503');
    });

    it('does not score a bot-blocked homepage as down', async () => {
        const row = await analyzer.analyze(target(blockedSite));
        expect(row).toMatchObject({ isReachable: false, httpStatus: 403, opportunityScore: 0, priorityTier: 'Low' });
        expect(row.issues[0]?.code).toBe('ACCESS_BLOCKED');
    });

    it('reports refused connections with a clear reason', async () => {
        const row = await analyzer.analyze(target('127.0.0.1:1', 'https', true));
        expect(row).toMatchObject({ isReachable: false, errorMessage: 'Connection refused', opportunityScore: 35 });
    });

    it('analyzes several sites concurrently', async () => {
        const rows = await Promise.all([analyzer.analyze(target(redirectSite)), analyzer.analyze(target(notFoundSite)), analyzer.analyze(target(blockedSite))]);
        expect(rows.map((r) => r.httpStatus)).toEqual([200, 404, 403]);
        for (const row of rows) expect(schemaErrors(row)).toEqual([]);
    });
});

describe('SiteAnalyzer through a virtual-host proxy (real hostnames)', () => {
    let web: MockWeb;
    let analyzer: SiteAnalyzer;

    const wordpressPage = (body: string): string => html(`${body}<footer>© 2026 CERN</footer>`, '<meta name="generator" content="WordPress 6.6"><title>CERN</title>');
    const gtmContainer = [
        '{"resource":{"version":"7","tags":[',
        '{"function":"__html","vtp_html":"\\u003Cscript\\u003E_linkedin_partner_id = \\"5551234\\";\\u003C\\/script\\u003E"},',
        '{"function":"__baut","vtp_tagId":"343012345"}',
        ']}}',
    ].join('');

    beforeAll(async () => {
        web = await startMockWeb({
            'info.cern.ch': {
                '/': {
                    body: `<html><head><title>http://info.cern.ch</title></head><body>
                        <header><h1>http://info.cern.ch - home of the first website</h1></header>
                        <p>From here you can:</p>
                        <ul><li><a href="/hypertext/WWW/TheProject.html">About the project</a></li>
                        <li><a href="http://home.cern/about">Learn about CERN</a></li>
                        <li><a href="http://blog.cern.ch/contact-us">Contact the CERN blog</a></li>
                        <li><a href="http://cern.ch/services">CERN services</a></li></ul></body></html>`,
                },
                '/hypertext/WWW/TheProject.html': { body: '<html><body><h1>World Wide Web</h1><p>The WorldWideWeb (W3) is a wide-area hypermedia information retrieval initiative.</p></body></html>' },
            },
            'home.cern': { '/about': { body: wordpressPage('<h1>About CERN</h1><a href="mailto:press@home.cern">press</a>') } },
            'blog.cern.ch': { '/contact-us': { body: wordpressPage('<form><input name="name"><input type="email" name="email"><textarea name="message"></textarea></form>') } },
            'cern.ch': { '/services': { body: wordpressPage('<h1>Services</h1>') } },
            'lonestarplumbing.com': {
                '/': { body: fixture('rich-local-business.html'), headers: { server: 'nginx', 'x-powered-by': 'PHP/8.1', 'strict-transport-security': 'max-age=31536000' } },
                '/contact-us/': { body: fixture('rich-contact.html') },
                '/get-a-quote/': { body: fixture('rich-quote.html') },
                '/about/': { body: fixture('rich-about.html') },
                '/robots.txt': { body: 'User-agent: *\nDisallow: /wp-admin/\nSitemap: http://lonestarplumbing.com/sitemap_index.xml\n', headers: { 'content-type': 'text/plain' } },
            },
            'www.googletagmanager.com': { '/gtm.js?id=GTM-LSP1234': { body: gtmContainer, headers: { 'content-type': 'application/javascript' } } },
        });

        const proxyUrl = async (): Promise<string> => web.proxyUrl;
        const realText = createTextFetcher(proxyUrl);
        analyzer = new SiteAnalyzer({
            maxPagesPerSite: 5,
            checkBrokenLinks: true,
            maxLinksToCheckPerSite: 20,
            requestTimeoutSecs: 5,
            maxConcurrency: 3,
            businessMode: 'local-service',
            proxyConfiguration: new ProxyConfiguration({ proxyUrls: [web.proxyUrl] }),
            // The mock proxy has no TLS; route the (https) GTM container fetch through it as plain HTTP.
            textFetcher: async (url, options) => realText(url.replace('https://www.googletagmanager.com/', 'http://www.googletagmanager.com/'), options),
            now: NOW,
        });
        analyzer.start();
    });

    afterAll(async () => {
        await analyzer.close();
        await web.close();
    });

    it('regression: info.cern.ch never crawls or inherits signals from home.cern / blog.cern.ch / cern.ch', async () => {
        const row: DatasetOutput = await analyzer.analyze(targetFor('http://info.cern.ch'));
        expect(row).toMatchObject({ hostname: 'info.cern.ch', domain: 'info.cern.ch', rootDomain: 'cern.ch', isReachable: true });
        expect(row.analyzedPages).toEqual(['http://info.cern.ch/', 'http://info.cern.ch/hypertext/WWW/TheProject.html']);
        // The other hosts run WordPress with a © 2026 footer, a contact form and an email: none of it may leak in.
        expect(row).toMatchObject({ detectedPlatform: 'Custom/Unknown', copyrightYear: null, contactEmails: '', hasContactForm: false });
        // Other hosts were at most link-checked (HEAD), never crawled (GET).
        const foreign = web.requests.filter((r) => /\/\/(home\.cern|blog\.cern\.ch|cern\.ch)\//.test(r.url));
        expect(foreign.length).toBeGreaterThan(0);
        // robots.txt is read (GET) before any link check on another host; the page-like requests must be HEAD only.
        expect(foreign.filter((r) => !r.url.endsWith('/robots.txt')).every((r) => r.method === 'HEAD')).toBe(true);
        expect(schemaErrors(row)).toEqual([]);
    });

    it('extracts business identity, leads, ad pixels (incl. GTM), SEO files and scores the wasted ad spend', async () => {
        const row = await analyzer.analyze(targetFor('http://lonestarplumbing.com'));
        expect(row).toMatchObject({
            domain: 'lonestarplumbing.com',
            businessName: 'Lone Star Plumbing Co.',
            businessCategory: 'Plumber',
            businessAddress: '1200 Congress Ave, Austin, TX 78701, US',
            hasSchemaMarkup: true,
            contactEmails: 'service@lonestarplumbing.com, info@lonestarplumbing.com, dispatch@lonestarplumbing.com, office@lonestarplumbing.com, jimbob.lonestar@gmail.com',
            contactPhones: '+1 512 555 0142, +1 512 555 0199',
            hasClickToCall: true,
            facebookUrl: 'https://www.facebook.com/lonestarplumbingatx',
            instagramUrl: 'https://www.instagram.com/lonestarplumbing',
            linkedinUrl: 'https://www.linkedin.com/company/lone-star-plumbing-co',
            twitterUrl: null,
            youtubeUrl: 'https://www.youtube.com/@lonestarplumbing',
            tiktokUrl: 'https://www.tiktok.com/@lonestarplumbing',
            socialProfilesCount: 5,
            isRunningAds: true,
            adPixels: 'Google Ads, Meta Pixel, TikTok Pixel, LinkedIn Insight Tag, Microsoft Ads (UET)',
            analyticsProviders: 'Google Analytics 4, Google Tag Manager',
            chatProviders: 'Podium',
            hasContactForm: true,
            hasQuoteForm: true,
            formProviders: 'Jobber Request Form',
            hasRobotsTxt: true,
            hasSitemapXml: true,
            sitemapUrl: 'http://lonestarplumbing.com/sitemap_index.xml',
            robotsBlocksAll: false,
            hasCanonicalTag: true,
            hasHsts: false, // HSTS headers are only meaningful over HTTPS
            imagesTotal: 5,
            imagesMissingAlt: 4,
            copyrightYear: 2026,
            techStack: 'Nginx, PHP',
            brokenLinksCount: 1,
        });
        expect(row.brokenLinks).toEqual([{ url: 'http://lonestarplumbing.com/old-specials/', status: 404, foundOnPage: 'http://lonestarplumbing.com/' }]);
        expect(row.contactEmails).not.toMatch(/example\.com|sentry|2x\.png/);
        expect(row.issues.map((i) => [i.code, i.points])).toEqual([
            ['WASTED_AD_SPEND', 10],
            ['NO_HTTPS', 20],
            ['NO_MOBILE_VIEWPORT', 20],
            ['BROKEN_LINKS', 10],
        ]);
        expect(row.opportunityScore).toBe(60);
        expect(row.recommendedServices).toBe('Website Redesign, HTTPS & Security Setup, Ad Landing Page CRO, Technical SEO');
        expect(row.pitchSummary).toBe(
            'Medium-priority local business ad landing-page CRO lead: running paid ads (Google Ads, Meta Pixel, TikTok Pixel, LinkedIn Insight Tag, Microsoft Ads (UET)) to a site with no mobile viewport tag and no HTTPS.',
        );
        expect(schemaErrors(row)).toEqual([]);
    });
});
