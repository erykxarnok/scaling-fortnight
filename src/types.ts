/**
 * Shared, strictly-typed contracts for Website Opportunity Finder.
 */

/** A single source entry from the Apify `requestListSources` editor. */
export interface StartUrlSource {
    url?: string;
    requestsFromUrl?: string;
    [key: string]: unknown;
}

/** Proxy configuration object produced by the Apify `proxy` editor. */
export interface ProxyInput {
    useApifyProxy?: boolean;
    apifyProxyGroups?: string[];
    apifyProxyCountry?: string;
    proxyUrls?: string[];
}

/** Which kind of business the input list contains; changes what is scored as an opportunity. */
export type BusinessMode = 'local-service' | 'ecommerce' | 'b2b-saas' | 'general';

export const BUSINESS_MODES: readonly BusinessMode[] = ['local-service', 'ecommerce', 'b2b-saas', 'general'];

/**
 * What robots.txt allowed for a site. `blocked` and `unreachable` sites are reported but not audited.
 * `host-unreachable` means the host itself did not answer (DNS, refused connection or TLS failure).
 */
export type RobotsStatus = 'allowed' | 'blocked' | 'unreachable' | 'host-unreachable' | 'not-enforced';

/** Raw Actor input as received from Apify (all fields optional, validated later). */
export interface RawInput {
    websites?: unknown;
    startUrls?: unknown;
    businessMode?: unknown;
    respectRobotsTxt?: unknown;
    userAgent?: unknown;
    maxPagesPerSite?: unknown;
    checkBrokenLinks?: unknown;
    maxLinksToCheckPerSite?: unknown;
    requestTimeoutSecs?: unknown;
    maxConcurrency?: unknown;
    proxyConfiguration?: unknown;
}

/** Validated, defaulted Actor input. */
export interface Input {
    websites: string[];
    startUrls: StartUrlSource[];
    businessMode: BusinessMode;
    /** Enforce robots.txt for every request. */
    respectRobotsTxt: boolean;
    /** User-Agent header sent to websites. */
    userAgent: string;
    maxPagesPerSite: number;
    checkBrokenLinks: boolean;
    maxLinksToCheckPerSite: number;
    requestTimeoutSecs: number;
    maxConcurrency: number;
    proxyConfiguration?: ProxyInput;
}

/** One website queued for analysis after normalization + deduplication. */
export interface SiteTarget {
    /** Exactly what the user typed / supplied. */
    inputUrl: string;
    /** Normalized absolute start URL (scheme added if missing). */
    startUrl: string;
    /** Lowercased hostname of the start URL, e.g. `info.cern.ch` or `www.example.com`. */
    hostname: string;
    /** Host without a leading `www.` (port kept if non-default). Display value and dedupe key. */
    domain: string;
    /** Registrable root domain, e.g. `cern.ch`. Informational only; never used for crawl scope. */
    rootDomain: string;
    /** True if the user did not specify a scheme (we may fall back from https to http). */
    schemeWasInferred: boolean;
}

/** Category used to prioritise internal pages. Lower index = higher priority. */
export type PageCategory = 'contact' | 'quote' | 'booking' | 'services' | 'about';

/** What kind of page a set of signals came from. */
export type PageKind = 'home' | PageCategory;

export interface CandidatePage {
    url: string;
    category: PageCategory;
    anchorText: string;
}

export type Severity = 'critical' | 'high' | 'medium' | 'low' | 'info';

export type IssueCode =
    | 'SITE_UNREACHABLE'
    | 'ACCESS_BLOCKED'
    | 'ROBOTS_BLOCKED'
    | 'ROBOTS_UNREACHABLE'
    | 'PRIVATE_ADDRESS'
    | 'WASTED_AD_SPEND'
    | 'NO_HTTPS'
    | 'NO_MOBILE_VIEWPORT'
    | 'NO_QUOTE_FORM'
    | 'NO_DEMO_FORM'
    | 'NO_CONTACT_FORM'
    | 'NO_ONLINE_BOOKING'
    | 'NO_LIVE_CHAT'
    | 'NO_CHAT_OR_BOOKING'
    | 'NO_CLICK_TO_CALL'
    | 'BROKEN_LINKS'
    | 'SLOW_RESPONSE'
    | 'OUTDATED_COPYRIGHT'
    | 'NOINDEX_HOMEPAGE'
    | 'ROBOTS_BLOCKS_ALL'
    | 'MISSING_TITLE'
    | 'MISSING_META_DESCRIPTION'
    | 'MISSING_H1'
    | 'NO_LOCAL_BUSINESS_SCHEMA'
    | 'NO_SCHEMA_MARKUP'
    | 'NO_SITEMAP'
    | 'IMAGES_MISSING_ALT'
    | 'NO_ANALYTICS'
    | 'NO_AD_PIXELS';

