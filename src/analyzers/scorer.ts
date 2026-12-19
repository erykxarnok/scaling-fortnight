/**
 * Deterministic, transparent, niche-aware Opportunity Score (0-100).
 * Every point awarded is tied to an Issue carrying the exact evidence behind it, and the weight table
 * below is the single source of truth for how each `businessMode` values each finding.
 */
import type { BusinessMode, Issue, IssueCode, PriorityTier, ScoreResult, Severity, SiteSignals } from '../types.js';

type ModeWeights = Readonly<Record<BusinessMode, number>>;

const w = (local: number, ecommerce: number, b2b: number, general: number): ModeWeights => ({
    'local-service': local,
    ecommerce,
    'b2b-saas': b2b,
    general,
});

/** Points per finding and mode: local-service, ecommerce, b2b-saas, general. 0 = not an issue in that mode. */
export const MODE_WEIGHTS = {
    SITE_UNREACHABLE: w(35, 35, 35, 35),
    WASTED_AD_SPEND: w(10, 10, 10, 10),
    NO_HTTPS: w(20, 25, 20, 20),
    NO_MOBILE_VIEWPORT: w(20, 20, 15, 20),
    NO_CONTACT_FORM: w(15, 5, 15, 15),
    NO_QUOTE_FORM: w(15, 0, 0, 5),
    NO_DEMO_FORM: w(0, 0, 15, 0),
    NO_ONLINE_BOOKING: w(15, 0, 0, 5),
    NO_LIVE_CHAT: w(0, 10, 0, 5),
    NO_CHAT_OR_BOOKING: w(0, 0, 10, 0),
    NO_CLICK_TO_CALL: w(10, 0, 0, 5),
    BROKEN_LINKS: w(10, 10, 10, 10),
    BROKEN_LINKS_MANY: w(15, 15, 15, 15),
    SLOW_RESPONSE: w(10, 15, 10, 10),
    OUTDATED_COPYRIGHT: w(10, 5, 5, 10),
    NOINDEX_HOMEPAGE: w(10, 10, 10, 10),
    ROBOTS_BLOCKS_ALL: w(10, 10, 10, 10),
    SEO_TAG: w(5, 5, 5, 5),
    SEO_TAG_MAX: w(10, 15, 10, 10),
    NO_LOCAL_BUSINESS_SCHEMA: w(10, 0, 0, 0),
    NO_SCHEMA_MARKUP: w(0, 5, 5, 5),
    NO_SITEMAP: w(5, 5, 5, 5),
    IMAGES_MISSING_ALT: w(0, 5, 0, 5),
    NO_ANALYTICS: w(5, 10, 10, 5),
    NO_AD_PIXELS: w(0, 5, 0, 0),
} as const satisfies Record<string, ModeWeights>;

export const SLOW_RESPONSE_MS = 3_000;
export const MANY_BROKEN_LINKS = 3;
/** Images-missing-alt is flagged only from this many images and this share of all homepage images. */
export const ALT_MIN_IMAGES = 3;
export const ALT_MIN_SHARE = 0.25;

export function tierForScore(score: number): PriorityTier {
    if (score >= 70) return 'High';
    if (score >= 40) return 'Medium';
    return 'Low';
}

interface IssueDraft {
    code: IssueCode;
    severity: Severity;
    title: string;
    evidence: string;
    points: number;
    /** Short phrase used in the pitch sentence. */
    phrase: string;
    /** Only for WASTED_AD_SPEND: the gaps the ad traffic lands on. */
    gaps?: string[];
}

