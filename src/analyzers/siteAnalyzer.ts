/**
 * Orchestrates the per-website audit on top of ONE shared CheerioCrawler:
 *   homepage -> (fallbacks for www / plain HTTP) -> high-signal pages on the SAME host
 *            \-> in parallel: sitemap.xml + GTM container, homepage broken-link checks
 *   -> remaining link checks -> aggregate -> niche-aware score.
 *
 * Every request goes through the robots.txt gate first (see ../crawl/robots.ts): page requests, redirect hops,
 * broken-link checks, sitemap.xml and the GTM container. Redirects are never followed by the HTTP client; each hop
 * is checked and requested by this module.
 *
 * Sites are fed into the crawler on demand (keepAlive mode), so the caller controls how many websites
 * are in flight and can stop scheduling new ones at any time (e.g. when the PPE budget runs out).
 */
import { randomUUID } from 'node:crypto';
import type { IncomingMessage } from 'node:http';

import * as cheerio from 'cheerio';
import { CheerioCrawler, type CheerioCrawlingContext } from '@crawlee/cheerio';
import { log, Logger, LogLevel, type ProxyConfiguration, type RequestQueue } from '@crawlee/core';
import type { CountryCode } from 'libphonenumber-js/max';

import { sanitizeUserAgent } from '../crawl/identity.js';
import { RobotsRegistry, type RobotsVerdict } from '../crawl/robots.js';
import { describeError, isDnsFailureReason, isPrivateNetworkReason } from '../utils/errors.js';
import { DEFAULT_NETWORK_GUARD, guardedClientOptions, type NetworkGuard } from '../crawl/networkGuard.js';
import type { BrokenLink, BusinessMode, DatasetOutput, PageCategory, PageKind, PageSignals, RobotsStatus, SiteFilesResult, SiteTarget } from '../types.js';
import { createTextFetcher, fetchFollowingRedirects, locationOf, MAX_REDIRECT_HOPS, type TextFetcher } from '../utils/http.js';
import { canonicalizeUrl, getRootDomain, hostKey, isSameHost, selectCandidatePages } from '../utils/url.js';
import { aggregateSignals, buildDatasetRow, unreachableSignals } from './aggregate.js';
import { analyzePage, extractLinks } from './detectors.js';
import { checkLinks, createGotFetcher, type LinkCheckResult, type LinkFetcher, type LinkToCheck, selectLinksToCheck } from './linkChecker.js';
import { scoreSite } from './scorer.js';
import { fetchSiteFiles, unknownSiteFiles } from './siteFiles.js';

export { aggregateSignals, buildDatasetRow, unreachableSignals } from './aggregate.js';
export { describeError } from '../utils/errors.js';

/** Hard cap on HTML bytes parsed per page; protects 512 MB runs from multi-megabyte pages. */
export const MAX_HTML_BYTES = 2 * 1024 * 1024;
/** robots.txt / sitemap.xml / GTM container timeout. */
export const SIDE_FETCH_TIMEOUT_SECS = 5;
/** Per-request timeout for broken-link checks. */
export const LINK_CHECK_TIMEOUT_SECS = 6;

export interface AnalyzerOptions {
    maxPagesPerSite: number;
    checkBrokenLinks: boolean;
    maxLinksToCheckPerSite: number;
    requestTimeoutSecs: number;
    maxConcurrency: number;
    businessMode?: BusinessMode;
    proxyConfiguration?: ProxyConfiguration;
    /** Enforce robots.txt for every request (default true). */
    respectRobotsTxt?: boolean;
    /**
     * Request queue for this analyzer. Omit it in production (the run's default queue is used). Two analyzers in one
     * process must not share a queue: each would receive the other's requests.
     */
    requestQueue?: RequestQueue;
    /** User-Agent header sent to websites; sanitized before use. */
    userAgent?: string;
    /**
     * Allow requests to loopback, private, link-local and other reserved addresses (default false). Not an Actor input:
     * only for tests and trusted local networks. Never enable it where the Actor runs on shared infrastructure.
     */
    allowPrivateNetworks?: boolean;
    /** Injectable for tests (for example to resolve names to chosen addresses). Ignored when allowPrivateNetworks is true. */
    networkGuard?: NetworkGuard;
    /** Injectable for tests. */
    linkFetcher?: LinkFetcher;
    /** Injectable for tests. */
    textFetcher?: TextFetcher;
    /** Injectable for tests. */
    now?: () => Date;
}

