import type { WebhookJsonFilter } from '@tidehand/remote-protocol';
import { HostError } from '../../shared/host';

export const MAX_WEBHOOK_JSON_FILTERS = 32;
const MAX_POINTER_CHARS = 256;
const MAX_VALUE_CHARS = 512;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * Resolves an RFC 6901 JSON Pointer against an arbitrary JSON value.
 * Returns `{ found: false }` when any path segment is missing or unsafe.
 */
export function resolveJsonPointer(root: unknown, pointer: string): { found: true; value: unknown } | { found: false } {
  if (pointer === '') return { found: true, value: root };
  if (!pointer.startsWith('/')) return { found: false };
  const segments = pointer.slice(1).split('/');
  let current: unknown = root;
  for (const rawSeg of segments) {
    // RFC 6901 unescaping order: `~1` -> `/`, then `~0` -> `~`.
    const seg = rawSeg.replace(/~1/g, '/').replace(/~0/g, '~');
    if (Array.isArray(current)) {
      if (!/^(?:0|[1-9]\d*)$/.test(seg)) return { found: false };
      const idx = Number.parseInt(seg, 10);
      if (idx < 0 || idx >= current.length) return { found: false };
      current = current[idx];
    } else if (current !== null && typeof current === 'object') {
      if (FORBIDDEN_KEYS.has(seg) || !Object.hasOwn(current, seg)) {
        return { found: false };
      }
      current = (current as Record<string, unknown>)[seg];
    } else {
      return { found: false };
    }
  }
  return { found: true, value: current };
}

/** Validates and normalizes user-supplied RFC 6901 JSON Pointer filters. */
export function parseWebhookJsonFilters(raw: unknown): WebhookJsonFilter[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || raw.length > MAX_WEBHOOK_JSON_FILTERS) {
    throw new HostError('INVALID_FIELD', { field: 'jsonFilters' });
  }
  const out: WebhookJsonFilter[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new HostError('INVALID_FIELD', { field: 'jsonFilters' });
    }
    const rec = item as Record<string, unknown>;
    if (typeof rec.pointer !== 'string' || rec.pointer.length > MAX_POINTER_CHARS) {
      throw new HostError('INVALID_FIELD', { field: 'jsonFilters.pointer' });
    }
    const pointer = rec.pointer.trim();
    if (pointer !== '' && !pointer.startsWith('/')) {
      throw new HostError('INVALID_FIELD', { field: 'jsonFilters.pointer' });
    }
    const v = rec.value;
    if (
      v !== null &&
      typeof v !== 'string' &&
      typeof v !== 'boolean' &&
      !(typeof v === 'number' && Number.isFinite(v))
    ) {
      throw new HostError('INVALID_FIELD', { field: 'jsonFilters.value' });
    }
    if (typeof v === 'string' && v.length > MAX_VALUE_CHARS) {
      throw new HostError('INVALID_FIELD', { field: 'jsonFilters.value' });
    }
    out.push({ pointer, value: v });
  }
  return out;
}

/** Evaluates all JSON Pointer filters (logical AND) against a parsed JSON payload. */
export function matchesWebhookJsonFilters(
  parsedPayload: unknown,
  filters: readonly WebhookJsonFilter[] | undefined,
): boolean {
  if (!filters || filters.length === 0) return true;
  if (parsedPayload === undefined) return false;
  for (const filter of filters) {
    const resolved = resolveJsonPointer(parsedPayload, filter.pointer);
    if (!resolved.found || resolved.value !== filter.value) return false;
  }
  return true;
}
