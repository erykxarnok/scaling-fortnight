/**
 * robots.txt policy for every request the Actor makes.
 *
 * Rules are matched by crawlee's RFC 9309 implementation (RobotsTxtFile, built on robots-parser) for the product
 * token WebsiteOpportunityFinder, falling back to the `*` group. Each origin's file is fetched at most once per
 * run; concurrent callers share that one request.
 *
 * Status handling follows RFC 9309 section 2.3.1, with one stricter choice for 429:
 *
 *   200 with rules                      -> the rules apply
 *   404, 410, or an HTML soft 404       -> absent: no restrictions
 *   other 4xx (for example 401, 403)    -> unavailable: no restrictions; the site's own response decides
 *   429, 408, 5xx, timeouts, redirect   -> unreachable: complete disallow, the site is not crawled
 *     loops
 *   DNS failure, refused connection,    -> host-unreachable: nothing can be downloaded from this host;
 *   TLS failure                            the next request reports the real error (the site is
 *                                          reported as unreachable, not as a robots block)
 *
 * With respectRobotsTxt set to false the file is still read (for the hasRobotsTxt signal), but nothing is
 * blocked. Every output row records robotsStatus = "not-enforced" in that case, so the choice stays visible.
 */
import { RobotsTxtFile } from '@crawlee/utils';

import { describeError, isHostUnreachableReason } from '../utils/errors.js';
import { fetchFollowingRedirects, isHtmlDocument, type TextFetcher, type TextResponse } from '../utils/http.js';
import { ROBOTS_PRODUCT_TOKEN } from './identity.js';

/** RFC 9309 section 2.5: crawlers must parse at least the first 500 KiB of robots.txt. */
export const ROBOTS_MAX_BYTES = 512 * 1024;

export type RobotsFileState = 'present' | 'absent' | 'unavailable' | 'unreachable' | 'host-unreachable';

export interface RobotsFile {
    origin: string;
    state: RobotsFileState;
    httpStatus: number | null;
    /** Why the file could not be read (set for unreachable and host-unreachable). */
    error: string | null;
    parser: RobotsTxtFile | null;
    /** Sitemap URLs declared with `Sitemap:` on the same host. */
    sitemaps: string[];
}

export type RobotsVerdictReason = 'not-enforced' | 'allowed' | 'no-robots' | 'host-unreachable' | 'disallowed' | 'unreachable';

export interface RobotsVerdict {
    url: string;
    /** False only when robots.txt forbids the request (or the file is unreachable). */
    allowed: boolean;
    reason: RobotsVerdictReason;
    /** Human-readable explanation, used as evidence and in error messages. */
    detail: string;
}

/** Thrown by the request gate when robots.txt forbids a URL. The URL is never requested. */
export class RobotsBlockedError extends Error {
    readonly verdict: RobotsVerdict;

    constructor(verdict: RobotsVerdict) {
        super(verdict.detail);
        this.name = 'RobotsBlockedError';
        this.verdict = verdict;
    }
}

export interface RobotsRegistryOptions {
    fetch: TextFetcher;
    /** When false, robots.txt is read for signals but never blocks a request. */
    enforce: boolean;
    /** Timeout for the robots.txt request itself (RFC 9309 leaves this to the crawler). */
    timeoutMs: number;
}

const make = (origin: string, state: RobotsFileState, httpStatus: number | null, error: string | null, parser: RobotsTxtFile | null = null, sitemaps: string[] = []): RobotsFile => ({
    origin,
    state,
    httpStatus,
    error,
    parser,
    sitemaps,
});

export class RobotsRegistry {
    readonly enforce: boolean;
    private readonly fetch: TextFetcher;
    private readonly timeoutMs: number;
    private readonly files = new Map<string, Promise<RobotsFile>>();

    constructor(options: RobotsRegistryOptions) {
        this.enforce = options.enforce;
        this.fetch = options.fetch;
        this.timeoutMs = options.timeoutMs;
    }

    /** The robots.txt state of an origin (for example `https://example.com`). Fetched once per run. */
    file(origin: string): Promise<RobotsFile> {
        let pending = this.files.get(origin);
        if (!pending) {
            pending = this.load(origin);
            this.files.set(origin, pending);
        }
        return pending;
    }

    /** Whether a URL may be requested. Never throws for network problems: they are verdicts, not exceptions. */
    async decide(url: string): Promise<RobotsVerdict> {
        if (!this.enforce) {
            return { url, allowed: true, reason: 'not-enforced', detail: 'robots.txt is not enforced for this run (respectRobotsTxt is false)' };
        }
        const origin = new URL(url).origin;
        const file = await this.file(origin);
        if (file.state === 'unreachable') {
            return { url, allowed: false, reason: 'unreachable', detail: `robots.txt at ${origin} could not be fetched (${file.error}), so the site was not crawled (RFC 9309 complete disallow)` };
        }
        if (file.state === 'host-unreachable') {
            return { url, allowed: true, reason: 'host-unreachable', detail: `${origin} could not be reached (${file.error})` };
        }
        if (file.state === 'absent' || file.state === 'unavailable') {
            return { url, allowed: true, reason: 'no-robots', detail: `no robots.txt restrictions (${file.state}, HTTP ${file.httpStatus ?? 'n/a'})` };
        }
        if (file.parser!.isAllowed(url, ROBOTS_PRODUCT_TOKEN)) {
            return { url, allowed: true, reason: 'allowed', detail: `allowed by robots.txt for ${ROBOTS_PRODUCT_TOKEN}` };
        }
        return { url, allowed: false, reason: 'disallowed', detail: `robots.txt at ${origin} disallows this URL for ${ROBOTS_PRODUCT_TOKEN} or *` };
    }

    /** Throws RobotsBlockedError when the URL may not be requested. Call this right before every request. */
    async gate(url: string): Promise<void> {
        const verdict = await this.decide(url);
        if (!verdict.allowed) throw new RobotsBlockedError(verdict);
    }

    private async load(origin: string): Promise<RobotsFile> {
        const robotsUrl = `${origin}/robots.txt`;
        let response: TextResponse;
        try {
            // robots.txt redirects are followed without a gate: RFC 9309 section 2.3.1.2 requires following them.
            ({ response } = await fetchFollowingRedirects(
                robotsUrl,
                (url) => this.fetch(url, { timeoutMs: this.timeoutMs, maxBytes: ROBOTS_MAX_BYTES }),
                async () => undefined,
            ));
        } catch (error) {
            const reason = describeError(error);
            return isHostUnreachableReason(reason) ? make(origin, 'host-unreachable', null, reason) : make(origin, 'unreachable', null, reason);
        }

        const status = response.status;
        if (status === 404 || status === 410) return make(origin, 'absent', status, null);
        if (status === 408 || status === 429 || status >= 500 || status < 200 || (status >= 300 && status < 400)) {
            return make(origin, 'unreachable', status, `HTTP ${status}`);
        }
        if (status >= 400) return make(origin, 'unavailable', status, null);
        if (isHtmlDocument(response)) return make(origin, 'absent', status, null); // soft 404 page, not a robots file

        try {
            const parser = RobotsTxtFile.from(robotsUrl, response.body);
            return make(origin, 'present', status, null, parser, parser.getSitemaps());
        } catch (error) {
            return make(origin, 'unreachable', status, `robots.txt could not be parsed: ${describeError(error)}`);
        }
    }
}
