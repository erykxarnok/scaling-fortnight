#!/usr/bin/env tsx
/**
 * Production dependency audit gate.
 *
 * Runs `npm audit --omit=dev --json` and fails when a HIGH or CRITICAL advisory in a production dependency has no
 * accepted exception in security/audit-exceptions.json, or when an accepted exception has expired.
 *
 * An exception is a documented, time-limited risk. It is NOT a fix, and the gate prints every accepted risk so that
 * they stay visible. Moderate and low advisories are reported but do not fail the gate.
 *
 * Exit codes: 0 = gate passed, 1 = blocking findings, 2 = the audit could not be read.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export interface AuditException {
    /** GitHub advisory id, for example GHSA-c475-qrg2-pj4r. */
    advisory: string;
    /** Package name as reported by npm audit. */
    package: string;
    /** Why the risk is accepted, how it is (or is not) reachable, and what removes the exception. */
    reason: string;
    /** Last day the exception is valid, YYYY-MM-DD (UTC). */
    expires: string;
}

export interface AuditVia {
    source?: number;
    name?: string;
    title?: string;
    url?: string;
    severity?: string;
}

export interface AuditVulnerability {
    name: string;
    severity: string;
    via: Array<AuditVia | string>;
    isDirect?: boolean;
}

export interface AuditReport {
    error?: { code: string; summary: string };
    metadata: { vulnerabilities: Record<string, number> };
    vulnerabilities: Record<string, AuditVulnerability>;
}

export interface AuditFinding {
    advisory: string;
    package: string;
    severity: string;
    title: string;
}

export interface AuditEvaluation {
    /** Each entry fails the gate. */
    blocking: string[];
    /** Gated advisories that an exception accepts for now. */
    accepted: AuditFinding[];
    /** Exceptions that no longer match a current gated advisory. Remove them. */
    unused: AuditException[];
    /** Advisory counts by severity (leaf advisories only). */
    bySeverity: Record<string, number>;
}

const GATED_SEVERITIES = new Set(['high', 'critical']);
const DATE = /^\d{4}-\d{2}-\d{2}$/;

/** The GitHub advisory id from an npm audit source, or a stable fallback when npm did not report one. */
export function advisoryIdOf(via: AuditVia): string {
    const match = /\/advisories\/(GHSA-[\w-]+)/.exec(via.url ?? '');
    return match ? match[1]! : `npm-source-${via.source ?? 'unknown'}`;
}

/** Validates the exceptions file. Throws with a precise message, so a malformed exception never silently passes. */
export function parseExceptions(json: unknown): AuditException[] {
    const list = (json as { exceptions?: unknown } | null)?.exceptions;
    if (!Array.isArray(list)) throw new Error('security/audit-exceptions.json must contain an "exceptions" array');
    return list.map((entry, index) => {
        const e = entry as Partial<AuditException>;
        for (const field of ['advisory', 'package', 'reason', 'expires'] as const) {
            if (typeof e[field] !== 'string' || e[field]!.trim() === '') throw new Error(`exception #${index + 1} is missing "${field}"`);
        }
        if (!DATE.test(e.expires!)) throw new Error(`exception #${index + 1} has an invalid "expires" date: ${e.expires}`);
        return { advisory: e.advisory!, package: e.package!, reason: e.reason!, expires: e.expires! };
    });
}

/** Applies the gate to an npm audit report. Pure: the caller supplies the report, the exceptions and today's date. */
export function evaluateAudit(report: AuditReport, exceptions: readonly AuditException[], today: string): AuditEvaluation {
    const leaves = new Map<string, AuditFinding>();
    for (const vulnerability of Object.values(report.vulnerabilities)) {
        for (const via of vulnerability.via) {
            // A string entry means the risk comes from another package, which lists the advisory itself.
            if (typeof via === 'string') continue;
            const advisory = advisoryIdOf(via);
            leaves.set(`${advisory}|${vulnerability.name}`, {
                advisory,
                package: vulnerability.name,
                severity: via.severity ?? vulnerability.severity,
                title: via.title ?? '',
            });
        }
    }

    const bySeverity: Record<string, number> = {};
    const blocking: string[] = [];
    const accepted: AuditFinding[] = [];
    const used = new Set<AuditException>();

    for (const finding of leaves.values()) {
        bySeverity[finding.severity] = (bySeverity[finding.severity] ?? 0) + 1;
        if (!GATED_SEVERITIES.has(finding.severity)) continue;

        const exception = exceptions.find((e) => e.advisory === finding.advisory && e.package === finding.package);
        if (!exception) {
            blocking.push(`${finding.severity} advisory ${finding.advisory} in ${finding.package} has no accepted exception: ${finding.title}`);
        } else {
            used.add(exception);
            if (exception.expires < today) {
                blocking.push(`the exception for ${finding.advisory} in ${finding.package} expired on ${exception.expires}; fix the dependency or renew the decision`);
            } else {
                accepted.push(finding);
            }
        }
    }

    const unused = exceptions.filter((e) => !used.has(e));
    return { blocking, accepted, unused, bySeverity };
}

/** Runs npm audit. npm exits non-zero when it finds vulnerabilities, so the JSON on stdout is read either way. */
function runNpmAudit(): string {
    try {
        return execFileSync('npm', ['audit', '--omit=dev', '--json'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 });
    } catch (error) {
        const stdout = (error as { stdout?: string | Buffer }).stdout;
        if (stdout && String(stdout).trim().startsWith('{')) return String(stdout);
        throw error;
    }
}

function main(): number {
    const exceptionsPath = fileURLToPath(new URL('../security/audit-exceptions.json', import.meta.url));
    let exceptions: AuditException[];
    let report: AuditReport;
    try {
        exceptions = parseExceptions(JSON.parse(readFileSync(exceptionsPath, 'utf8')));
    } catch (error) {
        console.error(`audit gate: cannot read ${exceptionsPath}: ${(error as Error).message}`);
        return 2;
    }
    try {
        report = JSON.parse(runNpmAudit()) as AuditReport;
    } catch (error) {
        console.error(`audit gate: npm audit did not return a readable report: ${(error as Error).message}`);
        return 2;
    }
    if (report.error) {
        console.error(`audit gate: npm audit reported an error: ${report.error.summary ?? report.error.code}`);
        return 2;
    }

    const today = new Date().toISOString().slice(0, 10);
    const result = evaluateAudit(report, exceptions, today);
    const counts = Object.entries(result.bySeverity)
        .map(([severity, n]) => `${n} ${severity}`)
        .join(', ');
    console.log(`production advisories (leaf): ${counts || 'none'}`);
    for (const a of result.accepted) console.log(`ACCEPTED (time-limited, not fixed): ${a.severity} ${a.advisory} in ${a.package}`);
    for (const u of result.unused) console.log(`NOTE: exception for ${u.advisory} in ${u.package} matches no current high/critical advisory; remove it`);
    for (const b of result.blocking) console.error(`BLOCKING: ${b}`);

    if (result.blocking.length > 0) {
        console.error(`audit gate FAILED with ${result.blocking.length} blocking finding(s).`);
        return 1;
    }
    console.log('audit gate passed.');
    return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
    process.exitCode = main();
}
