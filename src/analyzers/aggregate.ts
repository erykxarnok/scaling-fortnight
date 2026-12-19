/**
 * Turns per-page signals into one site-level record and flattens it into the CSV-friendly dataset row.
 * Pure functions; exported for unit tests.
 */
import type { BrokenLink, BusinessMode, DatasetOutput, PageSignals, RobotsStatus, ScoreResult, SiteFilesResult, SiteSignals, SiteTarget } from '../types.js';
import { getRootDomain, hostKey } from '../utils/url.js';
import { pickSocialProfiles, rankEmails, rankPhones } from './contacts.js';
import { AD_PIXELS } from './signatures.js';
import { cleanTitle } from './structuredData.js';

const uniq = (values: Iterable<string>): string[] => [...new Set(values)];

const GENERIC_SITE_NAME = /^(home|homepage|welcome|index|website|site|my site|my website|untitled)$/i;

export interface AggregateInput {
    target: SiteTarget;
    homepage: { finalUrl: string; status: number; responseTimeMs: number; headers: Record<string, string | string[] | undefined>; signals: PageSignals };
    pages: readonly PageSignals[];
    brokenLinks: BrokenLink[];
    brokenLinksChecked: boolean;
    linksChecked: number;
    httpsFallbackReason: string | null;
    currentYear: number;
    siteFiles: SiteFilesResult;
    failedPages?: number;
    robotsStatus: RobotsStatus;
    pagesSkippedByRobots: number;
    linksSkippedByRobots: number;
}

