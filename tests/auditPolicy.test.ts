import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

import { type AuditReport, advisoryIdOf, evaluateAudit, parseExceptions } from '../scripts/audit-prod.js';

/** The real `npm audit --omit=dev --json` output captured for this repository. */
const realReport = JSON.parse(readFileSync(new URL('./fixtures/npm-audit-prod.json', import.meta.url), 'utf8')) as AuditReport;
const repositoryExceptions = parseExceptions(JSON.parse(readFileSync(new URL('../security/audit-exceptions.json', import.meta.url), 'utf8')));
const TODAY = '2026-12-13';
const HIGH = 'GHSA-c475-qrg2-pj4r';

/** A deep copy with every advisory at a chosen severity, so the gate can be exercised on variants of the real report. */
function withSeverity(severity: string): AuditReport {
    const copy = structuredClone(realReport);
    for (const v of Object.values(copy.vulnerabilities)) {
        v.severity = severity;
        v.via = v.via.map((via) => (typeof via === 'string' ? via : { ...via, severity }));
    }
    return copy;
}

describe('production audit gate, on the real npm audit report', () => {
    it('passes the repository state: the one high advisory is accepted, moderate ones are reported only', () => {
        const result = evaluateAudit(realReport, repositoryExceptions, TODAY);
        expect(result.blocking).toEqual([]);
        expect(result.accepted.map((a) => a.advisory)).toEqual([HIGH]);
        expect(result.unused).toEqual([]);
        expect(result.bySeverity).toEqual({ high: 1, moderate: 7 });
    });

    it('blocks a high advisory that has no exception', () => {
        const result = evaluateAudit(realReport, [], TODAY);
        expect(result.blocking).toHaveLength(1);
        expect(result.blocking[0]).toMatch(new RegExp(`high advisory ${HIGH} in basic-ftp has no accepted exception`));
    });

    it('blocks an exception once it has expired, even though the advisory is still present', () => {
        const expired = [{ ...repositoryExceptions[0]!, expires: '2026-12-01' }];
        const result = evaluateAudit(realReport, expired, TODAY);
        expect(result.blocking.join('\n')).toMatch(/the exception for GHSA-c475-qrg2-pj4r in basic-ftp expired on 2026-12-01/);
        expect(result.accepted).toEqual([]);
    });

    it('reports an exception that matches no current advisory as unused, without failing the gate', () => {
        const stale = { advisory: 'GHSA-aaaa-bbbb-cccc', package: 'left-pad', reason: 'old', expires: '2027-01-01' };
        const result = evaluateAudit(realReport, [...repositoryExceptions, stale], TODAY);
        expect(result.blocking).toEqual([]);
        expect(result.unused).toEqual([stale]);
    });

    it('never blocks on moderate or low advisories', () => {
        expect(evaluateAudit(withSeverity('moderate'), [], TODAY).blocking).toEqual([]);
        expect(evaluateAudit(withSeverity('low'), [], TODAY).blocking).toEqual([]);
    });

    it('blocks a new critical advisory in another package, even when the known exception is in place', () => {
        const copy = structuredClone(realReport);
        copy.vulnerabilities['new-risk-package'] = {
            name: 'new-risk-package',
            severity: 'critical',
            via: [{ source: 1, title: 'Remote code execution', url: 'https://github.com/advisories/GHSA-test-crit-0001', severity: 'critical' }],
        };
        const result = evaluateAudit(copy, repositoryExceptions, TODAY);
        expect(result.blocking).toHaveLength(1);
        expect(result.blocking[0]).toMatch(/critical advisory GHSA-test-crit-0001 in new-risk-package has no accepted exception/);
    });
});

describe('advisory identity and exception validation', () => {
    it('takes the GitHub advisory id from the source URL, with a stable fallback', () => {
        expect(advisoryIdOf({ url: 'https://github.com/advisories/GHSA-c475-qrg2-pj4r' })).toBe(HIGH);
        expect(advisoryIdOf({ source: 1234 })).toBe('npm-source-1234');
    });

    it('rejects an exception that is missing a reason, or whose expiry is not a date', () => {
        expect(() => parseExceptions({ exceptions: [{ advisory: 'GHSA-x', package: 'p', expires: '2027-01-01' }] })).toThrow(/missing "reason"/);
        expect(() => parseExceptions({ exceptions: [{ advisory: 'GHSA-x', package: 'p', reason: 'r', expires: 'next year' }] })).toThrow(/invalid "expires" date/);
        expect(() => parseExceptions({})).toThrow(/"exceptions" array/);
    });
});
