import type { AppStateStatus } from 'react-native';
import type { MobileAppState, MobileNetworkKind } from '@tidehand/remote-protocol';
import type { MobileChatMessage, MobileConversationItem } from '../../features/bots/botChatStore';
import type { MobileGroupSession } from '../../features/groups/groupChatStore';
import type { HostPoolProfile } from '../../features/hosts/hostPool';
import type { PairedHostCredential } from '../../transport/secureStore';

export const LANGUAGE_STORAGE_KEY = 'tidehand.mobile.language.v1';
export const COLD_START_META_TIMEOUT_MS = 1_500;
export const QUIET_START_GRACE_MS = 3_500;

export function mapNetworkState(state: { isConnected?: boolean | null; type?: string | null }): MobileNetworkKind {
  const type = String(state.type ?? '').toUpperCase();
  if (state.isConnected === false || type === 'NONE') {
    return 'none';
  }
  if (type === 'WIFI' || type === 'ETHERNET') {
    return 'wifi';
  }
  if (type === 'CELLULAR') {
    return 'cellular';
  }
  return 'wifi';
}

export function toCacheableMessages(
  messages: readonly MobileChatMessage[],
): Array<{ id: string; role: 'user' | 'assistant'; text: string; createdAt: number }> {
  const out: Array<{ id: string; role: 'user' | 'assistant'; text: string; createdAt: number }> = [];
  for (const m of messages) {
    if (m.role === 'user' || m.role === 'assistant') {
      out.push({ id: m.id, role: m.role, text: m.text, createdAt: m.createdAt });
    }
  }
  return out;
}

export function mergeOlderMessages(
  older: readonly MobileChatMessage[],
  existing: readonly MobileChatMessage[],
): MobileChatMessage[] {
  const seen = new Set(existing.map((m) => m.id));
  const prefix = older.filter((m) => !seen.has(m.id));
  return [...prefix, ...existing];
}

export function isActiveStatus(status: string | undefined): boolean {
  return status === 'running' || status === 'queued' || status === 'preparing';
}

export function mapAppState(state: AppStateStatus): MobileAppState {
  if (state === 'active') return 'active';
  if (state === 'inactive') return 'inactive';
  return 'background';
}

export function credToProfile(cred: PairedHostCredential, order: number): HostPoolProfile {
  return {
    hostId: cred.hostId,
    alias: cred.hostName || cred.hostId,
    hostPubKey: cred.hostPubKey,
    relayUrl: cred.relayUrl,
    lanHint: cred.lanHint,
    order,
  };
}

export function areBotConversationsEqual(
  existing: readonly MobileConversationItem[] | undefined,
  incoming: readonly MobileConversationItem[],
): boolean {
  return Boolean(
    existing &&
      existing.length === incoming.length &&
      existing.every(
        (row, idx) =>
          row.id === incoming[idx]?.id &&
          row.botId === incoming[idx]?.botId &&
          row.title === incoming[idx]?.title &&
          row.updatedAt === incoming[idx]?.updatedAt &&
          row.version === incoming[idx]?.version &&
          row.archived === incoming[idx]?.archived,
      ),
  );
}

export function areGroupSessionsEqual(
  existing: readonly MobileGroupSession[] | undefined,
  incoming: readonly MobileGroupSession[],
): boolean {
  return Boolean(
    existing &&
      existing.length === incoming.length &&
      existing.every(
        (row, idx) =>
          row.id === incoming[idx]?.id &&
          row.groupChatId === incoming[idx]?.groupChatId &&
          row.title === incoming[idx]?.title &&
          row.updatedAt === incoming[idx]?.updatedAt,
      ),
  );
}
