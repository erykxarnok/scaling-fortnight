import { describe, expect, it } from 'vitest';

import { buildDatasetRow, unreachableSignals } from '../src/analyzers/aggregate.js';
import { MODE_WEIGHTS, recommendServices, scoreSite, tierForScore } from '../src/analyzers/scorer.js';
import { BUSINESS_MODES, type BusinessMode, type IssueCode } from '../src/types.js';
import { perfectSignals, targetFor } from './helpers.js';

const codes = (mode: BusinessMode, overrides: Parameters<typeof perfectSignals>[0]): IssueCode[] =>
    scoreSite(perfectSignals(overrides), mode).issues.map((i) => i.code);

describe('tierForScore', () => {
    it('maps boundaries exactly', () => {
        expect([100, 70, 69, 40, 39, 0].map(tierForScore)).toEqual(['High', 'High', 'Medium', 'Medium', 'Low', 'Low']);
    });
});

describe('scoreSite basics', () => {
    it('scores a perfect site 0 / Low with a factual summary in every mode', () => {
        for (const mode of BUSINESS_MODES) {
            const r = scoreSite(perfectSignals(), mode);
            expect(r, mode).toMatchObject({ opportunityScore: 0, priorityTier: 'Low', issues: [], recommendedServices: '' });
            expect(r.pitchSummary).toBe('Low-priority: no major observable gaps found across 3 analyzed pages.');
        }
    });

    it('applies each local-service weight exactly (V1-compatible defaults)', () => {
        const cases: Array<[Parameters<typeof perfectSignals>[0], number, IssueCode]> = [
            [{ usesHttps: false, finalUrl: 'http://acme.com/', isRunningAds: false, adPixels: [] }, 20, 'NO_HTTPS'],
            [{ hasMobileViewport: false, isRunningAds: false, adPixels: [] }, 20, 'NO_MOBILE_VIEWPORT'],
            [{ hasQuoteForm: false, hasDemoForm: true, isRunningAds: false, adPixels: [] }, 15, 'NO_QUOTE_FORM'],
            [{ hasOnlineBooking: false, bookingProviders: [] }, 15, 'NO_ONLINE_BOOKING'],
            [{ hasClickToCall: false }, 10, 'NO_CLICK_TO_CALL'],
            [{ brokenLinks: [{ url: 'https://acme.com/x', status: 404, foundOnPage: 'https://acme.com/' }] }, 10, 'BROKEN_LINKS'],
            [{ responseTimeMs: 3001, isRunningAds: false, adPixels: [] }, 10, 'SLOW_RESPONSE'],
            [{ outdatedCopyright: true, copyrightYear: 2019 }, 10, 'OUTDATED_COPYRIGHT'],
            [{ hasLocalBusinessSchema: false }, 10, 'NO_LOCAL_BUSINESS_SCHEMA'],
            [{ homepageNoindex: true }, 10, 'NOINDEX_HOMEPAGE'],
            [{ robotsBlocksAll: true }, 10, 'ROBOTS_BLOCKS_ALL'],
            [{ hasSitemapXml: false }, 5, 'NO_SITEMAP'],
            [{ hasTitle: false }, 5, 'MISSING_TITLE'],
            [{ hasAnalytics: false, analyticsProviders: [], isRunningAds: false, adPixels: [] }, 5, 'NO_ANALYTICS'],
        ];
        for (const [overrides, points, code] of cases) {
            const r = scoreSite(perfectSignals(overrides), 'local-service');
            expect(r.issues.map((i) => i.code), code).toEqual([code]);
            expect(r.opportunityScore, code).toBe(points);
            expect(r.issues[0]!.evidence.length, code).toBeGreaterThan(0);
        }
    });

    it('does not flag exactly 3000 ms as slow, and unknown sitemap / robots are never scored', () => {
        expect(scoreSite(perfectSignals({ responseTimeMs: 3000 })).opportunityScore).toBe(0);
        expect(scoreSite(perfectSignals({ hasSitemapXml: null, hasRobotsTxt: null, robotsBlocksAll: null })).opportunityScore).toBe(0);
    });

    it('awards +15 for 3+ broken links and ignores broken links when checking was disabled', () => {
        const brokenLinks = [404, 410, 500].map((status, i) => ({ url: `https://acme.com/${i}`, status, foundOnPage: 'https://acme.com/' }));
        const r = scoreSite(perfectSignals({ brokenLinks, isRunningAds: false, adPixels: [] }));
        expect(r.opportunityScore).toBe(15);
        expect(r.issues[0]!.evidence).toContain('https://acme.com/0 (404)');
        expect(scoreSite(perfectSignals({ brokenLinksChecked: false, brokenLinks })).opportunityScore).toBe(0);
    });

    it('caps on-page SEO tag points per mode (10, or 15 for e-commerce)', () => {
        const seo = { hasTitle: false, hasMetaDescription: false, hasH1: false };
        expect(scoreSite(perfectSignals(seo), 'local-service').issues.map((i) => i.points)).toEqual([5, 5, 0]);
        expect(scoreSite(perfectSignals(seo), 'ecommerce').issues.map((i) => i.points)).toEqual([5, 5, 5]);
    });

    it('scores unreachable sites +35 only, with the reason as evidence', () => {
        const s = unreachableSignals({
            target: targetFor('dead.com'),
            finalUrl: 'https://dead.com/',
            status: null,
            error: 'DNS lookup failed: domain does not resolve',
            blocked: false,
            responseTimeMs: null,
            httpsFallbackReason: null, robotsStatus: 'allowed'
        });
        for (const mode of BUSINESS_MODES) {
            const r = scoreSite(s, mode);
            expect(r.opportunityScore).toBe(35);
            expect(r.issues.map((i) => i.code)).toEqual(['SITE_UNREACHABLE']);
            expect(r.recommendedServices).toBe('Website Recovery & Hosting');
            expect(r.pitchSummary).toBe('Low-priority site-recovery lead: homepage is unreachable (DNS lookup failed: domain does not resolve).');
        }
    });

    it('does not score bot-blocked homepages (403) as down', () => {
        const s = unreachableSignals({ target: targetFor('guarded.com'), finalUrl: 'https://guarded.com/', status: 403, error: 'HTTP 403', blocked: true, responseTimeMs: 90, httpsFallbackReason: null, robotsStatus: 'allowed' });
        const r = scoreSite(s, 'general');
        expect(r).toMatchObject({ opportunityScore: 0, priorityTier: 'Low', recommendedServices: '' });
        expect(r.issues[0]!.code).toBe('ACCESS_BLOCKED');
        expect(r.pitchSummary).toMatch(/^Could not audit/);
    });

    it('is deterministic', () => {
        const s = perfectSignals({ hasMobileViewport: false, hasAnalytics: false, responseTimeMs: 5000 });
        expect(scoreSite(s, 'general')).toEqual(scoreSite(s, 'general'));
    });
});

