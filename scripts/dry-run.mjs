#!/usr/bin/env node
/**
 * Offline dry run of the COMPILED Actor (dist/main.js).
 *
 * Starts a local virtual-host forward proxy that serves realistic sites by hostname (no DNS / internet needed),
 * runs the Actor against them through `proxyConfiguration.proxyUrls`, validates every dataset row against
 * .actor/dataset_schema.json and checks the key V2 behaviours (strict host isolation, lead extraction, ad pixels,
 * robots/sitemap, graceful down/blocked handling).
 *
 *   npm run build && node scripts/dry-run.mjs                    # full dry run
 *   node scripts/dry-run.mjs --ppe-budget 2                      # also simulate a $2 Pay-Per-Event limit
 *   node scripts/dry-run.mjs --mode ecommerce                    # score in another businessMode
 */
import { spawn } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { Ajv } from 'ajv';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const argValue = (name, fallback) => {
    const i = args.indexOf(name);
    return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};
const ppeBudget = argValue('--ppe-budget', null);
const businessMode = argValue('--mode', 'local-service');
const fixture = (name) => readFileSync(join(root, 'tests', 'fixtures', name), 'utf8');

if (!existsSync(join(root, 'dist', 'main.js'))) {
    console.error('dist/main.js not found: run `npm run build` first.');
    process.exit(1);
}

// ------------------------------------------------------------------------------------------------ mock web
const page = (body, head = '<meta name="viewport" content="width=device-width"><title>CERN</title>') => `<!DOCTYPE html><html><head>${head}</head><body>${body}</body></html>`;
const wordpress = (body) => page(`${body}<footer>© 2026 CERN</footer>`, '<meta name="generator" content="WordPress 6.6"><title>CERN</title>');

const SITES = {
    // Subdomain-isolation regression: info.cern.ch links to other CERN hosts that run WordPress with a © 2026 footer.
    'info.cern.ch': {
        '/': {
            body: `<html><head><title>http://info.cern.ch</title></head><body><header><h1>http://info.cern.ch - home of the first website</h1></header>
                <ul><li><a href="/hypertext/WWW/TheProject.html">About the project</a></li><li><a href="http://home.cern/about">Learn about CERN</a></li>
                <li><a href="http://blog.cern.ch/contact-us">Contact the CERN blog</a></li><li><a href="http://cern.ch/services">CERN services</a></li></ul></body></html>`,
        },
        '/hypertext/WWW/TheProject.html': { body: '<html><body><h1>World Wide Web</h1><p>The WorldWideWeb (W3) is a wide-area hypermedia information retrieval initiative.</p></body></html>' },
    },
    'home.cern': { '/about': { body: wordpress('<h1>About CERN</h1><a href="mailto:press@home.cern">press</a>') } },
    'blog.cern.ch': { '/contact-us': { body: wordpress('<form><input name="name"><input type="email" name="email"><textarea name="message"></textarea></form>') } },
    'cern.ch': { '/services': { body: wordpress('<h1>Services</h1>') } },
    // Rich local business: JSON-LD, ad pixels, GTM, visible + junk emails, phones + noise, robots.txt with Sitemap:.
    'lonestarplumbing.com': {
        '/': { body: fixture('rich-local-business.html'), headers: { server: 'nginx', 'x-powered-by': 'PHP/8.1' } },
        '/contact-us/': { body: fixture('rich-contact.html') },
        '/get-a-quote/': { body: fixture('rich-quote.html') },
        '/about/': { body: fixture('rich-about.html') },
        '/robots.txt': { body: 'User-agent: *\nDisallow: /wp-admin/\nSitemap: http://lonestarplumbing.com/sitemap_index.xml\n', headers: { 'content-type': 'text/plain' } },
    },
    // A modern WordPress site (Calendly, Intercom, CF7 quote form, GA4).
    'acmeplumbing.com': {
        '/': { body: fixture('modern-site.html') },
        '/contact/': { body: fixture('contact-page.html') },
        '/robots.txt': { body: 'User-agent: *\nAllow: /\n', headers: { 'content-type': 'text/plain' } },
        '/sitemap.xml': { body: '<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>http://acmeplumbing.com/</loc></url></urlset>', headers: { 'content-type': 'application/xml' } },
    },
    // Robots-blocked site: the Actor must not request its homepage at all.
    'robots-blocked.example.com': {
        '/robots.txt': { body: 'User-agent: *\nDisallow: /\n', headers: { 'content-type': 'text/plain' } },
        '/': { body: '<html><body>Must never be requested</body></html>' },
    },
    'down-hvac.com': { '/': { status: 503, body: 'Service Unavailable' } },
    'guarded-dental.com': { '/': { status: 403, body: 'Forbidden' } },
};