export function aggregateSignals(input: AggregateInput): SiteSignals {
    const { homepage, currentYear, siteFiles } = input;
    const home = homepage.signals;
    const all = [home, ...input.pages.filter((p) => p !== home)];
    const finalUrl = homepage.finalUrl;
    const hostname = new URL(finalUrl).hostname.toLowerCase();
    const rootDomain = getRootDomain(hostname);

    const bookingProviders = uniq(all.flatMap((p) => p.bookingProviders));
    const bookingPage = all.find((p) => p.bookingProviders.length > 0) ?? all.find((p) => p.hasBookingWidgetOnBookingPath);
    const contactPage = all.find((p) => p.hasContactForm);
    const quotePage = all.find((p) => p.hasQuoteForm);
    const chatProviders = uniq(all.flatMap((p) => p.chatProviders));
    const analyticsProviders = uniq(all.flatMap((p) => p.analyticsProviders));

    const pagePixels = uniq(all.flatMap((p) => p.adPixels));
    const adPixelSet = new Set([...pagePixels, ...siteFiles.gtmAdPixels]);
    const adPixels = AD_PIXELS.map((p) => p.name).filter((name) => adPixelSet.has(name));
    const pixelPage = all.find((p) => p.adPixels.length > 0);
    const gtmOnly = siteFiles.gtmAdPixels.filter((p) => !pagePixels.includes(p));
    const adPixelsEvidence =
        adPixels.length === 0
            ? null
            : [pixelPage ? `${pagePixels.join(', ')} on ${pixelPage.url}` : null, gtmOnly.length > 0 ? `${gtmOnly.join(', ')} in GTM container ${siteFiles.gtmContainerId}` : null]
                  .filter(Boolean)
                  .join('; ');
    const usesGtm = all.some((p) => p.gtmIds.length > 0);

    // Business identity: JSON-LD business node -> JSON-LD WebSite name -> og:site_name -> cleaned <title>.
    const withName = all.find((p) => p.structured.businessName);
    const ogSiteName = home.ogSiteName && !GENERIC_SITE_NAME.test(home.ogSiteName) ? home.ogSiteName : null;
    const businessName = withName?.structured.businessName ?? home.structured.websiteName ?? ogSiteName ?? cleanTitle(home.title, hostname);
    const businessCategory = (withName ?? all.find((p) => p.structured.businessCategory))?.structured.businessCategory ?? null;
    const businessAddress = withName?.structured.businessAddress ?? all.find((p) => p.structured.businessAddress)?.structured.businessAddress ?? null;

    const phones = rankPhones(all);
    const hasClickToCall = all.some((p) => p.hasTelLink);
    const copyrightYear = home.copyrightYear ?? all.map((p) => p.copyrightYear).find((y): y is number => y !== null) ?? null;
    const platform = home.platform ?? all.map((p) => p.platform).find((p): p is string => p !== null) ?? 'Custom/Unknown';
    const hsts = homepage.headers['strict-transport-security'];

    const analysisNotes: string[] = [];
    if (home.visibleTextLength < 150) {
        analysisNotes.push('Homepage has very little server-rendered text (likely JavaScript-rendered); form, booking and chat detection may be incomplete.');
    }
    if (home.htmlTruncated) analysisNotes.push('Homepage HTML exceeded 2 MB and was truncated before analysis.');
    const finalHost = hostKey(finalUrl);
    if (finalHost !== input.target.domain) analysisNotes.push(`Input host ${input.target.domain} redirects to ${finalHost}; ${finalHost} was analyzed.`);
    if (input.failedPages) analysisNotes.push(`${input.failedPages} internal page(s) could not be fetched.`);
    if (input.pagesSkippedByRobots > 0) {
        analysisNotes.push(`${input.pagesSkippedByRobots} internal page(s) were skipped because robots.txt disallows them; findings about missing pages only cover the pages that were analyzed.`);
    }
    if (input.linksSkippedByRobots > 0) analysisNotes.push(`${input.linksSkippedByRobots} link(s) were not checked because robots.txt disallows them.`);
    if (input.robotsStatus === 'not-enforced') analysisNotes.push('robots.txt was not enforced for this run (respectRobotsTxt is false).');
    if (siteFiles.hasRobotsTxt === null || siteFiles.hasSitemapXml === null) analysisNotes.push('robots.txt / sitemap.xml could not be fully checked (timeout or access denied).');
    if (usesGtm && !siteFiles.gtmInspected) analysisNotes.push('Google Tag Manager container could not be inspected; ad pixels loaded only through GTM may be missing.');

    return {
        isReachable: true,
        accessBlocked: false,
        httpStatus: homepage.status,
        finalUrl,
        hostname,
        domain: finalHost,
        rootDomain,
        usesHttps: finalUrl.toLowerCase().startsWith('https://'),
        hasHsts: finalUrl.toLowerCase().startsWith('https://') && hsts !== undefined && String(hsts).trim() !== '',
        responseTimeMs: homepage.responseTimeMs,
        htmlSizeKb: Math.round((home.htmlBytes / 1024) * 10) / 10,
        errorMessage: null,
        httpsFallbackReason: input.httpsFallbackReason,
        businessName,
        businessCategory,
        businessAddress,
        hasSchemaMarkup: all.some((p) => p.structured.hasSchemaMarkup),
        schemaTypes: uniq(all.flatMap((p) => p.structured.schemaTypes)).slice(0, 15),
        hasLocalBusinessSchema: all.some((p) => p.structured.hasLocalBusinessSchema),
        hasMobileViewport: home.hasMobileViewport,
        hasOnlineBooking: bookingProviders.length > 0 || all.some((p) => p.hasBookingWidgetOnBookingPath),
        bookingProviders,
        bookingEvidence: bookingPage ? bookingPage.url : null,
        hasContactForm: Boolean(contactPage),
        contactFormEvidence: contactPage ? contactPage.url : null,
        hasQuoteForm: Boolean(quotePage),
        quoteFormEvidence: quotePage ? quotePage.url : null,
        hasDemoForm: all.some((p) => p.hasDemoForm),
        formProviders: uniq(all.flatMap((p) => p.formProviders)),
        hasLiveChat: chatProviders.length > 0,
        chatProviders,
        hasClickToCall,
        hasEmailLink: all.some((p) => p.hasMailtoLink),
        contactPhones: phones,
        contactEmails: rankEmails(all, rootDomain),
        hasPlainTextPhone: !hasClickToCall && all.some((p) => p.phones.some((ph) => ph.source === 'text')),
        socialProfiles: pickSocialProfiles(all),
        hasTitle: home.hasTitle,
        hasMetaDescription: home.hasMetaDescription,
        hasH1: home.hasH1,
        hasOpenGraph: home.hasOpenGraph,
        hasFavicon: home.hasFavicon,
        hasCanonicalTag: home.hasCanonicalTag,
        homepageNoindex: home.noindex,
        hasRobotsTxt: siteFiles.hasRobotsTxt,
        hasSitemapXml: siteFiles.hasSitemapXml,
        sitemapUrl: siteFiles.sitemapUrl,
        robotsBlocksAll: siteFiles.robotsBlocksAll,
        imagesTotal: home.imagesTotal,
        imagesMissingAlt: home.imagesMissingAlt,
        hasAnalytics: analyticsProviders.length > 0 || adPixels.length > 0,
        analyticsProviders,
        isRunningAds: adPixels.length > 0,
        adPixels,
        adPixelsEvidence,
        adPixelsUncertain: usesGtm && !siteFiles.gtmInspected,
        copyrightYear,
        outdatedCopyright: copyrightYear !== null && copyrightYear < currentYear - 2,
        detectedPlatform: platform,
        techStack: uniq(all.flatMap((p) => p.techStack)),
        pagesAnalyzed: all.length,
        analyzedPageUrls: all.map((p) => p.url),
        brokenLinksChecked: input.brokenLinksChecked,
        brokenLinks: input.brokenLinks,
        linksChecked: input.linksChecked,
        robotsStatus: input.robotsStatus,
        pagesSkippedByRobots: input.pagesSkippedByRobots,
        linksSkippedByRobots: input.linksSkippedByRobots,
        analysisNotes,
    };
}