type PageRole = 'homepage' | 'page';

interface RequestUserData {
    siteId: string;
    role: PageRole;
    category?: PageCategory;
    /** The homepage URL this request chain started from (homepage requests only). */
    startUrl?: string;
    /** Redirect hops followed so far in this chain. */
    redirects?: number;
    [key: string]: unknown;
}

interface HomepageInfo {
    url: string;
    finalUrl: string;
    status: number;
    responseTimeMs: number;
    headers: Record<string, string | string[] | undefined>;
    signals: PageSignals;
}

interface FailedPage {
    url: string;
    status: number | null;
    error: string | null;
}

interface SiteState {
    id: string;
    target: SiteTarget;
    pending: number;
    finalizing: boolean;
    triedWww: boolean;
    triedHttp: boolean;
    httpsFallbackReason: string | null;
    lastHomepageStatus: number | null;
    lastHomepageUrl: string | null;
    lastHomepageElapsed: number | null;
    homepage: HomepageInfo | null;
    /** robots.txt verdict of the most recent homepage request. */
    homepageRobots: RobotsVerdict | null;
    /** Set when robots.txt forbids (or cannot allow) the homepage: the site is then not audited. */
    robotsBlock: RobotsVerdict | null;
    /** Internal page URLs that robots.txt forbids. They are never requested. */
    skippedByRobots: string[];
    /** Per-site counter that keeps crawler request keys unique (redirect hops reuse URLs). */
    requestSeq: number;
    /** Exact host key (no `www.`) the crawl is locked to once the homepage has been analyzed. */
    siteHost: string;
    rootDomain: string;
    country: CountryCode | undefined;
    pages: PageSignals[];
    failedPages: FailedPage[];
    /** Canonical URLs crawled or queued for crawling (never re-checked as links). */
    queued: Set<string>;
    siteFiles: Promise<SiteFilesResult> | null;
    earlyLinks: { urls: Set<string>; promise: Promise<LinkCheckResult> } | null;
    unreachable: { status: number | null; error: string; blocked: boolean } | null;
    watchdog: NodeJS.Timeout | null;
    resolve: (row: DatasetOutput) => void;
}

/** Reads at most `maxBytes` of a response stream; oversized pages never balloon memory. */
async function readCappedBody(source: IncomingMessage, maxBytes: number): Promise<{ body: string; bytes: number; truncated: boolean }> {
    const chunks: Buffer[] = [];
    let total = 0;
    let truncated = false;
    for await (const chunk of source as AsyncIterable<Buffer | string>) {
        const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
        if (total + buf.length > maxBytes) {
            chunks.push(buf.subarray(0, maxBytes - total));
            total = maxBytes;
            truncated = true;
            break;
        }
        chunks.push(buf);
        total += buf.length;
    }
    if (truncated) source.destroy();
    return { body: new TextDecoder('utf-8').decode(Buffer.concat(chunks, total)), bytes: total, truncated };
}

/**
 * Crawlee logs every expected failure (dead domain, refused connection, bad certificate) as an ERROR with a
 * stack trace. For an audit tool those are findings, not bugs, so we shorten them to one-line warnings.
 */
class ConciseCrawlerLogger extends Logger {
    private readonly inner: Logger;

    constructor(inner: Logger) {
        super({});
        this.inner = inner;
    }

    override _log(level: LogLevel, message: string, data?: unknown, exception?: unknown, opts?: Record<string, unknown>): void {
        const url = (data as { url?: string } | undefined)?.url ?? '';
        if (message.startsWith('Request failed and reached maximum retries')) {
            this.inner._log(LogLevel.WARNING, `Could not fetch ${url}: ${describeError(new Error(message.replace(/^.*?retries\.\s*/, '')))}`, undefined, undefined, opts);
            return;
        }
        if (message.startsWith('Reclaiming failed request')) {
            // Downgraded to DEBUG, so only print it when the run is actually logging at DEBUG level.
            if (log.getLevel() >= LogLevel.DEBUG) this.inner._log(LogLevel.DEBUG, `Retrying ${url}: ${describeError(new Error(message))}`, undefined, undefined, opts);
            return;
        }
        this.inner._log(level, message, data, exception, opts);
    }
}

