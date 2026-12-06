import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Alert,
  FlatList,
  Platform,
  Pressable,
  RefreshControl,
  StyleSheet,
  Text,
  View,
  type ListRenderItemInfo,
} from 'react-native';
import { useFocusEffect, useLocalSearchParams, useRouter } from 'expo-router';
import { SafeAreaView } from 'react-native-safe-area-context';
import {
  buildLegacyInboxSnapshot,
  UNIFIED_INBOX_GROUPS,
  type InboxBatchActionType,
  type LegacyAttentionInput,
  type ResolvedInboxItem,
  type UnifiedInboxGroup,
  type UnifiedInboxItem,
  type UnifiedInboxSnapshot,
  type UnreadConversationItem,
} from '@tidehand/remote-protocol';
import { useTabletShell } from '../../src/components/AdaptiveTabletShell';
import { AttentionCard } from '../../src/components/AttentionCard';
import { FLOATING_TAB_BAR_CLEARANCE } from '../../src/components/FloatingGlassTabBar';
import { FlowSuggestionReviewSheet } from '../../src/components/FlowSuggestionReviewSheet';
import { useKeyboardHeight } from '../../src/components/KeyboardAwareBottomSheet';
import { MobileInboxTriageCard, type MobileInboxItemActions } from '../../src/components/MobileInboxTriageCard';
import { Reicon } from '../../src/components/Reicon';
import { useAdaptiveLayout } from '../../src/components/ResponsiveLayout';
import { useRemoteActions } from '../../src/context/RemoteAppContext';
import type { MobileAttentionItem } from '../../src/features/attention/attentionStore';
import {
  parseMobileFlowOptimizationFromInboxItem,
  type MobileFlowOptimizationView,
} from '../../src/features/flows/flowRetrospective';
import { formatRemoteErrorMessage } from '../../src/features/security/aclPermissions';
import { tMobile, translateMobile, type MobileLanguage } from '../../src/i18n';
import { useAttentionStore, useFlowStore, useHostSessionStore, useRosterStore } from '../../src/stores/remoteStores';
import { useMobileTheme } from '../../src/theme/ThemeProvider';

type MobileInboxTab = 'pending' | 'unread' | 'handled';

type MobileInboxRow =
  | { kind: 'empty'; key: string; label: string }
  | { kind: 'group_header'; key: string; group: UnifiedInboxGroup; count: number }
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
  | { kind: 'unread_item'; key: string; item: UnreadConversationItem; hostId: string }
  | { kind: 'handled_item'; key: string; item: ResolvedInboxItem; hostId: string; isFirst: boolean; isLast: boolean };

function decorateItemHost(item: UnifiedInboxItem, hostId: string, hostAlias?: string): UnifiedInboxItem {
  return {
    ...item,
    entity: { ...item.entity, hostId, hostAlias },
  };
}

