import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ProxyConfiguration, RequestQueue } from '@crawlee/core';
import { randomUUID } from 'node:crypto';

import { SiteAnalyzer } from '../src/analyzers/siteAnalyzer.js';
import type { DatasetOutput } from '../src/types.js';
import { createTextFetcher, type TextFetcher } from '../src/utils/http.js';
import { targetFor } from './helpers.js';
import { type MockSite, type MockWeb, startMockWeb } from './mockWeb.js';
import { schemaErrors } from './schema.js';

const UA = 'WebsiteOpportunityFinder-tests/1.0 (+https://example.org/test-bot)';
const page = (body: string, head = '<meta name="viewport" content="width=device-width"><title>Test site</title>'): string =>
    `<!DOCTYPE html><html><head>${head}</head><body>${body}</body></html>`;
const txt = (body: string) => ({ status: 200, headers: { 'content-type': 'text/plain' }, body });

/** Every request the mock received for one host (robots requests included). */
const requestsTo = (web: MockWeb, host: string) => web.requests.filter((q) => new URL(q.url).hostname === host);

describe('robots.txt and User-Agent enforcement, end to end', () => {
    let web: MockWeb;
    let enforcing: SiteAnalyzer;
    let open: SiteAnalyzer;

    beforeAll(async () => {
        web = await startMockWeb({
            'blocked-site.example.com': {
                '/robots.txt': txt('User-agent: *\nDisallow: /\n'),
                '/': { body: page('<h1>Should never be requested</h1>') },
            },
            'private-pages.example.com': {
                '/robots.txt': txt('User-agent: *\nDisallow: /private/\n'),
                '/': { body: page('<h1>Home</h1><a href="/private/pricing">Pricing</a><a href="/contact">Contact us</a>') },
                '/contact': { body: page('<h1>Contact</h1><form><input name="name"><input type="email" name="email"><textarea name="message"></textarea></form>') },
                '/private/pricing': { body: page('<h1>Pricing</h1><p>Only for members.</p>') },
            },
            'unreachable-robots.example.com': {
                '/robots.txt': { status: 503, body: 'Service Unavailable' },
                '/': { body: page('<h1>Should never be requested</h1>') },
            },
            'redirect-into-private.example.com': {
                '/robots.txt': txt('User-agent: *\nDisallow: /private/\n'),
                '/': { status: 301, headers: { location: '/private/home' } },
                '/private/home': { body: page('<h1>Hidden</h1>') },
            },
            'links-home.example.com': {
                '/': { body: page('<h1>Partner links</h1><a href="http://partner-offers.example.com/offers">Offers</a><a href="/about">About</a>') },
                '/about': { body: page('<h1>About</h1>') },
            },
            'partner-offers.example.com': {
                '/robots.txt': txt('User-agent: *\nDisallow: /\n'),
                '/offers': { body: page('<h1>Offers</h1>') },
            },
            'ua-check.example.com': {
                '/robots.txt': txt('User-agent: *\nAllow: /\n'),
                '/': { body: page('<h1>User agent check</h1><a href="/about">About</a>') },
                '/about': { body: page('<h1>About</h1>') },
            },
            'open-site.example.com': {
                '/robots.txt': txt('User-agent: *\nDisallow: /\n'),
                '/': { body: page('<h1>Audited anyway</h1>') },
            },
            'gtm-blocked-site.example.com': {
                '/robots.txt': txt('User-agent: *\nAllow: /\n'),
                '/': { body: page('<h1>Tag manager</h1><script src="https://www.googletagmanager.com/gtm.js?id=GTM-LSP1234"></script>') },
            },
            'www.googletagmanager.com': {
                '/robots.txt': txt('User-agent: *\nDisallow: /gtm.js\n'),
                '/gtm.js?id=GTM-LSP1234': { status: 200, headers: { 'content-type': 'application/javascript' }, body: '"function":"__awct"' },
            },
        });

        const proxyUrl = async (): Promise<string> => web.proxyUrl;
        const proxied = createTextFetcher(proxyUrl, UA);
        // The mock speaks plain http, so the tag manager's https URLs are rewritten for the robots and GTM fetches.
        const textFetcher: TextFetcher = (url, options) => proxied(url.replace('https://www.googletagmanager.com/', 'http://www.googletagmanager.com/'), options);
        // Each analyzer gets its own request queue. Sharing one would let each crawler pick up the other's requests.
        const base = {
            maxPagesPerSite: 5,
            checkBrokenLinks: true,
            maxLinksToCheckPerSite: 20,
            requestTimeoutSecs: 5,
            maxConcurrency: 3,
            userAgent: UA,
            proxyConfiguration: new ProxyConfiguration({ proxyUrls: [web.proxyUrl] }),
            textFetcher,
        };
        enforcing = new SiteAnalyzer({ ...base, respectRobotsTxt: true, requestQueue: await RequestQueue.open(`e2e-enforcing-${randomUUID()}`) });
        open = new SiteAnalyzer({ ...base, respectRobotsTxt: false, requestQueue: await RequestQueue.open(`e2e-open-${randomUUID()}`) });
        enforcing.start();
        open.start();
    });

    afterAll(async () => {
        await enforcing.close();
        await open.close();
        await web.close();
    });

    it('a site whose robots.txt disallows the homepage is not audited and never requested', async () => {
        const row: DatasetOutput = await enforcing.analyze(targetFor('http://blocked-site.example.com'));
        expect(row).toMatchObject({ robotsStatus: 'blocked', isReachable: false, opportunityScore: 0, priorityTier: 'Low', httpStatus: null, recommendedServices: '' });
        expect(row.issues.map((i) => i.code)).toEqual(['ROBOTS_BLOCKED']);
        expect(row.errorMessage).toMatch(/disallows this URL for WebsiteOpportunityFinder or \*/);
        expect(row.pitchSummary).toMatch(/^Not audited: robots\.txt disallows automated access/);
        expect(requestsTo(web, 'blocked-site.example.com').map((q) => new URL(q.url).pathname)).toEqual(['/robots.txt']);
        expect(schemaErrors(row)).toEqual([]);
    });

    it('a disallowed internal page is skipped, not requested, and recorded', async () => {
        const row = await enforcing.analyze(targetFor('http://private-pages.example.com'));
        expect(row).toMatchObject({ robotsStatus: 'allowed', isReachable: true, pagesSkippedByRobots: 1, pagesAnalyzed: 2 });
        expect(row.analyzedPages).toEqual(['http://private-pages.example.com/', 'http://private-pages.example.com/contact']);
        expect(requestsTo(web, 'private-pages.example.com').some((q) => q.url.endsWith('/private/pricing'))).toBe(false);
        expect(row.analysisNotes).toMatch(/1 internal page\(s\) were skipped because robots\.txt disallows them/);
        expect(schemaErrors(row)).toEqual([]);
    });

    it('a site whose robots.txt cannot be fetched because its server fails is reported as unreachable, not audited', async () => {
        const row = await enforcing.analyze(targetFor('http://unreachable-robots.example.com'));
        expect(row).toMatchObject({ robotsStatus: 'unreachable', isReachable: false, opportunityScore: 0 });
        expect(row.issues.map((i) => i.code)).toEqual(['ROBOTS_UNREACHABLE']);
        expect(row.pitchSummary).toMatch(/^Not audited: robots\.txt could not be fetched/);
        expect(requestsTo(web, 'unreachable-robots.example.com').map((q) => new URL(q.url).pathname)).toEqual(['/robots.txt']);
    });

    it('a redirect into a disallowed path is never requested, and the site is reported as blocked', async () => {
        const row = await enforcing.analyze(targetFor('http://redirect-into-private.example.com'));
        expect(row).toMatchObject({ robotsStatus: 'blocked', isReachable: false, opportunityScore: 0 });
        expect(requestsTo(web, 'redirect-into-private.example.com').some((q) => q.url.endsWith('/private/home'))).toBe(false);
    });

    it('links that robots.txt forbids on another host are not requested, and are counted', async () => {
        const row = await enforcing.analyze(targetFor('http://links-home.example.com'));
        expect(row).toMatchObject({ robotsStatus: 'allowed', isReachable: true });
        expect(row.brokenLinksCount).toBe(0);
        const partner = requestsTo(web, 'partner-offers.example.com');
        expect(partner.every((q) => new URL(q.url).pathname === '/robots.txt')).toBe(true);
        expect(partner.some((q) => q.method === 'HEAD')).toBe(false);
        expect(row.analysisNotes).toMatch(/link\(s\) were not checked because robots\.txt disallows them/);
    });

    it('every request the crawler makes carries the configured User-Agent', async () => {
        await enforcing.analyze(targetFor('http://ua-check.example.com'));
        const sent = requestsTo(web, 'ua-check.example.com');
        expect(sent.length).toBeGreaterThanOrEqual(3); // robots.txt, homepage and the about page
        expect(sent.every((q) => q.userAgent === UA)).toBe(true);
    });

    it('respectRobotsTxt: false audits the disallowed site and says so in the row', async () => {
        const row = await open.analyze(targetFor('http://open-site.example.com'));
        expect(row).toMatchObject({ robotsStatus: 'not-enforced', isReachable: true, httpStatus: 200 });
        expect(requestsTo(web, 'open-site.example.com').some((q) => q.url.endsWith('/'))).toBe(true);
        expect(row.analysisNotes).toMatch(/robots\.txt was not enforced for this run/);
        expect(schemaErrors(row)).toEqual([]);
    });

    it('when the tag manager container is disallowed by its robots.txt, it is not fetched and pixels are marked uncertain', async () => {
        const row = await enforcing.analyze(targetFor('http://gtm-blocked-site.example.com'));
        expect(row).toMatchObject({ robotsStatus: 'allowed', isRunningAds: false });
        // Pixels may be missing, and the row says so. adPixelsUncertain is an internal signal, not a dataset column.
        expect(row.analysisNotes).toMatch(/Google Tag Manager container could not be inspected; ad pixels loaded only through GTM may be missing/);
        expect(web.requests.some((q) => q.url.includes('/gtm.js'))).toBe(false);
    });
});
