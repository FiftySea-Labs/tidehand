import { HostError, type Item, type Store } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { redactInlineSecrets } from './redact';

export const USER_DISPLAY_NAME_MAX_CHARS = 64;
export const GLOBAL_USER_PROFILE_ID = 'owner' as const;

const GENERIC_OWNER_PLACEHOLDERS = new Set(['owner', 'you']);

// Reject line breaks, ASCII/C1 control chars, Unicode line/paragraph separators, bidi/zero-width chars, and XML fence brackets.
// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional security validation blocking control characters
export const UNSAFE_DISPLAY_NAME_RE = /[\u0000-\u001F\u007F-\u009F\u200B-\u200F\u2028-\u202E\u2066-\u2069\uFEFF<>]/;

function containsInlineSecret(value: string): boolean {
  return redactInlineSecrets(value, '[REDACTED]') !== value;
}

/** Returns true when a display name is an uncustomized generic owner placeholder ('Owner' or 'You'). */
export function isGenericOwnerPlaceholder(name: string | undefined): boolean {
  const trimmed = typeof name === 'string' ? name.trim() : '';
  return trimmed.length === 0 || GENERIC_OWNER_PLACEHOLDERS.has(trimmed.toLocaleLowerCase());
}

/**
 * Validates and normalizes a user display name for storage and LLM prompt injection.
 * Empty string is allowed by default so users can clear their custom display name.
 */
export function sanitizeUserDisplayName(raw: unknown, options: { field?: string; allowEmpty?: boolean } = {}): string {
  const field = options.field ?? 'displayName';
  const allowEmpty = options.allowEmpty !== false;
  if (typeof raw !== 'string') {
    throw new HostError('INVALID_FIELD', { field, reason: 'Expected string.' });
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    if (!allowEmpty) {
      throw new HostError('INVALID_FIELD', { field, reason: 'Display name cannot be empty.' });
    }
    return '';
  }
  if (UNSAFE_DISPLAY_NAME_RE.test(trimmed)) {
    throw new HostError('INVALID_FIELD', {
      field,
      reason: 'Display name must not contain line breaks, control characters, or angle brackets.',
    });
  }
  if (trimmed.length > USER_DISPLAY_NAME_MAX_CHARS) {
    throw new HostError('INVALID_FIELD', {
      field,
      reason: `Display name must be ${USER_DISPLAY_NAME_MAX_CHARS} characters or fewer.`,
    });
  }
  if (containsInlineSecret(trimmed)) {
    throw new HostError('SETTINGS_SECRET_FIELD_FORBIDDEN', {
      field,
      reason: 'Display name must not contain API keys, tokens, or credentials.',
    });
  }
  return trimmed;
}

type StoredGlobalProfile = Item & {
  version: number;
  displayName?: string;
  text: string;
  updatedAt: number;
};

/**
 * Mirrors an owner principal rename (`remote.savePrincipal`) back into `global_user_profile`
 * inside an active store transaction and bumps profile version so 1:1 prompts pick up the delta.
 */
export function syncProfileDisplayNameFromOwner(store: Store, ownerDisplayName: string, ts: number): void {
  const normalized = isGenericOwnerPlaceholder(ownerDisplayName)
    ? ''
    : sanitizeUserDisplayName(ownerDisplayName, { field: 'displayName', allowEmpty: true });
  const existing = store.get<StoredGlobalProfile>(STORE_TABLES.global_user_profile, GLOBAL_USER_PROFILE_ID);
  const currentName = existing?.displayName ?? '';
  if (currentName === normalized && existing) return;

  store.put<StoredGlobalProfile>(STORE_TABLES.global_user_profile, {
    id: GLOBAL_USER_PROFILE_ID,
    version: (existing?.version ?? 0) + 1,
    displayName: normalized,
    text: existing?.text ?? '',
    updatedAt: ts,
  });
}
