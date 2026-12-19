/**
 * Deduplicated, capped, timeout-bounded broken-link checker.
 *
 * Strategy: fast `HEAD` first; anything that is not a clean 2xx/3xx is re-verified with `GET`
 * (many servers answer HEAD with 403/404/405 even though the page is fine). A link is only
 * reported as broken on hard evidence: HTTP 404, 410, 5xx, a DNS failure, or a refused connection.
 * Bot-protection responses (401/403/429/999, Cloudflare challenges) and timeouts are never flagged.
 */
import { gotScraping } from 'got-scraping';

import { DEFAULT_NETWORK_GUARD, guardedClientOptions, type NetworkGuard } from '../crawl/networkGuard.js';

import { RobotsBlockedError } from '../crawl/robots.js';
import type { BrokenLink, BrokenLinkStatus } from '../types.js';
import { canonicalizeUrl, getRootDomain } from '../utils/url.js';

export interface FetchOutcome {
    status: number;
    headers: Record<string, string | string[] | undefined>;
}

/** Performs one request. Must reject on network errors (with a Node-style `code` when available). */
export type LinkFetcher = (url: string, method: 'HEAD' | 'GET', timeoutMs: number) => Promise<FetchOutcome>;

export interface LinkToCheck {
    url: string;
    foundOnPage: string;
    internal: boolean;
}

export interface LinkCheckOptions {
    maxLinks: number;
    timeoutMs: number;
    concurrency?: number;
    fetcher: LinkFetcher;
}

export interface LinkCheckResult {
    brokenLinks: BrokenLink[];
    /** Links actually requested and classified. */
    checkedCount: number;
    /** Links robots.txt forbids the checker to request. They are neither checked nor reported as broken. */
    skippedByRobots: number;
}

/** Domains that routinely block or rate-limit automated requests; their responses prove nothing. */
export const BOT_BLOCKING_DOMAINS: ReadonlySet<string> = new Set([
    'facebook.com',
    'fb.com',
    'fb.me',
    'instagram.com',
    'linkedin.com',
    'lnkd.in',
    'twitter.com',
    'x.com',
    't.co',
    'tiktok.com',
    'pinterest.com',
    'youtube.com',
    'youtu.be',
    'yelp.com',
    'nextdoor.com',
    'threads.net',
    'snapchat.com',
    'reddit.com',
    'tripadvisor.com',
    'g.page',
    'goo.gl',
    'google.com',
    'apple.com',
    'amazon.com',
    'wa.me',
    'whatsapp.com',
    'houzz.com',
    'angi.com',
    'homeadvisor.com',
    'bbb.org',
    'thumbtack.com',
]);

const BROKEN_STATUS = (status: number): boolean => status === 404 || status === 410 || (status >= 500 && status <= 599);

/** Ordered, deduplicated, capped list: internal links first, then external, skipping bot-blocking domains. */
export function selectLinksToCheck(links: readonly LinkToCheck[], maxLinks: number, skip: ReadonlySet<string> = new Set()): LinkToCheck[] {
    if (maxLinks <= 0) return [];
    const seen = new Set<string>(Array.from(skip, canonicalizeUrl));
    const internal: LinkToCheck[] = [];
    const external: LinkToCheck[] = [];
    for (const link of links) {
        let hostname: string;
        try {
            const u = new URL(link.url);
            if (u.protocol !== 'http:' && u.protocol !== 'https:') continue;
            hostname = u.hostname;
        } catch {
            continue;
        }
        const canonical = canonicalizeUrl(link.url);
        if (seen.has(canonical)) continue;
        seen.add(canonical);
        if (link.internal) {
            internal.push(link);
        } else if (!BOT_BLOCKING_DOMAINS.has(getRootDomain(hostname))) {
            external.push(link);
        }
    }
    return [...internal, ...external].slice(0, maxLinks);
}

function errorCode(error: unknown): string {
    if (error && typeof error === 'object') {
        const e = error as { code?: unknown; cause?: { code?: unknown } };
        if (typeof e.code === 'string') return e.code;
        if (e.cause && typeof e.cause.code === 'string') return e.cause.code;
    }
    return '';
}

/** Maps a network error to a broken-link status, or `null` if the error is not hard evidence of breakage. */
export function networkErrorToStatus(error: unknown): BrokenLinkStatus | null {
    const code = errorCode(error);
    if (code === 'ENOTFOUND') return 'DNS_FAILURE';
    if (code === 'ECONNREFUSED') return 'CONNECTION_REFUSED';
    return null;
}