/**
 * CheerioCrawler that caps the HTML body and skips crawlee's own (double) DOM parse: we parse each page exactly
 * once with Cheerio in the request handler, which roughly thirds the CPU and memory spent per page.
 */
class LeanCheerioCrawler extends CheerioCrawler {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    protected override async _parseHTML(response: IncomingMessage, _isXml: boolean, crawlingContext: CheerioCrawlingContext): Promise<any> {
        const { body, bytes, truncated } = await readCappedBody(response, MAX_HTML_BYTES);
        if (truncated) (crawlingContext.response as unknown as { destroy?: () => void } | undefined)?.destroy?.();
        return { body, htmlBytes: bytes, htmlTruncated: truncated };
    }
}

function isNonRetryableNetworkError(error: unknown): boolean {
    const reason = describeError(error);
    return isDnsFailureReason(reason) || reason.startsWith('SSL') || reason.startsWith('Connection refused') || reason.startsWith('Homepage is not HTML') || isPrivateNetworkReason(reason);
}

/** Resolves to the promise's value, or `null` if it does not settle within `ms`. */
function within<T>(promise: Promise<T>, ms: number): Promise<T | null> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), ms);
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** Maps a robots.txt verdict to the robotsStatus value written to every row. */
export function robotsStatusOf(verdict: RobotsVerdict | null): RobotsStatus {
    switch (verdict?.reason) {
        case 'disallowed':
            return 'blocked';
        case 'unreachable':
            return 'unreachable';
        case 'host-unreachable':
            return 'host-unreachable';
        case 'not-enforced':
            return 'not-enforced';
        default:
            return 'allowed';
    }
}

export class SiteAnalyzer {
    private readonly options: AnalyzerOptions;
    private readonly mode: BusinessMode;
    private readonly sites = new Map<string, SiteState>();
    private readonly startTimes = new Map<string, number>();
    private readonly runNonce = randomUUID().slice(0, 8);
    private readonly crawler: LeanCheerioCrawler;
    private readonly userAgent: string;
    private readonly guard: NetworkGuard | null;
    private readonly robots: RobotsRegistry;
    private readonly linkFetcher: LinkFetcher;
    private readonly textFetcher: TextFetcher;
    private readonly linkTimeoutMs: number;
    private readonly sideTimeoutMs: number;
    private readonly now: () => Date;
    private runPromise: Promise<unknown> | null = null;
    private siteCounter = 0;