/** Signals for a site whose homepage could not be analyzed. */
export function unreachableSignals(input: {
    target: SiteTarget;
    finalUrl: string | null;
    status: number | null;
    error: string;
    blocked: boolean;
    responseTimeMs: number | null;
    httpsFallbackReason: string | null;
    robotsStatus: RobotsStatus;
    /** The homepage was refused because its host is a private or reserved network address. */
    privateAddress?: boolean;
}): SiteSignals {
    const url = input.finalUrl ?? input.target.startUrl;
    let hostname = input.target.hostname;
    try {
        hostname = new URL(url).hostname.toLowerCase();
    } catch {
        // keep the input hostname
    }
    return {
        isReachable: false,
        accessBlocked: input.blocked,
        privateAddressBlocked: input.privateAddress ?? false,
        httpStatus: input.status,
        finalUrl: input.finalUrl,
        hostname,
        domain: hostKey(url) || input.target.domain,
        rootDomain: getRootDomain(hostname),
        usesHttps: null,
        hasHsts: false,
        responseTimeMs: input.responseTimeMs,
        htmlSizeKb: null,
        errorMessage: input.error,
        httpsFallbackReason: input.httpsFallbackReason,
        businessName: null,
        businessCategory: null,
        businessAddress: null,
        hasSchemaMarkup: false,
        schemaTypes: [],
        hasLocalBusinessSchema: false,
        hasMobileViewport: false,
        hasOnlineBooking: false,
        bookingProviders: [],
        bookingEvidence: null,
        hasContactForm: false,
        contactFormEvidence: null,
        hasQuoteForm: false,
        quoteFormEvidence: null,
        hasDemoForm: false,
        formProviders: [],
        hasLiveChat: false,
        chatProviders: [],
        hasClickToCall: false,
        hasEmailLink: false,
        contactPhones: [],
        contactEmails: [],
        hasPlainTextPhone: false,
        socialProfiles: {},
        hasTitle: false,
        hasMetaDescription: false,
        hasH1: false,
        hasOpenGraph: false,
        hasFavicon: false,
        hasCanonicalTag: false,
        homepageNoindex: false,
        hasRobotsTxt: null,
        hasSitemapXml: null,
        sitemapUrl: null,
        robotsBlocksAll: null,
        imagesTotal: 0,
        imagesMissingAlt: 0,
        hasAnalytics: false,
        analyticsProviders: [],
        isRunningAds: false,
        adPixels: [],
        adPixelsEvidence: null,
        adPixelsUncertain: false,
        copyrightYear: null,
        outdatedCopyright: false,
        detectedPlatform: 'Unknown',
        techStack: [],
        pagesAnalyzed: 0,
        analyzedPageUrls: [],
        brokenLinksChecked: false,
        brokenLinks: [],
        linksChecked: 0,
        robotsStatus: input.robotsStatus,
        pagesSkippedByRobots: 0,
        linksSkippedByRobots: 0,
        analysisNotes: [],
    };
}

