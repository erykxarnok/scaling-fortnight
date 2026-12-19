import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { buildDatasetRow, unreachableSignals } from '../src/analyzers/aggregate.js';
import { scoreSite } from '../src/analyzers/scorer.js';
import { BUSINESS_MODES, type DatasetOutput } from '../src/types.js';
import { perfectSignals, targetFor } from './helpers.js';
import { schemaErrors } from './schema.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const datasetSchema = JSON.parse(readFileSync(join(root, '.actor/dataset_schema.json'), 'utf8')) as {
    fields: { properties: Record<string, unknown>; required: string[] };
    views: Record<string, { transformation: { fields: string[]; unwind?: string[] }; display: { properties: Record<string, unknown> } }>;
};
const inputSchema = JSON.parse(readFileSync(join(root, '.actor/input_schema.json'), 'utf8')) as { properties: Record<string, { enum?: string[]; default?: unknown }> };

function rows(): DatasetOutput[] {
    const t = targetFor('acme.com');
    const now = new Date('2026-11-26T00:00:00Z');
    const out: DatasetOutput[] = [];
    for (const mode of BUSINESS_MODES) {
        const s = perfectSignals({ hasMobileViewport: false, brokenLinks: [{ url: 'https://acme.com/x', status: 'DNS_FAILURE', foundOnPage: 'https://acme.com/' }] });
        out.push(buildDatasetRow(t, s, scoreSite(s, mode), now, mode));
        const nulls = perfectSignals({ hasRobotsTxt: null, hasSitemapXml: null, robotsBlocksAll: null, sitemapUrl: null, businessName: null, copyrightYear: null, brokenLinksChecked: false });
        out.push(buildDatasetRow(t, nulls, scoreSite(nulls, mode), now, mode));
    }
    const down = unreachableSignals({ target: t, finalUrl: null, status: null, error: 'DNS lookup failed: domain does not resolve', blocked: false, responseTimeMs: null, httpsFallbackReason: null, robotsStatus: 'allowed' });
    out.push(buildDatasetRow(t, down, scoreSite(down), now, 'local-service'));
    const blocked = unreachableSignals({ target: t, finalUrl: 'https://acme.com/', status: 403, error: 'HTTP 403', blocked: true, responseTimeMs: 120, httpsFallbackReason: null, robotsStatus: 'allowed' });
    out.push(buildDatasetRow(t, blocked, scoreSite(blocked), now, 'general'));
    return out;
}

describe('dataset schema alignment', () => {
    it('every produced row validates against .actor/dataset_schema.json', () => {
        for (const row of rows()) expect(schemaErrors(row), `${row.businessMode} ${row.isReachable}`).toEqual([]);
    });

    it('declares exactly the columns the Actor outputs', () => {
        const rowKeys = Object.keys(rows()[0]!).sort();
        expect(Object.keys(datasetSchema.fields.properties).sort()).toEqual(rowKeys);
    });

    it('every view references real fields and labels each displayed column', () => {
        const fields = new Set(Object.keys(datasetSchema.fields.properties));
        for (const [name, view] of Object.entries(datasetSchema.views)) {
            for (const field of view.transformation.fields) expect(fields.has(field), `${name}.${field}`).toBe(true);
            for (const column of view.transformation.fields.filter((f) => !(view.transformation.unwind ?? []).includes(f))) {
                expect(view.display.properties[column], `${name} label for ${column}`).toBeDefined();
            }
        }
        expect(Object.keys(datasetSchema.views)).toEqual(['overview', 'leads', 'technical', 'issues', 'brokenLinks']);
    });

    it('offers the four business modes in the input schema, defaulting to local-service', () => {
        expect(inputSchema.properties.businessMode?.enum).toEqual([...BUSINESS_MODES]);
        expect(inputSchema.properties.businessMode?.default).toBe('local-service');
    });
});
