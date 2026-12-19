# Website Opportunity Finder

**Turn a list of business websites into a ranked, evidence-backed prospect list for your agency, complete with business names, emails, phones, social profiles and paid-ad signals.**

Website Opportunity Finder audits each website you give it: the homepage plus up to 14 high-signal pages on **the same host** (Contact, Quote/Estimate, Demo, Booking, Services, About). It checks for observable technical, conversion, SEO and advertising gaps, verifies broken links, and fetches `robots.txt`, `sitemap.xml` and the site's Google Tag Manager container in parallel. Each site gets a **niche-aware Opportunity Score (0–100)**, a **priority tier**, **recommended services** and a **one-sentence pitch**, ready for Google Sheets, a CRM or a cold-email tool.

Every finding comes with **evidence**: the exact URL, the missing element, or the HTTP status. The Actor never guesses at intent or invents problems. It is **HTTP-only** (no headless browser), so it runs in 512 MB–1 GB of memory at a very low compute cost.

This project is licensed under the **Apache License, Version 2.0** (see `LICENSE` and `NOTICE`). Please read [Responsible use and personal data](#responsible-use-and-personal-data) before you run the Actor on a list of websites.

### What's new in this release (open-source readiness)

* **robots.txt is enforced by default.** Every request is checked against the site's robots.txt before it is made, and a disallowed site, page, redirect or link is not requested. See [Crawler etiquette](#crawler-etiquette-robotstxt-and-user-agent).
* **An identifying User-Agent.** The crawler announces itself with `WebsiteOpportunityFinder/2.0 (+project URL)`, and you can set your own contact URL.
* **Apache-2.0 licence, with a NOTICE file** for third-party attribution. The GPL-3.0 package that came in through the all-in-one `crawlee` package is removed.
* **Continuous integration** on every pull request: typecheck, build, tests, offline dry runs, a production dependency audit gate, and a Docker build.
* **Community files:** security policy, contributing guide, code of conduct, issue and pull request templates, code owners and Dependabot.

### What's new in V2

* **Strict host isolation.** `info.cern.ch` is never mixed up with `home.cern` or `blog.cern.ch`. Only `host` and `www.host` count as the same site, and every row reports its `hostname`, `rootDomain` and `domain`.
* **Deeper detection.** HTTP response headers are now part of detection, alongside the generator tag, scripts, iframes and inline code. It recognizes 20 platforms (including HubSpot CMS, Framer, Next.js, Ghost, Magento and Carrd), 25 chat widgets including HubSpot Conversations and WhatsApp, 30+ booking tools including Chili Piper and SavvyCal, and 25+ embedded form tools such as HubSpot Forms, Typeform, Tally, Gravity Forms and Jobber or ServiceTitan request widgets.
* **Lead data.** Business name, category and address come from JSON-LD. Up to 5 clean emails are collected from `mailto:`, JSON-LD, Cloudflare-protected links and visible text, with junk filtered out. Up to 5 validated phone numbers are formatted internationally. Official Facebook, Instagram, LinkedIn, X, YouTube and TikTok profiles are extracted, ignoring share buttons and builder placeholders.
* **Paid-ads intelligence.** Google Ads, Meta, TikTok, LinkedIn, Microsoft (Bing) UET, Pinterest, Snap, X and Reddit pixels are detected, including ones configured only inside the **GTM container**. Sites that run ads on top of conversion gaps get a dedicated **wasted ad spend** issue.
* **Technical SEO hygiene.** `robots.txt` (including `Sitemap:` directives and "block all crawlers"), `sitemap.xml`, canonical tag, `noindex`, HSTS, HTML size and images missing alt text.
* **`businessMode`.** Scoring is tailored to local service, e-commerce, B2B/SaaS or general lists, and every row gets a deterministic `recommendedServices` column.

---

## Who it's for

| You are… | Use it to… |
| --- | --- |
| **Web design / development agency** | Find businesses with no HTTPS, no mobile viewport, an outdated © footer or a site that's down, then pitch a redesign. |
| **CRO / lead-gen agency** | Find sites with no quote, contact or demo form, no online booking, no live chat or no click-to-call. |
| **SEO agency** | Spot `noindex` homepages, `robots.txt` that blocks Google, missing sitemaps, schema, titles, meta descriptions, H1s and alt text, plus broken links. |
| **PPC / paid-social agency** | Filter on `isRunningAds` to find businesses already spending on Google, Meta or TikTok. `WASTED_AD_SPEND` flags the ones sending that traffic to a weak site. |
| **Sales / SDR teams** | Get the business name, emails, phones and social profiles, plus a factual one-line `pitchSummary` per prospect. |

---

## Business modes (`businessMode`)

| Mode | For | What it values |
| --- | --- | --- |
| `local-service` *(default)* | Plumbers, HVAC, dentists, clinics, lawyers, contractors | Quote forms, online booking, click-to-call, mobile UX, LocalBusiness schema |
| `ecommerce` | Online stores & D2C brands | HTTPS, mobile, speed, analytics and ad pixels, SEO, broken links, live chat. **Never** penalizes missing appointment booking or quote forms. |
| `b2b-saas` | Software & B2B companies | Demo and contact forms, live chat or a meeting scheduler, SEO and schema, analytics, speed. **Never** penalizes a missing phone number or click-to-call. |
| `general` | Mixed lists | A balanced technical, SEO and conversion audit |

---

## What it checks

| Area | Signals (all observable in HTML or HTTP headers) |
| --- | --- |
| **Reachability** | `isReachable`, `httpStatus`, `finalUrl` (after redirects), `responseTimeMs`, plus a clear `errorMessage` (DNS failure, refused connection, SSL certificate error, timeout…). |
| **Security** | `usesHttps`, `hasHsts` (`Strict-Transport-Security` on an HTTPS homepage). If HTTPS fails (e.g. an expired certificate) and plain HTTP works, the reason is kept as evidence. |
| **Business identity** | `businessName` (JSON-LD `name`, then `og:site_name`, then a cleaned `<title>`), `businessCategory` (e.g. `Plumber`, `Dentist`), `businessAddress`, `hasSchemaMarkup`, `schemaTypes`. `@graph`, arrays, nested nodes and microdata are all handled. |
| **Contact details** | `contactEmails`: up to 5, the site's own domain first, from `mailto:`, JSON-LD, Cloudflare email protection and visible text. Asset names (`logo@2x.png`), placeholders (`example.com`), vendor addresses (Sentry, Wix, W3C…) and `noreply@` are filtered out. `contactPhones`: up to 5 from `tel:` links, JSON-LD, WhatsApp links and visible text. They are validated against the site's country and formatted like `+1 512 555 0100`. IDs, timestamps, dates, fax lines and 15+ digit strings are rejected. |
| **Social profiles** | `facebookUrl`, `instagramUrl`, `linkedinUrl`, `twitterUrl` (X), `youtubeUrl`, `tiktokUrl`, `socialProfilesCount`. JSON-LD `sameAs` is preferred. Share, intent, plugin, post and video links are ignored, and so are builder placeholders like `facebook.com/wix`. |
| **Lead capture** | `hasContactForm`, `hasQuoteForm`, `hasDemoForm`, `formProviders`. Embedded tools count even without a native `<form>`: HubSpot, Typeform, Jotform, Tally, Gravity Forms, WPForms, Contact Form 7, Formspree, Paperform, Wufoo, Marketo, LeadConnector, plus Calendly, Jobber, ServiceTitan and Housecall Pro request widgets. Search, login and newsletter-only forms are ignored. |
| **Online booking** | `hasOnlineBooking`, `bookingProviders`: Calendly, Acuity, Square Appointments, ServiceTitan, Housecall Pro, Jobber, Vagaro, Fresha, Mindbody, Setmore, Booksy, OpenTable, Resy, SimplyBook, Zocdoc, Jane App, Cal.com, Chili Piper, SavvyCal, HubSpot Meetings and more. |
| **Live chat** | `hasLiveChat`, `chatProviders`: HubSpot Conversations, Intercom, Drift, Crisp, Tawk.to, LiveChat, Zendesk, Tidio, Podium, Birdeye, Olark, Freshchat, Gorgias, WhatsApp, Messenger, LeadConnector, Qualified and more. |
| **Paid ads** | `isRunningAds`, `adPixels`: Google Ads, Meta Pixel, TikTok Pixel, LinkedIn Insight Tag, Microsoft Ads (UET), Pinterest Tag, Snap, X and Reddit pixels. They are found in page scripts **and** inside the published Google Tag Manager container. |
| **Analytics** | `hasAnalytics`, `analyticsProviders`: GA4, Google Tag Manager, Universal Analytics, Microsoft Clarity, Hotjar, HubSpot, Plausible, Matomo, Fathom, Adobe, Segment, Mixpanel, Heap, Amplitude, PostHog. |
| **Technical SEO** | `hasTitle`, `hasMetaDescription`, `hasH1`, `hasOpenGraph`, `hasFavicon`, `hasCanonicalTag`, `homepageNoindex`, `hasRobotsTxt`, `hasSitemapXml` (true if `/sitemap.xml` is a real sitemap **or** `robots.txt` declares `Sitemap:`), `sitemapUrl`, `robotsBlocksAll` (the homepage is disallowed for `*`), `robotsStatus`, `pagesSkippedByRobots`, `linksSkippedByRobots`, `htmlSizeKb`, `imagesTotal`, `imagesMissingAlt`. |
| **Broken links** | `brokenLinksCount`, plus `brokenLinks[]` entries of `{ url, status, foundOnPage }` for 404, 410, 5xx, DNS failures and refused connections. |
| **Platform & stack** | `detectedPlatform`: WordPress, Wix, Squarespace, Shopify, Webflow, HubSpot CMS, Framer, Duda, GoDaddy, Weebly, Carrd, Ghost, BigCommerce, Magento, Joomla, Drupal, Craft CMS, Next.js, Nuxt, Gatsby or `Custom/Unknown`. The generator tag and response headers win over markup hints. `techStack` lists hosting, CDN and framework hints (Cloudflare, Vercel, Netlify, WP Engine, Nginx, PHP, jQuery, Elementor…). |
| **Freshness** | `copyrightYear`, `outdatedCopyright` (older than current year − 2). |

### Strict host isolation (V2 fix)

The crawl is locked to the **exact host of the final homepage**: `example.com` and `www.example.com` are the same site, and every other subdomain is a different site. A link from `info.cern.ch` to `home.cern` or `blog.cern.ch` is never crawled, and its CMS, copyright, emails or forms are never mixed in. At most, such a link is broken-link checked. Inputs are deduplicated by host too, so `blog.example.com` and `example.com` are separate rows (`www.` duplicates are skipped).

### How pages are chosen

1. The homepage. A bare domain is tried as `https://` first. If DNS fails the Actor tries `www.`, and if HTTPS fails it tries `http://`.
2. Then up to `maxPagesPerSite − 1` same-host pages linked from the homepage, picked in rotation: **Contact → Quote / Demo / Pricing → Booking → Services → About**.
3. **robots.txt is read first.** Every later request (the sitemap, the tag manager container, redirects and link checks) is checked against it. Once the homepage is parsed, `sitemap.xml` and the GTM container are fetched in parallel (5 s timeout each), and the homepage's broken-link checks run (6 s timeout each).

### Broken-link checking that doesn't cry wolf

* Each link gets a fast `HEAD` request first. Anything that isn't a clean 2xx/3xx is **re-verified with `GET`**.
* Links are only reported on hard evidence: **404, 410, 5xx, DNS failure or connection refused**. 401, 403, 429, 999, Cloudflare challenges and timeouts are never reported as broken.
* Social and review sites that block bots (Facebook, Instagram, LinkedIn, X, TikTok, YouTube, Yelp, Google…) are skipped. Internal links go first, and the total is capped by `maxLinksToCheckPerSite`.

---

## Crawler etiquette: robots.txt and User-Agent

The Actor is designed to be a polite crawler that announces who it is. Both behaviours are on by default.

* **Every request is checked first.** That covers the homepage, the `www.` and HTTP fallbacks, each internal page, each redirect hop, each broken-link check, `sitemap.xml` and the tag manager container. A request that robots.txt forbids is never made.
* **Rules are matched for the product token `WebsiteOpportunityFinder`**, falling back to the `*` group, as RFC 9309 describes. A group written for our token replaces the `*` group for us. Site operators can target the crawler by name:

  ```
  User-agent: WebsiteOpportunityFinder
  Disallow: /
  ```

* **Redirects are checked hop by hop.** The HTTP client never follows a redirect on its own. Each target is checked before it is requested, so a redirect into a forbidden path is never requested. Redirect chains are capped at five hops.
* **Status handling follows RFC 9309 section 2.3.1.** A 404 or 410 means there are no restrictions, and so does any other 4xx such as 401 or 403, where the site's own response then decides. A 429 is treated as a server problem, which is stricter than the RFC. robots.txt is read once per host per run.
* **The User-Agent identifies the crawler.** The default is `WebsiteOpportunityFinder/2.0 (+https://github.com/erykxarnok/scaling-fortnight)`. Set `userAgent` to a value with a URL or contact address you control. It is sanitized to printable ASCII. Changing it does not change which robots.txt rules apply, because those always use the product token.
* **Turning enforcement off** (`respectRobotsTxt: false`) audits disallowed sites anyway. Every row then records `robotsStatus = not-enforced`, and the run logs a warning. Use it only for sites you own or are permitted to audit.
* **Private networks are never requested.** See [Network safety](#network-safety-private-addresses).
* **Not implemented yet:** `Crawl-delay` is not honoured. Request volume is bounded per site and by `maxConcurrency`. See Limitations for the browser-like headers that remain.

### Network safety: private addresses

The Actor only requests public internet addresses. That matters because the URLs it fetches come from its input and from the pages it reads, and a hostile page could otherwise point it at internal services.

* **Input.** Loopback, private, link-local (including the cloud metadata address `169.254.169.254`) and other reserved IP addresses, and `localhost` names, are skipped with a warning. They are never requested and never charged. Encoded forms such as `http://2130706433/` (decimal) or `http://[::ffff:127.0.0.1]/` are recognized.
* **Every request.** The same check runs before each request: pages, every redirect hop, broken-link checks, robots.txt, `sitemap.xml` and the tag manager container. A redirect or a link to a private address is never followed.
* **DNS, at connection time (no proxy).** Every address a hostname resolves to is checked when the connection is opened, including for the TLS protocol negotiation that precedes https requests. A name that resolves to a private address, or that changes its answer between lookups (DNS rebinding), is refused before a socket is opened. If any address in the answer is private, the name is refused.
* **With a proxy**, the proxy resolves hostnames in its own network, so only the IP-literal and `localhost` checks apply. Names that resolve to private addresses are then the proxy's responsibility.

A website whose hostname resolves to a private address gets a row with the issue `PRIVATE_ADDRESS`, a score of **0** and the pitch "Not audited". It is charged like other not-audited rows. The blocked ranges are listed in `src/crawl/networkGuard.ts`, and include IPv4 and IPv6 private, loopback, link-local, carrier-grade NAT, documentation, benchmarking, multicast and reserved ranges, plus IPv4 addresses embedded in IPv6 (mapped, NAT64 and 6to4).

Every row records what robots.txt decided, in `robotsStatus`:

| `robotsStatus` | Meaning | Audited? | Score |
| --- | --- | --- | --- |
| `allowed` | robots.txt allows the homepage, or there is no robots.txt | yes | scored |
| `blocked` | robots.txt disallows the homepage | no | 0, issue `ROBOTS_BLOCKED` |
| `unreachable` | robots.txt returned a server error (5xx or 429), timed out, or its redirects looped | no | 0, issue `ROBOTS_UNREACHABLE` |
| `host-unreachable` | the host refused the connection, did not resolve, or failed the TLS handshake | the request reports the real error | scored as unreachable (+35) |
| `not-enforced` | `respectRobotsTxt` is `false` | yes | scored |

**Disallowed pages are skipped, not failed.** Internal pages that robots.txt forbids are never requested and are counted in `pagesSkippedByRobots`. Links it forbids are not checked and are counted in `linksSkippedByRobots`. Absence-based findings such as "no contact form" then cover only the pages that were analyzed, and `analysisNotes` says so.

---

## Opportunity Score

The score is deterministic and transparent. Each point comes from an `issues[]` entry together with its evidence, and the total is capped at **100**. A dash means the finding is not an issue in that mode.

| Finding | local-service | ecommerce | b2b-saas | general |
| --- | :---: | :---: | :---: | :---: |
| Homepage unreachable / HTTP 4xx-5xx / DNS or SSL failure | +35 | +35 | +35 | +35 |
| **Running ads to a site with serious gaps** (bonus) | +10 | +10 | +10 | +10 |
| Not using HTTPS | +20 | +25 | +20 | +20 |
| No mobile viewport tag | +20 | +20 | +15 | +20 |
| No contact form (native or embedded) | +15 | +5 | +15 | +15 |
| No quote / estimate form | +15 | — | — | +5 |
| No demo / sales request form | — | — | +15 | — |
| No online booking | +15 | — | — | +5 |
| No live chat | — | +10 | — | +5 |
| No live chat **and** no meeting scheduler | — | — | +10 | — |
| No click-to-call (`tel:`) link | +10 | — | — | +5 |
| Broken links (1-2) | +10 | +10 | +10 | +10 |
| Broken links (3+) | +15 | +15 | +15 | +15 |
| Homepage slower than 3 s | +10 | +15 | +10 | +10 |
| Footer © older than current year − 2 | +10 | +5 | +5 | +10 |
| Homepage set to `noindex` | +10 | +10 | +10 | +10 |
| `robots.txt` disallows the homepage for all crawlers (only reachable with `respectRobotsTxt` set to `false`, because otherwise the site is not audited) | +10 | +10 | +10 | +10 |
| Missing `<title>` / meta description / `<h1>` (each) | +5 | +5 | +5 | +5 |
| … capped at | +10 | +15 | +10 | +10 |
| No LocalBusiness schema | +10 | — | — | — |
| No structured data at all | — | +5 | +5 | +5 |
| No XML sitemap | +5 | +5 | +5 | +5 |
| Images missing alt text (≥3 and ≥25%) | — | +5 | — | +5 |
| No analytics / tracking at all | +5 | +10 | +10 | +5 |
| No retargeting / ad pixels | — | +5 | — | — |

**`WASTED_AD_SPEND`** ("Running paid ads to a site with conversion/technical gaps") is added when `isRunningAds` is true **and** at least one of these gaps is present:

* no mobile viewport tag
* no HTTPS
* a homepage slower than 3 s
* 3+ broken links
* no contact or quote form (local-service)
* no contact or demo form (b2b-saas)
* no contact form (general)

The issue's evidence names the pixels and the gaps.

| Score | `priorityTier` |
| --- | --- |
| 70–100 | **High** |
| 40–69 | **Medium** |
| 0–39 | **Low** |

**Unknowns are never scored.** A `robots.txt` or `sitemap.xml` that timed out or was blocked is reported as `null`, not `false`. Unreachable sites score +35 for that finding only. Sites that block bots (homepage returns 401, 403 or 429) are labeled `ACCESS_BLOCKED` and scored **0**; they are never reported as down. Sites that robots.txt forbids, or whose robots.txt cannot be fetched, are labeled `ROBOTS_BLOCKED` or `ROBOTS_UNREACHABLE`, are not audited, and score **0**. Sites on private or reserved addresses are labeled `PRIVATE_ADDRESS`, are not audited, and score **0**.

### Recommended services

`recommendedServices` maps the detected issues to agency offers, strongest first:

| Offer | Issues it addresses |
| --- | --- |
| Website Recovery & Hosting | Site unreachable |
| Ad Landing Page CRO | Wasted ad spend |
| Website Redesign | No mobile viewport, outdated footer |
| HTTPS & Security Setup | No HTTPS |
| Conversion Rate Optimization | No contact, quote or demo form; no click-to-call |
| Booking & Lead Automation | No online booking, no live chat, no chat or scheduler |
| Local SEO | No LocalBusiness schema; missing title, meta or H1 (local-service) |
| Technical SEO | Broken links, no sitemap, `noindex`, `robots.txt` blocking, no schema |
| On-Page SEO | Missing title, meta or H1 (other modes); images missing alt text |
| Speed Optimization | Slow homepage |
| Analytics & Tracking Setup | No analytics |
| Paid Ads & Retargeting | No ad pixels (ecommerce) |

Example `pitchSummary` values:

* `Medium-priority local business ad landing-page CRO lead: running paid ads (Google Ads, Meta Pixel) to a site with no mobile viewport tag and a slow homepage (4.2s).`
* `High-priority local business redesign/CRO lead: missing HTTPS, no mobile viewport tag, no contact or quote form, no online booking, and 3 broken links found.`
* `Low-priority e-commerce CRO/conversion lead: no live chat.`
* `Low-priority B2B SEO lead: missing meta description and no XML sitemap.`
* `Low-priority site-recovery lead: homepage is unreachable (HTTP 503).`

---

## Input

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `websites` | array of strings | (required) | URLs or bare domains, e.g. `https://example.com`, `myhvacshop.com`. Deduplicated by host. |
| `startUrls` | request list | `[]` | Optional. Extra URLs, or a remote text file with one URL per line. Merged with `websites`. |
| `businessMode` | `local-service` \| `ecommerce` \| `b2b-saas` \| `general` | `local-service` | Business type used for scoring, recommended services and the pitch. |
| `maxPagesPerSite` | integer 1–15 | `5` | Pages inspected per site, including the homepage. |
| `checkBrokenLinks` | boolean | `true` | Verify links for 404/410/5xx/DNS failures. |
| `maxLinksToCheckPerSite` | integer 0–50 | `20` | Cap on links verified per site. |
| `requestTimeoutSecs` | integer 5–60 | `15` | Page request timeout. Side checks use at most 5 s and link checks at most 6 s. |
| `maxConcurrency` | integer 1–30 | `10` | Websites analyzed in parallel. |
| `proxyConfiguration` | proxy | `{ "useApifyProxy": false }` | Optional Apify Proxy or custom proxies for sites that block datacenter IPs. Applies to every request, including side checks. |
| `respectRobotsTxt` | boolean | `true` | Enforce robots.txt for every request. Set it to `false` only for sites you own or are permitted to audit. Each row then records `robotsStatus = not-enforced`. Only the JSON value `false` turns enforcement off. |
| `userAgent` | string | `WebsiteOpportunityFinder/2.0 (+https://github.com/erykxarnok/scaling-fortnight)` | The identifying User-Agent header. Include a URL or contact address you control. It does not change which robots.txt rules apply. |

```json
{
    "websites": ["https://www.example.com", "myhvacshop.com", "joesplumbing.net"],
    "businessMode": "local-service",
    "maxPagesPerSite": 5,
    "checkBrokenLinks": true,
    "maxLinksToCheckPerSite": 20,
    "requestTimeoutSecs": 15,
    "maxConcurrency": 10,
    "proxyConfiguration": { "useApifyProxy": false },
    "respectRobotsTxt": true,
    "userAgent": "AgencyAudit-Bot/1.0 (+https://example.org/bot; audits@example.org)"
}
```

## Output

The Actor pushes one flat, CSV-friendly row per website. Lists such as `adPixels` or `contactEmails` are comma-joined strings, and `topIssues` is semicolon-separated. The detailed `issues`, `brokenLinks` and `analyzedPages` arrays are included for JSON users.

The Apify Console has five views:

| View | Columns |
| --- | --- |
| **Opportunities overview** | domain, businessName, opportunityScore, priorityTier, isRunningAds, recommendedServices, pitchSummary, contactEmails, contactPhones, detectedPlatform, topIssues |
| **Lead & contact details** | businessName, domain, businessCategory, businessAddress, contactEmails, contactPhones, the six social URLs, bookingProviders, chatProviders, adPixels, analyticsProviders |
| **Technical & SEO audit** | domain, isReachable, httpStatus, usesHttps, hasHsts, hasMobileViewport, responseTimeMs, htmlSizeKb, robotsStatus, hasRobotsTxt, hasSitemapXml, hasSchemaMarkup, hasCanonicalTag, imagesMissingAlt, brokenLinksCount, pagesSkippedByRobots, linksSkippedByRobots, outdatedCopyright, copyrightYear, detectedPlatform |
| **Issues & evidence** | One line per scored finding, with its evidence |
| **Broken links** | One line per broken link, with its status and the page it was found on |

Example row (`local-service` mode, from the project's end-to-end test of a fictional plumber; arrays shortened):

```json
{
    "inputUrl": "http://lonestarplumbing.com",
    "finalUrl": "http://lonestarplumbing.com/",
    "domain": "lonestarplumbing.com",
    "hostname": "lonestarplumbing.com",
    "rootDomain": "lonestarplumbing.com",
    "businessName": "Lone Star Plumbing Co.",
    "businessCategory": "Plumber",
    "businessAddress": "1200 Congress Ave, Austin, TX 78701, US",
    "businessMode": "local-service",
    "opportunityScore": 60,
    "priorityTier": "Medium",
    "pitchSummary": "Medium-priority local business ad landing-page CRO lead: running paid ads (Google Ads, Meta Pixel, TikTok Pixel, LinkedIn Insight Tag, Microsoft Ads (UET)) to a site with no mobile viewport tag and no HTTPS.",
    "recommendedServices": "Website Redesign, HTTPS & Security Setup, Ad Landing Page CRO, Technical SEO",
    "isRunningAds": true,
    "adPixels": "Google Ads, Meta Pixel, TikTok Pixel, LinkedIn Insight Tag, Microsoft Ads (UET)",
    "topIssues": "Not using HTTPS; No mobile viewport tag; Running paid ads to a site with conversion/technical gaps; 1 broken link found",
    "contactEmails": "service@lonestarplumbing.com, info@lonestarplumbing.com, dispatch@lonestarplumbing.com, office@lonestarplumbing.com, jimbob.lonestar@gmail.com",
    "contactPhones": "+1 512 555 0142, +1 512 555 0199",
    "facebookUrl": "https://www.facebook.com/lonestarplumbingatx",
    "instagramUrl": "https://www.instagram.com/lonestarplumbing",
    "linkedinUrl": "https://www.linkedin.com/company/lone-star-plumbing-co",
    "twitterUrl": null,
    "youtubeUrl": "https://www.youtube.com/@lonestarplumbing",
    "tiktokUrl": "https://www.tiktok.com/@lonestarplumbing",
    "socialProfilesCount": 5,
    "isReachable": true,
    "httpStatus": 200,
    "errorMessage": null,
    "usesHttps": false,
    "hasHsts": false,
    "responseTimeMs": 1320,
    "htmlSizeKb": 4.1,
    "hasMobileViewport": false,
    "hasOnlineBooking": true,
    "bookingProviders": "Jobber",
    "hasContactForm": true,
    "hasQuoteForm": true,
    "hasDemoForm": false,
    "formProviders": "Jobber Request Form",
    "hasLiveChat": true,
    "chatProviders": "Podium",
    "hasClickToCall": true,
    "hasEmailLink": true,
    "brokenLinksCount": 1,
    "hasTitle": true,
    "hasMetaDescription": true,
    "hasH1": true,
    "hasOpenGraph": true,
    "hasFavicon": true,
    "hasCanonicalTag": true,
    "homepageNoindex": false,
    "hasSchemaMarkup": true,
    "schemaTypes": "WebSite, Plumber",
    "hasRobotsTxt": true,
    "hasSitemapXml": true,
    "sitemapUrl": "http://lonestarplumbing.com/sitemap_index.xml",
    "robotsBlocksAll": false,
    "imagesTotal": 5,
    "imagesMissingAlt": 4,
    "hasAnalytics": true,
    "analyticsProviders": "Google Analytics 4, Google Tag Manager",
    "outdatedCopyright": false,
    "copyrightYear": 2026,
    "detectedPlatform": "Custom/Unknown",
    "techStack": "Nginx, PHP",
    "robotsStatus": "allowed",
    "pagesSkippedByRobots": 0,
    "linksSkippedByRobots": 0,
    "pagesAnalyzed": 4,
    "analyzedAt": "2026-11-26T12:00:00.000Z",
    "analysisNotes": "",
    "issues": [
        {
            "code": "WASTED_AD_SPEND",
            "severity": "high",
            "title": "Running paid ads to a site with conversion/technical gaps",
            "evidence": "Ad pixels: Google Ads, Meta Pixel, TikTok Pixel on http://lonestarplumbing.com/; LinkedIn Insight Tag, Microsoft Ads (UET) in GTM container GTM-LSP1234. Gaps: no mobile viewport tag, no HTTPS",
            "points": 10
        },
        { "code": "NO_HTTPS", "severity": "high", "title": "Not using HTTPS", "evidence": "Final URL is http://lonestarplumbing.com/", "points": 20 },
        { "code": "NO_MOBILE_VIEWPORT", "severity": "high", "title": "No mobile viewport tag", "evidence": "No <meta name=\"viewport\" content=\"width=device-width\"> on http://lonestarplumbing.com/", "points": 20 },
        { "code": "BROKEN_LINKS", "severity": "medium", "title": "1 broken link found", "evidence": "http://lonestarplumbing.com/old-specials/ (404)", "points": 10 }
    ],
    "brokenLinks": [{ "url": "http://lonestarplumbing.com/old-specials/", "status": 404, "foundOnPage": "http://lonestarplumbing.com/" }],
    "analyzedPages": ["http://lonestarplumbing.com/", "http://lonestarplumbing.com/contact-us/", "http://lonestarplumbing.com/get-a-quote/", "http://lonestarplumbing.com/about/"]
}
```

`analysisNotes` lists caveats about the analysis itself; they are never scored. Examples: the page looks JavaScript-rendered, the input redirects to another host, `robots.txt` could not be checked, or the GTM container could not be inspected.

---

## Pricing (Pay-Per-Event)

| Event | Price | When it's charged |
| --- | --- | --- |
| `website-analyzed` | **$0.02** | Once for each website that is analyzed and returned as a row, including sites reported as unreachable or blocked. A dead or blocking site is itself a finding. |

* Duplicate hosts are analyzed and **charged only once**. Invalid inputs are skipped and **never charged**. The side checks (`robots.txt`, `sitemap.xml`, GTM) are included in the price.
* The Actor respects your **maximum cost per run**. It never starts more websites than your remaining budget can pay for. When the limit is reached it stops scheduling new sites, keeps every result you've already paid for, and says so in the run's status message.
* Each row is pushed and charged together in one step (`Actor.pushData(row, 'website-analyzed')`), so you never pay for a row you didn't get. If the run migrates, websites that were already charged are skipped, so they're never charged twice.

Example: 1,000 websites cost **$20**, plus a small platform start fee.

Sites that robots.txt disallows, or whose robots.txt cannot be fetched, are returned as rows and are charged, as blocked sites are. The row tells you why the site was not audited.

---

## Limitations (please read)

* **Private networks behind a proxy.** With a proxy, hostnames are resolved by the proxy, so a name that resolves to a private address in the proxy's network is not refused by the Actor (IP literals and `localhost` still are). Without a proxy, every resolved address is checked. See Network safety.
* **Auditing an intranet is not supported.** Private addresses are always refused. There is no input to allow them.
* **Browser-like headers remain.** The HTTP client still sends browser-like secondary headers and a browser-like TLS profile alongside the identifying User-Agent. The User-Agent is what identifies the crawler.
* **Crawl-delay is not honoured.** See Crawler etiquette.
* **No JavaScript execution.** Everything is read from server-rendered HTML and HTTP headers. Forms, chat bubbles, booking widgets and pixels that a site injects only with client-side JavaScript may be missed. Rows where this is likely carry a note in `analysisNotes`.
* **Ad pixels.** Pixels written in the page and those configured in the published **Google Tag Manager** container are detected. Pixels loaded through other tag managers, server-side tagging, or a GTM container that can't be downloaded are invisible; the latter gets an `analysisNotes` entry. Because of this, `isRunningAds = false` means "no pixel observed", not "proven not advertising". The `NO_AD_PIXELS` issue is never raised while GTM could be hiding pixels.
* **HubSpot CMS vs. HubSpot tracking.** A site is only labeled `HubSpot CMS` on CMS evidence (`X-HS-*` headers, a HubSpot generator tag or HubSpot template markup). The HubSpot tracking script alone, which many WordPress sites embed, is reported under `analyticsProviders` instead.
* **Emails and phones** come only from the pages that are crawled. Phone numbers in visible text are only accepted if they validate for the site's country (inferred from JSON-LD, the domain's ccTLD or `<html lang>`, defaulting to US) and look like a phone number. Numbers from `tel:` links that fail validation are kept as plain digits.
* **Copyright years written by JavaScript** can't be seen. In that case `copyrightYear` is `null` and the site is not flagged as outdated.
* **Response time** is the time the server took to return the homepage HTML from Apify's data center. It is not a browser page-load or Core Web Vitals measurement.
* **Bot protection.** Some sites block datacenter IPs. They are reported as `ACCESS_BLOCKED`, not as down. Use a residential proxy to audit them.
* **Platform detection** is best-effort and based on public markers.

---

## Responsible use and personal data

**Who this is for.** Use the Actor to audit websites that you own, or that you are permitted to audit, for a purpose you can explain. Do not use it to collect personal data for purposes the people concerned would not expect.

**What you are responsible for**

* Keep `respectRobotsTxt` on, unless the sites are yours or you have written permission to audit them.
* Keep concurrency at a level that does not burden the sites you audit. A single site gets at most `maxPagesPerSite` page requests plus up to `maxLinksToCheckPerSite` link checks.
* Give the User-Agent a contact address you control, so that an operator who wants to reach you can.
* Check what your jurisdiction requires before you contact anyone. Data-protection law (for example the EU and UK GDPR) and the rules on unsolicited email (for example in the UK, the EU, the US and Canada) can apply to the emails and phone numbers the Actor collects. This section gives information, not legal advice.

**What the Actor collects.** From the pages a website publishes, the Actor extracts business names, addresses, email addresses, phone numbers, social profile URLs and the marketing tools a site uses. An email address or phone number can belong to an individual, for example a named mailbox on a small business site. The Actor does not log in, does not send cookies, and does not read pages behind a login.

**What the Actor stores.** The dataset holds the extracted fields and the URLs of the pages that were analyzed. It does not store raw HTML. You control how long datasets are kept on the platform, so delete the ones you no longer need.

**What you should do with the output**

* Keep a suppression list, and honour objections and unsubscribe requests.
* Record the purpose and the lawful basis for each contact campaign, and keep the URL each contact came from.
* Do not combine the output with other personal data to build profiles of people.

**Known limits.** The Actor has no per-address suppression yet, and it cannot tell a business mailbox from a person's mailbox. Review contact lists before you use them.

---

## Local development

```bash
npm install
npm run typecheck     # tsc --noEmit (strict), src + tests
npm test              # Vitest: unit tests + end-to-end tests on local servers and a virtual-host proxy (no internet needed)
npm run build         # compile to dist/
npm run dry-run       # run the COMPILED Actor offline against realistic mock sites and validate every row
npm run check         # typecheck, build, tests and the dry run, in one command
npm run audit:prod    # production dependency gate: fails on unaccepted high or critical advisories (see security/)
node scripts/dry-run.mjs --ppe-budget 2          # simulate a $2 Pay-Per-Event limit (local price: $1/event)
node scripts/dry-run.mjs --mode ecommerce        # score the same sites in another businessMode
npm run start:prod    # run dist/main.js with storage/key_value_stores/default/INPUT.json
```

### Project layout

```
.actor/                        actor.json, input_schema.json, dataset_schema.json (5 views), pay_per_event.json
src/main.ts                    entrypoint: input, host dedupe, concurrency, PPE charging, budget stop, resumable state
src/input.ts                   input validation & defaults (incl. businessMode)
src/types.ts                   strict interfaces (Input, PageSignals, SiteSignals, Issue, DatasetOutput)
src/utils/url.ts               normalization, exact-host scope, priority page selection
src/crawl/identity.ts          the User-Agent and the robots.txt product token
src/crawl/robots.ts            robots.txt policy: RFC 9309 states, one fetch per origin, request gate
src/crawl/networkGuard.ts      private-network guard: blocked ranges, target check, guarded DNS lookup
src/utils/http.ts              one-request GET with proxy and User-Agent; redirect chains walked hop by hop
src/utils/errors.ts            shared, human-readable network error reasons
src/analyzers/signatures.ts    platform / tech / chat / booking / form / analytics / ad-pixel fingerprints
src/analyzers/detectors.ts     pure page detectors (SEO, forms, images, copyright, platform, links)
src/analyzers/contacts.ts      emails, phones (libphonenumber), social profiles
src/analyzers/structuredData.ts JSON-LD + microdata business identity
src/analyzers/siteFiles.ts     robots.txt, sitemap.xml, GTM container
src/analyzers/linkChecker.ts   HEAD→GET broken-link checker
src/analyzers/aggregate.ts     page → site aggregation and the flat dataset row
src/analyzers/scorer.ts        per-mode weights, WASTED_AD_SPEND, recommended services, pitch
src/analyzers/siteAnalyzer.ts  shared CheerioCrawler orchestration with parallel side checks
scripts/dry-run.mjs            offline end-to-end dry run of the compiled Actor
scripts/audit-prod.ts          production dependency audit gate (npm audit + accepted exceptions)
security/audit-exceptions.json accepted, time-limited advisory decisions (not fixes)
tests/                         Vitest suites, realistic HTML fixtures, virtual-host mock proxy
.github/                       CI workflow, Dependabot, issue and pull request templates, CODEOWNERS
```

---

## Continuous integration

The workflow in `.github/workflows/ci.yml` runs on every pull request and every push to `main`:

| Job | What it does |
| --- | --- |
| `verify` | `npm ci`, strict typecheck, production build, all tests, the offline dry run, and the dry run with a Pay-Per-Event budget |
| `audit` | `npm run audit:prod`: fails on a high or critical production advisory that has no accepted, unexpired exception |
| `docker` | `docker build` of the Actor image (not pushed) |

The audit gate is a decision record, not a security claim. Its accepted exceptions are listed in `security/audit-exceptions.json` with a reason and an expiry date, and the gate prints them on every run.

---

## License

Apache License, Version 2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE). Contributions are accepted under the same licence (see [CONTRIBUTING.md](CONTRIBUTING.md)). The copyright holder line in NOTICE is pending confirmation.

## Security

See [SECURITY.md](SECURITY.md) for how to report a vulnerability privately. The private-network protection is described under [Network safety](#network-safety-private-addresses).

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) and the [Code of Conduct](CODE_OF_CONDUCT.md).
