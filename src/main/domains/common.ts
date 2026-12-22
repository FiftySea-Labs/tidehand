import { createHash, randomUUID } from 'node:crypto';
import { HostError, type Data, type Item, type ModelSelection, type Store } from '../../shared/host';
import { matchesAllTerms, parseFtsQuery } from '../storage/fts-query';

export const terminal = new Set(['succeeded', 'partial', 'failed', 'cancelled', 'interrupted']);
export const id = randomUUID;
export const MAX_CONVERSATION_MESSAGE_CHARS = 100_000;

function valueType(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

export function text(value: unknown, field: string, max = 16_000) {
  if (typeof value !== 'string') {
    const received = valueType(value);
    throw new HostError('INVALID_FIELD', {
      field,
      expected: 'string',
      received,
      reason: value === undefined ? 'Required non-empty string' : `Expected a non-empty string (received ${received})`,
    });
  }
  const trimmed = value.trim();
  if (!trimmed) {
    throw new HostError('INVALID_FIELD', { field, reason: 'Required non-empty string' });
  }
  if (value.length > max) {
    throw new HostError('INVALID_FIELD', { field, reason: `Must be at most ${max} characters` });
  }
  return trimmed;
}

export function optionalText(value: unknown, field: string, max = 16_000) {
  return value === undefined || value === null || value === '' ? undefined : text(value, field, max);
}

export function object(value: unknown, field: string): Data {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    const received = valueType(value);
    throw new HostError('INVALID_FIELD', {
      field,
      expected: 'object',
      received,
      reason: `Expected a JSON object (received ${received})`,
    });
  }
  return value as Data;
}

export function strings(value: unknown, field: string, max = 50) {
  if (!Array.isArray(value) || value.length > max) {
    throw new HostError('INVALID_FIELD', {
      field,
      expected: 'array',
      received: valueType(value),
      reason: `Expected an array of at most ${max} strings`,
    });
  }
  return value.map((entry) => text(entry, field, 1024));
}

export function integer(value: unknown, field: string, min: number, max: number) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new HostError('INVALID_FIELD', {
      field,
      expected: 'integer',
      received: valueType(value),
      reason: `Expected an integer between ${min} and ${max}`,
    });
  }
  return value;
}

export function bool(value: unknown, field: string) {
  if (typeof value !== 'boolean') {
    const received = valueType(value);
    throw new HostError('INVALID_FIELD', {
      field,
      expected: 'boolean',
      received,
      reason: `Expected a boolean (received ${received})`,
    });
  }
  return value;
}

export function read<T extends Item>(store: Store, table: string, key: string, code: string): T {
  const row = store.get<T>(table, key);
  if (!row) throw new HostError(code, { id: key });
  return row;
}

export function version(row: Item, expected: unknown) {
  if (expected !== row.version) throw new HostError('VERSION_CONFLICT', { id: row.id, version: row.version });
}

export function selection(value: unknown): ModelSelection | undefined {
  if (value === undefined || value === null) return undefined;
  const source = object(value, 'selection');
  const effort = optionalText(source.effort, 'effort', 80);
  const fast = source.fast === true ? true : undefined;
  if (source.kind === 'direct') {
    return {
      kind: 'direct',
      connectionId: text(source.connectionId, 'connectionId', 200),
      modelId: text(source.modelId, 'modelId', 300),
      effort,
      fast,
    };
  }
  if (source.kind === 'modelRoute') {
    return { kind: 'modelRoute', routeId: text(source.routeId, 'routeId', 200), effort, fast };
  }
  if (source.kind === 'providerRoute') {
    return {
      kind: 'providerRoute',
      routeId: text(source.routeId, 'routeId', 200),
      modelKey: text(source.modelKey, 'modelKey', 640),
      effort,
      fast,
    };
  }
  throw new HostError('INVALID_MODEL_SELECTION', {
    field: 'selection.kind',
    reason: 'Must be one of: direct, modelRoute, providerRoute',
    allowedValues: ['direct', 'modelRoute', 'providerRoute'],
  });
}

function normalized(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalized);
  if (!value || typeof value !== 'object') return value;
  const source = value as Data;
  return Object.fromEntries(
    Object.keys(source)
      .sort()
      .map((key) => [key, normalized(source[key])]),
  );
}

export function digest(value: unknown) {
  return createHash('sha256')
    .update(JSON.stringify(normalized(value)) ?? 'null')
    .digest('hex');
}

/**
 * Advances a prepared run's `contextFingerprint` with a deterministic decorator stamp and
 * records the stamp on `metadata.contextFingerprintStamps` so in-place native compaction
 * can replay the exact post-base decorator chain without invalidating warm CLI handles.
 */
export function appendContextFingerprintStamp(
  prepared: { contextFingerprint?: string; metadata?: Data },
  payload: unknown,
): string {
  const stamp = digest(payload);
  const next = digest([prepared.contextFingerprint, stamp]);
  prepared.contextFingerprint = next;
  const existing = Array.isArray(prepared.metadata?.contextFingerprintStamps)
    ? (prepared.metadata.contextFingerprintStamps as string[])
    : [];
  prepared.metadata = {
    ...prepared.metadata,
    contextFingerprintStamps: [...existing, stamp],
  };
  return next;
}

export const stampFingerprint = appendContextFingerprintStamp;

/**
 * Replays persisted decorator stamps over a freshly computed base fingerprint.
 */
export function replayContextFingerprint(baseFingerprint: string, decoratorStamps?: readonly string[]): string {
  let current = baseFingerprint;
  if (!Array.isArray(decoratorStamps)) return current;
  for (const stamp of decoratorStamps) {
    if (typeof stamp === 'string' && stamp) {
      current = digest([current, stamp]);
    }
  }
  return current;
}

export function lookupText<T extends Item>(store: Store, scope: string, ownerId: string, query: string, field: string) {
  const index = (store as Store & { search?<T extends Item>(scope: string, ownerId: string, query: string): T[] })
    .search;
  if (index) return index.call(store, scope, ownerId, query) as T[];
  const parsed = parseFtsQuery(query);
  if (parsed.allTerms.length === 0) return [];
  return store
    .list<T>(scope)
    .filter(
      (row) => row.botId === ownerId && typeof row[field] === 'string' && matchesAllTerms(row[field], parsed.allTerms),
    );
}

export function requestId(input: Data) {
  return text(input.requestId, 'requestId', 160);
}

export function heading(value: string, fallback: string) {
  return (value.split(/\r?\n/, 1)[0]?.trim() ?? '').slice(0, 75) || fallback;
}

export function sortByCodeUnit<T>(items: readonly T[], key: (item: T) => string): T[] {
  return [...items].sort((a, b) => {
    const ka = key(a);
    const kb = key(b);
    return ka < kb ? -1 : ka > kb ? 1 : 0;
  });
}
