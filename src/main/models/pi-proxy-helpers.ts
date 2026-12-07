import { timingSafeEqual } from 'node:crypto';
import type { Data } from '../../shared/host';
import { redactText } from '../diagnostics/redact';
import { record, type RuntimeInput } from './types';

export interface SummarizedProxyError {
  errorName?: string;
  errorCode?: string;
  causeCode?: string;
  summary: string;
}

function readErrorCode(value: unknown): string | undefined {
  if (!value || typeof value !== 'object') return undefined;
  // Ignore legacy numeric DOMException codes (e.g. 23 for TimeoutError, 20 for AbortError)
  // so readable names like TimeoutError are preferred over opaque integers.
  if (typeof DOMException !== 'undefined' && value instanceof DOMException) return undefined;
  const code = (value as { code?: unknown }).code;
  if (typeof code === 'string' && code.trim()) return code.trim().slice(0, 64);
  if (typeof code === 'number' && Number.isFinite(code)) return String(code);
  return undefined;
}

export function summarizeProxyError(error: unknown): SummarizedProxyError {
  const errObj =
    error && typeof error === 'object' ? (error as { name?: unknown; message?: unknown; cause?: unknown }) : undefined;
  const errorName =
    typeof errObj?.name === 'string' && errObj.name.trim() ? errObj.name.trim().slice(0, 64) : undefined;
  const errorCode = readErrorCode(error);
  const rawMessage =
    typeof errObj?.message === 'string' && errObj.message.trim()
      ? errObj.message.trim()
      : typeof error === 'string' && error.trim()
        ? error.trim()
        : '';
  const primaryMessage = rawMessage ? redactText(rawMessage, { maxLength: 240 }) : '';

  let causeCode: string | undefined;
  let causeMessage = '';
  let cursor: unknown = errObj?.cause;
  for (let depth = 0; depth < 3 && cursor && typeof cursor === 'object'; depth += 1) {
    const rec = cursor as { message?: unknown; cause?: unknown };
    const code = readErrorCode(cursor);
    if (code && !causeCode && code !== errorCode) causeCode = code;
    const msg =
      typeof rec.message === 'string' && rec.message.trim() ? redactText(rec.message.trim(), { maxLength: 180 }) : '';
    if (msg && !causeMessage && msg !== primaryMessage) causeMessage = msg;
    cursor = rec.cause;
  }

  const parts: string[] = [];
  if (primaryMessage) {
    parts.push(primaryMessage);
  } else if (errorName) {
    parts.push(errorName);
  }
  const causeLabel = [causeCode, causeMessage].filter(Boolean).join(': ');
  if (causeLabel && !parts.some((p) => p.includes(causeLabel))) {
    parts.push(causeLabel);
  } else if (errorCode && !parts.some((p) => p.includes(errorCode))) {
    parts.push(errorCode);
  }

  const summary = redactText(parts.join(' — ') || 'Unknown stream error', { maxLength: 320 });
  return {
    ...(errorName ? { errorName } : {}),
    ...(errorCode ? { errorCode } : {}),
    ...(causeCode ? { causeCode } : {}),
    summary,
  };
}

const SAFE_PI_TOOL_NAME = /^[a-zA-Z0-9_-]{1,64}$/u;
const MAX_SANITIZED_VALIDATION_ERROR_CHARS = 1_200;
const LOCAL_VALIDATION_ERROR_RE =
  /^(?:Validation failed for tool|Invalid arguments for tool)\s+"([^"]+)"\s*:\s*([\s\S]*)$/u;

export function sanitizeLocalValidationError(calledName: string, rawText: string): string | undefined {
  const trimmed = rawText.trim();
  const match = LOCAL_VALIDATION_ERROR_RE.exec(trimmed);
  if (!match || match[1] !== calledName) return undefined;
  // Strip any echoed raw argument dump so large or untrusted payloads are never bounced back verbatim.
  const withoutArgsEcho = (match[2] ?? '').split(/\r?\n\r?\nReceived arguments:/u, 1)[0]?.trim() ?? '';
  const detail = withoutArgsEcho.slice(0, MAX_SANITIZED_VALIDATION_ERROR_CHARS);
  return detail
    ? `Tool argument validation failed for "${calledName}" (tool did NOT execute; fix the arguments and retry):\n${detail}`
    : `Tool argument validation failed for "${calledName}" (tool did NOT execute; fix the arguments and retry).`;
}

export function extractToolMessageText(message: Data): string {
  if (typeof message.content === 'string') return message.content;
  if (Array.isArray(message.content)) {
    return message.content
      .map((part) => {
        const rec = record(part);
        return typeof rec.text === 'string' ? rec.text : '';
      })
      .join(' ');
  }
  return '';
}

export interface PiToolBinding {
  exposedName: string;
  legacyName: string;
  tool: RuntimeInput['tools'][number];
}

/**
 * Resolves deterministic exposed tool names for Pi (`--no-builtin-tools`).
 * Safe canonical tool names are exposed directly so models do not mismatch
 * prompt instructions against opaque `tidehand_N` aliases; unsafe, overly long,
 * or colliding names fall back to a unique `tidehand_<index>` identifier.
 */
export function resolvePiToolBindings(tools: RuntimeInput['tools']): PiToolBinding[] {
  const claimed = new Set<string>();
  return tools.map((tool, index) => {
    const legacyName = `tidehand_${index}`;
    const candidate = tool.name.trim();
    let exposedName: string;
    if (SAFE_PI_TOOL_NAME.test(candidate) && !claimed.has(candidate)) {
      exposedName = candidate;
    } else {
      exposedName = legacyName;
      let suffix = 0;
      while (claimed.has(exposedName)) {
        suffix += 1;
        exposedName = `${legacyName}_${suffix}`;
      }
    }
    claimed.add(exposedName);
    return { exposedName, legacyName, tool };
  });
}

export const SAFE_GEMINI_MODEL_ID = /^[A-Za-z0-9._:@-]+$/u;
const SAFE_AZURE_API_VERSION = /^[0-9]{4}-[0-9]{2}-[0-9]{2}(?:-[a-z0-9]+)?$/iu;

export function extractProxyAction(pathName: string | undefined, token: string): string | undefined {
  if (!pathName || !pathName.startsWith('/')) return undefined;
  const slashIdx = pathName.indexOf('/', 1);
  if (slashIdx <= 1) return undefined;
  const candidate = pathName.slice(1, slashIdx);
  const bufA = Buffer.from(candidate, 'utf8');
  const bufB = Buffer.from(token, 'utf8');
  if (bufA.length !== bufB.length || !timingSafeEqual(bufA, bufB)) return undefined;
  return pathName.slice(slashIdx + 1);
}

export function sanitizeProxyQuery(rawQuery: string, protocol: string): string {
  if (!rawQuery) return '';
  const incoming = new URLSearchParams(rawQuery);
  const out = new URLSearchParams();
  if (protocol === 'google-generative-ai') {
    if (incoming.get('alt') === 'sse') out.set('alt', 'sse');
  } else if (protocol === 'azure-openai-responses') {
    const apiVersion = incoming.get('api-version');
    if (apiVersion && SAFE_AZURE_API_VERSION.test(apiVersion)) {
      out.set('api-version', apiVersion);
    }
  }
  return out.toString();
}
