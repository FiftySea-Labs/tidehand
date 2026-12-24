import type { AppearancePreference } from '../../../shared/appearance';
import { HostError, type Data, type Run, type Store } from '../../../shared/host';
import type { MemoryCandidateRecord, StoredBotForSettings } from './specs';
import { STORE_TABLES } from '../../../shared/store-tables';

const SECRET_KEY_PATTERN = /token|password|secret|api.?key|authorization|credential|cookie|private.?key/i;

/**
 * Recursively rejects payloads containing secret-like property names so credentials
 * never transit through product settings tools.
 */
export function assertNoSecretFields(value: unknown, path = ''): void {
  if (!value || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      assertNoSecretFields(value[i], `${path}[${i}]`);
    }
    return;
  }
  for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
    const fieldPath = path ? `${path}.${key}` : key;
    if (SECRET_KEY_PATTERN.test(key)) {
      throw new HostError('SETTINGS_SECRET_FIELD_FORBIDDEN', {
        field: fieldPath,
        reason:
          'Credentials, API keys, and tokens must never be passed through settings tools. Use open_settings_link to direct the user to Settings.',
      });
    }
    assertNoSecretFields(nested, fieldPath);
  }
}

/**
 * Checks whether the current BOT has unreviewed non-owner memory taint.
 * Uses a memory-change taint guard to block cross-session indirect
 * prompt injection from escalating into global product settings writes.
 */
export function isBotMemoryTainted(store: Store, botId: string): boolean {
  const bot = store.get<StoredBotForSettings>(STORE_TABLES.bots, botId);
  if (bot?.settingsWriteTaintedBy) return true;
  const candidates = store.list<MemoryCandidateRecord>(STORE_TABLES.memory_candidates);
  return candidates.some((row) => row.botId === botId && row.status === 'pending' && row.nonOwnerOrigin === true);
}

/**
 * Enforces owner-only interactive 1:1 provenance before any product settings mutation.
 */
export function assertOwnerSettingsWrite(store: Store, run: Run, nonOwnerRun: boolean, section: string): void {
  if (run.request.executor.kind !== 'bot' || run.request.trigger !== 'bot_message') {
    throw new HostError('SETTINGS_NON_INTERACTIVE_FORBIDDEN', {
      section,
      trigger: run.request.trigger,
      reason: 'Product settings can only be changed during an interactive 1:1 BOT conversation.',
    });
  }
  const isGroupChannel = run.request.origin?.kind === 'channel' && run.request.origin?.chatType === 'group';
  const isNativeGroupChat = run.request.origin?.isGroupChat === true || Boolean(run.request.target.groupChatId);
  if (isGroupChannel || isNativeGroupChat) {
    throw new HostError('SETTINGS_GROUP_FORBIDDEN', {
      section,
      reason: 'Product settings cannot be changed from group chats.',
    });
  }
  const originKind = typeof run.request.origin?.kind === 'string' ? run.request.origin.kind : '';
  if (originKind === 'webhook' || originKind === 'schedule') {
    throw new HostError('SETTINGS_NON_INTERACTIVE_FORBIDDEN', {
      section,
      originKind,
      reason: 'Automated triggers cannot modify product settings.',
    });
  }
  const isNonOwnerChannel = run.request.origin?.kind === 'channel' && run.request.origin?.isOwner !== true;
  if (nonOwnerRun || isNonOwnerChannel) {
    throw new HostError('SETTINGS_OWNER_REQUIRED', {
      section,
      reason: 'Only the host owner can change product settings.',
    });
  }
  const isGlobalSection = section !== 'bot_self_tighten';
  if (isGlobalSection && isBotMemoryTainted(store, run.request.executor.id)) {
    throw new HostError('SETTINGS_MEMORY_TAINTED', {
      section,
      botId: run.request.executor.id,
      reason:
        'Global settings writes are paused for this BOT until unreviewed non-owner memory items are reviewed by the owner.',
    });
  }
}

export function stripAppearanceVersion(pref: AppearancePreference): Data {
  const { version: _ignored, ...rest } = pref;
  return { ...rest };
}

export function summarizePatchKeys(section: string, patch: Data): string {
  const entries = Object.entries(patch)
    .slice(0, 3)
    .map(([k, v]) => `${k}=${JSON.stringify(v)}`);
  const suffix = Object.keys(patch).length > 3 ? `, +${Object.keys(patch).length - 3} more` : '';
  return `${section}: ${entries.join(', ')}${suffix}`;
}