describe('businessMode differences', () => {
    // A site with no quote form, no booking, no click-to-call, no chat, no demo form and no schema (and no visible ad pixels).
    const gaps = {
        isRunningAds: false,
        adPixels: [],
        adPixelsEvidence: null,
        adPixelsUncertain: true,
        hasQuoteForm: false,
        hasDemoForm: false,
        hasOnlineBooking: false,
        bookingProviders: [],
        hasClickToCall: false,
        hasLiveChat: false,
        chatProviders: [],
        hasSchemaMarkup: false,
        schemaTypes: [],
        hasLocalBusinessSchema: false,
    };

    it('local-service values quote forms, booking, click-to-call and LocalBusiness schema', () => {
        expect(codes('local-service', gaps)).toEqual(['NO_QUOTE_FORM', 'NO_ONLINE_BOOKING', 'NO_CLICK_TO_CALL', 'NO_LOCAL_BUSINESS_SCHEMA']);
        expect(scoreSite(perfectSignals(gaps), 'local-service').opportunityScore).toBe(50);
    });

    it('ecommerce never penalizes missing booking or quote forms; values live chat and schema', () => {
        expect(codes('ecommerce', gaps)).toEqual(['NO_LIVE_CHAT', 'NO_SCHEMA_MARKUP']);
        expect(scoreSite(perfectSignals(gaps), 'ecommerce').opportunityScore).toBe(15);
    });

    it('b2b-saas never penalizes a missing phone; values demo forms and chat-or-booking', () => {
        expect(codes('b2b-saas', gaps)).toEqual(['NO_DEMO_FORM', 'NO_CHAT_OR_BOOKING', 'NO_SCHEMA_MARKUP']);
        expect(scoreSite(perfectSignals(gaps), 'b2b-saas').opportunityScore).toBe(30);
        // Either live chat OR a meeting scheduler satisfies B2B sales engagement.
        expect(codes('b2b-saas', { ...gaps, hasLiveChat: true, chatProviders: ['Drift'] })).toEqual(['NO_DEMO_FORM', 'NO_SCHEMA_MARKUP']);
    });

    it('general is balanced across all of them', () => {
        expect(codes('general', gaps)).toEqual(['NO_QUOTE_FORM', 'NO_ONLINE_BOOKING', 'NO_LIVE_CHAT', 'NO_CLICK_TO_CALL', 'NO_SCHEMA_MARKUP']);
        expect(scoreSite(perfectSignals(gaps), 'general').opportunityScore).toBe(25);
    });

    it('ecommerce flags missing retargeting pixels unless GTM may be hiding them', () => {
        const noAds = { isRunningAds: false, adPixels: [], adPixelsEvidence: null };
        expect(codes('ecommerce', noAds)).toEqual(['NO_AD_PIXELS']);
        expect(codes('ecommerce', { ...noAds, adPixelsUncertain: true })).toEqual([]);
        expect(codes('local-service', noAds)).toEqual([]);
    });

    it('weights images missing alt text only where image SEO matters, above a threshold', () => {
        expect(codes('ecommerce', { imagesTotal: 10, imagesMissingAlt: 4 })).toEqual(['IMAGES_MISSING_ALT']);
        expect(codes('ecommerce', { imagesTotal: 40, imagesMissingAlt: 4 })).toEqual([]);
        expect(codes('local-service', { imagesTotal: 10, imagesMissingAlt: 4 })).toEqual([]);
    });

    it('has a weight for every mode for every finding', () => {
        for (const [key, weights] of Object.entries(MODE_WEIGHTS)) {
            expect(Object.keys(weights).sort(), key).toEqual([...BUSINESS_MODES].sort());
        }
    });
});