    constructor(options: AnalyzerOptions) {
        this.options = options;
        this.mode = options.businessMode ?? 'local-service';
        this.now = options.now ?? (() => new Date());
        this.userAgent = sanitizeUserAgent(options.userAgent);
        this.linkTimeoutMs = Math.min(LINK_CHECK_TIMEOUT_SECS, options.requestTimeoutSecs) * 1000;
        this.sideTimeoutMs = Math.min(SIDE_FETCH_TIMEOUT_SECS, options.requestTimeoutSecs) * 1000;

        const proxy = options.proxyConfiguration;
        const proxyUrl = proxy ? async () => proxy.newUrl() : undefined;
        this.guard = options.allowPrivateNetworks ? null : (options.networkGuard ?? DEFAULT_NETWORK_GUARD);
        this.textFetcher = options.textFetcher ?? createTextFetcher(proxyUrl, this.userAgent, this.guard);
        this.robots = new RobotsRegistry({ fetch: this.textFetcher, enforce: options.respectRobotsTxt ?? true, timeoutMs: this.sideTimeoutMs });

        // Each broken-link check walks its redirect chain one hop at a time, with the robots.txt gate on every hop.
        const hopFetcher = options.linkFetcher ?? createGotFetcher(proxyUrl, this.userAgent, this.guard);
        this.linkFetcher = async (url, method, timeoutMs) => {
            const { response } = await fetchFollowingRedirects(
                url,
                (hop) => hopFetcher(hop, method, timeoutMs),
                (hop) => this.robots.gate(hop),
            );
            return response;
        };

        const requestConcurrency = Math.min(Math.max(options.maxConcurrency * 3, 3), 60);
        this.crawler = new LeanCheerioCrawler({
            proxyConfiguration: proxy,
            ...(options.requestQueue ? { requestQueue: options.requestQueue } : {}),
            log: log.child({ prefix: 'Crawler', logger: new ConciseCrawlerLogger(log.getOptions().logger) }),
            keepAlive: true,
            // main.ts owns the run's status message ("Analyzed X/Y websites"); keep crawlee from overwriting it.
            statusMessageCallback: async () => undefined,
            maxConcurrency: requestConcurrency,
            minConcurrency: Math.min(options.maxConcurrency, 10),
            maxRequestRetries: 1,
            navigationTimeoutSecs: options.requestTimeoutSecs,
            requestHandlerTimeoutSecs: 30,
            useSessionPool: false,
            persistCookiesPerSession: false,
            retryOnBlocked: false,
            ignoreSslErrors: false,
            // We want to see 5xx responses ourselves (to report the exact status), not have them thrown.
            ignoreHttpErrorStatusCodes: Array.from({ length: 100 }, (_, i) => 500 + i),
            preNavigationHooks: [
                (context, gotOptions) => {
                    this.startTimes.set(context.request.uniqueKey, Date.now());
                    // Private and reserved addresses are refused before any connection. Each redirect hop is a new
                    // request, so it passes through this hook too.
                    if (this.guard) {
                        this.guard.assertTarget(context.request.url);
                        if (!context.proxyInfo) Object.assign(gotOptions, guardedClientOptions(this.guard));
                    }
                    // Redirects are checked hop by hop against robots.txt, so the client must not follow them itself.
                    gotOptions.followRedirect = false;
                    gotOptions.headers = { ...gotOptions.headers, 'user-agent': this.userAgent };
                },
            ],
            requestHandler: async (ctx) => this.handlePage(ctx),
            errorHandler: async ({ request }, error) => {
                if (isNonRetryableNetworkError(error)) request.noRetry = true;
            },
            failedRequestHandler: async ({ request }, error) => this.handleFailed(request, error),
        });
    }

    /** Starts the shared crawler. Call once before `analyze()`. */
    start(): void {
        if (this.runPromise) return;
        this.runPromise = this.crawler.run().catch((error: unknown) => {
            log.exception(error as Error, 'Crawler stopped unexpectedly');
        });
    }

    /** Gracefully stops the crawler once all sites are finished. */
    async close(): Promise<void> {
        for (const site of this.sites.values()) this.finalize(site, 'Run is shutting down');
        this.crawler.stop('All websites processed.');
        if (this.runPromise) {
            await within(this.runPromise, 15_000);
            this.crawler.autoscaledPool?.abort().catch(() => undefined);
        }
        await this.crawler.teardown().catch(() => undefined);
    }

    /** Analyzes one website. Never rejects: unreachable sites resolve with an "unreachable" row. */
    analyze(target: SiteTarget): Promise<DatasetOutput> {
        return new Promise<DatasetOutput>((resolve) => {
            const id = `s${++this.siteCounter}`;
            const startHost = new URL(target.startUrl).hostname;
            const site: SiteState = {
                id,
                target,
                pending: 0,
                finalizing: false,
                // Only retry on www. for an apex host that failed DNS (never for subdomains, www hosts or IPs).
                triedWww: startHost.startsWith('www.') || startHost !== target.rootDomain || /^[\d.]+$/.test(startHost),
                triedHttp: target.startUrl.startsWith('http:'),
                httpsFallbackReason: null,
                lastHomepageStatus: null,
                lastHomepageUrl: null,
                lastHomepageElapsed: null,
                homepage: null,
                homepageRobots: null,
                robotsBlock: null,
                skippedByRobots: [],
                requestSeq: 0,
                siteHost: target.domain,
                rootDomain: target.rootDomain,
                country: undefined,
                pages: [],
                failedPages: [],
                queued: new Set(),
                siteFiles: null,
                earlyLinks: null,
                unreachable: null,
                watchdog: null,
                resolve,
            };
            this.sites.set(id, site);

            // Safety net: a single site can never hold the run hostage.
            const linkBatches = Math.ceil(this.options.maxLinksToCheckPerSite / 5) + 1;
            const budgetMs =
                (this.options.requestTimeoutSecs * 1000 + 5_000) * (3 + this.options.maxPagesPerSite) +
                (this.options.checkBrokenLinks ? (this.linkTimeoutMs * 2 + 1_000) * linkBatches : 0) +
                this.sideTimeoutMs * 2 +
                30_000;
            site.watchdog = setTimeout(() => this.finalize(site, `Analysis exceeded ${Math.round(budgetMs / 1000)} s safety limit`), budgetMs);
            site.watchdog.unref?.();

            void this.enqueue(site, target.startUrl, 'homepage', { startUrl: target.startUrl });
        });
    }

