/**
 * Side fetches that run alongside the page crawl: /robots.txt, /sitemap.xml and (when the homepage loads Google
 * Tag Manager) the published GTM container, which often holds the ad pixels.
 *
 * robots.txt is read first. The sitemap and GTM requests then go through the same robots gate as every other
 * request. Every check is bounded by a short timeout and never throws: an unknown result is `null`, never a guess.
 */
import type { RobotsRegistry } from '../crawl/robots.js';
import type { SiteFilesResult } from '../types.js';
import { fetchFollowingRedirects, type TextFetcher, type TextResponse } from '../utils/http.js';
import { AD_PIXELS, GTM_AD_PIXELS, matchSignatures } from './signatures.js';

export type { TextFetcher, TextResponse } from '../utils/http.js';

export interface SiteFilesDeps {
    fetch: TextFetcher;
    robots: RobotsRegistry;
}

/** True if a body is an XML sitemap or sitemap index. */
export function isSitemapXml(body: string): boolean {
    const head = body.slice(0, 65_536);
    return /<(?:[a-z0-9]+:)?(?:urlset|sitemapindex)[\s>]/i.test(head);
}

/** Unescapes the JSON-in-JS encoding used inside gtm.js so vendor URLs and snippets become matchable. */
export function unescapeGtm(text: string): string {
    return text
        .replace(/\\\//g, '/')
        .replace(/\\"/g, '"')
        .replace(/\\'/g, "'")
        .replace(/\\u003c/gi, '<')
        .replace(/\\u003e/gi, '>')
        .replace(/\\u0026/gi, '&')
        .replace(/\\x3c/gi, '<')
        .replace(/\\x3e/gi, '>');
}

/** Ad pixels configured inside a GTM container script. */
export function adPixelsInGtmContainer(script: string): string[] {
    const text = unescapeGtm(script);
    const found = new Set([...matchSignatures({ haystack: text, html: '' }, AD_PIXELS), ...matchSignatures({ haystack: text, html: '' }, GTM_AD_PIXELS)]);
    // Keep the canonical order of AD_PIXELS.
    return AD_PIXELS.map((p) => p.name).filter((name) => found.has(name));
}

/**
 * Reads robots.txt, then sitemap.xml and (optionally) the GTM container.
 * @param origin e.g. `https://www.example.com`
 */
export async function fetchSiteFiles(origin: string, deps: SiteFilesDeps, options: { timeoutMs: number; gtmId?: string | null }): Promise<SiteFilesResult> {
    const base = origin.replace(/\/+$/, '');
    // robots.txt comes first: the sitemap and GTM requests must pass its rules.
    const robots = await deps.robots.file(base);

    const gatedFetch = async (url: string, maxBytes: number): Promise<{ response: TextResponse; url: string } | null> => {
        try {
            return await fetchFollowingRedirects(
                url,
                (hop) => deps.fetch(hop, { timeoutMs: options.timeoutMs, maxBytes }),
                (hop) => deps.robots.gate(hop),
            );
        } catch {
            // Blocked by robots.txt, timed out, or a redirect loop: the value stays unknown.
            return null;
        }
    };
    const [sitemapRes, gtmRes] = await Promise.all([
        gatedFetch(`${base}/sitemap.xml`, 128 * 1024),
        options.gtmId ? gatedFetch(`https://www.googletagmanager.com/gtm.js?id=${encodeURIComponent(options.gtmId)}`, 2 * 1024 * 1024) : Promise.resolve(null),
    ]);

    // robots.txt: present -> true; absent (404/410 or soft 404) -> false; unavailable, unreachable -> unknown.
    let hasRobotsTxt: boolean | null;
    let robotsBlocksAll: boolean | null;
    if (robots.state === 'present') {
        hasRobotsTxt = true;
        robotsBlocksAll = robots.parser!.isAllowed(`${base}/`, '*') === false;
    } else if (robots.state === 'absent') {
        hasRobotsTxt = false;
        robotsBlocksAll = false;
    } else {
        hasRobotsTxt = null;
        robotsBlocksAll = null;
    }

    let sitemapAtDefault: boolean | null = null;
    if (sitemapRes) {
        if (sitemapRes.response.status === 200) sitemapAtDefault = isSitemapXml(sitemapRes.response.body);
        else if (sitemapRes.response.status === 404 || sitemapRes.response.status === 410) sitemapAtDefault = false;
    }

    const declaredSitemaps = robots.sitemaps;
    let hasSitemapXml: boolean | null;
    if (sitemapAtDefault === true || declaredSitemaps.length > 0) hasSitemapXml = true;
    else if (sitemapAtDefault === false && hasRobotsTxt !== null) hasSitemapXml = false;
    else hasSitemapXml = null;

    const sitemapUrl = sitemapAtDefault === true ? sitemapRes!.url : (declaredSitemaps[0] ?? null);

    const gtmInspected = Boolean(gtmRes && gtmRes.response.status === 200 && gtmRes.response.body.length > 0);
    return {
        hasRobotsTxt,
        hasSitemapXml,
        sitemapUrl,
        robotsBlocksAll,
        robotsSitemaps: declaredSitemaps,
        gtmContainerId: options.gtmId ?? null,
        gtmInspected,
        gtmAdPixels: gtmInspected ? adPixelsInGtmContainer(gtmRes!.response.body) : [],
    };
}

/** Result used when the side checks were skipped or never ran. */
export function unknownSiteFiles(gtmId: string | null = null): SiteFilesResult {
    return {
        hasRobotsTxt: null,
        hasSitemapXml: null,
        sitemapUrl: null,
        robotsBlocksAll: null,
        robotsSitemaps: [],
        gtmContainerId: gtmId,
        gtmInspected: false,
        gtmAdPixels: [],
    };
}