const requests = [];
const server = createServer((req, res) => {
    let url;
    try {
        url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'unknown'}`);
    } catch {
        res.writeHead(400).end();
        return;
    }
    requests.push({ method: req.method, url: url.toString(), userAgent: req.headers['user-agent'] });
    const site = SITES[url.hostname];
    if (!site) {
        res.writeHead(502, { 'content-type': 'text/plain' }).end('unknown upstream host');
        return;
    }
    const route = site[url.pathname + url.search] ?? site[url.pathname] ?? { status: 404, body: '<!DOCTYPE html><html><body>Not found</body></html>' };
    res.writeHead(route.status ?? 200, { 'content-type': 'text/html; charset=utf-8', ...route.headers });
    res.end(req.method === 'HEAD' ? undefined : (route.body ?? ''));
});
server.on('connect', (_req, socket) => socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n')); // no TLS upstreams in the mock
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const proxyUrl = `http://127.0.0.1:${server.address().port}`;

// ------------------------------------------------------------------------------------------------ run Actor
const storage = join(root, 'storage', 'dry-run');
rmSync(storage, { recursive: true, force: true });
mkdirSync(join(storage, 'key_value_stores', 'default'), { recursive: true });
const websites = [
    'http://info.cern.ch',
    'http://lonestarplumbing.com',
    'http://acmeplumbing.com',
    'http://down-hvac.com',
    'http://guarded-dental.com',
    'http://robots-blocked.example.com',
    // Private and reserved addresses: skipped at input, never requested, never charged.
    'http://169.254.169.254/latest/meta-data/',
    '127.0.0.1:8080',
    'http://www.info.cern.ch/', // duplicate host of info.cern.ch (www. ignored)
    'not a url',
];
writeFileSync(
    join(storage, 'key_value_stores', 'default', 'INPUT.json'),
    JSON.stringify({ websites, businessMode, maxPagesPerSite: 5, maxLinksToCheckPerSite: 20, requestTimeoutSecs: 10, maxConcurrency: 4, proxyConfiguration: { proxyUrls: [proxyUrl] } }),
);

const env = { ...process.env, CRAWLEE_STORAGE_DIR: storage, CRAWLEE_PURGE_ON_START: 'false' };
if (ppeBudget) Object.assign(env, { ACTOR_TEST_PAY_PER_EVENT: 'true', ACTOR_USE_CHARGING_LOG_DATASET: 'true', ACTOR_MAX_TOTAL_CHARGE_USD: String(ppeBudget) });

const started = Date.now();
const exitCode = await new Promise((resolve) => {
    const child = spawn(process.execPath, ['dist/main.js'], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
    const relay = (chunk) => {
        for (const line of String(chunk).split('\n')) if (line.trim() && !/Final request statistics|Error analysis|System info/.test(line)) console.log(`  | ${line}`);
    };
    child.stdout.on('data', relay);
    child.stderr.on('data', relay);
    child.on('close', resolve);
});
const seconds = ((Date.now() - started) / 1000).toFixed(1);
server.close();

// ------------------------------------------------------------------------------------------------ verify
const readDataset = (name) => {
    const dir = join(storage, 'datasets', name);
    if (!existsSync(dir)) return [];
    return readdirSync(dir)
        .filter((f) => f.endsWith('.json'))
        .sort()
        .map((f) => JSON.parse(readFileSync(join(dir, f), 'utf8')));
};
const rows = readDataset('default');
const schema = JSON.parse(readFileSync(join(root, '.actor', 'dataset_schema.json'), 'utf8'));
const validate = new Ajv({ allErrors: true, strict: false }).compile(schema.fields);
const failures = [];
const check = (ok, message) => {
    if (!ok) failures.push(message);
};

console.log(`\n=== exit code ${exitCode} in ${seconds}s — ${rows.length} dataset row(s), businessMode=${businessMode}${ppeBudget ? `, PPE budget $${ppeBudget}` : ''}`);
for (const row of rows) {
    console.log(`${String(row.opportunityScore).padStart(3)} ${row.priorityTier.padEnd(6)} ${row.domain.padEnd(22)} ${row.pitchSummary}`);
    if (!validate(row)) failures.push(`${row.domain}: schema errors ${JSON.stringify(validate.errors)}`);
}
check(exitCode === 0, `Actor exit code ${exitCode}`);

if (ppeBudget) {
    const charges = readDataset('charging_log');
    console.log(`=== charging log: ${charges.length} event(s): ${[...new Set(charges.map((c) => c.eventName))].join(', ')}`);
    check(rows.length === Number(ppeBudget), `expected ${ppeBudget} rows under a $${ppeBudget} budget (local price $1/event), got ${rows.length}`);
    check(charges.length === rows.length, `charged ${charges.length} events for ${rows.length} rows`);
} else {
    const by = Object.fromEntries(rows.map((r) => [r.domain, r]));
    check(rows.length === 6, `expected 6 rows (duplicate, invalid and private inputs skipped), got ${rows.length}`);
    check(!requests.some((r) => /\/\/(169\.254\.169\.254|127\.0\.0\.1)[:/]/.test(r.url)), 'a private address was requested');
    const identified = requests.filter((r) => r.userAgent !== undefined);
    check(identified.length === requests.length && identified.every((r) => r.userAgent.startsWith('WebsiteOpportunityFinder/')), 'not every request carried the identifying User-Agent');
    check(requests.filter((r) => r.url.includes('robots-blocked.example.com') && !r.url.endsWith('/robots.txt')).length === 0, 'the robots-blocked homepage was requested');
    check(by['robots-blocked.example.com']?.robotsStatus === 'blocked' && by['robots-blocked.example.com']?.opportunityScore === 0, 'robots-blocked site not reported as blocked');
    const cern = by['info.cern.ch'];
    check(cern && cern.analyzedPages.every((u) => new URL(u).hostname === 'info.cern.ch'), 'info.cern.ch crawled another host');
    check(cern && cern.detectedPlatform === 'Custom/Unknown' && cern.copyrightYear === null, 'info.cern.ch inherited CMS/copyright from another host');
    check(requests.filter((r) => /\/\/(home\.cern|blog\.cern\.ch|cern\.ch)\//.test(r.url) && !r.url.endsWith('/robots.txt')).every((r) => r.method === 'HEAD'), 'another CERN host was crawled with GET');
    const rich = by['lonestarplumbing.com'];
    check(rich && rich.businessName === 'Lone Star Plumbing Co.', 'rich site: businessName');
    check(rich && rich.contactEmails.startsWith('service@lonestarplumbing.com') && !/example\.com|sentry|2x\.png/.test(rich.contactEmails), 'rich site: emails');
    check(rich && rich.isRunningAds && rich.adPixels.includes('Google Ads') && rich.adPixels.includes('Meta Pixel'), 'rich site: ad pixels');
    check(rich && rich.hasRobotsTxt === true && rich.hasSitemapXml === true, 'rich site: robots.txt / Sitemap directive');
    check(rich && rich.issues.some((i) => i.code === 'WASTED_AD_SPEND' || businessMode === 'ecommerce'), 'rich site: WASTED_AD_SPEND');
    check(by['down-hvac.com']?.httpStatus === 503 && by['down-hvac.com']?.opportunityScore === 35, 'down site handling');
    check(by['guarded-dental.com']?.issues[0]?.code === 'ACCESS_BLOCKED', 'blocked site handling');
}
writeFileSync(join(storage, 'dry-run-rows.json'), JSON.stringify(rows, null, 2));

if (failures.length > 0) {
    console.error(`\nDRY RUN FAILED:\n - ${failures.join('\n - ')}`);
    process.exit(1);
}
console.log(`\nDRY RUN PASSED — all rows match .actor/dataset_schema.json (rows saved to storage/dry-run/dry-run-rows.json)`);
