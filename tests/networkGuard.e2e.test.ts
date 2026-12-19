/**
 * The private-network guard, end to end on real sockets.
 *
 * Every "blocked" test is paired with a control that shows the same request WOULD reach the server without the guard.
 * That makes "zero connections" mean the guard refused the request, not that nothing was attempted.
 */
import { randomUUID } from 'node:crypto';
import type { LookupAddress } from 'node:dns';
import http from 'node:http';
import net, { type AddressInfo } from 'node:net';

import { ProxyConfiguration, RequestQueue } from '@crawlee/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createGotFetcher } from '../src/analyzers/linkChecker.js';
import { type AnalyzerOptions, SiteAnalyzer } from '../src/analyzers/siteAnalyzer.js';
import { assertPublicTarget, createGuardedLookup, type NetworkGuard } from '../src/crawl/networkGuard.js';
import { createTextFetcher } from '../src/utils/http.js';
import { targetFor } from './helpers.js';
import { type MockWeb, startMockWeb } from './mockWeb.js';

/** Resolves every name to 127.0.0.1, as an attacker-controlled DNS record (or a rebinding one) would. */
const toLoopback = (_hostname: string, _options: unknown, callback: (error: NodeJS.ErrnoException | null, addresses: LookupAddress[]) => void): void => {
    callback(null, [{ address: '127.0.0.1', family: 4 }]);
};

/** The real guard, over a resolver that answers with a loopback address. */
const guard: NetworkGuard = { assertTarget: assertPublicTarget, lookup: createGuardedLookup(toLoopback) };

/** Control: the same resolver with no checks. Requests through it DO reach the local servers. */
const unguarded: NetworkGuard = {
    assertTarget: () => undefined,
    lookup: ((hostname: string, options: unknown, callback: (...args: unknown[]) => void) => {
        const cb = (typeof options === 'function' ? options : callback) as (...args: unknown[]) => void;
        const all = typeof options === 'object' && options !== null && (options as { all?: boolean }).all;
        toLoopback(hostname, options, (_e, list) => (all ? cb(null, list) : cb(null, list[0]!.address, 4)));
    }) as NetworkGuard['lookup'],
};

const page = (body: string): string =>
    `<!DOCTYPE html><html><head><meta name="viewport" content="width=device-width"><title>Site</title></head><body><h1>Site</h1>${body}</body></html>`;

let httpServer: http.Server;
let httpPort: number;
let httpConnections = 0;
/** A plain TCP server standing in for an internal HTTPS service: it counts connections and closes them. */
let tcpServer: net.Server;
let tcpPort: number;
let tcpConnections = 0;
let caseNumber = 0;
/** A hostname nothing else resolves: only the injected resolver can send it anywhere. */
const freshHost = (): string => `case${++caseNumber}.internal.invalid`;

beforeAll(async () => {
    httpServer = http.createServer((_req, res) => {
        res.writeHead(200, { 'content-type': 'text/html' }).end(page('<p>internal service</p>'));
    });
    httpServer.on('connection', () => httpConnections++);
    await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
    httpPort = (httpServer.address() as AddressInfo).port;

    tcpServer = net.createServer((socket) => {
        tcpConnections++;
        socket.destroy();
    });
    await new Promise<void>((resolve) => tcpServer.listen(0, '127.0.0.1', resolve));
    tcpPort = (tcpServer.address() as AddressInfo).port;
});

afterAll(async () => {
    httpServer.closeAllConnections();
    await new Promise((resolve) => httpServer.close(resolve));
    await new Promise((resolve) => tcpServer.close(resolve));
});

/** Runs `fn` and returns how many new connections each local server received while it ran. */
async function connectionsDuring(fn: () => Promise<unknown>): Promise<{ http: number; tcp: number; error: unknown }> {
    const before = { http: httpConnections, tcp: tcpConnections };
    let error: unknown = null;
    try {
        await fn();
    } catch (e) {
        error = e;
    }
    await new Promise((resolve) => setTimeout(resolve, 50)); // let late connection events arrive
    return { http: httpConnections - before.http, tcp: tcpConnections - before.tcp, error };
}

