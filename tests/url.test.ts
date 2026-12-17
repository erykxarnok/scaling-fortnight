import { describe, expect, it } from 'vitest';

import {
    canonicalizeUrl,
    categorizeLink,
    getRootDomain,
    hostKey,
    isBookingPath,
    isDemoPath,
    isSameHost,
    isSameRootDomain,
    normalizeAndDedupe,
    normalizeWebsite,
    resolveHref,
    selectCandidatePages,
    stripWww,
} from '../src/utils/url.js';

describe('normalizeWebsite', () => {
    it('adds https:// to bare domains and records hostname, domain and rootDomain', () => {
        expect(normalizeWebsite('example.com')).toEqual({
            inputUrl: 'example.com',
            startUrl: 'https://example.com/',
            hostname: 'example.com',
            domain: 'example.com',
            rootDomain: 'example.com',
            schemeWasInferred: true,
        });
    });

    it('keeps subdomains distinct from the root domain', () => {
        expect(normalizeWebsite('http://info.cern.ch')).toMatchObject({ hostname: 'info.cern.ch', domain: 'info.cern.ch', rootDomain: 'cern.ch' });
    });

    it('keeps explicit schemes, paths and lowercases the host; domain drops www.', () => {
        const t = normalizeWebsite('  http://WWW.MyHVACShop.com/locations/dallas#hero ');
        expect(t).toMatchObject({
            startUrl: 'http://www.myhvacshop.com/locations/dallas',
            hostname: 'www.myhvacshop.com',
            domain: 'myhvacshop.com',
            rootDomain: 'myhvacshop.com',
            schemeWasInferred: false,
        });
    });

    it('handles protocol-relative URLs, quotes and trailing punctuation from spreadsheets', () => {
        expect(normalizeWebsite('//shop.example.co.uk')).toMatchObject({ domain: 'shop.example.co.uk', rootDomain: 'example.co.uk' });
        expect(normalizeWebsite('"acme.com",')?.startUrl).toBe('https://acme.com/');
    });

    it('rejects invalid or non-web inputs', () => {
        for (const bad of ['', '   ', 'not a url', 'mailto:bob@example.com', 'ftp://example.com', 'localhost', 'http://', 'exa mple.com', 'javascript:alert(1)', 'https://user:pw@example.com']) {
            expect(normalizeWebsite(bad), bad).toBeNull();
        }
    });

    it('accepts IPv4 hosts and keeps non-default ports in the domain', () => {
        expect(normalizeWebsite('http://93.184.216.34')?.domain).toBe('93.184.216.34');
        expect(normalizeWebsite('http://10.0.0.1:8080/')?.domain).toBe('10.0.0.1:8080');
    });
});

describe('normalizeAndDedupe', () => {
    it('dedupes by exact host (www. ignored) and keeps other subdomains as separate sites', () => {
        const { targets, duplicates, invalid } = normalizeAndDedupe([
            'example.com',
            'https://www.example.com/contact',
            'blog.example.com',
            'info.cern.ch',
            'home.cern',
            'http://www.info.cern.ch/',
            'other.org',
            '???',
        ]);
        expect(targets.map((t) => t.domain)).toEqual(['example.com', 'blog.example.com', 'info.cern.ch', 'home.cern', 'other.org']);
        expect(duplicates).toEqual(['https://www.example.com/contact', 'http://www.info.cern.ch/']);
        expect(invalid).toEqual(['???']);
    });

    it('treats different ports on the same IP as different sites', () => {
        const { targets } = normalizeAndDedupe(['http://8.8.8.8:8080', 'http://8.8.8.8:9090/', 'http://8.8.8.8:8080/contact']);
        expect(targets.map((t) => t.startUrl)).toEqual(['http://8.8.8.8:8080/', 'http://8.8.8.8:9090/']);
    });
});

describe('host scope helpers', () => {
    it('computes root domains for multi-part public suffixes', () => {
        expect(getRootDomain('www.shop.example.co.uk')).toBe('example.co.uk');
        expect(getRootDomain('WWW.Example.COM')).toBe('example.com');
        expect(stripWww('WWW.Example.COM.')).toBe('example.com');
    });

    it('builds host keys that ignore www. and scheme but not subdomains', () => {
        expect(hostKey('https://www.example.com/a')).toBe('example.com');
        expect(hostKey('http://example.com/b')).toBe('example.com');
        expect(hostKey('https://blog.example.com/')).toBe('blog.example.com');
        expect(hostKey('http://127.0.0.1:3000/x')).toBe('127.0.0.1:3000');
        expect(hostKey('not a url')).toBe('');
    });

    it('isSameHost only matches the exact host (or its www. twin)', () => {
        expect(isSameHost('https://www.info.cern.ch/contact', 'info.cern.ch')).toBe(true);
        expect(isSameHost('http://info.cern.ch/hypertext/', 'info.cern.ch')).toBe(true);
        expect(isSameHost('https://home.cern/about', 'info.cern.ch')).toBe(false);
        expect(isSameHost('https://blog.cern.ch/contact', 'info.cern.ch')).toBe(false);
        expect(isSameHost('https://cern.ch/', 'info.cern.ch')).toBe(false);
    });

    it('isSameRootDomain spans subdomains (informational only)', () => {
        expect(isSameRootDomain('https://book.acme.com/a', 'acme.com')).toBe(true);
        expect(isSameRootDomain('https://acme.co/a', 'acme.com')).toBe(false);
    });

    it('resolves hrefs and drops non-navigational links', () => {
        expect(resolveHref('/contact#form', 'https://acme.com/about/')).toBe('https://acme.com/contact');
        expect(resolveHref('team', 'https://acme.com/about/')).toBe('https://acme.com/about/team');
        for (const href of ['tel:123', 'mailto:a@b.com', 'javascript:void(0)', '#top', 'sms:123', 'whatsapp://send']) {
            expect(resolveHref(href, 'https://acme.com'), href).toBeNull();
        }
    });

    it('canonicalizes trailing slashes and host case', () => {
        expect(canonicalizeUrl('https://ACME.com/contact/')).toBe('https://acme.com/contact');
        expect(canonicalizeUrl('https://acme.com/')).toBe('https://acme.com/');
    });
});

