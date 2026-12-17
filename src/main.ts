/**
 * Website Opportunity Finder — Apify Actor entrypoint.
 *
 * Reads the input, normalizes + dedupes websites, analyzes them with bounded concurrency on a shared
 * CheerioCrawler, and pushes one row per website. Under Pay-Per-Event pricing each row is pushed and
 * charged atomically as `website-analyzed`; new websites stop being scheduled once the user's budget
 * would be exceeded, and every already-paid row is kept.
 */
import { Actor, log } from 'apify';
import { type ProxyConfiguration, RequestList } from '@crawlee/core';

import { SiteAnalyzer } from './analyzers/siteAnalyzer.js';
import { parseInput, wantsProxy } from './input.js';
import type { DatasetOutput, Input, PriorityTier, RawInput } from './types.js';
import { dedupeKey, normalizeAndDedupe } from './utils/url.js';

export const CHARGE_EVENT = 'website-analyzed';

interface RunState {
    /** Hosts already pushed (and charged). Survives migrations / resurrections. */
    done: string[];
}

/** Collects raw URL strings from `websites` and `startUrls` (including remote `requestsFromUrl` lists). */
async function collectRawUrls(input: Input): Promise<string[]> {
    const urls = [...input.websites];
    if (input.startUrls.length === 0) return urls;

    const remote = input.startUrls.filter((s) => typeof s.requestsFromUrl === 'string');
    const direct = input.startUrls.filter((s) => typeof s.requestsFromUrl !== 'string' && typeof s.url === 'string');
    urls.push(...direct.map((s) => s.url!));

    if (remote.length > 0) {
        try {
            const list = await RequestList.open(null, remote.map((s) => ({ requestsFromUrl: s.requestsFromUrl! })));
            let request = await list.fetchNextRequest();
            while (request) {
                urls.push(request.url);
                await list.markRequestHandled(request);
                request = await list.fetchNextRequest();
            }
        } catch (error) {
            log.warning(`Could not load remote URL list(s) from startUrls: ${(error as Error).message}`);
        }
    }
    return urls;
}