describe('HTTP clients with the guard, on real sockets', () => {
    const clients = {
        'text fetcher': (g: NetworkGuard | null) => (url: string) => createTextFetcher(undefined, 'GuardTest/1.0', g)(url, { timeoutMs: 3_000, maxBytes: 10_000 }),
        'link fetcher': (g: NetworkGuard | null) => (url: string) => createGotFetcher(undefined, 'GuardTest/1.0', g)(url, 'GET', 3_000),
    };

    for (const [name, client] of Object.entries(clients)) {
        it(`${name}: an http name resolving to loopback is refused with zero connections (control: it connects)`, async () => {
            const control = await connectionsDuring(() => client(unguarded)(`http://${freshHost()}:${httpPort}/`));
            expect(control.error).toBeNull();
            expect(control.http).toBeGreaterThan(0);

            const guarded = await connectionsDuring(() => client(guard)(`http://${freshHost()}:${httpPort}/`));
            expect((guarded.error as NodeJS.ErrnoException)?.code).toBe('EPRIVATENET');
            expect(guarded.http).toBe(0);
        });

        it(`${name}: an https name resolving to loopback is refused before the TLS protocol probe connects`, async () => {
            const control = await connectionsDuring(() => client(unguarded)(`https://${freshHost()}:${tcpPort}/`));
            expect(control.tcp).toBeGreaterThan(0); // the probe and the request both used the injected resolver

            const guarded = await connectionsDuring(() => client(guard)(`https://${freshHost()}:${tcpPort}/`));
            expect((guarded.error as NodeJS.ErrnoException)?.code).toBe('EPRIVATENET');
            expect(guarded.tcp).toBe(0);
        });

        it(`${name}: a loopback IP literal is refused by the default guard with zero connections`, async () => {
            const guarded = await connectionsDuring(() => client(undefined as unknown as null)(`http://127.0.0.1:${httpPort}/`));
            expect((guarded.error as NodeJS.ErrnoException)?.code).toBe('EPRIVATENET');
            expect(guarded.http).toBe(0);
        });
    }
});

const analyzerBase = {
    maxPagesPerSite: 3,
    checkBrokenLinks: true,
    maxLinksToCheckPerSite: 20,
    requestTimeoutSecs: 5,
    maxConcurrency: 3,
    userAgent: 'GuardTest/1.0',
} satisfies Partial<AnalyzerOptions>;

async function withAnalyzer<T>(options: Partial<AnalyzerOptions>, fn: (analyzer: SiteAnalyzer) => Promise<T>): Promise<T> {
    const analyzer = new SiteAnalyzer({ ...analyzerBase, ...options, requestQueue: await RequestQueue.open(`guard-${randomUUID()}`) } as AnalyzerOptions);
    analyzer.start();
    try {
        return await fn(analyzer);
    } finally {
        await analyzer.close();
    }
}

describe('SiteAnalyzer without a proxy: the crawler path', () => {
    it('a website whose name resolves to a private address is not requested, and is reported as not audited', async () => {
        // Control: with the unchecked resolver, the crawler really does audit the internal server.
        // It uses a different hostname on purpose. Node's keep-alive agent pools sockets by host and port, so a socket
        // the unchecked control opened would otherwise be reused by the guarded run without any DNS lookup. In
        // production every pooled socket was itself opened through the guarded lookup, so reuse cannot bypass it.
        const control = await connectionsDuring(() =>
            withAnalyzer({ networkGuard: unguarded }, async (a) => {
                const row = await a.analyze(targetFor(`http://intranet-control.example.com:${httpPort}`));
                expect(row.isReachable).toBe(true);
            }),
        );
        expect(control.error).toBeNull();
        expect(control.http).toBeGreaterThan(0);

        let row: Awaited<ReturnType<SiteAnalyzer['analyze']>> | null = null;
        const guarded = await connectionsDuring(() =>
            withAnalyzer({ networkGuard: guard }, async (a) => {
                row = await a.analyze(targetFor(`http://intranet.example.com:${httpPort}`));
            }),
        );
        expect(guarded.error).toBeNull();
        expect(guarded.http).toBe(0);
        expect(row).toMatchObject({
            isReachable: false,
            opportunityScore: 0,
            priorityTier: 'Low',
            errorMessage: 'Blocked: private or reserved network address (intranet.example.com resolves to 127.0.0.1)',
            pitchSummary: 'Not audited: the website resolves to a private or reserved network address, which the Actor never requests.',
        });
        expect(row!.issues.map((i) => i.code)).toEqual(['PRIVATE_ADDRESS']);
    });

    it('an https website resolving to a private address gets no connection, not even for the TLS protocol probe', async () => {
        const guarded = await connectionsDuring(() =>
            withAnalyzer({ networkGuard: guard }, async (a) => {
                const row = await a.analyze(targetFor(`https://secure-intranet.example.com:${tcpPort}`));
                expect(row.issues.map((i) => i.code)).toEqual(['PRIVATE_ADDRESS']);
            }),
        );
        expect(guarded.error).toBeNull();
        expect(guarded.tcp).toBe(0);
    });

    it('the default guard refuses a loopback IP literal, even when the input layer is bypassed', async () => {
        const guarded = await connectionsDuring(() =>
            withAnalyzer({}, async (a) => {
                const row = await a.analyze(targetFor(`http://127.0.0.1:${httpPort}`));
                expect(row.issues.map((i) => i.code)).toEqual(['PRIVATE_ADDRESS']);
                expect(row.opportunityScore).toBe(0);
            }),
        );
        expect(guarded.error).toBeNull();
        expect(guarded.http).toBe(0);
    });
});

