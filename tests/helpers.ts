import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import * as cheerio from 'cheerio';

import type { PageInput } from '../src/analyzers/detectors.js';
import type { SiteSignals, SiteTarget } from '../src/types.js';
import { normalizeWebsite } from '../src/utils/url.js';

const here = dirname(fileURLToPath(import.meta.url));

export function fixture(name: string): string {
    return readFileSync(join(here, 'fixtures', name), 'utf8');
}

export function page(name: string, url: string, headers: PageInput['headers'] = {}): PageInput {
    const html = fixture(name);
    return { url, html, $: cheerio.load(html), headers };
}

export function inline(html: string, url = 'https://acme.com/', headers: PageInput['headers'] = {}): PageInput {
    return { url, html, $: cheerio.load(html), headers };
}

export function load(html: string): cheerio.CheerioAPI {
    return cheerio.load(html);
}

export function targetFor(url: string): SiteTarget {
    const target = normalizeWebsite(url);
    if (!target) throw new Error(`Invalid test URL ${url}`);
    return target;
}

/** A fully optimized site in every business mode: zero issues. */
export function perfectSignals(overrides: Partial<SiteSignals> = {}): SiteSignals {
    return {
        isReachable: true,
        accessBlocked: false,
        httpStatus: 200,
        finalUrl: 'https://acme.com/',
        hostname: 'acme.com',
        domain: 'acme.com',
        rootDomain: 'acme.com',
        usesHttps: true,
        hasHsts: true,
        responseTimeMs: 800,
        htmlSizeKb: 42.5,
        errorMessage: null,
        httpsFallbackReason: null,
        businessName: 'Acme',
        businessCategory: 'Plumber',
        businessAddress: '1 Main St, Austin, TX 78701, US',
        hasSchemaMarkup: true,
        schemaTypes: ['Plumber', 'WebSite'],
        hasLocalBusinessSchema: true,
        hasMobileViewport: true,
        hasOnlineBooking: true,
        bookingProviders: ['Calendly'],
        bookingEvidence: 'https://acme.com/',
        hasContactForm: true,
        contactFormEvidence: 'https://acme.com/contact',
        hasQuoteForm: true,
        quoteFormEvidence: 'https://acme.com/quote',
        hasDemoForm: true,
        formProviders: [],
        hasLiveChat: true,
        chatProviders: ['Intercom'],
        hasClickToCall: true,
        hasEmailLink: true,
        contactPhones: ['+1 512 555 0100'],
        contactEmails: ['hi@acme.com'],
        hasPlainTextPhone: false,
        socialProfiles: { facebook: 'https://www.facebook.com/acme' },
        hasTitle: true,
        hasMetaDescription: true,
        hasH1: true,
        hasOpenGraph: true,
        hasFavicon: true,
        hasCanonicalTag: true,
        homepageNoindex: false,
        hasRobotsTxt: true,
        hasSitemapXml: true,
        sitemapUrl: 'https://acme.com/sitemap.xml',
        robotsBlocksAll: false,
        imagesTotal: 10,
        imagesMissingAlt: 0,
        hasAnalytics: true,
        analyticsProviders: ['Google Analytics 4'],
        isRunningAds: true,
        adPixels: ['Meta Pixel'],
        adPixelsEvidence: 'Meta Pixel on https://acme.com/',
        adPixelsUncertain: false,
        copyrightYear: 2026,
        outdatedCopyright: false,
        detectedPlatform: 'WordPress',
        techStack: ['Cloudflare'],
        pagesAnalyzed: 3,
        analyzedPageUrls: ['https://acme.com/', 'https://acme.com/contact', 'https://acme.com/quote'],
        brokenLinksChecked: true,
        brokenLinks: [],
        linksChecked: 12,
        analysisNotes: [],
        robotsStatus: 'allowed',
        pagesSkippedByRobots: 0,
        linksSkippedByRobots: 0,
        ...overrides,
    };
}