async function main(): Promise<void> {
    await Actor.init();

    const input = parseInput(await Actor.getInput<RawInput>());
    const rawUrls = await collectRawUrls(input);
    const { targets, invalid, duplicates, privateAddresses } = normalizeAndDedupe(rawUrls);

    if (invalid.length > 0) log.warning(`Skipping ${invalid.length} invalid URL(s): ${invalid.slice(0, 10).join(', ')}${invalid.length > 10 ? ' ...' : ''}`);
    if (privateAddresses.length > 0) {
        log.warning(
            `Skipping ${privateAddresses.length} private or reserved network address(es), which are never requested: ${privateAddresses.slice(0, 10).join(', ')}${privateAddresses.length > 10 ? ' ...' : ''}`,
        );
    }
    if (duplicates.length > 0) log.info(`Skipping ${duplicates.length} duplicate host(s): ${duplicates.slice(0, 10).join(', ')}${duplicates.length > 10 ? ' ...' : ''}`);

    if (targets.length === 0) {
        await Actor.fail('No valid websites to analyze. Add business URLs or domains (e.g. "example.com") to the "websites" input.');
        return;
    }

    const state = await Actor.useState<RunState>('WOF_STATE', { done: [] });
    const done = new Set(state.done);
    const queue = targets.filter((t) => !done.has(dedupeKey(t)));
    if (done.size > 0) log.info(`Resuming: ${done.size} website(s) already analyzed in this run will be skipped.`);

    const charging = Actor.getChargingManager();
    const pricing = charging.getPricingInfo();
    const isPayPerEvent = pricing.isPayPerEvent;
    const remainingBudget = (): number => (isPayPerEvent ? charging.calculateMaxEventChargeCountWithinLimit(CHARGE_EVENT) : Number.POSITIVE_INFINITY);

    if (isPayPerEvent) {
        const price = pricing.perEventPrices[CHARGE_EVENT];
        log.info(`Pay-per-event pricing active: ${price !== undefined ? `$${price} per website analyzed` : `event "${CHARGE_EVENT}"`}; max total charge $${pricing.maxTotalChargeUsd}.`);
    }

    let proxyConfiguration: ProxyConfiguration | undefined;
    if (wantsProxy(input.proxyConfiguration)) {
        try {
            proxyConfiguration = await Actor.createProxyConfiguration(input.proxyConfiguration);
        } catch (error) {
            log.warning(`Proxy configuration failed (${(error as Error).message}); continuing without a proxy.`);
        }
    }

    log.info(
        `Analyzing ${queue.length} website(s) in "${input.businessMode}" mode: up to ${input.maxPagesPerSite} page(s) each, ` +
            `${input.checkBrokenLinks ? `up to ${input.maxLinksToCheckPerSite} link checks` : 'no link checks'}, concurrency ${input.maxConcurrency}.`,
    );

    log.info(
        input.respectRobotsTxt
            ? `robots.txt is enforced for every request (product token WebsiteOpportunityFinder). User-Agent: ${input.userAgent}`
            : `robots.txt is NOT enforced for this run (respectRobotsTxt is false). User-Agent: ${input.userAgent}`,
    );
    if (!input.respectRobotsTxt) {
        log.warning('respectRobotsTxt is false: pages that robots.txt disallows will be requested. Rows record robotsStatus = not-enforced.');
    }

    const analyzer = new SiteAnalyzer({
        maxPagesPerSite: input.maxPagesPerSite,
        checkBrokenLinks: input.checkBrokenLinks,
        maxLinksToCheckPerSite: input.maxLinksToCheckPerSite,
        requestTimeoutSecs: input.requestTimeoutSecs,
        maxConcurrency: input.maxConcurrency,
        businessMode: input.businessMode,
        respectRobotsTxt: input.respectRobotsTxt,
        userAgent: input.userAgent,
        proxyConfiguration,
    });
    analyzer.start();

    const total = targets.length;
    const tiers: Record<PriorityTier, number> = { High: 0, Medium: 0, Low: 0 };
    let completed = done.size;
    let unreachable = 0;
    let budgetExhausted = false;
    let lastStatusAt = 0;

    const updateStatus = async (force = false): Promise<void> => {
        if (!force && Date.now() - lastStatusAt < 5_000) return;
        lastStatusAt = Date.now();
        await Actor.setStatusMessage(`Analyzed ${completed}/${total} websites (High: ${tiers.High}, Medium: ${tiers.Medium}, Low: ${tiers.Low})`).catch(() => undefined);
    };

    // Serialize pushes so PPE charge accounting is exact under concurrency.
    let pushChain: Promise<void> = Promise.resolve();
    const pushRow = (row: DatasetOutput, domain: string): Promise<void> => {
        pushChain = pushChain.then(async () => {
            try {
                if (isPayPerEvent) {
                    const result = await Actor.pushData(row, CHARGE_EVENT);
                    if (result.chargedCount === 0) {
                        budgetExhausted = true;
                        log.warning(`Spending limit reached; result for ${row.inputUrl} was not stored or charged.`);
                        return;
                    }
                    if (result.eventChargeLimitReached) budgetExhausted = true;
                } else {
                    await Actor.pushData(row);
                }
                state.done.push(domain);
                completed++;
                tiers[row.priorityTier]++;
                if (!row.isReachable) unreachable++;
                log.info(`[${completed}/${total}] ${row.domain} -> ${row.opportunityScore} (${row.priorityTier}) ${row.pitchSummary}`);
                await updateStatus();
            } catch (error) {
                log.exception(error as Error, `Failed to store result for ${row.inputUrl}`);
            }
        });
        return pushChain;
    };

    await new Promise<void>((resolveAll) => {
        let next = 0;
        let active = 0;
        let resolved = false;

        const finish = (): void => {
            if (!resolved) {
                resolved = true;
                resolveAll();
            }
        };

        const launch = (): void => {
            while (!budgetExhausted && active < input.maxConcurrency && next < queue.length) {
                // Never start more websites than the remaining budget can pay for.
                if (active >= remainingBudget()) {
                    if (active === 0) budgetExhausted = true;
                    break;
                }
                const target = queue[next++]!;
                active++;
                analyzer
                    .analyze(target)
                    .then((row) => pushRow(row, dedupeKey(target)))
                    .catch((error: unknown) => log.exception(error as Error, `Unexpected failure analyzing ${target.inputUrl}`))
                    .finally(() => {
                        active--;
                        launch();
                    });
            }
            if (active === 0 && (budgetExhausted || next >= queue.length)) finish();
        };

        launch();
    });

    await pushChain;
    await analyzer.close();

    const skipped = queue.length - (completed - done.size);
    const summary =
        `Done: ${completed}/${total} websites analyzed — High: ${tiers.High}, Medium: ${tiers.Medium}, Low: ${tiers.Low}` +
        `${unreachable ? `, unreachable: ${unreachable}` : ''}.` +
        (budgetExhausted && skipped > 0 ? ` Stopped early: your maximum charge limit was reached (${skipped} website(s) not analyzed).` : '');
    log.info(summary);
    await Actor.setStatusMessage(summary, { isStatusMessageTerminal: true }).catch(() => undefined);
    await Actor.exit();
}

main().catch(async (error: unknown) => {
    log.exception(error as Error, 'Actor failed');
    await Actor.fail(`Actor failed: ${(error as Error).message}`);
});
