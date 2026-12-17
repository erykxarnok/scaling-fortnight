import { getDomain, parse as parseDomain } from 'tldts';

import { isPrivateTarget } from '../crawl/networkGuard.js';
import type { CandidatePage, PageCategory, SiteTarget } from '../types.js';

/** Extensions that are never HTML pages worth inspecting. */
const NON_HTML_EXTENSIONS =
    /\.(pdf|jpe?g|png|gif|webp|avif|svg|ico|bmp|tiff?|mp[34]|m4a|mov|avi|wmv|webm|zip|rar|7z|gz|tar|docx?|xlsx?|pptx?|csv|txt|xml|json|rss|atom|css|js|woff2?|ttf|eot|exe|dmg|apk|ics|vcf)$/i;

/** Ordered by priority: index 0 is most valuable for an opportunity audit. */
export const PAGE_CATEGORY_PRIORITY: readonly PageCategory[] = ['contact', 'quote', 'booking', 'services', 'about'];

/** Path-segment and anchor-text patterns per category. Path patterns use segment boundaries to avoid e.g. "facebook" -> "book". */
const CATEGORY_PATTERNS: Record<PageCategory, { path: RegExp; text: RegExp }> = {
    contact: {
        path: /(^|[/_-])(contact|contact-us|contactus|get-in-touch|reach-us|locations?)([/_.-]|$)/i,
        text: /\b(contact|get in touch|reach us|email us|call us)\b/i,
    },
    quote: {
        path: /(^|[/_-])(quotes?|get-a-quote|free-quote|request-a-quote|estimates?|free-estimate|request-service|consultation|free-consultation|pricing|demo|request-demo|request-a-demo|book-a-demo|get-a-demo|schedule-demo|schedule-a-demo|contact-sales|talk-to-sales)([/_.-]|$)/i,
        text: /\b(quote|estimate|free consultation|request (a )?service|get pricing|pricing|(request|book|get|schedule) a demo|contact sales|talk to sales)\b/i,
    },
    booking: {
        path: /(^|[/_-])(book|booking|bookings|book-now|book-online|schedule|scheduling|schedule-service|appointments?|reserve|reservations?)([/_.-]|$)/i,
        text: /\b(book( now| online| an? appointment)?|schedule( now| service| an? appointment)?|appointments?|reserve|reservations?)\b/i,
    },
    services: {
        path: /(^|[/_-])(services?|our-services|what-we-do|solutions|treatments)([/_.-]|$)/i,
        text: /\b(services?|what we do|solutions|treatments)\b/i,
    },
    about: {
        path: /(^|[/_-])(about|about-us|aboutus|who-we-are|our-story|our-team|team|company)([/_.-]|$)/i,
        text: /\b(about( us)?|who we are|our story|our team|meet the team)\b/i,
    },
};

const DEMO_PATH = /(^|[/_-])(demo|request-demo|request-a-demo|book-a-demo|get-a-demo|schedule-demo|schedule-a-demo|contact-sales|talk-to-sales)([/_.-]|$)/i;

const HOSTNAME_RE = /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;
const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

export function isIpv4(hostname: string): boolean {
    return IPV4_RE.test(hostname) && hostname.split('.').every((o) => Number(o) <= 255);
}

/** `www.example.com` -> `example.com`; anything else unchanged (lowercased, no trailing dot). */
export function stripWww(hostname: string): string {
    return hostname.toLowerCase().replace(/\.$/, '').replace(/^www\./, '');
}

/**
 * Returns the registrable root domain for a hostname (e.g. `www.shop.example.co.uk` -> `example.co.uk`).
 * Falls back to the lowercased hostname without `www.` for IPs or unknown suffixes.
 */
export function getRootDomain(hostname: string): string {
    const host = hostname.toLowerCase().replace(/\.$/, '');
    const domain = getDomain(host, { allowPrivateDomains: false });
    if (domain) return domain;
    return stripWww(host);
}

/**
 * The crawl-scope key of a URL: its exact host without a leading `www.` (port kept when non-default).
 * `https://www.example.com/a` and `http://example.com/b` share a key; `blog.example.com` does not.
 */
