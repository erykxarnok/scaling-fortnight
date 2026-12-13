import { describe, expect, it } from 'vitest';

import { DEFAULT_USER_AGENT, PROJECT_URL, ROBOTS_PRODUCT_TOKEN, sanitizeUserAgent } from '../src/crawl/identity.js';

describe('User-Agent identity', () => {
    it('the default identifies the crawler and the project, never a browser', () => {
        expect(DEFAULT_USER_AGENT).toBe(`${ROBOTS_PRODUCT_TOKEN}/2.0 (+${PROJECT_URL})`);
        expect(DEFAULT_USER_AGENT).not.toMatch(/Mozilla|Chrome|Safari/);
    });

    it('falls back to the default when nothing usable is configured', () => {
        for (const value of [undefined, null, 42, '', '   ', '\u0000\u0007', '\n\t']) {
            expect(sanitizeUserAgent(value), String(value)).toBe(DEFAULT_USER_AGENT);
        }
    });

    it('keeps a valid, configured User-Agent unchanged', () => {
        expect(sanitizeUserAgent('AgencyAudit-Bot/1.4 (+https://example.org/bot; audits@example.org)')).toBe('AgencyAudit-Bot/1.4 (+https://example.org/bot; audits@example.org)');
    });

    it('makes the value safe to send as an HTTP header: printable ASCII, single spaces, capped length', () => {
        expect(sanitizeUserAgent('Bot\r\nX-Injected: yes')).toBe('Bot X-Injected: yes');
        expect(sanitizeUserAgent('Bôt  ünïcode  🤖 Agent')).toBe('B t n code Agent');
        expect(sanitizeUserAgent(`A${'x'.repeat(500)}`)).toHaveLength(300);
    });
});
