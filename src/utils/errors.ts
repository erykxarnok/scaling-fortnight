import { isPrivateNetworkError, PRIVATE_NETWORK_REASON } from '../crawl/networkGuard.js';

/**
 * Turns low-level network errors into short, human-readable reasons. Shared by the crawler and the robots.txt
 * checks so that every part of the Actor reports the same wording for the same failure.
 */

/** Turns low-level network errors into a short, human-readable reason. */
export function describeError(error: unknown): string {
    if (isPrivateNetworkError(error)) {
        const text = String((error as { message?: string })?.message ?? '');
        return text.slice(text.indexOf(PRIVATE_NETWORK_REASON)).split('\n')[0]!;
    }
    const err = error as { code?: string; message?: string; cause?: { code?: string } } | undefined;
    const code = err?.code ?? err?.cause?.code ?? '';
    const message = String(err?.message ?? error ?? 'Unknown error')
        .replace(/^(RequestError|Error):\s*/, '')
        .replace(/^[0-9A-F]{8,}:error:[0-9A-F]+:SSL routines:/i, 'SSL routines: ');
    const certCodes = /CERT_|UNABLE_TO_VERIFY|SELF_SIGNED|ERR_TLS|DEPTH_ZERO|SSL|EPROTO|altnames/i;
    if (code === 'ENOTFOUND' || /ENOTFOUND|getaddrinfo/i.test(message)) return 'DNS lookup failed: domain does not resolve';
    if (code === 'EAI_AGAIN') return 'DNS lookup timed out';
    if (code === 'ECONNREFUSED' || /ECONNREFUSED/.test(message)) return 'Connection refused';
    if (code === 'ECONNRESET' || /ECONNRESET|socket hang up/i.test(message)) return 'Connection reset by server';
    if (certCodes.test(code) || certCodes.test(message)) {
        if (/expired/i.test(message) || code === 'CERT_HAS_EXPIRED') return 'SSL certificate error: certificate has expired';
        if (/altname|hostname/i.test(message)) return 'SSL certificate error: certificate does not match hostname';
        if (/self[- ]signed/i.test(message)) return 'SSL certificate error: self-signed certificate';
        if (/wrong version number|packet length too long/i.test(message)) return 'SSL/TLS error: server does not serve HTTPS on this port';
        if (/unable to (get|verify)/i.test(message)) return 'SSL certificate error: incomplete or untrusted certificate chain';
        return `SSL/TLS error: ${message.slice(0, 120)}`;
    }
    if (/timed? ?out|ETIMEDOUT|ESOCKETTIMEDOUT/i.test(code + message)) return 'Request timed out';
    if (/Content-Type/i.test(message)) return `Homepage is not HTML (${message.match(/Content-Type ([^,\s]+)/i)?.[1] ?? 'unknown type'})`;
    if (/redirect/i.test(message)) return 'Too many redirects';
    return message.split('\n')[0]!.slice(0, 160);
}

/**
 * True when a reason means the host itself could not be reached at all: no DNS record, a refused connection or a
 * TLS failure. Nothing can be downloaded from such a host, so the request that follows reports the real error.
 * Timeouts and server errors are NOT host-unreachable: the server exists but did not answer properly.
 */
export function isHostUnreachableReason(reason: string): boolean {
    return reason.startsWith('DNS lookup') || reason.startsWith('Connection refused') || reason.startsWith('SSL') || isPrivateNetworkReason(reason);
}

/** True when a reason says the request was refused because the host is a private or reserved address. */
export function isPrivateNetworkReason(reason: string): boolean {
    return reason.startsWith(PRIVATE_NETWORK_REASON);
}

/** True for a DNS failure reason (the domain does not resolve). */
export function isDnsFailureReason(reason: string): boolean {
    return reason.startsWith('DNS lookup failed');
}
