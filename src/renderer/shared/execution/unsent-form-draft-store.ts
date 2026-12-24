import { createSignal } from 'solid-js';
import { getQueryCacheHostScope, onClearQueryCacheForHost, subscribeQueryCacheHostScope } from '../../app/query-cache';

export const MAX_UNSENT_FORM_DRAFT_CARDS = 50;

export interface UnsentFormDraftKeyParts {
  readonly hostId?: string;
  readonly sessionId: string;
  readonly turnId: string;
  readonly requestId: string;
}

export interface UnsentFormDraftEntry {
  readonly fieldId: string;
  readonly label: string;
  readonly value: string;
  readonly path?: string;
  readonly inputKind?: 'text' | 'other';
}

export interface UnsentFormDraftRecord {
  readonly key: string;
  readonly hostId: string;
  readonly kind: 'a2ui' | 'ask_user';
  readonly sessionId: string;
  readonly turnId: string;
  readonly requestId: string;
  readonly title?: string;
  readonly entries: readonly UnsentFormDraftEntry[];
  readonly updatedAt: number;
}

const SECRET_SINGLE_TOKENS = new Set([
  'password',
  'passwd',
  'pwd',
  'secret',
  'secrets',
  'token',
  'tokens',
  'apikey',
  'credential',
  'credentials',
  'privatekey',
  'passphrase',
  'otp',
  'totp',
  'pin',
  'cvv',
  'auth',
  'cookie',
  'cookies',
  'session',
  'vault',
  'bearer',
]);

const SECRET_TOKEN_PAIRS = new Set([
  'api:key',
  'api:keys',
  'private:key',
  'private:keys',
  'access:key',
  'access:token',
  'refresh:token',
  'auth:token',
  'pin:code',
  'session:id',
  'session:key',
  'session:token',
]);

// Comprehensive CJK sensitive field patterns (password, passphrase, secret key, private key, token, credential, OTP, bank card, payment password).
const SECRET_ZH_PATTERN =
  /\u5bc6\u7801|\u53e3\u4ee4|\u5bc6\u94a5|\u79d8\u94a5|\u79c1\u94a5|\u4ee4\u724c|\u51ed\u8bc1|\u51ed\u636e|\u9a8c\u8bc1\u7801|\u94f6\u884c\u5361|\u652f\u4ed8\u5bc6\u7801/u;

const SECRET_INPUT_TYPES = new Set(['password', 'obscured', 'secret']);

const SECRET_VALUE_PREFIX_PATTERNS = [
  /^sk-[A-Za-z0-9_-]{8,}/,
  /^ghp_[A-Za-z0-9_]{8,}/,
  /^gho_[A-Za-z0-9_]{8,}/,
  /^Bearer\s+\S+/i,
  /-----BEGIN\s+[A-Z0-9\s]+-----/,
];

function tokenizeIdentifier(raw: string): string[] {
  // Split camelCase / PascalCase boundaries (e.g. `userPassword`, `openaiApiKey`, `SSHPrivateKey`, `db2Token`)
  // and delimiter characters (`_`, `-`, `/`, `.`, spaces, punctuation).
  const splitCamel = raw.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2');
  return splitCamel
    .toLowerCase()
    .split(/[^a-z0-9]+/g)
    .filter(Boolean);
}

function hasSecretFieldName(candidate: string): boolean {
  if (SECRET_ZH_PATTERN.test(candidate)) return true;
  const tokens = tokenizeIdentifier(candidate);
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    if (SECRET_SINGLE_TOKENS.has(token)) return true;
    if (i + 1 < tokens.length) {
      const pair = `${token}:${tokens[i + 1]!}`;
      if (SECRET_TOKEN_PAIRS.has(pair)) return true;
    }
  }
  return false;
}

/**
 * Returns true if a typed field value looks like an API key, GitHub token, Bearer token, or PEM block.
 */
export function isSecretDraftValue(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed) return false;
  return SECRET_VALUE_PREFIX_PATTERNS.some((pattern) => pattern.test(trimmed));
}