    /**
     * The only way a request reaches the crawler. robots.txt is checked first: a forbidden homepage ends the
     * site's audit, a forbidden internal page is recorded and skipped.
     */
    private async enqueue(site: SiteState, url: string, role: PageRole, options: { category?: PageCategory; startUrl?: string; redirects?: number } = {}): Promise<void> {
        const verdict = await this.robots.decide(url);
        if (role === 'homepage') site.homepageRobots = verdict;
        if (!verdict.allowed) {
            if (role === 'homepage') {
                site.robotsBlock = verdict;
                this.maybeFinalize(site);
            } else {
                site.skippedByRobots.push(url);
            }
            return;
        }
        if (site.finalizing) return; // the site was finalized while robots.txt was being checked

        site.pending++;
        site.requestSeq++;
        const userData: RequestUserData = {
            siteId: site.id,
            role,
            startUrl: options.startUrl ?? url,
            redirects: options.redirects ?? 0,
            ...(options.category ? { category: options.category } : {}),
        };
        try {
            await this.crawler.addRequests([{ url, uniqueKey: `${this.runNonce}|${site.id}|${site.requestSeq}|${role}|${url}`, userData }]);
        } catch (error) {
            site.pending--;
            if (role === 'homepage') {
                site.unreachable = { status: null, error: `Could not schedule request: ${describeError(error)}`, blocked: false };
            }
            this.maybeFinalize(site);
        }
    }

    private getSite(userData: unknown): { site: SiteState; role: PageRole; category: PageKind } | null {
        const data = userData as Partial<RequestUserData> | undefined;
        if (!data?.siteId) return null;
        const site = this.sites.get(data.siteId);
        if (!site || site.finalizing) return null;
        const role = data.role === 'homepage' ? 'homepage' : 'page';
        return { site, role, category: role === 'homepage' ? 'home' : (data.category ?? 'services') };
    }