describe('WASTED_AD_SPEND', () => {
    const advertiser = { isRunningAds: true, adPixels: ['Google Ads', 'Meta Pixel'], adPixelsEvidence: 'Google Ads, Meta Pixel on https://acme.com/' };

    it('adds a +10 high-severity issue when ads land on a site with serious gaps', () => {
        const r = scoreSite(perfectSignals({ ...advertiser, hasMobileViewport: false, responseTimeMs: 4200 }), 'local-service');
        const wasted = r.issues.find((i) => i.code === 'WASTED_AD_SPEND')!;
        expect(wasted).toMatchObject({ severity: 'high', points: 10, title: 'Running paid ads to a site with conversion/technical gaps' });
        expect(wasted.evidence).toBe('Ad pixels: Google Ads, Meta Pixel on https://acme.com/. Gaps: no mobile viewport tag, a slow homepage (4.2s)');
        expect(r.opportunityScore).toBe(20 + 10 + 10);
        expect(r.pitchSummary).toBe(
            'Medium-priority local business ad landing-page CRO lead: running paid ads (Google Ads, Meta Pixel) to a site with no mobile viewport tag and a slow homepage (4.2s).',
        );
        expect(r.recommendedServices).toBe('Website Redesign, Ad Landing Page CRO, Speed Optimization');
    });

    it('is not added without ads, or when the advertiser has no serious gaps', () => {
        expect(codes('local-service', { isRunningAds: false, adPixels: [], hasMobileViewport: false })).not.toContain('WASTED_AD_SPEND');
        expect(codes('local-service', { ...advertiser, hasMetaDescription: false })).not.toContain('WASTED_AD_SPEND');
    });

    it('counts a missing quote form as a gap for local-service but not for e-commerce', () => {
        expect(codes('local-service', { ...advertiser, hasQuoteForm: false })).toContain('WASTED_AD_SPEND');
        expect(codes('ecommerce', { ...advertiser, hasQuoteForm: false })).not.toContain('WASTED_AD_SPEND');
        expect(codes('b2b-saas', { ...advertiser, hasDemoForm: false, hasQuoteForm: false })).toContain('WASTED_AD_SPEND');
        expect(codes('ecommerce', { ...advertiser, brokenLinks: [1, 2, 3].map((i) => ({ url: `https://acme.com/${i}`, status: 404, foundOnPage: 'https://acme.com/' })) })).toContain(
            'WASTED_AD_SPEND',
        );
    });

    it('caps the total at 100', () => {
        const r = scoreSite(
            perfectSignals({
                ...advertiser,
                usesHttps: false,
                finalUrl: 'http://bobsroofing.com/',
                hasMobileViewport: false,
                hasQuoteForm: false,
                hasContactForm: false,
                hasOnlineBooking: false,
                hasClickToCall: false,
                responseTimeMs: 5000,
            }),
            'local-service',
        );
        expect(r.opportunityScore).toBe(100);
        expect(r.priorityTier).toBe('High');
    });
});