export function hostKey(url: string | URL): string {
    try {
        const u = typeof url === 'string' ? new URL(url) : url;
        return `${stripWww(u.hostname)}${u.port ? `:${u.port}` : ''}`;
    } catch {
        return '';
    }
}

/** True if the URL is on exactly the site's host (treating `host` and `www.host` as the same). */
export function isSameHost(url: string, siteHostKey: string): boolean {
    const key = hostKey(url);
    return key !== '' && key === siteHostKey;
}

/** True if the URL belongs to the same registrable domain as `rootDomain` (any subdomain). */
export function isSameRootDomain(url: string, rootDomain: string): boolean {
    try {
        return getRootDomain(new URL(url).hostname) === rootDomain;
    } catch {
        return false;
    }
}

/**
 * Normalizes a user-supplied website (bare domain, `www.` host, or full URL) into a crawlable target.
 * Returns `null` for anything that is not a plausible public http(s) website.
 */
export function normalizeWebsite(raw: string): SiteTarget | null {
    if (typeof raw !== 'string') return null;
    const inputUrl = raw.trim();
    if (!inputUrl) return null;

    // Remove surrounding quotes / angle brackets commonly pasted from spreadsheets or emails.
    let candidate = inputUrl.replace(/^[<"'\s]+|[>"'\s,;]+$/g, '');
    if (!candidate || /\s/.test(candidate)) return null;

    let schemeWasInferred = false;
    if (candidate.startsWith('//')) {
        candidate = `https:${candidate}`;
        schemeWasInferred = true;
    } else if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(candidate)) {
        // Reject other schemes like mailto:, javascript:, ftp: written without //
        if (/^[a-z][a-z0-9+.-]*:(?!\d)/i.test(candidate)) return null;
        candidate = `https://${candidate}`;
        schemeWasInferred = true;
    }

    let parsed: URL;
    try {
        parsed = new URL(candidate);
    } catch {
        return null;
    }

    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (parsed.username || parsed.password) return null;

    const hostname = parsed.hostname.toLowerCase().replace(/\.$/, '');
    if (!isIpv4(hostname)) {
        if (!HOSTNAME_RE.test(hostname)) return null;
        const info = parseDomain(hostname);
        if (!info.domain || !info.publicSuffix || (!info.isIcann && !info.isPrivate)) return null;
    }

    parsed.hash = '';
    parsed.hostname = hostname;

    return {
        inputUrl,
        startUrl: parsed.toString(),
        hostname,
        domain: hostKey(parsed),
        rootDomain: getRootDomain(hostname),
        schemeWasInferred,
    };
}

/** Dedupe key: the exact host without `www.` (so `blog.example.com` and `example.com` are different sites). */
export function dedupeKey(target: SiteTarget): string {
    return target.domain;
}

/**
 * Normalizes a list of raw inputs and deduplicates by host (first occurrence wins).
 */
export function normalizeAndDedupe(rawUrls: readonly string[]): { targets: SiteTarget[]; invalid: string[]; duplicates: string[]; privateAddresses: string[] } {
    const targets: SiteTarget[] = [];
    const invalid: string[] = [];
    const duplicates: string[] = [];
    // Loopback, private, link-local (cloud metadata) and reserved IP literals are never crawled or charged.
    const privateAddresses: string[] = [];
    const seen = new Set<string>();

    for (const raw of rawUrls) {
        const target = normalizeWebsite(raw);
        if (!target) {
            if (typeof raw === 'string' && raw.trim()) invalid.push(raw.trim());
            continue;
        }
        if (isPrivateTarget(target.startUrl)) {
            privateAddresses.push(target.inputUrl);
            continue;
        }
        const key = dedupeKey(target);
        if (seen.has(key)) {
            duplicates.push(target.inputUrl);
            continue;
        }
        seen.add(key);
        targets.push(target);
    }
    return { targets, invalid, duplicates, privateAddresses };
}

/**
 * Resolves an href against a base URL, returning a normalized absolute http(s) URL without a fragment,
 * or `null` for non-navigational links (mailto:, tel:, javascript:, data:, bare fragments).
 */
export function resolveHref(href: string | undefined | null, baseUrl: string): string | null {
    if (!href) return null;
    const trimmed = href.trim();
    if (!trimmed || trimmed.startsWith('#')) return null;
    if (/^(mailto|tel|sms|javascript|data|callto|whatsapp|fax|skype|geo|file|ftp|viber|intent):/i.test(trimmed)) return null;
    try {
        const url = new URL(trimmed, baseUrl);
        if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
        url.hash = '';
        return url.toString();
    } catch {
        return null;
    }
}

/** Canonical form for deduplicating page URLs (lowercase host, no trailing slash except root). */
export function canonicalizeUrl(url: string): string {
    try {
        const u = new URL(url);
        u.hash = '';
        u.hostname = u.hostname.toLowerCase();
        if (u.pathname.length > 1 && u.pathname.endsWith('/')) u.pathname = u.pathname.replace(/\/+$/, '');
        return u.toString();
    } catch {
        return url;
    }
}

/** True if the URL path looks like a non-HTML asset. */
export function isLikelyAsset(url: string): boolean {
    try {
        return NON_HTML_EXTENSIONS.test(new URL(url).pathname);
    } catch {
        return true;
    }
}

/** Classifies an internal link into a high-signal page category, or `null` if it is not one. */
export function categorizeLink(url: string, anchorText: string): PageCategory | null {
    let path: string;
    try {
        path = decodeURIComponent(new URL(url).pathname).toLowerCase();
    } catch {
        return null;
    }
    if (path === '/' || path === '') return null;
    const text = anchorText.replace(/\s+/g, ' ').trim().slice(0, 80);

    for (const category of PAGE_CATEGORY_PRIORITY) {
        if (CATEGORY_PATTERNS[category].path.test(path)) return category;
    }
    for (const category of PAGE_CATEGORY_PRIORITY) {
        if (text && CATEGORY_PATTERNS[category].text.test(text)) return category;
    }
    return null;
}

function pathMatches(url: string, re: RegExp): boolean {
    try {
        return re.test(new URL(url).pathname.toLowerCase());
    } catch {
        return false;
    }
}

/** True if a URL path looks like a booking / scheduling page. */
export function isBookingPath(url: string): boolean {
    return pathMatches(url, CATEGORY_PATTERNS.booking.path);
}

/** True if a URL path looks like a quote / estimate / demo / pricing page. */
export function isQuotePath(url: string): boolean {
    return pathMatches(url, CATEGORY_PATTERNS.quote.path);
}

/** True if a URL path looks like a B2B demo / sales page. */
export function isDemoPath(url: string): boolean {
    return pathMatches(url, DEMO_PATH);
}

/**
 * Picks up to `limit` high-signal internal pages from a homepage's links.
 * Only links on exactly the site's host qualify (`www.` is ignored; other subdomains never do).
 * Selection is round-robin across categories (contact -> quote -> booking -> services -> about)
 * so a small budget still covers the most diverse set of conversion pages.
 */
export function selectCandidatePages(
    links: ReadonlyArray<{ href: string; text: string }>,
    baseUrl: string,
    siteHostKey: string,
    limit: number,
    exclude: ReadonlySet<string> = new Set(),
): CandidatePage[] {
    if (limit <= 0) return [];
    const buckets = new Map<PageCategory, CandidatePage[]>(PAGE_CATEGORY_PRIORITY.map((c) => [c, []]));
    const seen = new Set<string>(Array.from(exclude, canonicalizeUrl));

    for (const { href, text } of links) {
        const resolved = resolveHref(href, baseUrl);
        if (!resolved) continue;
        if (!isSameHost(resolved, siteHostKey) || isLikelyAsset(resolved)) continue;
        const canonical = canonicalizeUrl(resolved);
        if (seen.has(canonical)) continue;
        const category = categorizeLink(resolved, text);
        if (!category) continue;
        seen.add(canonical);
        buckets.get(category)!.push({ url: resolved, category, anchorText: text.trim().slice(0, 80) });
    }

    const selected: CandidatePage[] = [];
    let added = true;
    while (selected.length < limit && added) {
        added = false;
        for (const category of PAGE_CATEGORY_PRIORITY) {
            const next = buckets.get(category)!.shift();
            if (next) {
                selected.push(next);
                added = true;
                if (selected.length >= limit) break;
            }
        }
    }
    return selected;
}