export default function InboxTab() {
  const router = useRouter();
  const adaptive = useAdaptiveLayout();
  const shell = useTabletShell();
  const { attentionId: focusedAttentionId } = useLocalSearchParams<{
    attentionId?: string;
    quickAction?: string;
  }>();
  const { theme } = useMobileTheme();
  const language = useHostSessionStore((s) => s.language);
  const activeHost = useHostSessionStore((s) => s.activeHost);
  const hostPoolEntries = useHostSessionStore((s) => s.hostPoolEntries);
  const hostCapabilities = useHostSessionStore((s) => s.hostCapabilities);
  const bots = useRosterStore((s) => s.bots);
  const flows = useFlowStore((s) => s.flows);
  const attentions = useAttentionStore((s) => s.attentions);
  const allPendingAttentions = useAttentionStore((s) => s.allPendingAttentions);
  const unifiedInbox = useAttentionStore((s) => s.unifiedInbox);
  const unifiedInboxByHost = useAttentionStore((s) => s.unifiedInboxByHost);

  const {
    switchHost,
    respondAttention,
    respondHostAttention,
    getAttentionFullPayload,
    respondSwitchOffer,
    fetchUnifiedInbox,
    dismissInboxItems,
    undismissInboxItems,
    runInboxBatchAction,
    markAllInboxRead,
    undoInboxAction,
    applyFlowOptimization,
    rollbackFlowOptimization,
    dismissFlowOptimization,
    undoFlowOptimization,
    handoffFlowOptimizationToBot,
    startFlow,
    rerunFlow,
    applyMemoryCandidate,
    respondFollowUp,
    closeFollowUp,
    sendProactiveFeedbackAction,
    refreshWorkspace,
  } = useRemoteActions();

  const [tab, setTab] = useState<MobileInboxTab>('pending');
  const [scope, setScope] = useState<'active' | 'all'>('active');
  const [refreshing, setRefreshing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [selectMode, setSelectMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [reviewingSuggestion, setReviewingSuggestion] = useState<MobileFlowOptimizationView | null>(null);
  const [undoBanner, setUndoBanner] = useState<{
    message: string;
    undoToken?: string;
    undoKind?: 'inbox' | 'flow_retro';
    hostId?: string;
    secondaryAction?: { label: string; onPress: () => void };
  } | null>(null);
  const undoTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const keyboardHeight = useKeyboardHeight();

  const tInbox = useCallback(
    (key: string, params?: Record<string, string | number>) =>
      (tMobile as (l: MobileLanguage, k: string, p?: Record<string, string | number>) => string)(language, key, params),
    [language],
  );

  const showUndo = useCallback(
    (
      message: string,
      undoToken?: string,
      hostId?: string,
      options?: { undoKind?: 'inbox' | 'flow_retro'; secondaryAction?: { label: string; onPress: () => void } },
    ) => {
      if (undoTimerRef.current) clearTimeout(undoTimerRef.current);
      setUndoBanner({
        message,
        undoToken,
        hostId,
        undoKind: options?.undoKind ?? 'inbox',
        secondaryAction: options?.secondaryAction,
      });
      undoTimerRef.current = setTimeout(() => {
        undoTimerRef.current = null;
        setUndoBanner(null);
      }, 5_000);
    },
    [],
  );

  useEffect(
    () => () => {
      if (undoTimerRef.current) clearTimeout(undoTimerRef.current);
    },
    [],
  );

  const hasUnifiedCap = hostCapabilities.has('unified-inbox-v1');
  const multiHost = hostPoolEntries.length > 1;
  const activeHostId = activeHost?.hostId ?? '';
  const activeHostAlias = activeHost?.hostName ?? 'Mac';

  useFocusEffect(
    useCallback(() => {
      if (hasUnifiedCap) {
        void fetchUnifiedInbox(activeHostId);
      }
    }, [activeHostId, fetchUnifiedInbox, hasUnifiedCap]),
  );

  // Merge active-host or multi-host snapshots; fall back cleanly to legacy attention projection on older hosts.
  const effectiveSnapshot = useMemo<{
    items: Array<{ item: UnifiedInboxItem; hostId: string; hostAlias?: string }>;
    unread: Array<{ item: UnreadConversationItem; hostId: string }>;
    resolved: Array<{ item: ResolvedInboxItem; hostId: string }>;
  }>(() => {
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
        for (const it of snap.items)
          items.push({ item: decorateItemHost(it, hid, alias), hostId: hid, hostAlias: alias });
        for (const u of snap.unreadConversations)
          unread.push({ item: { ...u, hostId: hid, hostAlias: alias }, hostId: hid });
        for (const r of snap.resolved ?? [])
          resolved.push({ item: { ...r, hostId: hid, hostAlias: alias }, hostId: hid });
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
  }, [
    activeHostAlias,
    activeHostId,
    allPendingAttentions,
    attentions,
    bots,
    flows,
    hostPoolEntries,
    multiHost,
    scope,
    unifiedInbox,
    unifiedInboxByHost,
  ]);

  // Switch to all-hosts scope if opened via push notification deep-link for a non-active host.
  useEffect(() => {
    if (!focusedAttentionId || !multiHost) return;
    const inActive = effectiveSnapshot.items.some((e) => e.item.ref === focusedAttentionId);
    if (!inActive && allPendingAttentions.some((a) => a.id === focusedAttentionId)) {
      setScope('all');
    }
  }, [allPendingAttentions, effectiveSnapshot.items, focusedAttentionId, multiHost]);

  const counts = useMemo(() => {
    let decide = 0;
    let fix = 0;
    let suggest = 0;
    for (const { item } of effectiveSnapshot.items) {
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
      unread: effectiveSnapshot.unread.length,
    };
  }, [effectiveSnapshot]);

  const toggleSelect = useCallback((id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const clearSelection = useCallback(() => {
    setSelectedIds(new Set());
    setSelectMode(false);
  }, []);

  const handleRefresh = useCallback(async () => {
    setRefreshing(true);
    try {
      await refreshWorkspace();
      if (hasUnifiedCap) {
        await fetchUnifiedInbox(activeHostId);
      }
    } finally {
      setRefreshing(false);
    }
  }, [activeHostId, fetchUnifiedInbox, hasUnifiedCap, refreshWorkspace]);

  const handleRespondPending = useCallback(
    async (
      hostId: string,
      attId: string,
      decision: 'allow' | 'deny',
      opts?: { answer?: string; confirmedHighRisk?: boolean; rememberForSession?: boolean },
    ) => {
      if (hostId && hostId !== activeHostId) {
        await respondHostAttention(hostId, attId, decision, opts);
      } else {
        await respondAttention(attId, decision, opts);
      }
      if (hasUnifiedCap) void fetchUnifiedInbox(hostId || activeHostId);
    },
    [activeHostId, fetchUnifiedInbox, hasUnifiedCap, respondAttention, respondHostAttention],
  );

  const handleOpenEntitySource = useCallback(
    async (hostId: string, botId?: string, flowId?: string, sessionId?: string, groupId?: string) => {
      if (hostId && hostId !== activeHostId) {
        await switchHost(hostId);
      }
      if (groupId) {
        router.push(
          sessionId
            ? `/groups/${encodeURIComponent(groupId)}?sessionId=${encodeURIComponent(sessionId)}`
            : `/groups/${encodeURIComponent(groupId)}`,
        );
      } else if (botId) {
        router.push(
          sessionId
            ? `/bots/${encodeURIComponent(botId)}?sessionId=${encodeURIComponent(sessionId)}`
            : `/bots/${encodeURIComponent(botId)}`,
        );
      } else if (flowId) {
        router.push(`/flows/${encodeURIComponent(flowId)}`);
      }
    },
    [activeHostId, router, switchHost],
  );

  const itemActions = useMemo<MobileInboxItemActions>(
    () => ({
      async onDismiss(item) {
        setBusy(true);
        try {
          if (item.kind === 'flow_optimization') {
            const suggestionId = typeof item.payload.suggestionId === 'string' ? item.payload.suggestionId : item.ref;
            const res = await dismissFlowOptimization(suggestionId, item.entity.hostId);
            showUndo(
              tInbox('inbox.batch.doneSummary', { count: 1 }),
              res.undoToken,
              item.entity.hostId ?? activeHostId,
              { undoKind: 'flow_retro' },
            );
            return;
          }
          const res = await dismissInboxItems([item.id], item.entity.hostId);
          if (res.dismissedIds.length > 0) {
            showUndo(
              tInbox('inbox.batch.doneSummary', { count: res.dismissedIds.length }),
              res.undoToken,
              item.entity.hostId ?? activeHostId,
            );
          }
        } finally {
          setBusy(false);
        }
      },
      async onRetryRun(item) {
        setBusy(true);
        try {
          await runInboxBatchAction('retry_run', [{ itemId: item.id }], item.entity.hostId);
        } finally {
          setBusy(false);
        }
      },
      async onSwitchOffer(runId, accept) {
        setBusy(true);
        try {
          await respondSwitchOffer({ runId, accept });
          if (hasUnifiedCap) void fetchUnifiedInbox(activeHostId);
        } finally {
          setBusy(false);
        }
      },
      async onApplyMemory(item) {
        setBusy(true);
        try {
          await applyMemoryCandidate(
            String(item.payload.botId ?? item.entity.id),
            String(item.payload.candidateId ?? item.ref),
            Number(item.payload.version ?? item.version ?? 1),
          );
          if (hasUnifiedCap) void fetchUnifiedInbox(item.entity.hostId || activeHostId);
        } finally {
          setBusy(false);
        }
      },
      async onRejectMemory(item) {
        setBusy(true);
        try {
          const res = await runInboxBatchAction(
            'reject_memory',
            [{ itemId: item.id, expectedVersion: item.version }],
            item.entity.hostId,
          );
          if (res.appliedCount > 0) {
            showUndo(
              tInbox('inbox.batch.doneSummary', { count: res.appliedCount }),
              res.undoToken,
              item.entity.hostId ?? activeHostId,
            );
          }
        } finally {
          setBusy(false);
        }
      },
      async onFollowUpReply(item, text) {
        const fu = item.payload.followUp as
          | {
              id: string;
              botId: string;
              version: number;
              sessionId: string;
              title: string;
              status: string;
              updatedAt: number;
            }
          | undefined;
        if (!fu) return;
        setBusy(true);
        try {
          await respondFollowUp(fu.botId, fu as never, text);
          if (hasUnifiedCap) void fetchUnifiedInbox(item.entity.hostId || activeHostId);
        } finally {
          setBusy(false);
        }
      },
      async onFollowUpClose(item) {
        const fu = item.payload.followUp as { id: string; botId: string; version: number } | undefined;
        if (!fu) return;
        setBusy(true);
        try {
          await closeFollowUp(fu.botId, fu as never);
          if (hasUnifiedCap) void fetchUnifiedInbox(item.entity.hostId || activeHostId);
        } finally {
          setBusy(false);
        }
      },
      async onProactiveDismiss(item) {
        setBusy(true);
        try {
          await sendProactiveFeedbackAction({
            botId: String(item.payload.botId ?? item.entity.id),
            sessionId: typeof item.payload.sessionId === 'string' ? item.payload.sessionId : undefined,
            messageId: typeof item.payload.messageId === 'string' ? item.payload.messageId : undefined,
            blockId: String(item.payload.blockId ?? ''),
            action: 'dismiss',
          });
          if (hasUnifiedCap) void fetchUnifiedInbox(item.entity.hostId || activeHostId);
        } finally {
          setBusy(false);
        }
      },
      onReviewFlowOptimization(item) {
        setReviewingSuggestion(parseMobileFlowOptimizationFromInboxItem(item));
      },
      onFocusFlowOptimization(suggestionId, targetHostId) {
        const match = effectiveSnapshot.items.find(
          (entry) =>
            entry.item.kind === 'flow_optimization' &&
            (entry.item.payload.suggestionId === suggestionId || entry.item.ref === suggestionId) &&
            (!targetHostId || entry.hostId === targetHostId),
        );
        if (match) {
          setReviewingSuggestion(
            parseMobileFlowOptimizationFromInboxItem(decorateItemHost(match.item, match.hostId, match.hostAlias)),
          );
        }
      },
      onOpenSource(item) {
        void handleOpenEntitySource(
          item.entity.hostId ?? activeHostId,
          item.entity.kind === 'bot' ? item.entity.id : undefined,
          item.entity.kind === 'flow' ? item.entity.id : undefined,
          item.entity.sessionId,
          item.entity.kind === 'group' ? item.entity.id : undefined,
        );
      },
    }),
    [
      activeHostId,
      applyMemoryCandidate,
      closeFollowUp,
      dismissFlowOptimization,
      dismissInboxItems,
      effectiveSnapshot.items,
      fetchUnifiedInbox,
      handleOpenEntitySource,
      hasUnifiedCap,
      respondFollowUp,
      respondSwitchOffer,
      runInboxBatchAction,
      sendProactiveFeedbackAction,
      showUndo,
      tInbox,
    ],
  );

  const selectionKey = (hostId: string, itemId: string) => `${hostId || activeHostId}::${itemId}`;

  const selectedItemsList = useMemo(
    () => effectiveSnapshot.items.filter((e) => selectedIds.has(selectionKey(e.hostId, e.item.id))),
    [activeHostId, effectiveSnapshot.items, selectedIds],
  );

  const handleBatchMobile = useCallback(
    async (actionType: InboxBatchActionType) => {
      if (selectedItemsList.length === 0) return;
      setBusy(true);
      try {
        // Group eligible selected items by hostId so multi-host selection dispatches to each item's real host.
        let totalApplied = 0;
        let lastUndo: { token: string; hostId: string } | undefined;
        let undoHostCount = 0;

        const dispatchForHost = async (
          hostId: string,
          act: InboxBatchActionType,
          targets: Array<{ itemId: string; expectedVersion?: number }>,
        ) => {
          if (targets.length === 0) return;
          const res = await runInboxBatchAction(act, targets, hostId);
          totalApplied += res.appliedCount;
          if (res.undoToken) {
            if (!lastUndo || lastUndo.hostId !== hostId) undoHostCount += 1;
            lastUndo = { token: res.undoToken, hostId };
          }
        };

        const byHost = new Map<string, typeof selectedItemsList>();
        for (const entry of selectedItemsList) {
          const hid = entry.hostId || activeHostId;
          const list = byHost.get(hid);
          if (list) list.push(entry);
          else byHost.set(hid, [entry]);
        }

        for (const [hid, entries] of byHost) {
          if (actionType === 'dismiss') {
            const dismissTargets = entries
              .filter((e) => e.item.batchActions.includes('dismiss'))
              .map((e) => ({ itemId: e.item.id, expectedVersion: e.item.version }));
            const followUpTargets = entries
              .filter((e) => e.item.batchActions.includes('close_follow_up'))
              .map((e) => ({ itemId: e.item.id, expectedVersion: e.item.version }));
            const proactiveTargets = entries
              .filter((e) => e.item.batchActions.includes('dismiss_proactive'))
              .map((e) => ({ itemId: e.item.id, expectedVersion: e.item.version }));
            await dispatchForHost(hid, 'dismiss', dismissTargets);
            await dispatchForHost(hid, 'close_follow_up', followUpTargets);
            await dispatchForHost(hid, 'dismiss_proactive', proactiveTargets);
          } else {
            const targets = entries
              .filter((e) => (e.item.batchActions as readonly string[]).includes(actionType))
              .map((e) => ({ itemId: e.item.id, expectedVersion: e.item.version }));
            await dispatchForHost(hid, actionType, targets);
          }
        }

        clearSelection();
        if (totalApplied > 0) {
          showUndo(
            tInbox('inbox.batch.doneSummary', { count: totalApplied }),
            undoHostCount === 1 ? lastUndo?.token : undefined,
            undoHostCount === 1 ? lastUndo?.hostId : undefined,
          );
        }
      } finally {
        setBusy(false);
      }
    },
    [activeHostId, clearSelection, runInboxBatchAction, selectedItemsList, showUndo, tInbox],
  );

  const rows = useMemo<MobileInboxRow[]>(() => {
    const out: MobileInboxRow[] = [];
    if (tab === 'pending') {
      if (effectiveSnapshot.items.length === 0) {
        out.push({ kind: 'empty', key: 'empty-pending', label: tInbox('inbox.empty.pending') });
        return out;
      }
      for (const group of UNIFIED_INBOX_GROUPS) {
        const groupEntries = effectiveSnapshot.items.filter((e) => e.item.group === group);
        if (groupEntries.length === 0) continue;
        out.push({ kind: 'group_header', key: `hdr:${group}`, group, count: groupEntries.length });
        for (const entry of groupEntries) {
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
      return out;
    }

    if (tab === 'unread') {
      if (effectiveSnapshot.unread.length === 0) {
        out.push({ kind: 'empty', key: 'empty-unread', label: tInbox('inbox.empty.unread') });
        return out;
      }
      for (const entry of effectiveSnapshot.unread) {
        out.push({
          kind: 'unread_item',
          key: `unr:${entry.hostId}:${entry.item.id}`,
          item: entry.item,
          hostId: entry.hostId,
        });
      }
      return out;
    }

    if (effectiveSnapshot.resolved.length === 0) {
      out.push({ kind: 'empty', key: 'empty-handled', label: tInbox('inbox.empty.handled') });
      return out;
    }
    effectiveSnapshot.resolved.forEach((entry, idx) => {
      out.push({
        kind: 'handled_item',
        key: `res:${entry.hostId}:${entry.item.id}:${idx}`,
        item: entry.item,
        hostId: entry.hostId,
        isFirst: idx === 0,
        isLast: idx === effectiveSnapshot.resolved.length - 1,
      });
    });
    return out;
  }, [effectiveSnapshot, focusedAttentionId, tab, tInbox]);

  const showHostAlias = scope === 'all' && multiHost;
  const hasBatchEligible = useMemo(
    () => effectiveSnapshot.items.some((e) => e.item.batchActions.length > 0),
    [effectiveSnapshot.items],
  );

  const renderRow = useCallback(
    ({ item: row }: ListRenderItemInfo<MobileInboxRow>) => {
      if (row.kind === 'empty') {
        return (
          <View style={styles.emptyWrap}>
            <Reicon name="shieldCheck" color={theme.colors.muted} size={28} boxSize={36} />
            <Text style={{ color: theme.colors.muted, fontSize: theme.typography.base, marginTop: 10 }}>
              {row.label}
            </Text>
          </View>
        );
      }

      if (row.kind === 'group_header') {
        const dotColor =
          row.group === 'decide'
            ? theme.colors.warning
            : row.group === 'fix'
              ? theme.colors.dangerFg
              : theme.colors.info;
        return (
          <View style={styles.groupHeader}>
            <View style={[styles.groupDot, { backgroundColor: dotColor }]} />
            <Text style={{ color: theme.colors.muted, fontSize: 12.5, fontWeight: '600' }}>
              {tInbox(`inbox.group.${row.group}`)}
            </Text>
            <Text style={{ color: theme.colors.muted, fontSize: 12 }}>{row.count}</Text>
          </View>
        );
      }

      if (row.kind === 'attention_item') {
        return (
          <View
            style={[
              { gap: 6, marginBottom: theme.space.lg },
              row.isFocused
                ? { borderWidth: 1.5, borderColor: theme.colors.accent, borderRadius: 22, padding: 4 }
                : null,
            ]}
          >
            {showHostAlias && row.hostAlias ? (
              <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '600', paddingHorizontal: 4 }}>
                {row.hostAlias}
              </Text>
            ) : null}
            <AttentionCard
              item={row.attention}
              language={language}
              hideDelegationBanner
              onRespond={(attId, decision, opts) => handleRespondPending(row.hostId, attId, decision, opts)}
              onLoadFullPayload={(attId) => getAttentionFullPayload(attId, row.hostId)}
              onRespondSwitchOffer={respondSwitchOffer}
              onOpenSource={(botId, flowId, sessionId) => handleOpenEntitySource(row.hostId, botId, flowId, sessionId)}
            />
          </View>
        );
      }

      if (row.kind === 'triage_item') {
        const rowKey = selectionKey(row.hostId, row.item.id);
        return (
          <MobileInboxTriageCard
            item={row.item}
            language={language}
            showHostAlias={showHostAlias}
            selectMode={selectMode}
            selected={selectedIds.has(rowKey)}
            busy={busy}
            onToggleSelect={() => toggleSelect(rowKey)}
            actions={itemActions}
          />
        );
      }

      if (row.kind === 'unread_item') {
        const u = row.item;
        return (
          <Pressable
            onPress={() =>
              void handleOpenEntitySource(
                row.hostId,
                u.entityKind === 'bot' ? u.entityId : undefined,
                undefined,
                u.sessionId,
                u.entityKind === 'group' ? u.entityId : undefined,
              )
            }
            style={[styles.unreadRow, { backgroundColor: theme.colors.surface, borderColor: theme.colors.border }]}
          >
            <View style={{ flex: 1, gap: 3 }}>
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                <View style={[styles.groupDot, { backgroundColor: theme.colors.accent }]} />
                <Text style={{ color: theme.colors.text, fontSize: 14.5, fontWeight: '600' }} numberOfLines={1}>
                  {u.entityName}
                </Text>
              </View>
              {u.preview ? (
                <Text style={{ color: theme.colors.textSecondary, fontSize: 13 }} numberOfLines={2}>
                  {u.preview}
                </Text>
              ) : null}
            </View>
            <Pressable
              disabled={busy}
              onPress={async (e) => {
                e.stopPropagation();
                setBusy(true);
                try {
                  const res = await runInboxBatchAction('mark_read', [{ itemId: u.id }], row.hostId);
                  if (res.appliedCount > 0) {
                    showUndo(tInbox('inbox.batch.markedAllRead', { count: 1 }), res.undoToken, row.hostId);
                  }
                } finally {
                  setBusy(false);
                }
              }}
              style={[styles.chipBtn, { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border }]}
            >
              <Text style={{ color: theme.colors.textSecondary, fontSize: 12, fontWeight: '500' }}>
                {tInbox('inbox.action.markRead')}
              </Text>
            </Pressable>
          </Pressable>
        );
      }

      const h = row.item;
      return (
        <View
          style={[
            styles.resolvedRow,
            {
              backgroundColor: theme.colors.surface,
              borderColor: theme.colors.border,
              borderLeftWidth: StyleSheet.hairlineWidth,
              borderRightWidth: StyleSheet.hairlineWidth,
              borderTopWidth: StyleSheet.hairlineWidth,
              borderBottomWidth: row.isLast ? StyleSheet.hairlineWidth : 0,
              borderTopLeftRadius: row.isFirst ? 16 : 0,
              borderTopRightRadius: row.isFirst ? 16 : 0,
              borderBottomLeftRadius: row.isLast ? 16 : 0,
              borderBottomRightRadius: row.isLast ? 16 : 0,
              borderCurve: 'continuous',
            },
          ]}
        >
          <View style={{ flex: 1, gap: 2 }}>
            <Text style={{ color: theme.colors.textSecondary, fontSize: 13.5 }} numberOfLines={1}>
              {h.title}
            </Text>
            <Text style={{ color: theme.colors.muted, fontSize: 11.5 }} numberOfLines={1}>
              {h.entity.name} · {tInbox(`inbox.kind.${h.kind}`)}
            </Text>
          </View>
          {h.kind === 'flow_optimization' && h.status === 'applied' ? (
            <Pressable
              disabled={busy}
              onPress={async () => {
                setBusy(true);
                try {
                  const res = await rollbackFlowOptimization({ suggestionId: h.ref }, row.hostId);
                  showUndo(
                    tInbox('inbox.flowOpt.rolledBackToast', {
                      name: h.entity.name,
                      version: res.flow?.version ?? '',
                    }),
                    undefined,
                    row.hostId,
                  );
                } catch (err) {
                  const code = (err as { code?: string } | undefined)?.code;
                  if (code === 'FLOW_MODIFIED_SINCE_APPLY') {
                    Alert.alert(tInbox('inbox.flowOpt.rollback'), tInbox('inbox.flowOpt.forceRollbackConfirm'), [
                      { text: tInbox('common.action.cancel'), style: 'cancel' },
                      {
                        text: tInbox('inbox.flowOpt.rollback'),
                        style: 'destructive',
                        onPress: () => {
                          void (async () => {
                            setBusy(true);
                            try {
                              const forced = await rollbackFlowOptimization(
                                { suggestionId: h.ref, force: true },
                                row.hostId,
                              );
                              showUndo(
                                tInbox('inbox.flowOpt.rolledBackToast', {
                                  name: h.entity.name,
                                  version: forced.flow?.version ?? '',
                                }),
                                undefined,
                                row.hostId,
                              );
                            } catch (forceErr) {
                              Alert.alert(
                                tInbox('inbox.flowOpt.rollback'),
                                formatRemoteErrorMessage(forceErr, language),
                              );
                            } finally {
                              setBusy(false);
                            }
                          })();
                        },
                      },
                    ]);
                  } else {
                    Alert.alert(tInbox('inbox.flowOpt.rollback'), formatRemoteErrorMessage(err, language));
                  }
                } finally {
                  setBusy(false);
                }
              }}
              style={[styles.chipBtn, { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border }]}
            >
              <Text style={{ color: theme.colors.text, fontSize: 12, fontWeight: '500' }}>
                {tInbox('inbox.flowOpt.rollback')}
              </Text>
            </Pressable>
          ) : h.restorable ? (
            <Pressable
              disabled={busy}
              onPress={async () => {
                setBusy(true);
                try {
                  await undismissInboxItems([h.id], row.hostId);
                } finally {
                  setBusy(false);
                }
              }}
              style={[styles.chipBtn, { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border }]}
            >
              <Text style={{ color: theme.colors.text, fontSize: 12, fontWeight: '500' }}>
                {tInbox('inbox.action.restore')}
              </Text>
            </Pressable>
          ) : (
            <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '500' }}>
              {h.status === 'applied'
                ? tInbox('inbox.flowOpt.status.applied')
                : h.status === 'rolled_back'
                  ? tInbox('inbox.flowOpt.status.rolled_back')
                  : h.status === 'handed_off'
                    ? tInbox('inbox.flowOpt.status.handed_off')
                    : h.status === 'dismissed'
                      ? tInbox('inbox.flowOpt.status.dismissed')
                      : h.status}
            </Text>
          )}
        </View>
      );
    },
    [
      busy,
      getAttentionFullPayload,
      handleOpenEntitySource,
      handleRespondPending,
      itemActions,
      language,
      respondSwitchOffer,
      rollbackFlowOptimization,
      runInboxBatchAction,
      selectMode,
      selectedIds,
      showHostAlias,
      showUndo,
      theme,
      toggleSelect,
      tInbox,
      undismissInboxItems,
    ],
  );

  const listHeader = useMemo(
    () => (
      <View style={{ gap: 12, marginBottom: 14 }}>
        <View style={styles.topRow}>
          <Text style={{ color: theme.colors.text, fontSize: 30, fontWeight: '700', letterSpacing: -0.6 }}>
            {translateMobile(language, 'tabInbox')}
          </Text>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
            {tab === 'pending' && hasBatchEligible && hasUnifiedCap ? (
              <Pressable
                onPress={() => {
                  if (selectMode) clearSelection();
                  else setSelectMode(true);
                }}
                style={[styles.chipBtn, { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border }]}
              >
                <Text style={{ color: theme.colors.text, fontSize: 12.5, fontWeight: '600' }}>
                  {tInbox(selectMode ? 'inbox.action.doneSelecting' : 'inbox.action.selectMode')}
                </Text>
              </Pressable>
            ) : null}
            {tab === 'unread' && counts.unread > 0 && hasUnifiedCap ? (
              <Pressable
                disabled={busy}
                onPress={async () => {
                  setBusy(true);
                  try {
                    const targetHosts =
                      scope === 'all' && multiHost
                        ? [...new Set(effectiveSnapshot.unread.map((u) => u.hostId).filter(Boolean))]
                        : [activeHostId].filter(Boolean);
                    let totalMarked = 0;
                    let singleUndo: { token: string; hostId: string } | undefined;
                    for (const hid of targetHosts) {
                      const res = await markAllInboxRead('all', hid);
                      totalMarked += res.markedCount;
                      if (res.undoToken && targetHosts.length === 1) {
                        singleUndo = { token: res.undoToken, hostId: hid };
                      }
                    }
                    if (totalMarked > 0) {
                      showUndo(
                        tInbox('inbox.batch.markedAllRead', { count: totalMarked }),
                        singleUndo?.token,
                        singleUndo?.hostId,
                      );
                    }
                  } finally {
                    setBusy(false);
                  }
                }}
                style={[styles.chipBtn, { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border }]}
              >
                <Text style={{ color: theme.colors.text, fontSize: 12.5, fontWeight: '600' }}>
                  {tInbox('inbox.action.markAllRead')}
                </Text>
              </Pressable>
            ) : null}
          </View>
        </View>

        <View style={[styles.scopeBar, { backgroundColor: theme.colors.quiet, borderRadius: theme.radius.pill }]}>
          {(
            [
              [
                'pending',
                counts.totalPending > 0
                  ? `${tInbox('inbox.tab.pending')} ${counts.totalPending}`
                  : tInbox('inbox.tab.pending'),
              ],
              [
                'unread',
                counts.unread > 0 ? `${tInbox('inbox.tab.unread')} ${counts.unread}` : tInbox('inbox.tab.unread'),
              ],
              ['handled', tInbox('inbox.tab.handled')],
            ] as const
          ).map(([key, label]) => {
            const selected = tab === key;
            return (
              <Pressable
                key={key}
                onPress={() => {
                  setTab(key);
                  clearSelection();
                }}
                style={[
                  styles.scopeBtn,
                  { backgroundColor: selected ? theme.colors.surface : 'transparent', borderRadius: theme.radius.pill },
                ]}
              >
                <Text
                  style={{
                    color: selected ? theme.colors.text : theme.colors.muted,
                    fontSize: 13,
                    fontWeight: selected ? '600' : '500',
                  }}
                >
                  {label}
                </Text>
              </Pressable>
            );
          })}
        </View>

        {multiHost ? (
          <View style={[styles.scopeBar, { backgroundColor: theme.colors.quiet, borderRadius: theme.radius.pill }]}>
            {(['active', 'all'] as const).map((key) => {
              const selected = scope === key;
              return (
                <Pressable
                  key={key}
                  onPress={() => setScope(key)}
                  style={[
                    styles.scopeBtn,
                    {
                      backgroundColor: selected ? theme.colors.surface : 'transparent',
                      borderRadius: theme.radius.pill,
                    },
                  ]}
                >
                  <Text
                    style={{
                      color: selected ? theme.colors.text : theme.colors.muted,
                      fontSize: 12.5,
                      fontWeight: selected ? '600' : '500',
                    }}
                  >
                    {tInbox(key === 'active' ? 'inbox.hostScope.active' : 'inbox.hostScope.all')}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        ) : null}
      </View>
    ),
    [
      activeHostId,
      busy,
      clearSelection,
      counts.totalPending,
      counts.unread,
      hasBatchEligible,
      hasUnifiedCap,
      language,
      markAllInboxRead,
      multiHost,
      scope,
      selectMode,
      showUndo,
      tab,
      theme,
      tInbox,
    ],
  );

  const selectedMemoryCount = selectedItemsList.filter((e) => e.item.batchActions.includes('apply_memory')).length;
  const selectedDismissCount = selectedItemsList.filter(
    (e) =>
      e.item.batchActions.includes('dismiss') ||
      e.item.batchActions.includes('close_follow_up') ||
      e.item.batchActions.includes('dismiss_proactive'),
  ).length;
  const selectedRetryCount = selectedItemsList.filter((e) => e.item.batchActions.includes('retry_run')).length;

  return (
    <SafeAreaView
      testID="inbox.screen"
      edges={shell.geometry.showRail ? ['top', 'right', 'bottom'] : ['top']}
      style={[styles.safe, { backgroundColor: theme.colors.background }]}
    >
      <FlatList
        data={rows}
        keyExtractor={(row) => row.key}
        renderItem={renderRow}
        ListHeaderComponent={listHeader}
        contentContainerStyle={{
          paddingHorizontal: adaptive.horizontalPadding,
          paddingTop: theme.space.lg,
          paddingBottom:
            (shell.geometry.showRail ? 32 : FLOATING_TAB_BAR_CLEARANCE) +
            (selectMode && selectedItemsList.length > 0 ? 72 : 0) +
            (keyboardHeight > 0 ? keyboardHeight + 16 : 0),
          ...(adaptive.isWide ? { maxWidth: 720, width: '100%', alignSelf: 'center' as const } : null),
        }}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode={Platform.OS === 'ios' ? 'interactive' : 'on-drag'}
        refreshControl={
          <RefreshControl refreshing={refreshing} onRefresh={handleRefresh} tintColor={theme.colors.accent} />
        }
      />

      {undoBanner ? (
        <View
          style={[
            styles.floatingBar,
            {
              backgroundColor: theme.colors.surface,
              borderColor: theme.colors.border,
              bottom: (shell.geometry.showRail ? 24 : FLOATING_TAB_BAR_CLEARANCE) + 10,
            },
          ]}
        >
          <Text style={{ color: theme.colors.text, fontSize: 13, flex: 1 }}>{undoBanner.message}</Text>
          {undoBanner.secondaryAction ? (
            <Pressable
              disabled={busy}
              onPress={() => {
                const fn = undoBanner.secondaryAction?.onPress;
                setUndoBanner(null);
                fn?.();
              }}
              style={[styles.chipBtn, { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border }]}
            >
              <Text style={{ color: theme.colors.text, fontSize: 12.5, fontWeight: '600' }}>
                {undoBanner.secondaryAction.label}
              </Text>
            </Pressable>
          ) : null}
          {undoBanner.undoToken ? (
            <Pressable
              disabled={busy}
              onPress={async () => {
                const token = undoBanner.undoToken!;
                const kind = undoBanner.undoKind ?? 'inbox';
                const targetHost = undoBanner.hostId ?? activeHostId;
                setUndoBanner(null);
                try {
                  if (kind === 'flow_retro') {
                    await undoFlowOptimization(token, targetHost);
                  } else {
                    await undoInboxAction(token, targetHost);
                  }
                } catch (err) {
                  Alert.alert(tInbox('inbox.action.undo'), formatRemoteErrorMessage(err, language));
                }
              }}
              style={[styles.chipBtn, { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border }]}
            >
              <Text style={{ color: theme.colors.accent, fontSize: 12.5, fontWeight: '600' }}>
                {tInbox('inbox.action.undo')}
              </Text>
            </Pressable>
          ) : null}
        </View>
      ) : null}

      {selectMode && selectedItemsList.length > 0 ? (
        <View
          style={[
            styles.floatingBar,
            {
              backgroundColor: theme.colors.surface,
              borderColor: theme.colors.border,
              bottom: (shell.geometry.showRail ? 24 : FLOATING_TAB_BAR_CLEARANCE) + 10,
            },
          ]}
        >
          <Text style={{ color: theme.colors.text, fontSize: 13, fontWeight: '600' }}>
            {tInbox('inbox.batch.selected', { count: selectedItemsList.length })}
          </Text>
          <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
            {selectedMemoryCount > 0 ? (
              <>
                <Pressable
                  disabled={busy}
                  onPress={() => void handleBatchMobile('apply_memory')}
                  style={[styles.batchPrimary, { backgroundColor: theme.colors.action }]}
                >
                  <Text style={{ color: theme.colors.onAction, fontSize: 12.5, fontWeight: '600' }}>
                    {tInbox('inbox.batch.applyMemory', { count: selectedMemoryCount })}
                  </Text>
                </Pressable>
                <Pressable
                  disabled={busy}
                  onPress={() => void handleBatchMobile('reject_memory')}
                  style={[styles.chipBtn, { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border }]}
                >
                  <Text style={{ color: theme.colors.text, fontSize: 12.5, fontWeight: '600' }}>
                    {tInbox('inbox.batch.rejectMemory', { count: selectedMemoryCount })}
                  </Text>
                </Pressable>
              </>
            ) : null}
            {selectedRetryCount > 0 ? (
              <Pressable
                disabled={busy}
                onPress={() => void handleBatchMobile('retry_run')}
                style={[styles.batchPrimary, { backgroundColor: theme.colors.action }]}
              >
                <Text style={{ color: theme.colors.onAction, fontSize: 12.5, fontWeight: '600' }}>
                  {tInbox('inbox.batch.retryRuns', { count: Math.min(selectedRetryCount, 5) })}
                </Text>
              </Pressable>
            ) : null}
            {selectedDismissCount > 0 ? (
              <Pressable
                disabled={busy}
                onPress={() => void handleBatchMobile('dismiss')}
                style={[styles.chipBtn, { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border }]}
              >
                <Text style={{ color: theme.colors.text, fontSize: 12.5, fontWeight: '600' }}>
                  {tInbox('inbox.batch.dismiss', { count: selectedDismissCount })}
                </Text>
              </Pressable>
            ) : null}
          </View>
        </View>
      ) : null}
      <FlowSuggestionReviewSheet
        visible={Boolean(reviewingSuggestion)}
        language={language}
        view={reviewingSuggestion}
        bots={
          reviewingSuggestion?.hostId && reviewingSuggestion.hostId !== activeHostId
            ? []
            : bots.filter((b) => !b.archived).map((b) => ({ id: b.id, name: b.name }))
        }
        busy={busy}
        onApply={async (view) => {
          const targetHost = view.hostId ?? activeHostId;
          const res = await applyFlowOptimization(
            {
              suggestionId: view.suggestionId,
              expectedFlowVersion: view.baseFlowVersion,
            },
            targetHost,
          );
          const nextVersion = res.flow?.version ?? view.baseFlowVersion + 1;
          showUndo(
            tInbox('inbox.flowOpt.appliedToast', { name: view.flowName, version: nextVersion }),
            res.undoToken,
            targetHost,
            {
              undoKind: 'flow_retro',
              secondaryAction: {
                label: tInbox('inbox.flowOpt.runNow'),
                onPress: () => {
                  void (async () => {
                    try {
                      if (targetHost && targetHost !== activeHostId) {
                        await switchHost(targetHost);
                      }
                      const lastRunId = view.analyzedRunIds[0];
                      const runId = lastRunId
                        ? await rerunFlow(lastRunId, view.flowId)
                        : await startFlow(view.flowId, {}, []);
                      if (runId) {
                        router.push(`/flows/${encodeURIComponent(view.flowId)}/runs/${encodeURIComponent(runId)}`);
                      } else {
                        router.push(`/flows/${encodeURIComponent(view.flowId)}`);
                      }
                    } catch (err) {
                      const code = (err as { code?: string } | undefined)?.code;
                      if (code === 'FLOW_INPUT_REQUIRED' || code === 'INVALID_FLOW_INPUT') {
                        router.push(`/flows/${encodeURIComponent(view.flowId)}`);
                      } else {
                        Alert.alert(tInbox('inbox.flowOpt.runNow'), formatRemoteErrorMessage(err, language));
                      }
                    }
                  })();
                },
              },
            },
          );
        }}
        onDismiss={async (view) => {
          const targetHost = view.hostId ?? activeHostId;
          const res = await dismissFlowOptimization(view.suggestionId, targetHost);
          showUndo(tInbox('inbox.batch.doneSummary', { count: 1 }), res.undoToken, targetHost, {
            undoKind: 'flow_retro',
          });
        }}
        onHandoffToBot={async (view, botId) => {
          const targetHost = view.hostId ?? activeHostId;
          const res = await handoffFlowOptimizationToBot(
            { suggestionId: view.suggestionId, botId, sessionMode: 'new' },
            targetHost,
          );
          if (res?.botId) {
            void handleOpenEntitySource(targetHost, res.botId, undefined, res.sessionId);
          }
        }}
        onOpenRun={(flowId, runId, targetHost) => {
          void (async () => {
            if (targetHost && targetHost !== activeHostId) {
              await switchHost(targetHost);
            }
            router.push(`/flows/${encodeURIComponent(flowId)}/runs/${encodeURIComponent(runId)}`);
          })();
        }}
        onClose={() => setReviewingSuggestion(null)}
      />
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safe: { flex: 1 },
  topRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 12 },
  scopeBar: { flexDirection: 'row', padding: 3, gap: 4 },
  scopeBtn: { flex: 1, minHeight: 34, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 10 },
  groupHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 7,
    paddingHorizontal: 4,
    marginTop: 6,
    marginBottom: 8,
  },
  groupDot: { width: 7, height: 7, borderRadius: 999 },
  emptyWrap: { alignItems: 'center', justifyContent: 'center', paddingVertical: 72 },
  unreadRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingHorizontal: 14,
    paddingVertical: 12,
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    marginBottom: 8,
  },
  resolvedRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
    paddingHorizontal: 14,
    paddingVertical: 12,
  },
  chipBtn: {
    minHeight: 32,
    paddingHorizontal: 12,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
  },
  batchPrimary: {
    minHeight: 32,
    paddingHorizontal: 14,
    borderRadius: 999,
    alignItems: 'center',
    justifyContent: 'center',
  },
  floatingBar: {
    position: 'absolute',
    left: 16,
    right: 16,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderRadius: 18,
    borderWidth: StyleSheet.hairlineWidth,
  },
});