describe('pitch and recommended services', () => {
    it('merges contact + quote gaps and labels the mode', () => {
        const r = scoreSite(perfectSignals({ hasContactForm: false, hasQuoteForm: false, isRunningAds: false, adPixels: [] }), 'local-service');
        expect(r.opportunityScore).toBe(30);
        expect(r.pitchSummary).toBe('Low-priority local business CRO/conversion lead: no contact or quote form.');
        expect(r.recommendedServices).toBe('Conversion Rate Optimization');
    });

    it('produces a High-priority redesign pitch from the worst issues (no ads)', () => {
        const r = scoreSite(
            perfectSignals({
                isRunningAds: false,
                adPixels: [],
                usesHttps: false,
                finalUrl: 'http://bobsroofing.com/',
                hasMobileViewport: false,
                hasQuoteForm: false,
                hasContactForm: false,
                hasOnlineBooking: false,
                brokenLinks: [1, 2, 3].map((i) => ({ url: `http://bobsroofing.com/${i}`, status: 404, foundOnPage: 'http://bobsroofing.com/' })),
                outdatedCopyright: true,
                copyrightYear: 2017,
                hasAnalytics: false,
                analyticsProviders: [],
            }),
            'local-service',
        );
        expect(r.opportunityScore).toBe(100);
        expect(r.pitchSummary).toBe(
            'High-priority local business redesign/CRO lead: missing HTTPS, no mobile viewport tag, no contact or quote form, no online booking, and 3 broken links found.',
        );
        expect(r.recommendedServices).toBe('Website Redesign, Conversion Rate Optimization, HTTPS & Security Setup, Booking & Lead Automation, Technical SEO, Analytics & Tracking Setup');
        expect(r.topIssues.split('; ')[0]).toBe('Not using HTTPS');
    });

    it('uses mode-specific labels and angles', () => {
        expect(scoreSite(perfectSignals({ hasLiveChat: false, chatProviders: [] }), 'ecommerce').pitchSummary).toBe('Low-priority e-commerce CRO/conversion lead: no live chat.');
        expect(scoreSite(perfectSignals({ hasMetaDescription: false, hasSitemapXml: false }), 'b2b-saas').pitchSummary).toBe(
            'Low-priority B2B SEO lead: missing meta description and no XML sitemap.',
        );
        expect(scoreSite(perfectSignals({ hasLocalBusinessSchema: false }), 'local-service').pitchSummary).toBe('Low-priority local SEO lead: no LocalBusiness schema.');
        expect(scoreSite(perfectSignals({ responseTimeMs: 4000, isRunningAds: false, adPixels: [] }), 'general').pitchSummary).toBe('Low-priority technical-fix lead: slow homepage (4.0s).');
    });

    it('orders services by points and keeps catalog order on ties', () => {
        expect(
            recommendServices(
                [
                    { code: 'NO_ANALYTICS', points: 5 },
                    { code: 'NO_SITEMAP', points: 5 },
                    { code: 'NO_HTTPS', points: 20 },
                ],
                'general',
            ),
        ).toEqual(['HTTPS & Security Setup', 'Technical SEO', 'Analytics & Tracking Setup']);
    });

    it('includes the HTTPS fallback reason as evidence', () => {
        const r = scoreSite(perfectSignals({ usesHttps: false, finalUrl: 'http://acme.com/', httpsFallbackReason: 'SSL certificate error: certificate has expired', isRunningAds: false, adPixels: [] }));
        expect(r.issues[0]!.evidence).toBe('Final URL is http://acme.com/; HTTPS attempt failed: SSL certificate error: certificate has expired');
    });
});

