/**
 * Pure domain helpers and FlatList row builders shared across Phone tabs
 * (`app/(tabs)/bots.tsx`, `app/(tabs)/flows.tsx`) and Tablet master panes
 * (`TabletBotsMasterPane.tsx`, `TabletFlowsMasterPane.tsx`).
 */

import type { AvatarLiveState } from '@tidehand/avatar-kit';
import type { ActiveEntityRunSummary, EffectiveAclView, EntityAttentionEntry } from '@tidehand/remote-protocol';
import { tMobile, type MobileLanguage } from '../../i18n';
import type { MobileActiveRunStream, MobileBotSummary } from '../bots/botChatStore';
import type { MobileGlobalSearchHit } from '../bots/controlAndInsightsStore';
import type { MobileFlowSummary, MobileScheduleSummary } from '../flows/flowStore';
import type { MobileGroupChat, MobileSidebarPrefs } from '../groups/groupChatStore';
import { resolveMobileFlowAvatarState, resolveMobileFlowSubtitle } from '../groups/mobileListPresentation';
import { buildFocusedMobileFlowItems, type MobilePinnedDockItem } from '../groups/mobileListRedesignHelpers';
import { buildPhoneRosterFlatRows, type PhoneRosterFlatRow } from '../groups/phoneRosterRowsBuilder';
import type { MobileFlowPartition, MobileRosterPartition } from '../groups/rosterLayout';
import { resolveGlobalSearchProjectHref } from '../projects/projectGovernanceClient';
import { canRunFlow } from '../security/aclPermissions';

export type BotsRosterFlatRow = PhoneRosterFlatRow;

export type FlowsRosterFlatRow =
  | { kind: 'attentionHeader'; key: string; label: string; count: number; hasDecide: boolean }
  | { kind: 'sectionLabel'; key: string; label: string }
  | { kind: 'pinnedDock'; key: string; items: readonly MobilePinnedDockItem[] }
  | { kind: 'groupHeader'; key: string; groupId: string; title: string; count: number; collapsed: boolean }
  | {
      kind: 'flow';
      key: string;
      flow: MobileFlowSummary;
      needsInput: boolean;
      runnable: boolean;
      avatarState: AvatarLiveState;
      attention?: EntityAttentionEntry;
      pinnedMark: boolean;
      subtitle: string;
      isFirst: boolean;
      isLast: boolean;
    };

/** Builds a `<kind>:<id>` set of pinned sidebar items. */
export function buildPinnedKeySet(sidebarPrefs?: MobileSidebarPrefs | null): Set<string> {
  const set = new Set<string>();
  for (const pin of sidebarPrefs?.pins ?? []) {
    set.add(`${pin.kind}:${pin.id}`);
  }
  return set;
}

/** Builds a set of pinned Flow IDs from sidebar preferences. */
export function buildPinnedFlowIdSet(sidebarPrefs?: MobileSidebarPrefs | null): Set<string> {
  const set = new Set<string>();
  for (const pin of sidebarPrefs?.pins ?? []) {
    if (pin.kind === 'flow') set.add(pin.id);
  }
  return set;
}

/** Counts schedule rules targeting each Flow ID. */
export function indexScheduleCountsByFlow(
  schedules: readonly Pick<MobileScheduleSummary, 'mode' | 'targetId'>[] | undefined,
): Map<string, number> {
  const map = new Map<string, number>();
  if (!Array.isArray(schedules)) return map;
  for (const rule of schedules) {
    if (rule.mode === 'flow' && rule.targetId) {
      map.set(rule.targetId, (map.get(rule.targetId) ?? 0) + 1);
    }
  }
  return map;
}

/** Partitions a raw flows list into active vs archived slices safely. */
export function partitionFlowsByArchive(flows: readonly MobileFlowSummary[] | undefined): {
  safeFlows: MobileFlowSummary[];
  activeFlows: MobileFlowSummary[];
  archivedFlows: MobileFlowSummary[];
} {
  const safeFlows = Array.isArray(flows) ? [...flows] : [];
  const activeFlows: MobileFlowSummary[] = [];
  const archivedFlows: MobileFlowSummary[] = [];
  for (const flow of safeFlows) {
    if (flow.archived) archivedFlows.push(flow);
    else activeFlows.push(flow);
  }
  return { safeFlows, activeFlows, archivedFlows };
}

/** Returns true when starting a Flow requires opening the run-input sheet first. */
export function flowNeedsRunInput(flow: MobileFlowSummary): boolean {
  return Boolean((flow.inputFields?.length ?? 0) > 0 || (flow.inputPresets?.length ?? 0) > 0 || flow.cachedHasInputs);
}

export type MobileSearchTarget =
  | { kind: 'project'; href: string }
  | { kind: 'group' | 'bot'; id: string; sessionId?: string; href: string }
  | { kind: 'flow' | 'schedule'; id: string; href: string };

