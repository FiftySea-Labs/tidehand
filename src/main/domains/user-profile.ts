import { execFileSync } from 'node:child_process';
import { userInfo } from 'node:os';
import { HostError, type Store } from '../../shared/host';
import {
  buildPresetPrincipalPolicy,
  isValidPrincipalPolicy,
  OWNER_PRINCIPAL_ID,
  REMOTE_PRINCIPALS_TABLE,
  type PrincipalAclPolicy,
} from '../remote/acl/types';
import { containsSecretCredential, GLOBAL_USER_PROFILE_TABLE, type GlobalUserProfileRecord } from './memory-model';

export const USER_DISPLAY_NAME_MAX_CHARS = 64;
export const GLOBAL_USER_PROFILE_ID = 'owner' as const;

const GENERIC_OWNER_PLACEHOLDERS = new Set(['owner', 'you']);
const GENERIC_SYSTEM_USERNAMES = new Set(['root', 'admin', 'administrator', 'user', 'guest', 'owner', 'nobody']);

// Reject line breaks, ASCII/C1 control chars, Unicode line/paragraph separators, bidi/zero-width chars, and XML fence brackets.
// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional security validation blocking control characters
const UNSAFE_DISPLAY_NAME_RE = /[\u0000-\u001F\u007F-\u009F\u200B-\u200F\u2028-\u202E\u2066-\u2069\uFEFF<>]/;
const UNSAFE_DISPLAY_NAME_STRIP_RE = new RegExp(UNSAFE_DISPLAY_NAME_RE.source, 'g');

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
  if (containsSecretCredential(trimmed)) {
    throw new HostError('SETTINGS_SECRET_FIELD_FORBIDDEN', {
      field,
      reason: 'Display name must not contain API keys, tokens, or credentials.',
    });
  }
  return trimmed;
}

/**
 * Normalizes an owner profile display name for storage, collapsing generic
 * placeholders ('Owner', 'You') to '' symmetrically with ACL-to-profile sync.
 */
export function normalizeOwnerProfileDisplayName(raw: unknown, field = 'displayName'): string {
  const clean = sanitizeUserDisplayName(raw, { field, allowEmpty: true });
  return isGenericOwnerPlaceholder(clean) ? '' : clean;
}

/**
 * Defensively normalizes a stored member display name before injecting it into an LLM prompt.
 * Never throws on legacy records; strips unsafe control/fence characters and clamps length.
 */
export function sanitizeMemberPromptDisplayName(raw: string | undefined): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = raw
    .replace(UNSAFE_DISPLAY_NAME_STRIP_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, USER_DISPLAY_NAME_MAX_CHARS);
  if (!cleaned || containsSecretCredential(cleaned)) return undefined;
  return cleaned;
}

/**
 * Renders the owner's global user profile (`displayName` + optional free-form `text`)
 * into a concise prompt block for owner 1:1 conversations.
 */
export function formatUserProfilePromptText(
  profile: { displayName?: string; text?: string } | undefined,
): string | undefined {
  if (!profile) return undefined;
  const safeName = sanitizeMemberPromptDisplayName(profile.displayName);
  const name = safeName && !isGenericOwnerPlaceholder(safeName) ? safeName : '';
  const body = typeof profile.text === 'string' ? profile.text.trim() : '';

  const lines: string[] = [];
  if (name) {
    lines.push(`User display name: ${name} (address the user by this name naturally when appropriate)`);
  }
  if (body) {
    lines.push(body);
  }
  return lines.length > 0 ? lines.join('\n') : undefined;
}

let cachedSuggestedDisplayName: string | null | undefined;

/**
 * Reads an opt-in local OS display-name suggestion (never auto-persisted or sent to models).
 * Cached once per host process to keep `profile.get` sub-millisecond.
 */
export function probeLocalUserDisplayName(): string | undefined {
  if (cachedSuggestedDisplayName !== undefined) {
    return cachedSuggestedDisplayName ?? undefined;
  }

  const candidates: string[] = [];
  if (process.platform === 'darwin') {
    try {
      const fullName = execFileSync('id', ['-F'], {
        encoding: 'utf8',
        timeout: 1_000,
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
      if (fullName) candidates.push(fullName);
    } catch {
      // Ignore macOS full-name lookup failure and fall back to os.userInfo().
    }
  }
  try {
    const username = userInfo().username?.trim();
    if (username) candidates.push(username);
  } catch {
    // Ignore restricted environment failures.
  }

  for (const candidate of candidates) {
    const lower = candidate.toLocaleLowerCase();
    if (GENERIC_SYSTEM_USERNAMES.has(lower)) continue;
    try {
      const valid = sanitizeUserDisplayName(candidate, { allowEmpty: false });
      cachedSuggestedDisplayName = valid;
      return valid;
    } catch {
      // Skip unsafe OS strings.
    }
  }

  cachedSuggestedDisplayName = null;
  return undefined;
}

/**
 * Mirrors the owner's `global_user_profile.displayName` into `remote_principals('owner')`
 * inside an active store transaction so multi-BOT group chats and ACL views stay in sync.
 */
export function syncOwnerPrincipalDisplayName(store: Store, displayName: string, ts: number): void {
  const nextPrincipalName = displayName.trim() || 'Owner';
  const existing = store.get<PrincipalAclPolicy>(REMOTE_PRINCIPALS_TABLE, OWNER_PRINCIPAL_ID);
  if (existing && isValidPrincipalPolicy(existing) && existing.preset === 'owner') {
    if (existing.displayName === nextPrincipalName) return;
    store.put<PrincipalAclPolicy>(REMOTE_PRINCIPALS_TABLE, {
      ...existing,
      displayName: nextPrincipalName,
      version: existing.version + 1,
      updatedAt: ts,
    });
    return;
  }
  const created = buildPresetPrincipalPolicy('owner', OWNER_PRINCIPAL_ID, nextPrincipalName, ts, 1);
  store.put<PrincipalAclPolicy>(REMOTE_PRINCIPALS_TABLE, created);
}

/**
 * Mirrors an owner principal rename (`remote.savePrincipal`) back into `global_user_profile`
 * inside an active store transaction and bumps profile version so 1:1 prompts pick up the delta.
 */
export function syncProfileDisplayNameFromOwner(store: Store, ownerDisplayName: string, ts: number): void {
  const normalized = isGenericOwnerPlaceholder(ownerDisplayName)
    ? ''
    : sanitizeUserDisplayName(ownerDisplayName, { field: 'displayName', allowEmpty: true });
  const existing = store.get<GlobalUserProfileRecord>(GLOBAL_USER_PROFILE_TABLE, GLOBAL_USER_PROFILE_ID);
  const currentName = existing?.displayName ?? '';
  if (currentName === normalized && existing) return;

  store.put<GlobalUserProfileRecord>(GLOBAL_USER_PROFILE_TABLE, {
    id: GLOBAL_USER_PROFILE_ID,
    version: (existing?.version ?? 0) + 1,
    displayName: normalized,
    text: existing?.text ?? '',
    updatedAt: ts,
  });
}
