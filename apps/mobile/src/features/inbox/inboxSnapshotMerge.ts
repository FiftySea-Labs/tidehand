import {
  buildLegacyInboxSnapshot,
  type LegacyAttentionInput,
  type ResolvedInboxItem,
  type UnifiedInboxItem,
  type UnifiedInboxSnapshot,
  type UnreadConversationItem,
} from '@tidehand/remote-protocol';
import type { MobileAttentionItem } from '../attention/attentionStore';
import type { MobileBotSummary } from '../bots/botChatStore';
import type { MobileFlowSummary } from '../flows/flowStore';
import type { HostPoolEntryState } from '../hosts/hostPool';

export interface MergedMobileInboxSnapshot {
  items: Array<{ item: UnifiedInboxItem; hostId: string; hostAlias?: string }>;
  unread: Array<{ item: UnreadConversationItem; hostId: string }>;
  resolved: Array<{ item: ResolvedInboxItem; hostId: string }>;
}

export interface MobileInboxGroupCounts {
  decide: number;
  fix: number;
  suggest: number;
  actionable: number;
  totalPending: number;
  unread: number;
}

export function decorateItemHost(item: UnifiedInboxItem, hostId: string, hostAlias?: string): UnifiedInboxItem {
  return {
    ...item,
    entity: { ...item.entity, hostId, hostAlias },
  };
}

/**
 * Merges active-host or multi-host Unified Inbox snapshots and falls back to
 * legacy attention projection for older hosts that do not advertise `unified-inbox-v1`.
 */
export function mergeMobileInboxSnapshots(params: {
  scope: 'active' | 'all';
  multiHost: boolean;
  activeHostId: string;
  activeHostAlias: string;
  hostPoolEntries: readonly HostPoolEntryState[];
  unifiedInbox: UnifiedInboxSnapshot | null;
  unifiedInboxByHost: Readonly<Record<string, UnifiedInboxSnapshot>>;
  attentions: readonly MobileAttentionItem[];
  allPendingAttentions: readonly (MobileAttentionItem & { hostId: string; hostAlias?: string })[];
  bots: readonly MobileBotSummary[];
  flows: readonly MobileFlowSummary[];
}): MergedMobileInboxSnapshot {
  const {
    scope,
    multiHost,
    activeHostId,
    activeHostAlias,
    hostPoolEntries,
    unifiedInbox,
    unifiedInboxByHost,
    attentions,
    allPendingAttentions,
    bots,
    flows,
  } = params;

  const aliasByHost = new Map(hostPoolEntries.map((h) => [h.profile.hostId, h.profile.alias || h.profile.hostId]));
  if (activeHostId) aliasByHost.set(activeHostId, activeHostAlias);

  const buildFallbackForActive = (): UnifiedInboxSnapshot => {
    const botNames = new Map(bots.map((b) => [b.id, b.name]));
    const flowNames = new Map(flows.map((f) => [f.id, f.name]));
    return buildLegacyInboxSnapshot({
      attentions: attentions as unknown as LegacyAttentionInput[],
      botNames,
      flowNames,
    });
  };

  if (scope === 'all' && multiHost) {
    const items: Array<{ item: UnifiedInboxItem; hostId: string; hostAlias?: string }> = [];
    const unread: Array<{ item: UnreadConversationItem; hostId: string }> = [];
    const resolved: Array<{ item: ResolvedInboxItem; hostId: string }> = [];
    const coveredHosts = new Set<string>();

    for (const [hid, snap] of Object.entries(unifiedInboxByHost)) {
      coveredHosts.add(hid);
      const alias = aliasByHost.get(hid) ?? hid;
      for (const it of snap.items) {
        items.push({ item: decorateItemHost(it, hid, alias), hostId: hid, hostAlias: alias });
      }
      for (const u of snap.unreadConversations) {
        unread.push({ item: { ...u, hostId: hid, hostAlias: alias }, hostId: hid });
      }
      for (const r of snap.resolved ?? []) {
        resolved.push({ item: { ...r, hostId: hid, hostAlias: alias }, hostId: hid });
      }
    }

    // Include pending attentions from any legacy host not yet supporting `unified-inbox-v1`.
    for (const att of allPendingAttentions) {
      if (coveredHosts.has(att.hostId)) continue;
      const legacy = buildLegacyInboxSnapshot({
        attentions: [att as unknown as LegacyAttentionInput],
      });
      for (const it of legacy.items) {
        items.push({
          item: decorateItemHost(it, att.hostId, att.hostAlias),
          hostId: att.hostId,
          hostAlias: att.hostAlias,
        });
      }
    }

    return { items, unread, resolved };
  }

  const snap = unifiedInbox ?? buildFallbackForActive();
  return {
    items: snap.items.map((it) => ({
      item: decorateItemHost(it, activeHostId, activeHostAlias),
      hostId: activeHostId,
      hostAlias: activeHostAlias,
    })),
    unread: snap.unreadConversations.map((u) => ({ item: u, hostId: activeHostId })),
    resolved: (snap.resolved ?? []).map((r) => ({ item: r, hostId: activeHostId })),
  };
}

export function computeMobileInboxGroupCounts(snapshot: MergedMobileInboxSnapshot): MobileInboxGroupCounts {
  let decide = 0;
  let fix = 0;
  let suggest = 0;
  for (const { item } of snapshot.items) {
    if (item.group === 'decide') decide += 1;
    else if (item.group === 'fix') fix += 1;
    else suggest += 1;
  }
  return {
    decide,
    fix,
    suggest,
    actionable: decide + fix,
    totalPending: decide + fix + suggest,
    unread: snapshot.unread.length,
  };
}