/** Resolve once for both navigation stacks. A message ID is never an entity fallback. */
export function resolveGlobalSearchTarget(
  hit: MobileGlobalSearchHit,
  acl?: EffectiveAclView | null,
): MobileSearchTarget | null {
  const projectHref = resolveGlobalSearchProjectHref(hit);
  if (projectHref) return { kind: 'project', href: projectHref };
  if (hit.kind === 'flow')
    return hit.id ? { kind: 'flow', id: hit.id, href: `/flows/${encodeURIComponent(hit.id)}` } : null;
  if (hit.kind === 'schedule')
    return { kind: 'schedule', id: hit.id, href: hit.id ? `/schedules/${encodeURIComponent(hit.id)}` : '/schedules' };
  const groupId = hit.groupChatId || (hit.kind === 'group_chat' ? hit.id : undefined);
  const id = groupId || hit.botId || (hit.kind === 'bot' ? hit.id : undefined);
  const sessionId = hit.sessionId;
  if (!id?.trim() || ((hit.kind === 'message' || hit.kind === 'session') && !sessionId?.trim())) return null;
  const modes = groupId ? acl?.groupModes : acl?.botModes;
  if (acl && !acl.isOwner && modes && !modes[id]) return null;
  const suffix = sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : '';
  return {
    kind: groupId ? 'group' : 'bot',
    id,
    sessionId,
    href: `/${groupId ? 'groups' : 'bots'}/${encodeURIComponent(id)}${suffix}`,
  };
}

export function resolveGlobalSearchNavigationHref(hit: MobileGlobalSearchHit): string | null {
  return resolveGlobalSearchTarget(hit)?.href ?? null;
}

/**
 * Unified pure FlatList row builder for Phone (`bots.tsx`) and Tablet
 * (`TabletBotsMasterPane.tsx`) BOT & Group Chat rosters, delegating core row
 * projection to `buildPhoneRosterFlatRows` and omitting archived rows on Tablet.
 */
export function buildBotsRosterFlatRows(params: {
  roster: MobileRosterPartition;
  pinnedDockItems: readonly MobilePinnedDockItem[];
  effectiveGroupFilter: string | null;
  sidebarPrefs?: MobileSidebarPrefs | null;
  attentionMap: ReadonlyMap<string, EntityAttentionEntry>;
  activeRunMap: ReadonlyMap<string, ActiveEntityRunSummary>;
  activeBotIds: ReadonlySet<string>;
  botsById: ReadonlyMap<string, MobileBotSummary>;
  pinSet: ReadonlySet<string>;
  collapsedGroups: Readonly<Record<string, boolean>>;
  inboxUnreadCounts: ReadonlyMap<string, number>;
  hasAuthoritativeInbox: boolean;
  effectiveAcl: EffectiveAclView | null | undefined;
  ownerAccess: boolean;
  isOnline: boolean;
  language: MobileLanguage;
  includeArchivedSection?: boolean;
  archivedOpen?: boolean;
  archivedLoading?: boolean;
  archivedBots?: readonly MobileBotSummary[];
  archivedGroups?: readonly MobileGroupChat[];
}): BotsRosterFlatRow[] {
  const {
    includeArchivedSection = false,
    archivedOpen = false,
    archivedLoading = false,
    archivedBots = [],
    archivedGroups = [],
    ...base
  } = params;

  const rows = buildPhoneRosterFlatRows({
    ...base,
    archivedOpen: includeArchivedSection ? archivedOpen : false,
    archivedLoading: includeArchivedSection ? archivedLoading : false,
    archivedBots: includeArchivedSection ? archivedBots : [],
    archivedGroups: includeArchivedSection ? archivedGroups : [],
  });

  if (includeArchivedSection) return rows;
  return rows.filter(
    (row) =>
      row.kind !== 'archivedToggle' &&
      row.kind !== 'archivedHint' &&
      row.kind !== 'archivedBot' &&
      row.kind !== 'archivedGroup',
  );
}

/**
 * Unified pure FlatList row builder for Phone (`flows.tsx`) and Tablet
 * (`TabletFlowsMasterPane.tsx`) Flow rosters.
 */
