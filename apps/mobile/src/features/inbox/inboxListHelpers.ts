import {
  UNIFIED_INBOX_GROUPS,
  type ResolvedInboxItem,
  type UnifiedInboxDisplayGroup,
  type UnifiedInboxItem,
  type UnifiedInboxSnapshot,
  type UnreadConversationItem,
} from '@tidehand/remote-protocol';
import type { MobileAttentionItem } from '../attention/attentionStore';
import { mobileFormat, type MobileLanguage } from '../../i18n';

export type MobileInboxTab = 'pending' | 'handled';

export interface MobileInboxHostItemEntry {
  item: UnifiedInboxItem;
  hostId: string;
  hostAlias?: string;
}

export interface MobileInboxHostUnreadEntry {
  item: UnreadConversationItem;
  hostId: string;
}

export interface MobileInboxHostResolvedEntry {
  item: ResolvedInboxItem;
  hostId: string;
}

export type MobileInboxRow =
  | { kind: 'empty'; key: string; label: string }
  | { kind: 'group_header'; key: string; group: UnifiedInboxDisplayGroup; count: number }
  | {
      kind: 'attention_item';
      key: string;
      item: UnifiedInboxItem;
      attention: MobileAttentionItem;
      isFocused: boolean;
      hostId: string;
      hostAlias?: string;
    }
  | { kind: 'triage_item'; key: string; item: UnifiedInboxItem; hostId: string }
  | {
      kind: 'memory_group';
      key: string;
      botId: string;
      botName: string;
      hostId: string;
      hostAlias?: string;
      items: UnifiedInboxItem[];
    }
  | {
      kind: 'unread_item';
      key: string;
      item: UnreadConversationItem;
      hostId: string;
      isFirst: boolean;
      isLast: boolean;
    }
  | { kind: 'handled_item'; key: string; item: ResolvedInboxItem; hostId: string; isFirst: boolean; isLast: boolean };

/**
 * Pure helper evaluating whether an AppState status represents an active foreground screen.
 */
export function isForegroundAppState(state: string | null | undefined): boolean {
  return state === 'active';
}

/**
 * Sums unread conversation counts across all connected hosts in the unified inbox cache.
 */
export function computeMobileInboxUnreadCount(unifiedInboxByHost: Record<string, UnifiedInboxSnapshot>): number {
  let total = 0;
  for (const snap of Object.values(unifiedInboxByHost)) {
    total += Math.max(0, snap.counts.unread ?? 0);
  }
  return total;
}

/**
 * Formats a localized relative timestamp for unread conversation rows in Mobile Inbox.
 */
export function formatMobileUnreadTimestamp(
  timestampMs: number,
  language: MobileLanguage,
  nowMs: number = Date.now(),
): string {
  if (!Number.isFinite(timestampMs) || timestampMs <= 0) return '';
  return mobileFormat(language).relativeTime(timestampMs, nowMs);
}

/**
 * Builds deterministic FlatList rows for Mobile Inbox:
 * - `pending`: `decide -> fix -> suggest -> unread` (empty groups omitted)
 * - `handled`: recently settled & restorable audit trail
 */
export function buildMobileInboxRows(params: {
  tab: MobileInboxTab;
  items: readonly MobileInboxHostItemEntry[];
  unread: readonly MobileInboxHostUnreadEntry[];
  resolved: readonly MobileInboxHostResolvedEntry[];
  focusedAttentionId?: string;
  emptyPendingLabel: string;
  emptyHandledLabel: string;
}): MobileInboxRow[] {
  const { tab, items, unread, resolved, focusedAttentionId, emptyPendingLabel, emptyHandledLabel } = params;
  const out: MobileInboxRow[] = [];

  if (tab === 'pending') {
    if (items.length === 0 && unread.length === 0) {
      out.push({ kind: 'empty', key: 'empty-pending', label: emptyPendingLabel });
      return out;
    }

    for (const group of UNIFIED_INBOX_GROUPS) {
      const groupEntries = items.filter((e) => e.item.group === group);
      if (groupEntries.length === 0) continue;
      out.push({ kind: 'group_header', key: `hdr:${group}`, group, count: groupEntries.length });

      // Collapse >= 2 pending memory suggestions from the same host + BOT into a single expandable group card.
      const memoryBuckets = new Map<string, MobileInboxHostItemEntry[]>();
      if (group === 'suggest') {
        for (const entry of groupEntries) {
          if (entry.item.kind !== 'memory_candidate') continue;
          const bucketKey = `${entry.hostId}:${entry.item.entity.id}`;
          const list = memoryBuckets.get(bucketKey);
          if (list) list.push(entry);
          else memoryBuckets.set(bucketKey, [entry]);
        }
      }
      const emittedMemoryGroups = new Set<string>();

      for (const entry of groupEntries) {
        if (group === 'suggest' && entry.item.kind === 'memory_candidate') {
          const bucketKey = `${entry.hostId}:${entry.item.entity.id}`;
          const bucket = memoryBuckets.get(bucketKey);
          if (bucket && bucket.length >= 2) {
            if (!emittedMemoryGroups.has(bucketKey)) {
              emittedMemoryGroups.add(bucketKey);
              out.push({
                kind: 'memory_group',
                key: `memgrp:${bucketKey}`,
                botId: entry.item.entity.id,
                botName: entry.item.entity.name,
                hostId: entry.hostId,
                hostAlias: entry.hostAlias,
                items: bucket.map((b) => b.item),
              });
            }
            continue;
          }
        }
        const att = entry.item.payload?.attention as MobileAttentionItem | undefined;
        if (
          att &&
          (entry.item.kind === 'attention_approval' ||
            entry.item.kind === 'attention_input' ||
            entry.item.kind === 'browser_handoff')
        ) {
          out.push({
            kind: 'attention_item',
            key: `att:${entry.hostId}:${entry.item.id}`,
            item: entry.item,
            attention: att,
            isFocused: Boolean(focusedAttentionId && att.id === focusedAttentionId),
            hostId: entry.hostId,
            hostAlias: entry.hostAlias,
          });
        } else {
          out.push({
            kind: 'triage_item',
            key: `tri:${entry.hostId}:${entry.item.id}`,
            item: entry.item,
            hostId: entry.hostId,
          });
        }
      }
    }

    if (unread.length > 0) {
      const sortedUnread = [...unread].sort(
        (a, b) => b.item.lastMessageAt - a.item.lastMessageAt || a.item.id.localeCompare(b.item.id),
      );
      out.push({ kind: 'group_header', key: 'hdr:unread', group: 'unread', count: sortedUnread.length });
      sortedUnread.forEach((entry, idx) => {
        out.push({
          kind: 'unread_item',
          key: `unr:${entry.hostId}:${entry.item.id}`,
          item: entry.item,
          hostId: entry.hostId,
          isFirst: idx === 0,
          isLast: idx === sortedUnread.length - 1,
        });
      });
    }

    return out;
  }

  if (resolved.length === 0) {
    out.push({ kind: 'empty', key: 'empty-handled', label: emptyHandledLabel });
    return out;
  }

  resolved.forEach((entry, idx) => {
    out.push({
      kind: 'handled_item',
      key: `res:${entry.hostId}:${entry.item.id}:${idx}`,
      item: entry.item,
      hostId: entry.hostId,
      isFirst: idx === 0,
      isLast: idx === resolved.length - 1,
    });
  });
  return out;
}
