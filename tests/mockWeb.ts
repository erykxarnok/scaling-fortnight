/**
 * A tiny forward HTTP proxy that serves fixture sites by hostname, so end-to-end tests can crawl
 * realistic hosts (info.cern.ch, home.cern, blog.cern.ch...) without DNS or internet access.
 * Unknown hosts answer 502 (like a dead upstream); CONNECT (HTTPS) is recorded, then refused.
 */
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface MockRoute {
    status?: number;
    body?: string;
    headers?: Record<string, string>;
    delayMs?: number;
}

/** path (+ optional query) -> route */
export type MockSite = Record<string, MockRoute>;

export interface MockWeb {
    proxyUrl: string;
    /** Every request the mock received, with the User-Agent header it carried. */
    requests: Array<{ method: string; url: string; userAgent: string | undefined }>;
    close(): Promise<void>;
}

export async function startMockWeb(sites: Record<string, MockSite>): Promise<MockWeb> {
    const requests: MockWeb['requests'] = [];
    const server = createServer((req, res) => {
        let url: URL;
        try {
            url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'unknown'}`);
        } catch {
            res.writeHead(400).end();
            return;
        }
        requests.push({ method: req.method ?? 'GET', url: url.toString(), userAgent: req.headers['user-agent'] });
        const site = sites[url.hostname];
        if (!site) {
            res.writeHead(502, { 'content-type': 'text/plain' }).end('unknown upstream host');
            return;
        }
        const route = site[url.pathname + url.search] ?? site[url.pathname] ?? { status: 404, body: '<!DOCTYPE html><html><body>Not found</body></html>' };
        const send = (): void => {
            res.writeHead(route.status ?? 200, { 'content-type': 'text/html; charset=utf-8', ...route.headers });
            res.end(req.method === 'HEAD' ? undefined : (route.body ?? ''));
        };
        if (route.delayMs) setTimeout(send, route.delayMs);
        else send();
    });
    server.on('connect', (req, socket) => {
        requests.push({ method: 'CONNECT', url: `https://${req.url ?? ''}/`, userAgent: req.headers['user-agent'] });
        socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    return {
        proxyUrl: `http://127.0.0.1:${port}`,
        requests,
        close: async () => {
            server.closeAllConnections();
            await new Promise((resolve) => server.close(resolve));
        },
    };
}