describe('categorizeLink', () => {
    it('categorizes by path segments without substring false positives', () => {
        expect(categorizeLink('https://a.com/contact-us', '')).toBe('contact');
        expect(categorizeLink('https://a.com/get-a-quote', '')).toBe('quote');
        expect(categorizeLink('https://a.com/book-online', '')).toBe('booking');
        expect(categorizeLink('https://a.com/services/drain-cleaning', '')).toBe('services');
        expect(categorizeLink('https://a.com/about', '')).toBe('about');
        expect(categorizeLink('https://a.com/facebook-reviews', '')).toBeNull();
        expect(categorizeLink('https://a.com/', 'Contact')).toBeNull();
    });

    it('treats B2B demo / sales pages as high-priority sales pages', () => {
        expect(categorizeLink('https://a.io/request-demo', '')).toBe('quote');
        expect(categorizeLink('https://a.io/p/7', 'Book a demo')).toBe('quote');
        // A "contact sales" page is still crawled first as a contact page, and is recognized as a demo/sales path.
        expect(categorizeLink('https://a.io/contact-sales', '')).toBe('contact');
        expect(isDemoPath('https://a.io/contact-sales')).toBe(true);
        expect(isDemoPath('https://a.io/book-a-demo')).toBe(true);
        expect(isDemoPath('https://a.io/pricing')).toBe(false);
    });

    it('falls back to anchor text', () => {
        expect(categorizeLink('https://a.com/page-12', 'Request a Free Estimate')).toBe('quote');
        expect(categorizeLink('https://a.com/p?id=4', 'Schedule Service')).toBe('booking');
    });

    it('recognizes booking paths', () => {
        expect(isBookingPath('https://a.com/schedule')).toBe(true);
        expect(isBookingPath('https://a.com/facebook')).toBe(false);
    });
});

describe('selectCandidatePages', () => {
    const links = [
        { href: 'https://acme.com/about', text: 'About' },
        { href: 'https://acme.com/services/a', text: 'A' },
        { href: 'https://acme.com/services/b', text: 'B' },
        { href: 'https://acme.com/contact/', text: 'Contact' },
        { href: 'https://acme.com/contact', text: 'Contact again' },
        { href: 'https://acme.com/quote', text: 'Quote' },
        { href: 'https://acme.com/brochure.pdf', text: 'Contact brochure' },
        { href: 'https://other.com/contact', text: 'Partner contact' },
        { href: 'https://acme.com/blog/post', text: 'Blog' },
    ];

    it('round-robins across categories in priority order and dedupes', () => {
        const picked = selectCandidatePages(links, 'https://acme.com/', 'acme.com', 4);
        expect(picked.map((p) => [p.category, p.url])).toEqual([
            ['contact', 'https://acme.com/contact/'],
            ['quote', 'https://acme.com/quote'],
            ['services', 'https://acme.com/services/a'],
            ['about', 'https://acme.com/about'],
        ]);
    });

    it('respects the limit and exclusions', () => {
        expect(selectCandidatePages(links, 'https://acme.com/', 'acme.com', 0)).toEqual([]);
        const picked = selectCandidatePages(links, 'https://acme.com/', 'acme.com', 10, new Set(['https://acme.com/contact']));
        expect(picked.map((p) => p.url)).toEqual(['https://acme.com/quote', 'https://acme.com/services/a', 'https://acme.com/about', 'https://acme.com/services/b']);
    });

    it('regression: info.cern.ch never crawls home.cern, blog.cern.ch or the bare cern.ch apex', () => {
        const cernLinks = [
            { href: 'https://home.cern/about', text: 'About CERN' },
            { href: 'https://blog.cern.ch/contact-us', text: 'Contact' },
            { href: 'https://cern.ch/services', text: 'Services' },
            { href: 'http://www.info.cern.ch/contact', text: 'Contact' },
            { href: '/hypertext/WWW/TheProject.html', text: 'About the project' },
        ];
        const picked = selectCandidatePages(cernLinks, 'http://info.cern.ch/', 'info.cern.ch', 10);
        expect(picked.map((p) => p.url)).toEqual(['http://www.info.cern.ch/contact', 'http://info.cern.ch/hypertext/WWW/TheProject.html']);
        expect(picked.every((p) => isSameHost(p.url, 'info.cern.ch'))).toBe(true);
    });
});