describe('SiteAnalyzer through a proxy: redirects and links to private addresses', () => {
    let web: MockWeb;
    const privateHosts = /\/\/(169\.254\.169\.254|10\.0\.0\.5|\[fd00::1\]|127\.0\.0\.1)(:\d+)?\//;

    beforeAll(async () => {
        const txt = (body: string) => ({ status: 200, headers: { 'content-type': 'text/plain' }, body });
        web = await startMockWeb({
            'metadata-redirect.example.com': {
                '/robots.txt': txt('User-agent: *\nAllow: /\n'),
                '/': { status: 302, headers: { location: 'http://169.254.169.254/latest/meta-data/' }, body: '' },
            },
            'internal-links.example.com': {
                '/robots.txt': txt('User-agent: *\nAllow: /\n'),
                '/': {
                    body: page(
                        '<a href="/contact">Contact</a><a href="http://10.0.0.5/admin">Admin</a><a href="https://[fd00::1]/status">Status</a><a href="http://2130706433/x">Decimal</a>',
                    ),
                },
                '/contact': { body: page('<form action="/send"><input name="email"><textarea name="message"></textarea><button>Send</button></form>') },
            },
        });
    });

    afterAll(async () => {
        await web.close();
    });

    const viaProxy = (): Partial<AnalyzerOptions> => ({ proxyConfiguration: new ProxyConfiguration({ proxyUrls: [web.proxyUrl] }) });

    it('a redirect to the cloud metadata address is never followed', async () => {
        await withAnalyzer(viaProxy(), async (a) => {
            const row = await a.analyze(targetFor('http://metadata-redirect.example.com'));
            expect(row.issues.map((i) => i.code)).toEqual(['PRIVATE_ADDRESS']);
            expect(row.errorMessage).toBe('Blocked: private or reserved network address (169.254.169.254)');
        });
        expect(web.requests.filter((r) => r.url.includes('metadata-redirect.example.com/')).length).toBeGreaterThan(0);
        expect(web.requests.filter((r) => privateHosts.test(r.url))).toEqual([]);
    });

    it('links to private addresses are not checked, and the site is still audited normally', async () => {
        // Control: with the guard off, the same page's private links ARE requested through the proxy.
        await withAnalyzer({ ...viaProxy(), allowPrivateNetworks: true }, async (a) => {
            await a.analyze(targetFor('http://internal-links.example.com'));
        });
        expect(web.requests.filter((r) => privateHosts.test(r.url)).length).toBeGreaterThan(0);

        web.requests.length = 0;
        await withAnalyzer(viaProxy(), async (a) => {
            const row = await a.analyze(targetFor('http://internal-links.example.com'));
            expect(row).toMatchObject({ isReachable: true, hasContactForm: true, brokenLinksCount: 0 });
        });
        expect(web.requests.some((r) => r.url === 'http://internal-links.example.com/contact')).toBe(true);
        expect(web.requests.filter((r) => privateHosts.test(r.url))).toEqual([]);
    });
});