/** Flattens signals + score into the CSV-friendly dataset row. */
export function buildDatasetRow(target: SiteTarget, signals: SiteSignals, score: ScoreResult, analyzedAt: Date, businessMode: BusinessMode): DatasetOutput {
    const social = signals.socialProfiles;
    return {
        inputUrl: target.inputUrl,
        finalUrl: signals.finalUrl,
        domain: signals.domain,
        hostname: signals.hostname,
        rootDomain: signals.rootDomain,
        businessName: signals.businessName,
        businessCategory: signals.businessCategory,
        businessAddress: signals.businessAddress,
        businessMode,
        opportunityScore: score.opportunityScore,
        priorityTier: score.priorityTier,
        pitchSummary: score.pitchSummary,
        recommendedServices: score.recommendedServices,
        isRunningAds: signals.isRunningAds,
        adPixels: signals.adPixels.join(', '),
        topIssues: score.topIssues,
        contactEmails: signals.contactEmails.join(', '),
        contactPhones: signals.contactPhones.join(', '),
        facebookUrl: social.facebook ?? null,
        instagramUrl: social.instagram ?? null,
        linkedinUrl: social.linkedin ?? null,
        twitterUrl: social.twitter ?? null,
        youtubeUrl: social.youtube ?? null,
        tiktokUrl: social.tiktok ?? null,
        socialProfilesCount: Object.keys(social).length,
        isReachable: signals.isReachable,
        httpStatus: signals.httpStatus,
        errorMessage: signals.errorMessage,
        usesHttps: signals.usesHttps,
        hasHsts: signals.hasHsts,
        responseTimeMs: signals.responseTimeMs,
        htmlSizeKb: signals.htmlSizeKb,
        hasMobileViewport: signals.hasMobileViewport,
        hasOnlineBooking: signals.hasOnlineBooking,
        bookingProviders: signals.bookingProviders.join(', '),
        hasContactForm: signals.hasContactForm,
        hasQuoteForm: signals.hasQuoteForm,
        hasDemoForm: signals.hasDemoForm,
        formProviders: signals.formProviders.join(', '),
        hasLiveChat: signals.hasLiveChat,
        chatProviders: signals.chatProviders.join(', '),
        hasClickToCall: signals.hasClickToCall,
        hasEmailLink: signals.hasEmailLink,
        brokenLinksCount: signals.brokenLinksChecked ? signals.brokenLinks.length : null,
        hasTitle: signals.hasTitle,
        hasMetaDescription: signals.hasMetaDescription,
        hasH1: signals.hasH1,
        hasOpenGraph: signals.hasOpenGraph,
        hasFavicon: signals.hasFavicon,
        hasCanonicalTag: signals.hasCanonicalTag,
        homepageNoindex: signals.homepageNoindex,
        hasSchemaMarkup: signals.hasSchemaMarkup,
        schemaTypes: signals.schemaTypes.join(', '),
        hasRobotsTxt: signals.hasRobotsTxt,
        hasSitemapXml: signals.hasSitemapXml,
        sitemapUrl: signals.sitemapUrl,
        robotsBlocksAll: signals.robotsBlocksAll,
        imagesTotal: signals.imagesTotal,
        imagesMissingAlt: signals.imagesMissingAlt,
        hasAnalytics: signals.hasAnalytics,
        analyticsProviders: signals.analyticsProviders.join(', '),
        outdatedCopyright: signals.outdatedCopyright,
        copyrightYear: signals.copyrightYear,
        detectedPlatform: signals.detectedPlatform,
        techStack: signals.techStack.join(', '),
        pagesAnalyzed: signals.pagesAnalyzed,
        analyzedAt: analyzedAt.toISOString(),
        analysisNotes: signals.analysisNotes.join(' '),
        robotsStatus: signals.robotsStatus,
        pagesSkippedByRobots: signals.pagesSkippedByRobots,
        linksSkippedByRobots: signals.linksSkippedByRobots,
        issues: score.issues,
        brokenLinks: signals.brokenLinks,
        analyzedPages: signals.analyzedPageUrls,
    };
}