export function buildFlowsRosterFlatRows(params: {
  flowFilter: 'active' | 'archived';
  activeFlows: readonly MobileFlowSummary[];
  archivedFlows: readonly MobileFlowSummary[];
  partition: MobileFlowPartition;
  pinnedDockItems: readonly MobilePinnedDockItem[];
  effectiveGroupFilter: string | null;
  attentionMap: ReadonlyMap<string, EntityAttentionEntry>;
  activeRunsByKey: ReadonlyMap<string, ActiveEntityRunSummary>;
  activeRunByFlow: Readonly<Record<string, MobileActiveRunStream>>;
  scheduleCountByFlow: ReadonlyMap<string, number>;
  pinnedFlowIds: ReadonlySet<string>;
  collapsedGroups: Readonly<Record<string, boolean>>;
  effectiveAcl: EffectiveAclView | null | undefined;
  hostOnline: boolean;
  language: MobileLanguage;
  runningFlowId?: string | null;
  allowArchivedRunnable?: boolean;
}): FlowsRosterFlatRow[] {
  const {
    flowFilter,
    activeFlows,
    archivedFlows,
    partition,
    pinnedDockItems,
    effectiveGroupFilter,
    attentionMap,
    activeRunsByKey,
    activeRunByFlow,
    scheduleCountByFlow,
    pinnedFlowIds,
    collapsedGroups,
    effectiveAcl,
    hostOnline,
    language,
    runningFlowId = null,
    allowArchivedRunnable = false,
  } = params;

  const toFlowRow = (
    flow: MobileFlowSummary,
    keyPrefix: string,
    idx: number,
    total: number,
    showPinMarkIfPinned: boolean,
  ): FlowsRosterFlatRow => {
    const attention = attentionMap.get(`flow:${flow.id}`);
    const activeRun = activeRunsByKey.get(`flow:${flow.id}`);
    const avatarState = resolveMobileFlowAvatarState({
      flow,
      attention,
      activeRun,
      liveFlowStream: activeRunByFlow[flow.id],
      isStarting: runningFlowId === flow.id,
      hostOnline,
    });
    const subtitle = resolveMobileFlowSubtitle({
      flow,
      liveFlowStream: activeRunByFlow[flow.id],
      attention,
      avatarState,
      activeRun,
      scheduleCount: scheduleCountByFlow.get(flow.id) ?? 0,
      language,
    });
    return {
      kind: 'flow',
      key: `${keyPrefix}:flow:${flow.id}`,
      flow,
      needsInput: flowNeedsRunInput(flow),
      runnable: (allowArchivedRunnable || !flow.archived) && canRunFlow(effectiveAcl, flow.id),
      avatarState,
      attention,
      pinnedMark: showPinMarkIfPinned && pinnedFlowIds.has(flow.id),
      subtitle,
      isFirst: idx === 0,
      isLast: idx === total - 1,
    };
  };

  if (flowFilter === 'archived') {
    return archivedFlows.map((flow, idx) => toFlowRow(flow, 'archived', idx, archivedFlows.length, false));
  }
  if (effectiveGroupFilter) {
    const focused = buildFocusedMobileFlowItems({ flows: activeFlows, groupId: effectiveGroupFilter, attentionMap });
    return focused.map((flow, idx) => toFlowRow(flow, `focus:${effectiveGroupFilter}`, idx, focused.length, true));
  }

  const rows: FlowsRosterFlatRow[] = [];
  if (partition.pendingFlows.length > 0) {
    rows.push({
      kind: 'attentionHeader',
      key: 'sec:attention',
      label: tMobile(language, 'common.list.needsAttention'),
      count: partition.pendingFlows.length,
      hasDecide: partition.pendingFlows.some((f) => attentionMap.get(`flow:${f.id}`)?.tier === 'decide'),
    });
    partition.pendingFlows.forEach((f, idx) => {
      rows.push(toFlowRow(f, 'attention', idx, partition.pendingFlows.length, true));
    });
  }

  if (pinnedDockItems.length > 0) {
    rows.push({ kind: 'sectionLabel', key: 'sec:pinned', label: tMobile(language, 'mobile.bots.pinned') });
    rows.push({ kind: 'pinnedDock', key: 'sec:pinnedDock', items: pinnedDockItems });
  }

  if (!partition.hasGroups) {
    partition.regularFlows.forEach((f, idx) => {
      rows.push(toFlowRow(f, 'regular', idx, partition.regularFlows.length, false));
    });
  } else {
    for (const { group, items } of partition.groupedSections) {
      const collapsed = Boolean(collapsedGroups[group.id]);
      rows.push({
        kind: 'groupHeader',
        key: `fgh:${group.id}`,
        groupId: group.id,
        title: group.name,
        count: items.length,
        collapsed,
      });
      if (!collapsed) {
        items.forEach((f, idx) => {
          rows.push(toFlowRow(f, `grp:${group.id}`, idx, items.length, false));
        });
      }
    }
    if (partition.ungroupedFlows.length > 0) {
      const collapsed = Boolean(collapsedGroups.__ungrouped__);
      rows.push({
        kind: 'groupHeader',
        key: 'fgh:__ungrouped__',
        groupId: '__ungrouped__',
        title: tMobile(language, 'mobile.bots.ungrouped'),
        count: partition.ungroupedFlows.length,
        collapsed,
      });
      if (!collapsed) {
        partition.ungroupedFlows.forEach((f, idx) => {
          rows.push(toFlowRow(f, 'ungrouped', idx, partition.ungroupedFlows.length, false));
        });
      }
    }
  }
  return rows;
}