function isBotChallenge(outcome: FetchOutcome): boolean {
    const h = outcome.headers;
    return Boolean(h['cf-mitigated'] || h['x-amzn-waf-action'] || (h['server'] && /cloudflare|ddos-guard|sucuri/i.test(String(h['server'])) && outcome.status === 503));
}

/**
 * Checks a single URL. Returns the broken status, or `null` if the link is fine or the result is inconclusive.
 */
export async function checkLink(url: string, fetcher: LinkFetcher, timeoutMs: number): Promise<BrokenLinkStatus | null> {
    let head: FetchOutcome | null = null;
    try {
        head = await fetcher(url, 'HEAD', timeoutMs);
        if (head.status < 400) return null;
    } catch (error) {
        if (error instanceof RobotsBlockedError) throw error;
        // DNS failures are definitive; anything else gets a GET retry.
        const status = networkErrorToStatus(error);
        if (status === 'DNS_FAILURE') return status;
    }

    try {
        const get = await fetcher(url, 'GET', timeoutMs);
        if (get.status < 400) return null;
        if (isBotChallenge(get)) return null;
        return BROKEN_STATUS(get.status) ? get.status : null;
    } catch (error) {
        if (error instanceof RobotsBlockedError) throw error;
        return networkErrorToStatus(error);
    }
}

/** Checks links with bounded concurrency. Never throws. */
export async function checkLinks(links: readonly LinkToCheck[], options: LinkCheckOptions): Promise<LinkCheckResult> {
    const queue = links.slice(0, Math.max(0, options.maxLinks));
    const concurrency = Math.max(1, Math.min(options.concurrency ?? 5, queue.length || 1));
    const brokenLinks: BrokenLink[] = [];
    let cursor = 0;
    let checkedCount = 0;
    let skippedByRobots = 0;

    const worker = async (): Promise<void> => {
        while (cursor < queue.length) {
            const link = queue[cursor++]!;
            try {
                const status = await checkLink(link.url, options.fetcher, options.timeoutMs);
                checkedCount++;
                if (status !== null) brokenLinks.push({ url: link.url, status, foundOnPage: link.foundOnPage });
            } catch (error) {
                if (error instanceof RobotsBlockedError) skippedByRobots++;
                else checkedCount++;
            }
        }
    };

    await Promise.all(Array.from({ length: concurrency }, worker));
    // Preserve input order so output is deterministic regardless of network timing.
    const order = new Map(queue.map((l, i) => [l.url, i]));
    brokenLinks.sort((a, b) => (order.get(a.url) ?? 0) - (order.get(b.url) ?? 0));
    return { brokenLinks, checkedCount, skippedByRobots };
}

/**
 * Default single-request fetcher backed by got-scraping (optional proxy, configured User-Agent).
 * Redirects are NOT followed here: the caller checks robots.txt for each hop (see fetchFollowingRedirects).
 * Only response headers are awaited; the body stream is destroyed immediately to save bandwidth.
 */
export function createGotFetcher(getProxyUrl?: () => Promise<string | undefined>, userAgent?: string, guard: NetworkGuard | null = DEFAULT_NETWORK_GUARD): LinkFetcher {
    return async (url, method, timeoutMs) => {
        guard?.assertTarget(url);
        const proxyUrl = getProxyUrl ? await getProxyUrl() : undefined;
        const guarded = guard && !proxyUrl ? guardedClientOptions(guard) : {};
        return new Promise<FetchOutcome>((resolve, reject) => {
            let settled = false;
            const hardTimeout = setTimeout(() => {
                if (settled) return;
                settled = true;
                stream.destroy();
                reject(Object.assign(new Error(`Timed out after ${timeoutMs} ms`), { code: 'ETIMEDOUT' }));
            }, timeoutMs + 1_000);

            const stream = gotScraping.stream({
                url,
                method,
                proxyUrl,
                throwHttpErrors: false,
                followRedirect: false,
                timeout: { request: timeoutMs },
                retry: { limit: 0 },
                https: { rejectUnauthorized: false },
                ...(userAgent ? { headers: { 'user-agent': userAgent } } : {}),
                ...guarded,
            });

            stream.once('response', (response: { statusCode: number; headers: FetchOutcome['headers'] }) => {
                if (settled) return;
                settled = true;
                clearTimeout(hardTimeout);
                resolve({ status: response.statusCode, headers: response.headers });
                stream.destroy();
            });
            stream.once('error', (error: unknown) => {
                if (settled) return;
                settled = true;
                clearTimeout(hardTimeout);
                reject(error);
            });
            // Drain so HEAD/GET streams never stall on backpressure before 'response' fires.
            stream.on('data', () => undefined);
        });
    };
}
