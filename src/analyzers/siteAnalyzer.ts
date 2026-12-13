/**
 * Orchestrates the per-website audit on top of ONE shared CheerioCrawler:
 *   homepage -> (fallbacks for www / plain HTTP) -> high-signal pages on the SAME host
 *            \-> in parallel: robots.txt + sitemap.xml + GTM container, homepage broken-link checks
 *   -> remaining link checks -> aggregate -> niche-aware score.
 *
 * Sites are fed into the crawler on demand (keepAlive mode), so the caller controls how many websites
 * are in flight and can stop scheduling new ones at any time (e.g. when the PPE budget runs out).
 */
import { randomUUID } from 'node:crypto';
import type { IncomingMessage } from 'node:http';

import * as cheerio from 'cheerio';
import { CheerioCrawler, type CheerioCrawlingContext } from '@crawlee/cheerio';
import { log, Logger, LogLevel, type ProxyConfiguration } from '@crawlee/core';
import type { CountryCode } from 'libphonenumber-js/max';

import type { BrokenLink, BusinessMode, DatasetOutput, PageCategory, PageKind, PageSignals, SiteFilesResult, SiteTarget } from '../types.js';
import { createTextFetcher } from '../utils/http.js';
import { canonicalizeUrl, getRootDomain, hostKey, isSameHost, selectCandidatePages } from '../utils/url.js';
import { aggregateSignals, buildDatasetRow, unreachableSignals } from './aggregate.js';
import { analyzePage, extractLinks } from './detectors.js';
import { checkLinks, createGotFetcher, type LinkCheckResult, type LinkFetcher, type LinkToCheck, selectLinksToCheck } from './linkChecker.js';
import { scoreSite } from './scorer.js';
import { fetchSiteFiles, type TextFetcher, unknownSiteFiles } from './siteFiles.js';

export { aggregateSignals, buildDatasetRow, unreachableSignals } from './aggregate.js';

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

/** Turns low-level network errors into a short, human-readable reason. */
export function describeError(error: unknown): string {
    const err = error as { code?: string; message?: string; cause?: { code?: string } } | undefined;
    const code = err?.code ?? err?.cause?.code ?? '';
    const message = String(err?.message ?? error ?? 'Unknown error')
        .replace(/^(RequestError|Error):\s*/, '')
        .replace(/^[0-9A-F]{8,}:error:[0-9A-F]+:SSL routines:/i, 'SSL routines: ');
    const certCodes = /CERT_|UNABLE_TO_VERIFY|SELF_SIGNED|ERR_TLS|DEPTH_ZERO|SSL|EPROTO|altnames/i;
    if (code === 'ENOTFOUND' || /ENOTFOUND|getaddrinfo/i.test(message)) return 'DNS lookup failed: domain does not resolve';
    if (code === 'EAI_AGAIN') return 'DNS lookup timed out';
    if (code === 'ECONNREFUSED' || /ECONNREFUSED/.test(message)) return 'Connection refused';
    if (code === 'ECONNRESET' || /ECONNRESET|socket hang up/i.test(message)) return 'Connection reset by server';
    if (certCodes.test(code) || certCodes.test(message)) {
        if (/expired/i.test(message) || code === 'CERT_HAS_EXPIRED') return 'SSL certificate error: certificate has expired';
        if (/altname|hostname/i.test(message)) return 'SSL certificate error: certificate does not match hostname';
        if (/self[- ]signed/i.test(message)) return 'SSL certificate error: self-signed certificate';
        if (/wrong version number|packet length too long/i.test(message)) return 'SSL/TLS error: server does not serve HTTPS on this port';
        if (/unable to (get|verify)/i.test(message)) return 'SSL certificate error: incomplete or untrusted certificate chain';
        return `SSL/TLS error: ${message.slice(0, 120)}`;
    }
    if (/timed? ?out|ETIMEDOUT|ESOCKETTIMEDOUT/i.test(code + message)) return 'Request timed out';
    if (/Content-Type/i.test(message)) return `Homepage is not HTML (${message.match(/Content-Type ([^,\s]+)/i)?.[1] ?? 'unknown type'})`;
    if (/redirect/i.test(message)) return 'Too many redirects';
    return message.split('\n')[0]!.slice(0, 160);
}

function isDnsError(error: unknown): boolean {
    return describeError(error).startsWith('DNS lookup failed');
}

function isNonRetryableNetworkError(error: unknown): boolean {
    const reason = describeError(error);
    return reason.startsWith('DNS lookup failed') || reason.startsWith('SSL') || reason.startsWith('Connection refused') || reason.startsWith('Homepage is not HTML');
}

/** Resolves to the promise's value, or `null` if it does not settle within `ms`. */
function within<T>(promise: Promise<T>, ms: number): Promise<T | null> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), ms);
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

export class SiteAnalyzer {
    private readonly options: AnalyzerOptions;
    private readonly mode: BusinessMode;
    private readonly sites = new Map<string, SiteState>();
    private readonly startTimes = new Map<string, number>();
    private readonly runNonce = randomUUID().slice(0, 8);
    private readonly crawler: LeanCheerioCrawler;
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
        this.linkTimeoutMs = Math.min(LINK_CHECK_TIMEOUT_SECS, options.requestTimeoutSecs) * 1000;
        this.sideTimeoutMs = Math.min(SIDE_FETCH_TIMEOUT_SECS, options.requestTimeoutSecs) * 1000;
        const proxy = options.proxyConfiguration;
        const proxyUrl = proxy ? async () => proxy.newUrl() : undefined;
        this.linkFetcher = options.linkFetcher ?? createGotFetcher(proxyUrl);
        this.textFetcher = options.textFetcher ?? createTextFetcher(proxyUrl);