describe('buildDatasetRow', () => {
    it('produces flat CSV-friendly columns with lead and audit fields', () => {
        const signals = perfectSignals({ chatProviders: ['Intercom', 'Drift'], socialProfiles: { facebook: 'https://www.facebook.com/acme', tiktok: 'https://www.tiktok.com/@acme' } });
        const row = buildDatasetRow(targetFor('acme.com'), signals, scoreSite(signals, 'ecommerce'), new Date('2026-11-26T00:00:00Z'), 'ecommerce');
        expect(row).toMatchObject({
            inputUrl: 'acme.com',
            domain: 'acme.com',
            hostname: 'acme.com',
            rootDomain: 'acme.com',
            businessMode: 'ecommerce',
            businessName: 'Acme',
            bookingProviders: 'Calendly',
            chatProviders: 'Intercom, Drift',
            adPixels: 'Meta Pixel',
            analyticsProviders: 'Google Analytics 4',
            facebookUrl: 'https://www.facebook.com/acme',
            tiktokUrl: 'https://www.tiktok.com/@acme',
            instagramUrl: null,
            socialProfilesCount: 2,
            brokenLinksCount: 0,
            schemaTypes: 'Plumber, WebSite',
            analyzedAt: '2026-11-26T00:00:00.000Z',
            analysisNotes: '',
        });
        for (const [key, value] of Object.entries(row)) {
            if (['issues', 'brokenLinks', 'analyzedPages'].includes(key)) continue;
            expect(value === null || ['string', 'number', 'boolean'].includes(typeof value), key).toBe(true);
        }
    });

    it('reports brokenLinksCount as null when link checking was disabled', () => {
        const signals = perfectSignals({ brokenLinksChecked: false });
        expect(buildDatasetRow(targetFor('acme.com'), signals, scoreSite(signals), new Date(), 'local-service').brokenLinksCount).toBeNull();
    });
});

describe('robots.txt outcomes are reported, never scored', () => {
    it('a blocked site gets ROBOTS_BLOCKED with zero points and a "Not audited" pitch', () => {
        const s = unreachableSignals({
            target: targetFor('blocked.com'),
            finalUrl: null,
            status: null,
            error: 'robots.txt at https://blocked.com disallows this URL for WebsiteOpportunityFinder or *',
            blocked: false,
            responseTimeMs: null,
            httpsFallbackReason: null,
            robotsStatus: 'blocked',
        });
        const r = scoreSite(s, 'general');
        expect(r).toMatchObject({ opportunityScore: 0, priorityTier: 'Low', recommendedServices: '' });
        expect(r.issues.map((i) => i.code)).toEqual(['ROBOTS_BLOCKED']);
        expect(r.pitchSummary).toMatch(/^Not audited: robots\.txt disallows automated access/);
    });

    it('an unreachable robots.txt is reported as ROBOTS_UNREACHABLE and not scored', () => {
        const s = unreachableSignals({
            target: targetFor('flaky.com'),
            finalUrl: null,
            status: null,
            error: 'robots.txt at https://flaky.com could not be fetched (HTTP 503)',
            blocked: false,
            responseTimeMs: null,
            httpsFallbackReason: null,
            robotsStatus: 'unreachable',
        });
        const r = scoreSite(s, 'local-service');
        expect(r.opportunityScore).toBe(0);
        expect(r.issues.map((i) => i.code)).toEqual(['ROBOTS_UNREACHABLE']);
        expect(r.pitchSummary).toMatch(/^Not audited: robots\.txt could not be fetched/);
    });

    it('robots statuses that allow the audit do not change the score', () => {
        for (const robotsStatus of ['allowed', 'not-enforced'] as const) {
            expect(scoreSite(perfectSignals({ robotsStatus }), 'local-service').opportunityScore, robotsStatus).toBe(0);
        }
    });
});