/**
 * Returns true if a form or question field may hold a password, secret, or Vault credential.
 * Secret fields and secret-shaped values are strictly excluded from unsent draft retention.
 */
export function isSecretFormField(meta: {
  isSecret?: boolean;
  secret?: boolean;
  sensitive?: boolean;
  ephemeralPrivacy?: boolean;
  secretHandoff?: boolean;
  inputType?: unknown;
  textFieldType?: unknown;
  fieldId?: string;
  path?: string;
  label?: string;
  value?: unknown;
}): boolean {
  if (
    meta.isSecret === true ||
    meta.secret === true ||
    meta.sensitive === true ||
    meta.ephemeralPrivacy === true ||
    meta.secretHandoff === true
  ) {
    return true;
  }
  if (typeof meta.inputType === 'string' && SECRET_INPUT_TYPES.has(meta.inputType.toLowerCase())) {
    return true;
  }
  if (typeof meta.textFieldType === 'string' && SECRET_INPUT_TYPES.has(meta.textFieldType.toLowerCase())) {
    return true;
  }
  if (meta.value !== undefined && isSecretDraftValue(meta.value)) {
    return true;
  }
  for (const candidate of [meta.fieldId, meta.path, meta.label]) {
    if (typeof candidate === 'string' && candidate && hasSecretFieldName(candidate)) {
      return true;
    }
  }
  return false;
}

function resolveDraftHostId(hostId?: string): string {
  const trimmed = typeof hostId === 'string' ? hostId.trim() : '';
  return trimmed || getQueryCacheHostScope() || 'local';
}

export function makeUnsentFormDraftKey(parts: UnsentFormDraftKeyParts): string {
  const hostId = resolveDraftHostId(parts.hostId);
  return `${hostId}\u0000${parts.sessionId}\u0000${parts.turnId}\u0000${parts.requestId}`;
}

export function formatUnsentDraftForCopy(entries: readonly UnsentFormDraftEntry[]): string {
  if (entries.length === 1) return entries[0]!.value;
  return entries.map((entry) => (entry.label ? `${entry.label}: ${entry.value}` : entry.value)).join('\n');
}

export interface UnsentFormDraftStore {
  save(params: {
    kind: 'a2ui' | 'ask_user';
    hostId?: string;
    sessionId: string;
    turnId: string;
    requestId: string;
    title?: string;
    cardSecret?: boolean;
    entries: readonly (UnsentFormDraftEntry & {
      isSecret?: boolean;
      secret?: boolean;
      sensitive?: boolean;
      inputType?: unknown;
      textFieldType?: unknown;
    })[];
  }): UnsentFormDraftRecord | undefined;
  get(parts: UnsentFormDraftKeyParts): UnsentFormDraftRecord | undefined;
  peek(parts: UnsentFormDraftKeyParts): UnsentFormDraftRecord | undefined;
  getByKey(key: string): UnsentFormDraftRecord | undefined;
  clear(parts: UnsentFormDraftKeyParts): void;
  clearByKey(key: string): void;
  clearForHost(hostId: string): void;
  clearAll(): void;
  listForSession(sessionId: string, hostId?: string): UnsentFormDraftRecord[];
  size(): number;
}

/**
 * Creates a bounded in-memory LRU store (max 50 cards) for non-secret user-typed answers
 * on A2UI forms and `ask_user` cards. Keys include `hostId` so drafts never leak across hosts,
 * and `clearAll()` is invoked on App Lock, host switch, and cache clear.
 */