/** A single observable, evidence-backed finding. */
export interface Issue {
    code: IssueCode;
    severity: Severity;
    title: string;
    /** Exact URL, missing element or HTTP status that proves the issue. */
    evidence: string;
    /** Points this issue contributed to the Opportunity Score. */
    points: number;
}

export type BrokenLinkStatus = number | 'DNS_FAILURE' | 'CONNECTION_REFUSED';

export interface BrokenLink {
    url: string;
    status: BrokenLinkStatus;
    foundOnPage: string;
}

export type EmailSource = 'mailto' | 'cloudflare' | 'jsonld' | 'text';
export type PhoneSource = 'tel' | 'jsonld' | 'whatsapp' | 'text';

export interface ContactEmail {
    email: string;
    source: EmailSource;
}

export interface ContactPhone {
    /** Digits with country code, e.g. `+15125550100` (best effort for numbers that fail validation). */
    e164: string;
    /** Human-friendly international format, e.g. `+1 512 555 0100`. */
    display: string;
    source: PhoneSource;
    valid: boolean;
}

export type SocialNetwork = 'facebook' | 'instagram' | 'linkedin' | 'twitter' | 'youtube' | 'tiktok';

export interface SocialLink {
    network: SocialNetwork;
    url: string;
    source: 'jsonld' | 'link';
}

/** What a page's JSON-LD / microdata says about the business. */
export interface StructuredData {
    hasSchemaMarkup: boolean;
    schemaTypes: string[];
    hasLocalBusinessSchema: boolean;
    businessName: string | null;
    websiteName: string | null;
    businessCategory: string | null;
    businessAddress: string | null;
    addressCountry: string | null;
    emails: string[];
    telephones: string[];
    sameAs: string[];
}

/** Signals observed on a single HTML page. Produced by pure detector functions. */
export interface PageSignals {
    url: string;
    kind: PageKind;
    hasMobileViewport: boolean;
    hasTitle: boolean;
    title: string | null;
    ogSiteName: string | null;
    hasMetaDescription: boolean;
    hasH1: boolean;
    hasOpenGraph: boolean;
    hasFavicon: boolean;
    hasCanonicalTag: boolean;
    /** Homepage told search engines not to index it (`<meta name="robots" content="noindex">` or `X-Robots-Tag`). */
    noindex: boolean;
    bookingProviders: string[];
    hasBookingWidgetOnBookingPath: boolean;
    hasContactForm: boolean;
    hasQuoteForm: boolean;
    hasDemoForm: boolean;
    formProviders: string[];
    chatProviders: string[];
    analyticsProviders: string[];
    adPixels: string[];
    gtmIds: string[];
    hasTelLink: boolean;
    hasMailtoLink: boolean;
    emails: ContactEmail[];
    phones: ContactPhone[];
    socialLinks: SocialLink[];
    structured: StructuredData;
    copyrightYear: number | null;
    platform: string | null;
    techStack: string[];
    links: string[];
    imagesTotal: number;
    imagesMissingAlt: number;
    htmlBytes: number;
    htmlTruncated: boolean;
    /** Characters of visible body text (low values suggest a JavaScript-rendered page). */
    visibleTextLength: number;
    /** ISO country used as the default region when parsing national phone numbers. */
    country: string;
}

/** Results of the side fetches (robots.txt, sitemap.xml, Google Tag Manager container). */
export interface SiteFilesResult {
    /** `null` = could not be determined (timeout, network error, bot protection). */
    hasRobotsTxt: boolean | null;
    hasSitemapXml: boolean | null;
    sitemapUrl: string | null;
    robotsBlocksAll: boolean | null;
    robotsSitemaps: string[];
    gtmContainerId: string | null;
    /** True if the GTM container was downloaded and inspected. */
    gtmInspected: boolean;
    gtmAdPixels: string[];
}

