import { DEFAULT_USER_AGENT, sanitizeUserAgent } from './crawl/identity.js';
import { BUSINESS_MODES, type BusinessMode, type Input, type ProxyInput, type RawInput, type StartUrlSource } from './types.js';

export const DEFAULTS = {
    businessMode: 'local-service' as BusinessMode,
    respectRobotsTxt: true,
    userAgent: DEFAULT_USER_AGENT,
    maxPagesPerSite: 5,
    checkBrokenLinks: true,
    maxLinksToCheckPerSite: 20,
    requestTimeoutSecs: 15,
    maxConcurrency: 10,
} as const;

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
    const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
    if (typeof n !== 'number' || !Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, Math.round(n)));
}

function toStringList(value: unknown): string[] {
    if (typeof value === 'string') return value.split(/[\n,]+/).map((s) => s.trim()).filter(Boolean);
    if (!Array.isArray(value)) return [];
    const out: string[] = [];
    for (const item of value) {
        if (typeof item === 'string') {
            out.push(...item.split(/\n+/).map((s) => s.trim()).filter(Boolean));
        } else if (item && typeof item === 'object' && typeof (item as { url?: unknown }).url === 'string') {
            out.push((item as { url: string }).url.trim());
        }
    }
    return out;
}

function toSources(value: unknown): StartUrlSource[] {
    if (!Array.isArray(value)) return [];
    const out: StartUrlSource[] = [];
    for (const item of value) {
        if (typeof item === 'string' && item.trim()) out.push({ url: item.trim() });
        else if (item && typeof item === 'object') {
            const src = item as StartUrlSource;
            if (typeof src.url === 'string' || typeof src.requestsFromUrl === 'string') out.push(src);
        }
    }
    return out;
}

function toBusinessMode(value: unknown): BusinessMode {
    const v = typeof value === 'string' ? value.trim().toLowerCase() : '';
    return (BUSINESS_MODES as readonly string[]).includes(v) ? (v as BusinessMode) : DEFAULTS.businessMode;
}

/** Validates and defaults raw Actor input. Never throws; bad values fall back to safe defaults. */
export function parseInput(raw: RawInput | null | undefined): Input {
    const r = raw ?? {};
    const proxy = r.proxyConfiguration && typeof r.proxyConfiguration === 'object' ? (r.proxyConfiguration as ProxyInput) : undefined;
    return {
        websites: toStringList(r.websites),
        startUrls: toSources(r.startUrls),
        businessMode: toBusinessMode(r.businessMode),
        // Only the JSON value false turns enforcement off; anything else keeps robots.txt enforced.
        respectRobotsTxt: r.respectRobotsTxt !== false,
        userAgent: sanitizeUserAgent(r.userAgent),
        maxPagesPerSite: clampInt(r.maxPagesPerSite, DEFAULTS.maxPagesPerSite, 1, 15),
        checkBrokenLinks: typeof r.checkBrokenLinks === 'boolean' ? r.checkBrokenLinks : DEFAULTS.checkBrokenLinks,
        maxLinksToCheckPerSite: clampInt(r.maxLinksToCheckPerSite, DEFAULTS.maxLinksToCheckPerSite, 0, 50),
        requestTimeoutSecs: clampInt(r.requestTimeoutSecs, DEFAULTS.requestTimeoutSecs, 5, 60),
        maxConcurrency: clampInt(r.maxConcurrency, DEFAULTS.maxConcurrency, 1, 30),
        proxyConfiguration: proxy,
    };
}

/** True if the proxy input actually asks for a proxy. */
export function wantsProxy(proxy: ProxyInput | undefined): boolean {
    return Boolean(proxy && (proxy.useApifyProxy || (proxy.proxyUrls && proxy.proxyUrls.length > 0)));
}