        const requestConcurrency = Math.min(Math.max(options.maxConcurrency * 3, 3), 60);
        this.crawler = new LeanCheerioCrawler({
            proxyConfiguration: proxy,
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
                ({ request }) => {
                    this.startTimes.set(request.uniqueKey, Date.now());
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
                this.sideTimeoutMs +
                30_000;
            site.watchdog = setTimeout(() => this.finalize(site, `Analysis exceeded ${Math.round(budgetMs / 1000)} s safety limit`), budgetMs);
            site.watchdog.unref?.();

            void this.enqueue(site, target.startUrl, 'homepage');
        });
    }

    private async enqueue(site: SiteState, url: string, role: PageRole, category?: PageCategory): Promise<void> {
        site.pending++;
        const userData: RequestUserData = { siteId: site.id, role, ...(category ? { category } : {}) };
        try {
            await this.crawler.addRequests([{ url, uniqueKey: `${this.runNonce}|${site.id}|${role}|${url}`, userData }]);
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
        const extra = ctx as unknown as { htmlBytes?: number; htmlTruncated?: boolean };

        const started = this.startTimes.get(request.uniqueKey);
        this.startTimes.delete(request.uniqueKey);
        const elapsed = started ? Date.now() - started : null;
        const status = response.statusCode ?? 0;
        const finalUrl = request.loadedUrl ?? request.url;
        const year = this.now().getFullYear();

        try {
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
                const signals = analyzePage(
                    { url: finalUrl, html, $, headers: response.headers, kind: 'home', siteRootDomain: site.rootDomain, htmlBytes: extra.htmlBytes, htmlTruncated: extra.htmlTruncated },
                    year,
                );
                site.country = signals.country as CountryCode;
                site.homepage = { url: request.url, finalUrl, status, responseTimeMs: elapsed ?? 0, headers: response.headers, signals };
                site.pages.push(signals);

                const extraPages = Math.max(0, this.options.maxPagesPerSite - 1);
                const candidates = selectCandidatePages(extractLinks($, finalUrl), finalUrl, site.siteHost, extraPages, new Set([finalUrl, request.url]));
                site.queued = new Set([finalUrl, request.url, ...candidates.map((c) => c.url)].map(canonicalizeUrl));
                this.startSideChecks(site, signals);
                for (const candidate of candidates) await this.enqueue(site, candidate.url, 'page', candidate.category);
                return;
            }

            // Internal page.
            if (status >= 400) {
                site.failedPages.push({ url: request.url, status, error: null });
                return;
            }
            if (!isSameHost(finalUrl, site.siteHost)) return; // redirected to another host: not this site's page
            if (site.pages.some((p) => canonicalizeUrl(p.url) === canonicalizeUrl(finalUrl))) return; // redirected to an analyzed page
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

    /** Kicks off robots.txt / sitemap.xml / GTM and homepage link checks while internal pages are still crawling. */
    private startSideChecks(site: SiteState, home: PageSignals): void {
        const homepage = site.homepage!;
        const gtmId = home.gtmIds[0] ?? null;
        site.siteFiles = fetchSiteFiles(new URL(homepage.finalUrl).origin, this.textFetcher, { timeoutMs: this.sideTimeoutMs, gtmId }).catch(() =>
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

            if (lastStatus !== null && lastStatus >= 500) {
                site.unreachable = { status: lastStatus, error: `HTTP ${lastStatus}`, blocked: false };
            } else if (isDnsError(error) && !site.triedWww) {
                // Apex domain does not resolve; many small-business sites only exist on www.
                site.triedWww = true;
                url.hostname = `www.${url.hostname}`;
                await this.enqueue(site, url.toString(), 'homepage');
            } else if (!isDnsError(error) && url.protocol === 'https:' && !site.triedHttp) {
                // HTTPS failed (bad certificate, port 443 closed...): try plain HTTP, and record why.
                site.triedHttp = true;
                site.httpsFallbackReason = reason;
                url.protocol = 'http:';
                await this.enqueue(site, url.toString(), 'homepage');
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
                });
                return buildDatasetRow(site.target, signals, scoreSite(signals, this.mode), this.now(), this.mode);
            })
            .then((row) => site.resolve(row));
    }

    private async buildResult(site: SiteState, abortReason?: string): Promise<DatasetOutput> {
        const { target } = site;
        if (!site.homepage) {
            const failure = site.unreachable ?? { status: site.lastHomepageStatus, error: abortReason ?? 'No response from homepage', blocked: false };
            const signals = unreachableSignals({
                target,
                finalUrl: site.lastHomepageUrl ?? target.startUrl,
                status: failure.status,
                error: failure.error,
                blocked: failure.blocked,
                responseTimeMs: site.lastHomepageElapsed,
                httpsFallbackReason: site.httpsFallbackReason,
            });
            return buildDatasetRow(target, signals, scoreSite(signals, this.mode), this.now(), this.mode);
        }

        const homepage = site.homepage;
        const gtmId = homepage.signals.gtmIds[0] ?? null;
        // Side checks are individually time-boxed; on an aborted site wait only briefly.
        const sideWaitMs = abortReason ? 2_000 : this.sideTimeoutMs * 2 + 5_000;
        const siteFilesPromise = site.siteFiles ? within(site.siteFiles, sideWaitMs).then((r) => r ?? unknownSiteFiles(gtmId)) : Promise.resolve(unknownSiteFiles(gtmId));

        const brokenLinks: BrokenLink[] = [];
        let linksChecked = 0;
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
        });
        return buildDatasetRow(target, signals, scoreSite(signals, this.mode), this.now(), this.mode);
    }
}
