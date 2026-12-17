/**
 * HTTP helpers for the side fetches (robots.txt, sitemap.xml, GTM container) and the broken-link checker.
 *
 * Redirects are never followed silently. The low-level fetchers make ONE request per call, and
 * fetchFollowingRedirects() walks a redirect chain hop by hop, giving the caller a chance to check robots.txt
 * for each next URL before it is requested.
 */
import { gotScraping } from 'got-scraping';

import { DEFAULT_NETWORK_GUARD, guardedClientOptions, type NetworkGuard } from '../crawl/networkGuard.js';

export type Headers = Record<string, string | string[] | undefined>;

export interface TextResponse {
    status: number;
    headers: Headers;
    body: string;
    /** The URL that was requested for this response. */
    url: string;
}

/** One GET request with a byte cap and a hard timeout. Does NOT follow redirects. Rejects on network errors. */
export type TextFetcher = (url: string, options: { timeoutMs: number; maxBytes: number }) => Promise<TextResponse>;

/** Redirects followed per chain before giving up. RFC 9309 leaves the number open; five matches common crawlers. */
export const MAX_REDIRECT_HOPS = 5;

export class RedirectLoopError extends Error {
    constructor(startUrl: string) {
        super(`more than ${MAX_REDIRECT_HOPS} redirects starting from ${startUrl}`);
        this.name = 'RedirectLoopError';
    }
}

/** Value of a response header, case-insensitively, with repeated headers joined. */
export function headerValue(headers: Headers, name: string): string {
    const value = headers[name] ?? headers[name.toLowerCase()];
    return Array.isArray(value) ? value.join(', ') : (value ?? '');
}

/** The Location header of a response, or `null` when there is none. */
export function locationOf(headers: Headers): string | null {
    const value = headerValue(headers, 'location').trim();
    return value || null;
}

/** A 200 response that is really an HTML page (a soft 404) instead of the requested text file. */
export function isHtmlDocument(response: Pick<TextResponse, 'body' | 'headers'>): boolean {
    return /text\/html|application\/xhtml/i.test(headerValue(response.headers, 'content-type')) || /^\s*<(?:!doctype\s+html|html|head|body)\b/i.test(response.body);
}

/**
 * Requests `startUrl` and follows redirects one hop at a time.
 *
 * `gate` runs before every request, including the first one and every redirect target. It may throw (for
 * example RobotsBlockedError), and then no request is made for that URL. A 3xx response without a Location
 * header is returned as the final response.
 */
export async function fetchFollowingRedirects<R extends { status: number; headers: Headers }>(
    startUrl: string,
    hop: (url: string) => Promise<R>,
    gate: (url: string) => Promise<void>,
    maxHops: number = MAX_REDIRECT_HOPS,
): Promise<{ response: R; url: string }> {
    let current = startUrl;
    for (let redirects = 0; ; redirects++) {
        await gate(current);
        const response = await hop(current);
        const location = response.status >= 300 && response.status < 400 ? locationOf(response.headers) : null;
        if (!location) return { response, url: current };
        if (redirects >= maxHops) throw new RedirectLoopError(startUrl);
        current = new URL(location, current).toString();
    }
}

/**
 * Default text fetcher (got-scraping: proxy-aware, realistic TLS and header profile, hard timeout, byte cap).
 * Sends the configured User-Agent header. Redirects are NOT followed: see fetchFollowingRedirects.
 * `guard` refuses private and reserved addresses (see networkGuard.ts). Pass `null` only for trusted local networks.
 */
export function createTextFetcher(getProxyUrl?: () => Promise<string | undefined>, userAgent?: string, guard: NetworkGuard | null = DEFAULT_NETWORK_GUARD): TextFetcher {
    return async (url, { timeoutMs, maxBytes }) => {
        guard?.assertTarget(url);
        const proxyUrl = getProxyUrl ? await getProxyUrl() : undefined;
        // A proxy resolves hostnames in its own network. Without one, every lookup goes through the guard.
        const guarded = guard && !proxyUrl ? guardedClientOptions(guard) : {};
        return new Promise<TextResponse>((resolve, reject) => {
            const chunks: Buffer[] = [];
            let size = 0;
            let settled = false;
            let response: { statusCode: number; headers: Headers } | null = null;

            const stream = gotScraping.stream({
                url,
                method: 'GET',
                proxyUrl,
                throwHttpErrors: false,
                followRedirect: false,
                timeout: { request: timeoutMs },
                retry: { limit: 0 },
                https: { rejectUnauthorized: false },
                ...(userAgent ? { headers: { 'user-agent': userAgent } } : {}),
                ...guarded,
            });

            const finish = (): void => {
                if (settled) return;
                settled = true;
                clearTimeout(hardTimeout);
                if (!response) {
                    reject(new Error(`No response from ${url}`));
                    return;
                }
                resolve({
                    status: response.statusCode,
                    headers: response.headers,
                    body: Buffer.concat(chunks).subarray(0, maxBytes).toString('utf8'),
                    url,
                });
            };
            const fail = (error: unknown): void => {
                if (settled) return;
                settled = true;
                clearTimeout(hardTimeout);
                stream.destroy();
                reject(error);
            };
            const hardTimeout = setTimeout(() => {
                if (response) {
                    finish(); // keep whatever arrived before the deadline
                    stream.destroy();
                } else {
                    fail(Object.assign(new Error(`Timed out after ${timeoutMs} ms`), { code: 'ETIMEDOUT' }));
                }
            }, timeoutMs + 500);

            stream.once('response', (res: { statusCode: number; headers: Headers }) => {
                response = res;
            });
            stream.on('data', (chunk: Buffer) => {
                if (settled) return;
                chunks.push(chunk);
                size += chunk.length;
                if (size >= maxBytes) {
                    finish();
                    stream.destroy();
                }
            });
            stream.once('end', finish);
            stream.once('error', (error: unknown) => (response ? finish() : fail(error)));
        });
    };
}
