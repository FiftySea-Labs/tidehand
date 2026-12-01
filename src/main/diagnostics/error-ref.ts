/**
 * Stable error classification and diagnostic reference code generation.
 *
 * Produces compact, non-sensitive error references like:
 *   codex/PROTO_-32600
 *   mcp/JSONRPC_-32602
 *   tool/INVALID_FIELD
 *   sqlite/SQLITE_BUSY
 *   http/429
 */

import { HostError, type Data } from '../../shared/host';
import { redactText, redactValue } from './redact';

const SAFE_PART = /^[A-Za-z0-9_.-]{1,48}$/;

function sanitizePart(part: string | number | undefined | null): string | null {
  if (part === undefined || part === null) return null;
  const raw = String(part)
    .trim()
    .replace(/[^A-Za-z0-9_.-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 48);
  return raw && SAFE_PART.test(raw) ? raw : null;
}

export function formatErrorRef(...parts: Array<string | number | undefined | null>): string {
  const clean = parts.map(sanitizePart).filter((value): value is string => Boolean(value));
  return clean.length >= 2 ? clean.slice(0, 3).join('/') : clean[0] ? `error/${clean[0]}` : 'error/UNKNOWN';
}

/**
 * Derives a stable, non-sensitive error reference string from any thrown value.
 */
export function buildErrorRef(error: unknown, domainHint?: string): string {
  if (error instanceof HostError) {
    const details = error.details;
    const protocolCode = typeof details?.protocolCode === 'number' ? `PROTO_${details.protocolCode}` : undefined;
    const jsonrpcCode = typeof details?.jsonrpcCode === 'number' ? `JSONRPC_${details.jsonrpcCode}` : undefined;
    const httpStatus = typeof details?.status === 'number' ? `HTTP_${details.status}` : undefined;
    const field = typeof details?.field === 'string' ? details.field : undefined;

    if (domainHint) {
      return formatErrorRef(domainHint, protocolCode ?? jsonrpcCode ?? httpStatus ?? error.code, field);
    }
    if (error.code.startsWith('MCP_')) {
      return formatErrorRef('mcp', jsonrpcCode ?? httpStatus ?? error.code.slice(4));
    }
    if (error.code.startsWith('MODEL_')) {
      return formatErrorRef('model', protocolCode ?? httpStatus ?? error.code.slice(6));
    }
    if (error.code.startsWith('TOOL_') || error.code === 'INVALID_FIELD') {
      return formatErrorRef('tool', error.code, field);
    }
    if (error.code.startsWith('CHANNEL_')) {
      return formatErrorRef('channel', error.code.slice(8));
    }
    return formatErrorRef('host', error.code);
  }

  if (error && typeof error === 'object') {
    const rec = error as Record<string, unknown>;
    const status = typeof rec.status === 'number' && rec.status >= 100 && rec.status <= 599 ? rec.status : undefined;
    const code = typeof rec.code === 'string' ? rec.code : undefined;
    if (status) return formatErrorRef(domainHint ?? 'http', status, code);
    if (code) {
      if (code.startsWith('SQLITE_')) return formatErrorRef('sqlite', code);
      if (code.startsWith('E') || code.startsWith('ERR_')) return formatErrorRef('errno', code);
      return formatErrorRef(domainHint ?? 'code', code);
    }
  }

  const rawMsg = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  const sqliteMatch = rawMsg.match(/\b(SQLITE_[A-Z_]+)\b/);
  if (sqliteMatch) return formatErrorRef('sqlite', sqliteMatch[1]);
  const errnoMatch = rawMsg.match(
    /\b(E(?:CONNREFUSED|CONNRESET|NOTFOUND|TIMEDOUT|ACCES|PERM|NOENT|NOSPC|PIPE|IO)|ERR_[A-Z_]+)\b/,
  );
  if (errnoMatch) return formatErrorRef('errno', errnoMatch[1]);
  const httpMatch = rawMsg.match(/\bHTTP\s+([45]\d\d)\b/i);
  if (httpMatch) return formatErrorRef(domainHint ?? 'http', httpMatch[1]);

  if (error instanceof Error && error.name && error.name !== 'Error') {
    return formatErrorRef(domainHint ?? 'error', error.name);
  }
  return formatErrorRef(domainHint ?? 'error', 'UNEXPECTED');
}

export interface StructuredErrorDiagnostic {
  errRef: string;
  code: string;
  message: string;
  details?: Data;
}

/**
 * Produces a redacted structured diagnostic summary for logging or tool/protocol inspection.
 */
export function extractErrorDiagnostic(error: unknown, domainHint?: string, extra?: Data): StructuredErrorDiagnostic {
  const errRef = buildErrorRef(error, domainHint);
  if (error instanceof HostError) {
    const merged: Data = {
      ...(error.details ?? {}),
      ...(extra ?? {}),
    };
    const sanitizedDetails = Object.keys(merged).length > 0 ? (redactValue(merged) as Data) : undefined;
    const detailReason =
      typeof sanitizedDetails?.protocolMessage === 'string'
        ? sanitizedDetails.protocolMessage
        : typeof sanitizedDetails?.reason === 'string'
          ? sanitizedDetails.reason
          : typeof sanitizedDetails?.field === 'string'
            ? `invalid field: ${sanitizedDetails.field}`
            : undefined;
    return {
      errRef,
      code: error.code,
      message: detailReason ? `${error.code}: ${detailReason}` : error.code,
      ...(sanitizedDetails ? { details: sanitizedDetails } : {}),
    };
  }

  const rawMessage = error instanceof Error ? error.message : String(error ?? 'Unknown error');
  const sanitizedDetails = extra && Object.keys(extra).length > 0 ? (redactValue(extra) as Data) : undefined;
  return {
    errRef,
    code: error instanceof Error ? error.name : 'ERROR',
    message: redactText(rawMessage, { maxLength: 1_000 }),
    ...(sanitizedDetails ? { details: sanitizedDetails } : {}),
  };
}