    private async handlePage(ctx: CheerioCrawlingContext): Promise<void> {
        const { request, response, body } = ctx;
        const found = this.getSite(request.userData);
        if (!found) return; // stale request (e.g. left in the queue from before a migration)
        const { site, role, category } = found;
        const data = request.userData as RequestUserData;
        const extra = ctx as unknown as { htmlBytes?: number; htmlTruncated?: boolean };

        const started = this.startTimes.get(request.uniqueKey);
        this.startTimes.delete(request.uniqueKey);
        const elapsed = started ? Date.now() - started : null;
        const status = response.statusCode ?? 0;
        // Redirects are not followed by the client, so this is the URL of this hop.
        const finalUrl = request.loadedUrl ?? request.url;
        const year = this.now().getFullYear();

        try {
            if (status >= 300 && status < 400) {
                await this.followRedirect(site, role, data, finalUrl, status, response.headers);
                return;
            }

            if (role === 'homepage') {
                site.lastHomepageStatus = status;
                site.lastHomepageUrl = finalUrl;
                site.lastHomepageElapsed = elapsed;
                if (status >= 500 && request.retryCount < 1) {
                    throw new Error(`Homepage returned HTTP ${status}; retrying once`);
                }
                if (status === 401 || status === 403 || status === 429) {
                    site.unreachable = { status, error: `HTTP ${status} (access denied to automated requests)`, blocked: true };
                    return;
                }
                if (status >= 400) {
                    site.unreachable = { status, error: `HTTP ${status}`, blocked: false };
                    return;
                }

                const html = typeof body === 'string' ? body : body.toString('utf8');
                const $ = cheerio.load(html);
                // Lock the crawl to the exact host the homepage was served from (www. is ignored).
                site.siteHost = hostKey(finalUrl);
                site.rootDomain = getRootDomain(new URL(finalUrl).hostname);
                const startUrl = data.startUrl ?? request.url;
                const signals = analyzePage(
                    { url: finalUrl, html, $, headers: response.headers, kind: 'home', siteRootDomain: site.rootDomain, htmlBytes: extra.htmlBytes, htmlTruncated: extra.htmlTruncated },
                    year,
                );
                site.country = signals.country as CountryCode;
                site.homepage = { url: startUrl, finalUrl, status, responseTimeMs: elapsed ?? 0, headers: response.headers, signals };
                site.pages.push(signals);

                const extraPages = Math.max(0, this.options.maxPagesPerSite - 1);
                const candidates = selectCandidatePages(extractLinks($, finalUrl), finalUrl, site.siteHost, extraPages, new Set([finalUrl, startUrl]));
                site.queued = new Set([finalUrl, startUrl, ...candidates.map((c) => c.url)].map(canonicalizeUrl));
                this.startSideChecks(site, signals);
                for (const candidate of candidates) await this.enqueue(site, candidate.url, 'page', { category: candidate.category });
                return;
            }

            // Internal page.
            if (status >= 400) {
                site.failedPages.push({ url: request.url, status, error: null });
                return;
            }
            if (!isSameHost(finalUrl, site.siteHost)) return; // not this site's page
            if (site.pages.some((p) => canonicalizeUrl(p.url) === canonicalizeUrl(finalUrl))) return; // already analyzed
            const html = typeof body === 'string' ? body : body.toString('utf8');
            const $ = cheerio.load(html);
            site.pages.push(
                analyzePage(
                    {
                        url: finalUrl,
                        html,
                        $,
                        headers: response.headers,
                        kind: category,
                        country: site.country,
                        siteRootDomain: site.rootDomain,
                        htmlBytes: extra.htmlBytes,
                        htmlTruncated: extra.htmlTruncated,
                    },
                    year,
                ),
            );
        } catch (error) {
            // Let crawlee retry / route to failedRequestHandler; pending is decremented there.
            if (role === 'homepage' && status >= 500 && request.retryCount < 1) throw error;
            log.warning(`Failed to analyze ${request.url}: ${describeError(error)}`);
            if (role === 'homepage' && !site.homepage) site.unreachable = { status, error: `Could not parse homepage: ${describeError(error)}`, blocked: false };
        } finally {
            // Only decrement if this request is not going to be retried.
            const willRetry = role === 'homepage' && status >= 500 && request.retryCount < 1 && !site.unreachable && !site.homepage;
            if (!willRetry) {
                site.pending--;
                this.maybeFinalize(site);
            }
        }
    }

    /**
     * Follows one redirect hop. The target goes through the same robots.txt gate as any other URL (in enqueue),
     * so a redirect into a forbidden path is never requested.
     */
    private async followRedirect(
        site: SiteState,
        role: PageRole,
        data: RequestUserData,
        fromUrl: string,
        status: number,
        headers: Record<string, string | string[] | undefined>,
    ): Promise<void> {
        const redirects = data.redirects ?? 0;
        const location = locationOf(headers);
        const failure = !location ? `HTTP ${status} without a Location header` : redirects >= MAX_REDIRECT_HOPS ? `Too many redirects (more than ${MAX_REDIRECT_HOPS})` : null;
        if (failure) {
            if (role === 'homepage') site.unreachable = { status, error: failure, blocked: false };
            else site.failedPages.push({ url: fromUrl, status, error: failure });
            return;
        }
        const target = new URL(location!, fromUrl).toString();
        if (role === 'page' && !isSameHost(target, site.siteHost)) return; // leaves the site: not this site's page
        await this.enqueue(site, target, role, { category: data.category, startUrl: data.startUrl, redirects: redirects + 1 });
    }

