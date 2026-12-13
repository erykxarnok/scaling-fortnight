/**
 * How the Actor identifies itself to websites.
 *
 * ROBOTS_PRODUCT_TOKEN is the name site operators can target in robots.txt, for example:
 *
 *     User-agent: WebsiteOpportunityFinder
 *     Disallow: /
 *
 * The User-Agent header is configurable, but robots.txt rules are always evaluated for the product token above.
 * Changing the header never changes which rules apply.
 */
export const ROBOTS_PRODUCT_TOKEN = 'WebsiteOpportunityFinder';

export const PROJECT_URL = 'https://github.com/erykxarnok/scaling-fortnight';

export const DEFAULT_USER_AGENT = `${ROBOTS_PRODUCT_TOKEN}/2.0 (+${PROJECT_URL})`;

/** HTTP header values are limited to printable ASCII in practice; longer values are rejected by most servers. */
const MAX_USER_AGENT_LENGTH = 300;

/**
 * Makes a configured User-Agent safe to send: printable ASCII only, single spaces, capped length.
 * Falls back to DEFAULT_USER_AGENT when nothing usable remains, so a bad value never disables identification.
 */
export function sanitizeUserAgent(value: unknown): string {
    if (typeof value !== 'string') return DEFAULT_USER_AGENT;
    const cleaned = value
        .replace(/[^\x20-\x7e]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, MAX_USER_AGENT_LENGTH)
        .trim();
    return cleaned || DEFAULT_USER_AGENT;
}
