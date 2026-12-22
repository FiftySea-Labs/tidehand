import { execFileSync } from 'node:child_process';
import { userInfo } from 'node:os';
import { HostError, type Data, type Store } from '../../shared/host';
import {
  GLOBAL_USER_PROFILE_ID,
  isGenericOwnerPlaceholder,
  sanitizeUserDisplayName,
  syncProfileDisplayNameFromOwner,
  UNSAFE_DISPLAY_NAME_RE,
  USER_DISPLAY_NAME_MAX_CHARS,
} from '../policy/user-profile-policy';
import {
  buildPresetPrincipalPolicy,
  isValidPrincipalPolicy,
  OWNER_PRINCIPAL_ID,
  REMOTE_PRINCIPALS_TABLE,
  type PrincipalAclPolicy,
} from '../remote/acl/types';
import { version } from './common';
import {
  containsSecretCredential,
  GLOBAL_USER_PROFILE_MAX_BYTES,
  GLOBAL_USER_PROFILE_TABLE,
  type GlobalUserProfileRecord,
} from './memory-model';

export {
  GLOBAL_USER_PROFILE_ID,
  isGenericOwnerPlaceholder,
  sanitizeUserDisplayName,
  syncProfileDisplayNameFromOwner,
  USER_DISPLAY_NAME_MAX_CHARS,
};

const GENERIC_SYSTEM_USERNAMES = new Set(['root', 'admin', 'administrator', 'user', 'guest', 'owner', 'nobody']);
const UNSAFE_DISPLAY_NAME_STRIP_RE = new RegExp(UNSAFE_DISPLAY_NAME_RE.source, 'g');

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

export type UserProfileView = GlobalUserProfileRecord & {
  displayName: string;
  suggestedDisplayName?: string;
  bytes: number;
  maxBytes: number;
};

/**
 * Encapsulates owner global user-profile CRUD & restore operations shared by `memory.ts`.
 */
export function createUserProfileOps(store: Store, clock: () => number) {
  function getUserProfile(): UserProfileView {
    const existing = store.get<GlobalUserProfileRecord>(GLOBAL_USER_PROFILE_TABLE, GLOBAL_USER_PROFILE_ID);
    const body = existing?.text ?? '';
    const displayName = typeof existing?.displayName === 'string' ? existing.displayName : '';
    const suggestedDisplayName = displayName ? undefined : probeLocalUserDisplayName();
    return {
      id: GLOBAL_USER_PROFILE_ID,
      version: existing?.version ?? 0,
      displayName,
      ...(suggestedDisplayName ? { suggestedDisplayName } : {}),
      text: body,
      updatedAt: existing?.updatedAt ?? 0,
      bytes: Buffer.byteLength(body, 'utf8'),
      maxBytes: GLOBAL_USER_PROFILE_MAX_BYTES,
    };
  }

  function saveUserProfile(input: Data): UserProfileView {
    return store.transaction(() => {
      const existing = store.get<GlobalUserProfileRecord>(GLOBAL_USER_PROFILE_TABLE, GLOBAL_USER_PROFILE_ID);
      if (existing || input.expectedVersion !== undefined) {
        if (existing) version(existing, input.expectedVersion);
        else if (input.expectedVersion !== 0) {
          throw new HostError('VERSION_CONFLICT', { id: GLOBAL_USER_PROFILE_ID, version: 0 });
        }
      }
      const hasDisplayName = Object.hasOwn(input, 'displayName') && input.displayName !== undefined;
      const hasText = Object.hasOwn(input, 'text') && input.text !== undefined;
      if (!hasDisplayName && !hasText) {
        throw new HostError('INVALID_FIELD', { field: 'text', reason: 'Expected displayName or text.' });
      }

      const nextDisplayName = hasDisplayName
        ? normalizeOwnerProfileDisplayName(input.displayName, 'displayName')
        : typeof existing?.displayName === 'string'
          ? existing.displayName
          : '';

      let nextText = existing?.text ?? '';
      if (hasText) {
        if (typeof input.text !== 'string') {
          throw new HostError('INVALID_FIELD', { field: 'text', reason: 'Expected string.' });
        }
        nextText = input.text.trim();
        if (containsSecretCredential(nextText)) {
          throw new HostError('SETTINGS_SECRET_FIELD_FORBIDDEN', {
            field: 'text',
            reason: 'Global user profile must not contain API keys, tokens, or credentials.',
          });
        }
        const bytes = Buffer.byteLength(nextText, 'utf8');
        if (bytes > GLOBAL_USER_PROFILE_MAX_BYTES) {
          throw new HostError('USER_PROFILE_BUDGET_EXCEEDED', {
            bytes,
            maxBytes: GLOBAL_USER_PROFILE_MAX_BYTES,
          });
        }
      }

      const ts = clock();
      const saved = store.put<GlobalUserProfileRecord>(GLOBAL_USER_PROFILE_TABLE, {
        id: GLOBAL_USER_PROFILE_ID,
        version: (existing?.version ?? 0) + 1,
        displayName: nextDisplayName,
        text: nextText,
        updatedAt: ts,
      });
      if (hasDisplayName) {
        syncOwnerPrincipalDisplayName(store, nextDisplayName, ts);
      }
      const suggestedDisplayName = nextDisplayName ? undefined : probeLocalUserDisplayName();
      return {
        ...saved,
        displayName: nextDisplayName,
        ...(suggestedDisplayName ? { suggestedDisplayName } : {}),
        bytes: Buffer.byteLength(nextText, 'utf8'),
        maxBytes: GLOBAL_USER_PROFILE_MAX_BYTES,
      };
    });
  }

  function restoreUserProfile(beforeSnapshot: Data, expectedVersion: number): UserProfileView {
    const payload: Data = { expectedVersion };
    if (Object.hasOwn(beforeSnapshot, 'displayName')) {
      payload.displayName = typeof beforeSnapshot.displayName === 'string' ? beforeSnapshot.displayName : '';
    }
    if (Object.hasOwn(beforeSnapshot, 'text') || !Object.hasOwn(beforeSnapshot, 'displayName')) {
      payload.text = typeof beforeSnapshot.text === 'string' ? beforeSnapshot.text : '';
    }
    return saveUserProfile(payload);
  }

  return { getUserProfile, saveUserProfile, restoreUserProfile };
}