    /** Kicks off sitemap.xml / GTM and homepage link checks while internal pages are still crawling. */
    private startSideChecks(site: SiteState, home: PageSignals): void {
        const homepage = site.homepage!;
        const gtmId = home.gtmIds[0] ?? null;
        site.siteFiles = fetchSiteFiles(new URL(homepage.finalUrl).origin, { fetch: this.textFetcher, robots: this.robots }, { timeoutMs: this.sideTimeoutMs, gtmId }).catch(() =>
            unknownSiteFiles(gtmId),
        );

        if (!this.options.checkBrokenLinks || this.options.maxLinksToCheckPerSite <= 0) return;
        const internal: LinkToCheck[] = home.links.filter((l) => isSameHost(l, site.siteHost)).map((url) => ({ url, foundOnPage: home.url, internal: true }));
        const toCheck = selectLinksToCheck(internal, this.options.maxLinksToCheckPerSite, site.queued);
        if (toCheck.length === 0) return;
        site.earlyLinks = {
            urls: new Set(toCheck.map((l) => canonicalizeUrl(l.url))),
            promise: checkLinks(toCheck, { maxLinks: toCheck.length, timeoutMs: this.linkTimeoutMs, concurrency: 5, fetcher: this.linkFetcher }),
        };
    }

    private async handleFailed(request: { url: string; userData: unknown; uniqueKey: string }, error: Error): Promise<void> {
        this.startTimes.delete(request.uniqueKey);
        const found = this.getSite(request.userData);
        if (!found) return;
        const { site, role } = found;

        if (role === 'homepage') {
            const reason = describeError(error);
            const url = new URL(request.url);
            const lastStatus = site.lastHomepageStatus;

            if (isPrivateNetworkReason(reason)) {
                // Never retried over www or plain HTTP: those would resolve to the same refused address.
                site.unreachable = { status: null, error: reason, blocked: false };
            } else if (lastStatus !== null && lastStatus >= 500) {
                site.unreachable = { status: lastStatus, error: `HTTP ${lastStatus}`, blocked: false };
            } else if (isDnsFailureReason(reason) && !site.triedWww) {
                // Apex domain does not resolve; many small-business sites only exist on www.
                site.triedWww = true;
                url.hostname = `www.${url.hostname}`;
                await this.enqueue(site, url.toString(), 'homepage', { startUrl: url.toString() });
            } else if (!isDnsFailureReason(reason) && url.protocol === 'https:' && !site.triedHttp) {
                // HTTPS failed (bad certificate, port 443 closed...): try plain HTTP, and record why.
                site.triedHttp = true;
                site.httpsFallbackReason = reason;
                url.protocol = 'http:';
                await this.enqueue(site, url.toString(), 'homepage', { startUrl: url.toString() });
            } else {
                const combined = site.httpsFallbackReason && site.httpsFallbackReason !== reason ? `${reason} (HTTPS: ${site.httpsFallbackReason})` : reason;
                site.unreachable = { status: null, error: combined, blocked: false };
            }
        } else {
            site.failedPages.push({ url: request.url, status: null, error: describeError(error) });
        }
        site.pending--;
        this.maybeFinalize(site);
    }

    private maybeFinalize(site: SiteState): void {
        if (site.pending <= 0) this.finalize(site);
    }

    private finalize(site: SiteState, abortReason?: string): void {
        if (site.finalizing) return;
        site.finalizing = true;
        if (site.watchdog) clearTimeout(site.watchdog);
        this.sites.delete(site.id);

        void this.buildResult(site, abortReason)
            .catch((error: unknown) => {
                log.warning(`Result assembly failed for ${site.target.inputUrl}: ${describeError(error)}`);
                const signals = unreachableSignals({
                    target: site.target,
                    finalUrl: site.lastHomepageUrl,
                    status: site.lastHomepageStatus,
                    error: `Internal analysis error: ${describeError(error)}`,
                    blocked: false,
                    responseTimeMs: site.lastHomepageElapsed,
                    httpsFallbackReason: site.httpsFallbackReason,
                    robotsStatus: robotsStatusOf(site.homepageRobots),
                });
                return buildDatasetRow(site.target, signals, scoreSite(signals, this.mode), this.now(), this.mode);
            })
            .then((row) => site.resolve(row));
    }