export function createUnsentFormDraftStore(
  maxCards = MAX_UNSENT_FORM_DRAFT_CARDS,
  now: () => number = Date.now,
): UnsentFormDraftStore {
  const map = new Map<string, UnsentFormDraftRecord>();
  const [version, setVersion] = createSignal(0);
  const bump = () => setVersion((v) => v + 1);

  function save(params: Parameters<UnsentFormDraftStore['save']>[0]): UnsentFormDraftRecord | undefined {
    const hostId = resolveDraftHostId(params.hostId);
    const sessionId = params.sessionId.trim();
    const turnId = params.turnId.trim();
    const requestId = params.requestId.trim();
    if (!sessionId || !turnId || !requestId) return undefined;
    const key = makeUnsentFormDraftKey({ hostId, sessionId, turnId, requestId });

    if (params.cardSecret === true) {
      if (map.delete(key)) bump();
      return undefined;
    }

    const sanitized: UnsentFormDraftEntry[] = [];
    for (const raw of params.entries) {
      const val = typeof raw.value === 'string' ? raw.value.trim() : '';
      if (!val) continue;
      if (
        isSecretFormField({
          isSecret: raw.isSecret,
          secret: raw.secret,
          sensitive: raw.sensitive,
          inputType: raw.inputType,
          textFieldType: raw.textFieldType,
          fieldId: raw.fieldId,
          path: raw.path,
          label: raw.label,
          value: raw.value,
        })
      ) {
        continue;
      }
      sanitized.push({
        fieldId: raw.fieldId,
        label: raw.label,
        value: raw.value,
        ...(raw.path ? { path: raw.path } : {}),
        ...(raw.inputKind ? { inputKind: raw.inputKind } : {}),
      });
    }

    if (sanitized.length === 0) {
      if (map.delete(key)) bump();
      return undefined;
    }

    const record: UnsentFormDraftRecord = {
      key,
      hostId,
      kind: params.kind,
      sessionId,
      turnId,
      requestId,
      ...(params.title?.trim() ? { title: params.title.trim() } : {}),
      entries: sanitized,
      updatedAt: now(),
    };
    // LRU promotion: delete then re-insert at tail.
    map.delete(key);
    map.set(key, record);
    while (map.size > maxCards) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
    bump();
    return record;
  }

  function getByKey(key: string): UnsentFormDraftRecord | undefined {
    version();
    return map.get(key);
  }

  function get(parts: UnsentFormDraftKeyParts): UnsentFormDraftRecord | undefined {
    return getByKey(makeUnsentFormDraftKey(parts));
  }

  function peek(parts: UnsentFormDraftKeyParts): UnsentFormDraftRecord | undefined {
    return map.get(makeUnsentFormDraftKey(parts));
  }

  function clearByKey(key: string): void {
    if (map.delete(key)) bump();
  }

  function clear(parts: UnsentFormDraftKeyParts): void {
    clearByKey(makeUnsentFormDraftKey(parts));
  }

  function clearForHost(hostId: string): void {
    const scope = hostId.trim();
    if (!scope) return;
    let removed = false;
    for (const [key, record] of map) {
      if (record.hostId === scope) {
        map.delete(key);
        removed = true;
      }
    }
    if (removed) bump();
  }

  function clearAll(): void {
    if (map.size === 0) return;
    map.clear();
    bump();
  }

  function listForSession(sessionId: string, hostId?: string): UnsentFormDraftRecord[] {
    version();
    const trimmed = sessionId.trim();
    if (!trimmed) return [];
    const scope = resolveDraftHostId(hostId);
    const results: UnsentFormDraftRecord[] = [];
    for (const record of map.values()) {
      if (record.hostId === scope && record.sessionId === trimmed) results.push(record);
    }
    return results;
  }

  function size(): number {
    version();
    return map.size;
  }

  return { save, get, peek, getByKey, clear, clearByKey, clearForHost, clearAll, listForSession, size };
}

/**
 * App-scoped singleton living above chat view unmount so switching sessions or views
 * retains unsent non-secret card answers until App Lock, host switch, or explicit clear.
 */
export const unsentFormDraftStore = createUnsentFormDraftStore();

export function clearAllUnsentFormDrafts(): void {
  unsentFormDraftStore.clearAll();
}

// Automatically flush unsent form drafts on host switch or host cache clear.
subscribeQueryCacheHostScope(() => {
  unsentFormDraftStore.clearAll();
});
onClearQueryCacheForHost((hostId) => {
  unsentFormDraftStore.clearForHost(hostId);
});