const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? '' : 's'}`;

function pagesList(signals: SiteSignals): string {
    const urls = signals.analyzedPageUrls.slice(0, 5);
    const more = signals.analyzedPageUrls.length - urls.length;
    return `${urls.join(', ')}${more > 0 ? ` (+${more} more)` : ''}`;
}

const onPages = (s: SiteSignals): string => `${plural(s.pagesAnalyzed, 'analyzed page')}: ${pagesList(s)}`;

/** The conversion / technical gaps that make paid traffic leak, per mode. */
function adSpendGaps(s: SiteSignals, mode: BusinessMode): string[] {
    const gaps: string[] = [];
    if (!s.hasMobileViewport) gaps.push('no mobile viewport tag');
    if (s.usesHttps === false) gaps.push('no HTTPS');
    if (s.responseTimeMs !== null && s.responseTimeMs > SLOW_RESPONSE_MS) gaps.push(`a slow homepage (${(s.responseTimeMs / 1000).toFixed(1)}s)`);
    if (mode === 'local-service') {
        if (!s.hasContactForm) gaps.push('no contact or quote form');
        else if (!s.hasQuoteForm) gaps.push('no quote form');
    } else if (mode === 'b2b-saas') {
        if (!s.hasContactForm) gaps.push('no contact or demo form');
        else if (!s.hasDemoForm && !s.hasQuoteForm) gaps.push('no demo request form');
    } else if (mode === 'general' && !s.hasContactForm) {
        gaps.push('no contact form');
    }
    if (s.brokenLinksChecked && s.brokenLinks.length >= MANY_BROKEN_LINKS) gaps.push(`${s.brokenLinks.length} broken links`);
    return gaps;
}

function collectIssues(s: SiteSignals, mode: BusinessMode): IssueDraft[] {
    const issues: IssueDraft[] = [];
    const pts = (code: keyof typeof MODE_WEIGHTS): number => MODE_WEIGHTS[code][mode];
    const add = (draft: IssueDraft): void => {
        if (draft.points > 0) issues.push(draft);
    };

    if (s.privateAddressBlocked) {
        issues.push({
            code: 'PRIVATE_ADDRESS',
            severity: 'info',
            title: 'Website is on a private or reserved network address',
            evidence: s.errorMessage ?? 'The host resolves to a private or reserved network address, so it was not requested',
            points: 0,
            phrase: 'host is a private or reserved network address',
        });
        return issues;
    }

    if (s.robotsStatus === 'blocked') {
        issues.push({
            code: 'ROBOTS_BLOCKED',
            severity: 'info',
            title: 'Homepage disallowed by robots.txt',
            evidence: s.errorMessage ?? 'robots.txt disallows automated access to the homepage',
            points: 0,
            phrase: 'homepage disallowed by robots.txt',
        });
        return issues;
    }

    if (s.robotsStatus === 'unreachable') {
        issues.push({
            code: 'ROBOTS_UNREACHABLE',
            severity: 'info',
            title: 'robots.txt could not be fetched',
            evidence: s.errorMessage ?? 'robots.txt could not be fetched, so the site was not crawled',
            points: 0,
            phrase: 'robots.txt could not be fetched',
        });
        return issues;
    }

    if (s.accessBlocked) {
        issues.push({
            code: 'ACCESS_BLOCKED',
            severity: 'info',
            title: 'Homepage blocked automated access',
            evidence: `Homepage returned HTTP ${s.httpStatus ?? 'error'}${s.finalUrl ? ` at ${s.finalUrl}` : ''}. Not scored as down; retry with a residential proxy or review manually.`,
            points: 0,
            phrase: `homepage blocked automated access (HTTP ${s.httpStatus ?? 'error'})`,
        });
        return issues;
    }

    if (!s.isReachable) {
        const reason = s.httpStatus ? `HTTP ${s.httpStatus}` : (s.errorMessage ?? 'no response');
        issues.push({
            code: 'SITE_UNREACHABLE',
            severity: 'critical',
            title: 'Website unreachable / down',
            evidence: `Homepage ${s.finalUrl ?? ''} failed: ${reason}${s.httpStatus && s.errorMessage ? ` (${s.errorMessage})` : ''}`.replace(/\s+/g, ' '),
            points: pts('SITE_UNREACHABLE'),
            phrase: `homepage is unreachable (${reason})`,
        });
        return issues;
    }

    if (s.isRunningAds) {
        const gaps = adSpendGaps(s, mode);
        if (gaps.length > 0) {
            add({
                code: 'WASTED_AD_SPEND',
                severity: 'high',
                title: 'Running paid ads to a site with conversion/technical gaps',
                evidence: `Ad pixels: ${s.adPixelsEvidence ?? s.adPixels.join(', ')}. Gaps: ${gaps.join(', ')}`,
                points: pts('WASTED_AD_SPEND'),
                phrase: `running paid ads (${s.adPixels.join(', ')})`,
                gaps,
            });
        }
    }

    if (s.usesHttps === false) {
        add({
            code: 'NO_HTTPS',
            severity: 'high',
            title: 'Not using HTTPS',
            evidence: `Final URL is ${s.finalUrl}${s.httpsFallbackReason ? `; HTTPS attempt failed: ${s.httpsFallbackReason}` : ''}`,
            points: pts('NO_HTTPS'),
            phrase: 'missing HTTPS',
        });
    }

    if (!s.hasMobileViewport) {
        add({
            code: 'NO_MOBILE_VIEWPORT',
            severity: 'high',
            title: 'No mobile viewport tag',
            evidence: `No <meta name="viewport" content="width=device-width"> on ${s.finalUrl}`,
            points: pts('NO_MOBILE_VIEWPORT'),
            phrase: 'no mobile viewport tag',
        });
    }

    if (!s.hasQuoteForm) {
        add({
            code: 'NO_QUOTE_FORM',
            severity: 'medium',
            title: 'No quote / estimate form',
            evidence: `No form mentioning quote/estimate/consultation found on ${onPages(s)}`,
            points: pts('NO_QUOTE_FORM'),
            phrase: 'no quote form',
        });
    }

    if (!s.hasDemoForm && !s.hasQuoteForm) {
        add({
            code: 'NO_DEMO_FORM',
            severity: 'medium',
            title: 'No demo / sales request form',
            evidence: `No form mentioning demo, sales, pricing or quote found on ${onPages(s)}`,
            points: pts('NO_DEMO_FORM'),
            phrase: 'no demo request form',
        });
    }

    if (!s.hasContactForm) {
        add({
            code: 'NO_CONTACT_FORM',
            severity: 'high',
            title: 'No contact form',
            evidence: `No lead-capture <form> (email/phone + message) or embedded form tool found on ${onPages(s)}`,
            points: pts('NO_CONTACT_FORM'),
            phrase: 'no contact form',
        });
    }

    if (!s.hasOnlineBooking) {
        add({
            code: 'NO_ONLINE_BOOKING',
            severity: 'medium',
            title: 'No online booking',
            evidence: `No scheduling tool (Calendly, Acuity, ServiceTitan, Housecall Pro, Jobber, etc.) or booking widget found on ${plural(s.pagesAnalyzed, 'analyzed page')}`,
            points: pts('NO_ONLINE_BOOKING'),
            phrase: 'no online booking',
        });
    }

    if (!s.hasLiveChat) {
        add({
            code: 'NO_LIVE_CHAT',
            severity: 'medium',
            title: 'No live chat',
            evidence: `No live chat widget (Intercom, Drift, Tidio, HubSpot, Gorgias, WhatsApp, etc.) found on ${plural(s.pagesAnalyzed, 'analyzed page')}`,
            points: pts('NO_LIVE_CHAT'),
            phrase: 'no live chat',
        });
    }

    if (!s.hasLiveChat && !s.hasOnlineBooking) {
        add({
            code: 'NO_CHAT_OR_BOOKING',
            severity: 'medium',
            title: 'No live chat or meeting scheduler',
            evidence: `No live chat widget and no meeting scheduler (Calendly, Chili Piper, HubSpot Meetings, SavvyCal, etc.) found on ${plural(s.pagesAnalyzed, 'analyzed page')}`,
            points: pts('NO_CHAT_OR_BOOKING'),
            phrase: 'no live chat or meeting booking',
        });
    }

    if (!s.hasClickToCall) {
        add({
            code: 'NO_CLICK_TO_CALL',
            severity: 'medium',
            title: 'No click-to-call link',
            evidence: s.hasPlainTextPhone
                ? `Phone number ${s.contactPhones[0] ?? ''} is shown as plain text without a tappable tel: link`.replace(/\s+/g, ' ')
                : `No tel: link found on ${plural(s.pagesAnalyzed, 'analyzed page')}`,
            points: pts('NO_CLICK_TO_CALL'),
            phrase: 'no click-to-call link',
        });
    }

    const brokenCount = s.brokenLinks.length;
    if (s.brokenLinksChecked && brokenCount > 0) {
        const sample = s.brokenLinks
            .slice(0, 3)
            .map((b) => `${b.url} (${b.status})`)
            .join(', ');
        add({
            code: 'BROKEN_LINKS',
            severity: brokenCount >= MANY_BROKEN_LINKS ? 'high' : 'medium',
            title: `${plural(brokenCount, 'broken link')} found`,
            evidence: `${sample}${brokenCount > 3 ? ` (+${brokenCount - 3} more)` : ''}`,
            points: brokenCount >= MANY_BROKEN_LINKS ? pts('BROKEN_LINKS_MANY') : pts('BROKEN_LINKS'),
            phrase: `${plural(brokenCount, 'broken link')} found`,
        });
    }

    if (s.responseTimeMs !== null && s.responseTimeMs > SLOW_RESPONSE_MS) {
        add({
            code: 'SLOW_RESPONSE',
            severity: 'medium',
            title: 'Slow homepage response',
            evidence: `Homepage HTML took ${s.responseTimeMs} ms to load (threshold ${SLOW_RESPONSE_MS} ms)`,
            points: pts('SLOW_RESPONSE'),
            phrase: `slow homepage (${(s.responseTimeMs / 1000).toFixed(1)}s)`,
        });
    }

    if (s.outdatedCopyright && s.copyrightYear !== null) {
        add({
            code: 'OUTDATED_COPYRIGHT',
            severity: 'low',
            title: 'Outdated footer copyright',
            evidence: `Footer shows © ${s.copyrightYear}`,
            points: pts('OUTDATED_COPYRIGHT'),
            phrase: `outdated © ${s.copyrightYear} footer`,
        });
    }

    if (s.homepageNoindex) {
        add({
            code: 'NOINDEX_HOMEPAGE',
            severity: 'high',
            title: 'Homepage is set to noindex',
            evidence: `${s.finalUrl} carries a robots "noindex" directive (meta tag or X-Robots-Tag header)`,
            points: pts('NOINDEX_HOMEPAGE'),
            phrase: 'homepage set to noindex',
        });
    }

    if (s.robotsBlocksAll === true) {
        add({
            code: 'ROBOTS_BLOCKS_ALL',
            severity: 'high',
            title: 'robots.txt blocks all search engines',
            evidence: `robots.txt has "User-agent: *" with "Disallow: /"`,
            points: pts('ROBOTS_BLOCKS_ALL'),
            phrase: 'robots.txt blocks all crawlers',
        });
    }

    // Basic on-page SEO tags share a per-mode cap; tags beyond the cap are still listed with 0 points.
    let seoPoints = 0;
    const seoIssue = (code: IssueCode, title: string, evidence: string, phrase: string): void => {
        const points = Math.max(0, Math.min(pts('SEO_TAG'), pts('SEO_TAG_MAX') - seoPoints));
        seoPoints += points;
        issues.push({ code, severity: 'low', title, evidence, points, phrase });
    };
    if (!s.hasTitle) seoIssue('MISSING_TITLE', 'Missing page title', `Empty or missing <title> on ${s.finalUrl}`, 'missing page title');
    if (!s.hasMetaDescription) seoIssue('MISSING_META_DESCRIPTION', 'Missing meta description', `No <meta name="description"> on ${s.finalUrl}`, 'missing meta description');
    if (!s.hasH1) seoIssue('MISSING_H1', 'Missing H1 heading', `No non-empty <h1> on ${s.finalUrl}`, 'missing H1');

    if (!s.hasLocalBusinessSchema) {
        add({
            code: 'NO_LOCAL_BUSINESS_SCHEMA',
            severity: 'medium',
            title: 'No LocalBusiness schema markup',
            evidence: s.hasSchemaMarkup
                ? `Schema types found: ${s.schemaTypes.join(', ')}; none is a LocalBusiness type`
                : `No JSON-LD or microdata structured data on ${plural(s.pagesAnalyzed, 'analyzed page')}`,
            points: pts('NO_LOCAL_BUSINESS_SCHEMA'),
            phrase: 'no LocalBusiness schema',
        });
    }

    if (!s.hasSchemaMarkup) {
        add({
            code: 'NO_SCHEMA_MARKUP',
            severity: 'low',
            title: 'No structured data (schema.org)',
            evidence: `No JSON-LD or microdata structured data on ${plural(s.pagesAnalyzed, 'analyzed page')}`,
            points: pts('NO_SCHEMA_MARKUP'),
            phrase: 'no schema markup',
        });
    }

    if (s.hasSitemapXml === false) {
        add({
            code: 'NO_SITEMAP',
            severity: 'low',
            title: 'No XML sitemap',
            evidence: `/sitemap.xml is missing and robots.txt declares no Sitemap: URL`,
            points: pts('NO_SITEMAP'),
            phrase: 'no XML sitemap',
        });
    }

    if (s.imagesMissingAlt >= ALT_MIN_IMAGES && s.imagesTotal > 0 && s.imagesMissingAlt / s.imagesTotal >= ALT_MIN_SHARE) {
        add({
            code: 'IMAGES_MISSING_ALT',
            severity: 'low',
            title: 'Images missing alt text',
            evidence: `${s.imagesMissingAlt} of ${s.imagesTotal} homepage images have no alt attribute`,
            points: pts('IMAGES_MISSING_ALT'),
            phrase: `${s.imagesMissingAlt} images missing alt text`,
        });
    }

    if (!s.hasAnalytics) {
        add({
            code: 'NO_ANALYTICS',
            severity: 'low',
            title: 'No analytics / tracking detected',
            evidence: `No GA4, Google Tag Manager, Clarity, ad pixel or similar tag found on ${plural(s.pagesAnalyzed, 'analyzed page')}`,
            points: pts('NO_ANALYTICS'),
            phrase: 'no analytics tracking',
        });
    }

    if (!s.isRunningAds && !s.adPixelsUncertain) {
        add({
            code: 'NO_AD_PIXELS',
            severity: 'low',
            title: 'No retargeting / ad pixels',
            evidence: `No Meta, Google Ads, TikTok, Pinterest or similar pixel found on ${plural(s.pagesAnalyzed, 'analyzed page')}`,
            points: pts('NO_AD_PIXELS'),
            phrase: 'no retargeting pixels',
        });
    }

    return issues;
}

function joinPhrases(phrases: string[]): string {
    if (phrases.length <= 1) return phrases.join('');
    if (phrases.length === 2) return `${phrases[0]} and ${phrases[1]}`;
    return `${phrases.slice(0, -1).join(', ')}, and ${phrases[phrases.length - 1]}`;
}

const MODE_LABEL: Record<BusinessMode, string> = {
    'local-service': 'local business ',
    ecommerce: 'e-commerce ',
    'b2b-saas': 'B2B ',
    general: '',
};

const CONVERSION_CODES: readonly IssueCode[] = ['NO_CONTACT_FORM', 'NO_QUOTE_FORM', 'NO_DEMO_FORM', 'NO_ONLINE_BOOKING', 'NO_LIVE_CHAT', 'NO_CHAT_OR_BOOKING', 'NO_CLICK_TO_CALL'];
const SEO_CODES: readonly IssueCode[] = [
    'MISSING_TITLE', 'MISSING_META_DESCRIPTION', 'MISSING_H1', 'NO_LOCAL_BUSINESS_SCHEMA', 'NO_SCHEMA_MARKUP', 'NO_SITEMAP', 'NOINDEX_HOMEPAGE',
    'ROBOTS_BLOCKS_ALL', 'IMAGES_MISSING_ALT',
];

function leadAngle(codes: ReadonlySet<IssueCode>, mode: BusinessMode): string {
    if (codes.has('NO_HTTPS') || codes.has('NO_MOBILE_VIEWPORT') || codes.has('OUTDATED_COPYRIGHT')) return 'redesign/CRO';
    if (CONVERSION_CODES.some((c) => codes.has(c))) return 'CRO/conversion';
    if (codes.has('BROKEN_LINKS') || codes.has('SLOW_RESPONSE')) return 'technical-fix';
    if (SEO_CODES.some((c) => codes.has(c))) return mode === 'local-service' ? 'local SEO' : 'SEO';
    return 'SEO/analytics';
}

/** Builds the one-sentence, fact-only pitch summary from the scored issues. */
export function buildPitchSummary(issues: readonly IssueDraft[], tier: PriorityTier, pagesAnalyzed: number, mode: BusinessMode = 'local-service'): string {
    if (issues.some((i) => i.code === 'PRIVATE_ADDRESS')) {
        return 'Not audited: the website resolves to a private or reserved network address, which the Actor never requests.';
    }
    const robots = issues.find((i) => i.code === 'ROBOTS_BLOCKED' || i.code === 'ROBOTS_UNREACHABLE');
    if (robots?.code === 'ROBOTS_BLOCKED') return 'Not audited: robots.txt disallows automated access to the homepage; ask the site owner or review manually.';
    if (robots) return 'Not audited: robots.txt could not be fetched (server error or timeout), so the site was skipped to respect robots.txt; retry later.';

    const blocked = issues.find((i) => i.code === 'ACCESS_BLOCKED');
    if (blocked) return `Could not audit: ${blocked.phrase}; review manually or retry with a residential proxy.`;

    const down = issues.find((i) => i.code === 'SITE_UNREACHABLE');
    if (down) return `${tier}-priority site-recovery lead: ${down.phrase}.`;

    const ranked = issues.filter((i) => i.points > 0);
    if (ranked.length === 0) {
        return `${tier}-priority: no major observable gaps found across ${plural(pagesAnalyzed, 'analyzed page')}.`;
    }

    const wasted = ranked.find((i) => i.code === 'WASTED_AD_SPEND');
    if (wasted?.gaps) {
        return `${tier}-priority ${MODE_LABEL[mode]}ad landing-page CRO lead: ${wasted.phrase} to a site with ${joinPhrases(wasted.gaps.slice(0, 4))}.`;
    }

    const sorted = [...ranked].sort((a, b) => b.points - a.points);
    const codes = new Set(sorted.map((i) => i.code));
    const phrases: string[] = [];
    for (const issue of sorted) {
        if ((issue.code === 'NO_QUOTE_FORM' || issue.code === 'NO_DEMO_FORM') && codes.has('NO_CONTACT_FORM')) continue; // merged below
        if (issue.code === 'NO_CONTACT_FORM' && codes.has('NO_QUOTE_FORM')) {
            phrases.push('no contact or quote form');
            continue;
        }
        if (issue.code === 'NO_CONTACT_FORM' && codes.has('NO_DEMO_FORM')) {
            phrases.push('no contact or demo form');
            continue;
        }
        phrases.push(issue.phrase);
    }
    const angle = leadAngle(codes, mode);
    const label = angle === 'local SEO' ? '' : MODE_LABEL[mode]; // avoid "local business local SEO lead"
    return `${tier}-priority ${label}${angle} lead: ${joinPhrases(phrases.slice(0, 5))}.`;
}

interface ServiceDefinition {
    name: string;
    codes: readonly IssueCode[];
}

function serviceCatalog(mode: BusinessMode): ServiceDefinition[] {
    const onPage: IssueCode[] = ['MISSING_TITLE', 'MISSING_META_DESCRIPTION', 'MISSING_H1'];
    return [
        { name: 'Website Recovery & Hosting', codes: ['SITE_UNREACHABLE'] },
        { name: 'Ad Landing Page CRO', codes: ['WASTED_AD_SPEND'] },
        { name: 'Website Redesign', codes: ['NO_MOBILE_VIEWPORT', 'OUTDATED_COPYRIGHT'] },
        { name: 'HTTPS & Security Setup', codes: ['NO_HTTPS'] },
        { name: 'Conversion Rate Optimization', codes: ['NO_CONTACT_FORM', 'NO_QUOTE_FORM', 'NO_DEMO_FORM', 'NO_CLICK_TO_CALL'] },
        { name: 'Booking & Lead Automation', codes: ['NO_ONLINE_BOOKING', 'NO_LIVE_CHAT', 'NO_CHAT_OR_BOOKING'] },
        { name: 'Local SEO', codes: mode === 'local-service' ? ['NO_LOCAL_BUSINESS_SCHEMA', ...onPage] : ['NO_LOCAL_BUSINESS_SCHEMA'] },
        { name: 'Technical SEO', codes: ['BROKEN_LINKS', 'NO_SITEMAP', 'NOINDEX_HOMEPAGE', 'ROBOTS_BLOCKS_ALL', 'NO_SCHEMA_MARKUP'] },
        { name: 'On-Page SEO', codes: mode === 'local-service' ? ['IMAGES_MISSING_ALT'] : [...onPage, 'IMAGES_MISSING_ALT'] },
        { name: 'Speed Optimization', codes: ['SLOW_RESPONSE'] },
        { name: 'Analytics & Tracking Setup', codes: ['NO_ANALYTICS'] },
        { name: 'Paid Ads & Retargeting', codes: ['NO_AD_PIXELS'] },
    ];
}

/** Agency offers that address the detected issues, strongest first (ties keep catalog order). */
export function recommendServices(issues: readonly Pick<Issue, 'code' | 'points'>[], mode: BusinessMode): string[] {
    return serviceCatalog(mode)
        .map((service, index) => {
            const matched = issues.filter((i) => service.codes.includes(i.code));
            return { name: service.name, index, matched: matched.length, points: matched.reduce((sum, i) => sum + i.points, 0) };
        })
        .filter((s) => s.matched > 0)
        .sort((a, b) => b.points - a.points || a.index - b.index)
        .map((s) => s.name);
}

/** Scores aggregated site signals for a business mode. Pure and deterministic. */
export function scoreSite(signals: SiteSignals, mode: BusinessMode = 'local-service'): ScoreResult {
    const drafts = collectIssues(signals, mode);
    const raw = drafts.reduce((sum, i) => sum + i.points, 0);
    const opportunityScore = Math.max(0, Math.min(100, raw));
    const priorityTier = tierForScore(opportunityScore);
    const pitchSummary = buildPitchSummary(drafts, priorityTier, signals.pagesAnalyzed, mode);

    const issues: Issue[] = drafts.map(({ code, severity, title, evidence, points }) => ({ code, severity, title, evidence, points }));
    const topIssues = [...drafts]
        .sort((a, b) => b.points - a.points)
        .map((i) => i.title)
        .join('; ');

    return { opportunityScore, priorityTier, pitchSummary, recommendedServices: recommendServices(issues, mode).join(', '), issues, topIssues };
}