    private async buildResult(site: SiteState, abortReason?: string): Promise<DatasetOutput> {
        const { target } = site;
        const robotsStatus = robotsStatusOf(site.homepageRobots);

        if (site.robotsBlock || !site.homepage) {
            const blocked = site.robotsBlock;
            const failure = site.unreachable ?? { status: site.lastHomepageStatus, error: abortReason ?? 'No response from homepage', blocked: false };
            const signals = unreachableSignals({
                target,
                finalUrl: blocked ? null : (site.lastHomepageUrl ?? target.startUrl),
                status: blocked ? null : failure.status,
                error: blocked ? blocked.detail : failure.error,
                blocked: blocked ? false : failure.blocked,
                responseTimeMs: site.lastHomepageElapsed,
                httpsFallbackReason: site.httpsFallbackReason,
                robotsStatus,
                privateAddress: !blocked && isPrivateNetworkReason(failure.error),
            });
            return buildDatasetRow(target, signals, scoreSite(signals, this.mode), this.now(), this.mode);
        }

        const homepage = site.homepage;
        const gtmId = homepage.signals.gtmIds[0] ?? null;
        // Side checks are individually time-boxed; on an aborted site wait only briefly.
        const sideWaitMs = abortReason ? 2_000 : this.sideTimeoutMs * 2 + 5_000;
        const siteFilesPromise: Promise<SiteFilesResult> = site.siteFiles
            ? within(site.siteFiles, sideWaitMs).then((r) => r ?? unknownSiteFiles(gtmId))
            : Promise.resolve(unknownSiteFiles(gtmId));

        const brokenLinks: BrokenLink[] = [];
        let linksChecked = 0;
        let linksSkippedByRobots = 0;
        const checkEnabled = this.options.checkBrokenLinks;

        if (checkEnabled) {
            // Internal pages we already fetched that came back 404/410/5xx are broken links found on the homepage.
            for (const failed of site.failedPages) {
                if (failed.status !== null && (failed.status === 404 || failed.status === 410 || failed.status >= 500)) {
                    brokenLinks.push({ url: failed.url, status: failed.status, foundOnPage: homepage.finalUrl });
                }
            }

            const linkWaitMs = abortReason ? 2_000 : (this.linkTimeoutMs * 2 + 1_000) * (Math.ceil(this.options.maxLinksToCheckPerSite / 5) + 1);
            const early = site.earlyLinks ? await within(site.earlyLinks.promise, linkWaitMs) : null;
            if (early) {
                brokenLinks.push(...early.brokenLinks);
                linksChecked += early.checkedCount;
                linksSkippedByRobots += early.skippedByRobots;
            }

            const remaining = this.options.maxLinksToCheckPerSite - (site.earlyLinks?.urls.size ?? 0);
            if (remaining > 0 && !abortReason) {
                const skip = new Set<string>([
                    ...site.queued,
                    ...(site.earlyLinks?.urls ?? []),
                    ...site.pages.map((p) => p.url),
                    ...site.failedPages.map((f) => f.url),
                ]);
                const candidates: LinkToCheck[] = site.pages.flatMap((page) => page.links.map((url) => ({ url, foundOnPage: page.url, internal: isSameHost(url, site.siteHost) })));
                const toCheck = selectLinksToCheck(candidates, remaining, skip);
                if (toCheck.length > 0) {
                    const result = await checkLinks(toCheck, { maxLinks: remaining, timeoutMs: this.linkTimeoutMs, concurrency: 5, fetcher: this.linkFetcher });
                    brokenLinks.push(...result.brokenLinks);
                    linksChecked += result.checkedCount;
                    linksSkippedByRobots += result.skippedByRobots;
                }
            }
        }

        const signals = aggregateSignals({
            target,
            homepage,
            pages: site.pages,
            brokenLinks,
            brokenLinksChecked: checkEnabled,
            linksChecked,
            httpsFallbackReason: site.httpsFallbackReason,
            currentYear: this.now().getFullYear(),
            siteFiles: await siteFilesPromise,
            failedPages: site.failedPages.length,
            robotsStatus,
            pagesSkippedByRobots: site.skippedByRobots.length,
            linksSkippedByRobots,
        });
        return buildDatasetRow(target, signals, scoreSite(signals, this.mode), this.now(), this.mode);
    }
}