/** Aggregated, site-level signals across all crawled pages. */
export interface SiteSignals {
    isReachable: boolean;
    /** True if the homepage answered but refused automated access (401/403/429). */
    accessBlocked: boolean;
    /** The homepage was refused because its host is a private or reserved network address (never requested). */
    privateAddressBlocked?: boolean;
    httpStatus: number | null;
    finalUrl: string | null;
    hostname: string;
    domain: string;
    rootDomain: string;
    usesHttps: boolean | null;
    hasHsts: boolean;
    responseTimeMs: number | null;
    htmlSizeKb: number | null;
    errorMessage: string | null;
    /** Error from the initial HTTPS attempt if we had to fall back to plain HTTP. */
    httpsFallbackReason: string | null;
    businessName: string | null;
    businessCategory: string | null;
    businessAddress: string | null;
    hasSchemaMarkup: boolean;
    schemaTypes: string[];
    hasLocalBusinessSchema: boolean;
    hasMobileViewport: boolean;
    hasOnlineBooking: boolean;
    bookingProviders: string[];
    bookingEvidence: string | null;
    hasContactForm: boolean;
    contactFormEvidence: string | null;
    hasQuoteForm: boolean;
    quoteFormEvidence: string | null;
    hasDemoForm: boolean;
    formProviders: string[];
    hasLiveChat: boolean;
    chatProviders: string[];
    hasClickToCall: boolean;
    hasEmailLink: boolean;
    contactPhones: string[];
    contactEmails: string[];
    /** A phone number was visible on the site even though no `tel:` link exists. */
    hasPlainTextPhone: boolean;
    socialProfiles: Partial<Record<SocialNetwork, string>>;
    hasTitle: boolean;
    hasMetaDescription: boolean;
    hasH1: boolean;
    hasOpenGraph: boolean;
    hasFavicon: boolean;
    hasCanonicalTag: boolean;
    homepageNoindex: boolean;
    hasRobotsTxt: boolean | null;
    hasSitemapXml: boolean | null;
    sitemapUrl: string | null;
    robotsBlocksAll: boolean | null;
    robotsStatus: RobotsStatus;
    pagesSkippedByRobots: number;
    linksSkippedByRobots: number;
    imagesTotal: number;
    imagesMissingAlt: number;
    hasAnalytics: boolean;
    analyticsProviders: string[];
    isRunningAds: boolean;
    adPixels: string[];
    /** Where the ad pixels were seen (page URL or GTM container). */
    adPixelsEvidence: string | null;
    /** GTM is present but its container could not be inspected, so pixel detection may be incomplete. */
    adPixelsUncertain: boolean;
    copyrightYear: number | null;
    outdatedCopyright: boolean;
    detectedPlatform: string;
    techStack: string[];
    pagesAnalyzed: number;
    analyzedPageUrls: string[];
    brokenLinksChecked: boolean;
    brokenLinks: BrokenLink[];
    linksChecked: number;
    /** Caveats about the analysis itself (never scored). */
    analysisNotes: string[];
}

export type PriorityTier = 'High' | 'Medium' | 'Low';

export interface ScoreResult {
    opportunityScore: number;
    priorityTier: PriorityTier;
    pitchSummary: string;
    recommendedServices: string;
    issues: Issue[];
    topIssues: string;
}

/** One flat, CSV-friendly row pushed to the dataset per website. */
export interface DatasetOutput {
    inputUrl: string;
    finalUrl: string | null;
    domain: string;
    hostname: string;
    rootDomain: string;
    businessName: string | null;
    businessCategory: string | null;
    businessAddress: string | null;
    businessMode: BusinessMode;
    opportunityScore: number;
    priorityTier: PriorityTier;
    pitchSummary: string;
    recommendedServices: string;
    isRunningAds: boolean;
    adPixels: string;
    topIssues: string;
    contactEmails: string;
    contactPhones: string;
    facebookUrl: string | null;
    instagramUrl: string | null;
    linkedinUrl: string | null;
    twitterUrl: string | null;
    youtubeUrl: string | null;
    tiktokUrl: string | null;
    socialProfilesCount: number;
    isReachable: boolean;
    httpStatus: number | null;
    errorMessage: string | null;
    usesHttps: boolean | null;
    hasHsts: boolean;
    responseTimeMs: number | null;
    htmlSizeKb: number | null;
    hasMobileViewport: boolean;
    hasOnlineBooking: boolean;
    bookingProviders: string;
    hasContactForm: boolean;
    hasQuoteForm: boolean;
    hasDemoForm: boolean;
    formProviders: string;
    hasLiveChat: boolean;
    chatProviders: string;
    hasClickToCall: boolean;
    hasEmailLink: boolean;
    brokenLinksCount: number | null;
    hasTitle: boolean;
    hasMetaDescription: boolean;
    hasH1: boolean;
    hasOpenGraph: boolean;
    hasFavicon: boolean;
    hasCanonicalTag: boolean;
    homepageNoindex: boolean;
    hasSchemaMarkup: boolean;
    schemaTypes: string;
    hasRobotsTxt: boolean | null;
    hasSitemapXml: boolean | null;
    sitemapUrl: string | null;
    robotsBlocksAll: boolean | null;
    robotsStatus: RobotsStatus;
    pagesSkippedByRobots: number;
    linksSkippedByRobots: number;
    imagesTotal: number;
    imagesMissingAlt: number;
    hasAnalytics: boolean;
    analyticsProviders: string;
    outdatedCopyright: boolean;
    copyrightYear: number | null;
    detectedPlatform: string;
    techStack: string;
    pagesAnalyzed: number;
    analyzedAt: string;
    analysisNotes: string;
    issues: Issue[];
    brokenLinks: BrokenLink[];
    analyzedPages: string[];
}
