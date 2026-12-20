import { useCallback, useEffect, useMemo, useState } from 'react';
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
import { type Href, useFocusEffect, useLocalSearchParams, useRouter } from 'expo-router';
import { useIsFocused } from '@react-navigation/native';
import { SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context';
import { computeUnifiedInboxPendingCount, type InboxBatchActionType } from '@tidehand/remote-protocol';
import { useTabletShell } from '../../src/components/AdaptiveTabletShell';
import { AttentionCard } from '../../src/components/AttentionCard';
import { FlowSuggestionReviewSheet } from '../../src/components/FlowSuggestionReviewSheet';
import { useKeyboardHeight } from '../../src/components/KeyboardAwareBottomSheet';
import { MobileInboxFloatingDock } from '../../src/components/MobileInboxFloatingDock';
import { MobileInboxHeader } from '../../src/components/MobileInboxHeader';
import { MobileInboxMemoryGroupCard } from '../../src/components/MobileInboxMemoryGroupCard';
import { MobileInboxResolvedRow } from '../../src/components/MobileInboxResolvedRow';
import { mobileToast } from '../../src/components/toast';
import { MobileInboxTriageCard } from '../../src/components/MobileInboxTriageCard';
import { MobileInboxUnreadRow } from '../../src/components/MobileInboxUnreadRow';
import {
  buildMobileInboxRows,
  type MobileInboxRow,
  type MobileInboxTab,
} from '../../src/features/inbox/inboxListHelpers';
import {
  computeMobileInboxGroupCounts,
  decorateItemHost,
  mergeMobileInboxSnapshots,
} from '../../src/features/inbox/inboxSnapshotMerge';
import { buildMobileEntitySourceRoute } from '../../src/features/inbox/inboxSourceRoute';
import { useMobileInboxItemActions } from '../../src/features/inbox/useMobileInboxItemActions';
import { Reicon } from '../../src/components/Reicon';
import { useAdaptiveLayout } from '../../src/components/ResponsiveLayout';
import { useRemoteActions } from '../../src/context/RemoteAppContext';
import type { MobileFlowOptimizationView } from '../../src/features/flows/flowRetrospective';
import { DEMO_HOST_ID } from '../../src/features/demo/demoFixtures';
import { formatRemoteErrorMessage } from '../../src/features/security/aclPermissions';
import { tMobile, type MobileLanguage } from '../../src/i18n';
import { useAttentionStore, useFlowStore, useHostSessionStore, useRosterStore } from '../../src/stores/remoteStores';
import { useMobileTheme } from '../../src/theme/ThemeProvider';

export default function InboxScreen() {
  const router = useRouter();
  const isInboxFocused = useIsFocused();
  const adaptive = useAdaptiveLayout();
  const shell = useTabletShell();
  const insets = useSafeAreaInsets();
  const { attentionId: focusedAttentionId } = useLocalSearchParams<{
    attentionId?: string;
    quickAction?: string;
  }>();
  const { theme } = useMobileTheme();
  const language = useHostSessionStore((s) => s.language);
  const activeHost = useHostSessionStore((s) => s.activeHost);
  const demoMode = useHostSessionStore((s) => s.demoMode);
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
    applySkillLearningSuggestion,
    dismissSkillLearningSuggestion,
    undoInboxControlAction,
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
  const [expandedHandledKeys, setExpandedHandledKeys] = useState<Set<string>>(() => new Set());
  const [reviewingSuggestion, setReviewingSuggestion] = useState<MobileFlowOptimizationView | null>(null);
  const keyboardHeight = useKeyboardHeight();

  const tInbox = useCallback(
    (key: string, params?: Record<string, string | number>) =>
      (tMobile as (l: MobileLanguage, k: string, p?: Record<string, string | number>) => string)(language, key, params),
    [language],
  );

  const activeHostId = activeHost?.hostId ?? (demoMode ? DEMO_HOST_ID : '');

  const showUndo = useCallback(
    (
      message: string,
      undoToken?: string,
      hostId?: string,
      options?: {
        undoKind?: 'inbox' | 'flow_retro' | 'control_action';
        secondaryAction?: { label: string; onPress: () => void };
      },
    ) => {
      const kind = options?.undoKind ?? 'inbox';
      const targetHost = hostId ?? activeHostId;
      mobileToast.show(message, {
        id: 'inbox-undo',
        tone: undoToken ? 'success' : 'neutral',
        duration: 5_000,
        ...(options?.secondaryAction
          ? {
              secondaryAction: {
                label: options.secondaryAction.label,
                onPress: options.secondaryAction.onPress,
              },
            }
          : {}),
        ...(undoToken
          ? {
              action: {
                label: tInbox('inbox.action.undo'),
                icon: 'undo',
                accent: true,
                onPress: () => {
                  void (async () => {
                    try {
                      if (kind === 'flow_retro') {
                        await undoFlowOptimization(undoToken, targetHost);
                      } else if (kind === 'control_action') {
                        await undoInboxControlAction(undoToken, targetHost);
                      } else {
                        await undoInboxAction(undoToken, targetHost);
                      }
                    } catch (err) {
                      Alert.alert(tInbox('inbox.action.undo'), formatRemoteErrorMessage(err, language));
                    }
                  })();
                },
              },
            }
          : {}),
      });
    },
    [activeHostId, language, tInbox, undoFlowOptimization, undoInboxAction, undoInboxControlAction],
  );

  const hasUnifiedCap = hostCapabilities.has('unified-inbox-v1');
  const hasAnyUnifiedCap = hasUnifiedCap || (scope === 'all' && Object.keys(unifiedInboxByHost).length > 0);
  const multiHost = hostPoolEntries.length > 1;
  const activeHostAlias = activeHost?.hostName ?? (demoMode ? tMobile(language, 'mobile.demo.hostAlias') : 'Mac');

  useFocusEffect(
    useCallback(() => {
      if (hasUnifiedCap) {
        void fetchUnifiedInbox(activeHostId);
      }
    }, [activeHostId, fetchUnifiedInbox, hasUnifiedCap]),
  );

  // Merge active-host or multi-host snapshots; fall back cleanly to legacy attention projection on older hosts.
  const effectiveSnapshot = useMemo(
    () =>
      mergeMobileInboxSnapshots({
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
      }),
    [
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
    ],
  );

  // Switch to all-hosts scope if opened via push notification deep-link for a non-active host.
  useEffect(() => {
    if (!focusedAttentionId || !multiHost) return;
    const inActive = effectiveSnapshot.items.some((e) => e.item.ref === focusedAttentionId);
    if (!inActive && allPendingAttentions.some((a) => a.id === focusedAttentionId)) {
      setScope('all');
    }
  }, [allPendingAttentions, effectiveSnapshot.items, focusedAttentionId, multiHost]);

  const counts = useMemo(() => computeMobileInboxGroupCounts(effectiveSnapshot), [effectiveSnapshot]);

  const toggleSelect = useCallback((id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const toggleHandledExpand = useCallback((key: string) => {
    setExpandedHandledKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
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
    async (hostId: string, botId?: string, flowId?: string, sessionId?: string, groupId?: string, runId?: string) => {
      if (hostId && hostId !== activeHostId) {
        await switchHost(hostId);
      }
      const route = buildMobileEntitySourceRoute({ botId, flowId, sessionId, groupId, runId });
      if (route) {
        router.push(route as never);
      }
    },
    [activeHostId, router, switchHost],
  );

  const itemActions = useMobileInboxItemActions({
    activeHostId,
    hasUnifiedCap,
    language,
    effectiveItems: effectiveSnapshot.items,
    decorateItemHost,
    setBusy,
    setReviewingSuggestion,
    showUndo,
    tInbox,
    handleOpenEntitySource,
    fetchUnifiedInbox,
    dismissInboxItems,
    runInboxBatchAction,
    respondSwitchOffer,
    applyMemoryCandidate,
    respondFollowUp,
    closeFollowUp,
    sendProactiveFeedbackAction,
    dismissFlowOptimization,
    applySkillLearningSuggestion,
    dismissSkillLearningSuggestion,
  });

  const selectionKey = (hostId: string, itemId: string) => `${hostId || activeHostId}::${itemId}`;

  const selectedItemsList = useMemo(
    () => effectiveSnapshot.items.filter((e) => selectedIds.has(selectionKey(e.hostId, e.item.id))),
    [activeHostId, effectiveSnapshot.items, selectedIds],
  );

  const selectedUnreadList = useMemo(
    () => effectiveSnapshot.unread.filter((e) => selectedIds.has(selectionKey(e.hostId, e.item.id))),
    [activeHostId, effectiveSnapshot.unread, selectedIds],
  );

  const totalSelectedCount = selectedItemsList.length + selectedUnreadList.length;

  const handleMarkAllUnread = useCallback(async () => {
    if (effectiveSnapshot.unread.length === 0) return;
    setBusy(true);
    try {
      const targetHosts =
        scope === 'all' && multiHost
          ? [...new Set(effectiveSnapshot.unread.map((u) => u.hostId).filter(Boolean))]
          : [activeHostId].filter(Boolean);
      let totalMarked = 0;
      let singleUndo: { token: string; hostId: string } | undefined;
      let succeededHosts = 0;
      let firstError: unknown;
      for (const hid of targetHosts) {
        try {
          const res = await markAllInboxRead('all', hid);
          if (res.markedCount > 0) {
            totalMarked += res.markedCount;
            succeededHosts += 1;
            if (res.undoToken) singleUndo = { token: res.undoToken, hostId: hid };
          }
        } catch (err) {
          if (firstError === undefined) firstError = err;
        }
      }
      if (totalMarked > 0) {
        showUndo(
          tInbox('inbox.batch.markedAllRead', { count: totalMarked }),
          succeededHosts === 1 ? singleUndo?.token : undefined,
          succeededHosts === 1 ? singleUndo?.hostId : undefined,
        );
      }
      if (firstError !== undefined) {
        Alert.alert(tInbox('inbox.action.markAllRead'), formatRemoteErrorMessage(firstError, language));
      }
    } finally {
      setBusy(false);
    }
  }, [activeHostId, effectiveSnapshot.unread, language, markAllInboxRead, multiHost, scope, showUndo, tInbox]);

  const removeFromSelection = useCallback((actedKeys: ReadonlySet<string>) => {
    if (actedKeys.size === 0) return;
    setSelectedIds((prev) => {
      const next = new Set<string>();
      for (const id of prev) {
        if (!actedKeys.has(id)) next.add(id);
      }
      if (next.size === 0) setSelectMode(false);
      return next;
    });
  }, []);

  const handleBatchMobile = useCallback(
    async (actionType: InboxBatchActionType) => {
      const collectAppliedKeys = (
        hostId: string,
        targets: ReadonlyArray<{ itemId: string }>,
        res: { results?: ReadonlyArray<{ itemId: string; ok: boolean }>; appliedCount: number },
        actedKeys: Set<string>,
      ) => {
        if (Array.isArray(res.results) && res.results.length > 0) {
          for (const r of res.results) {
            if (r.ok) actedKeys.add(selectionKey(hostId, r.itemId));
          }
        } else if (res.appliedCount > 0) {
          for (const t of targets) actedKeys.add(selectionKey(hostId, t.itemId));
        }
      };

      if (actionType === 'mark_read') {
        if (selectedUnreadList.length === 0) return;
        setBusy(true);
        try {
          let totalApplied = 0;
          let totalFailed = 0;
          let totalTargeted = 0;
          let lastUndo: { token: string; hostId: string } | undefined;
          let undoHostCount = 0;
          let firstError: unknown;
          const actedKeys = new Set<string>();

          const byHost = new Map<string, Array<{ itemId: string }>>();
          for (const entry of selectedUnreadList) {
            const hid = entry.hostId || activeHostId;
            const list = byHost.get(hid);
            if (list) list.push({ itemId: entry.item.id });
            else byHost.set(hid, [{ itemId: entry.item.id }]);
          }

          for (const [hid, targets] of byHost) {
            totalTargeted += targets.length;
            try {
              const res = await runInboxBatchAction('mark_read', targets, hid);
              totalApplied += res.appliedCount;
              totalFailed += res.failedCount;
              collectAppliedKeys(hid, targets, res, actedKeys);
              if (res.undoToken) {
                if (!lastUndo || lastUndo.hostId !== hid) undoHostCount += 1;
                lastUndo = { token: res.undoToken, hostId: hid };
              }
            } catch (err) {
              totalFailed += targets.length;
              if (firstError === undefined) firstError = err;
            }
          }

          removeFromSelection(actedKeys);
          if (totalApplied > 0) {
            const undoToken = undoHostCount === 1 ? lastUndo?.token : undefined;
            const undoHostId = undoHostCount === 1 ? lastUndo?.hostId : undefined;
            showUndo(
              totalFailed > 0
                ? tInbox('inbox.batch.partialSummary', {
                    applied: totalApplied,
                    total: totalTargeted,
                    failed: totalFailed,
                  })
                : tInbox('inbox.batch.markedAllRead', { count: totalApplied }),
              undoToken,
              undoHostId,
            );
          }
          if (firstError !== undefined) {
            Alert.alert(tInbox('inbox.action.markRead'), formatRemoteErrorMessage(firstError, language));
          }
        } finally {
          setBusy(false);
        }
        return;
      }

      if (selectedItemsList.length === 0) return;
      setBusy(true);
      try {
        // Group eligible selected items by hostId so multi-host selection dispatches to each item's real host.
        let totalApplied = 0;
        let totalFailed = 0;
        let totalTargeted = 0;
        let lastUndo: { token: string; hostId: string } | undefined;
        let undoHostCount = 0;
        let firstError: unknown;
        const actedKeys = new Set<string>();

        const dispatchForHost = async (
          hostId: string,
          act: InboxBatchActionType,
          targets: Array<{ itemId: string; expectedVersion?: number }>,
        ) => {
          if (targets.length === 0) return;
          totalTargeted += targets.length;
          try {
            const res = await runInboxBatchAction(act, targets, hostId);
            totalApplied += res.appliedCount;
            totalFailed += res.failedCount;
            collectAppliedKeys(hostId, targets, res, actedKeys);
            if (res.undoToken) {
              if (!lastUndo || lastUndo.hostId !== hostId) undoHostCount += 1;
              lastUndo = { token: res.undoToken, hostId };
            }
          } catch (err) {
            totalFailed += targets.length;
            if (firstError === undefined) firstError = err;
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

        removeFromSelection(actedKeys);
        if (totalApplied > 0) {
          const undoToken = undoHostCount === 1 ? lastUndo?.token : undefined;
          const undoHostId = undoHostCount === 1 ? lastUndo?.hostId : undefined;
          showUndo(
            totalFailed > 0
              ? tInbox('inbox.batch.partialSummary', {
                  applied: totalApplied,
                  total: totalTargeted,
                  failed: totalFailed,
                })
              : tInbox('inbox.batch.doneSummary', { count: totalApplied }),
            undoToken,
            undoHostId,
          );
        }
        if (firstError !== undefined) {
          Alert.alert(tInbox('inbox.action.dismiss'), formatRemoteErrorMessage(firstError, language));
        }
      } finally {
        setBusy(false);
      }
    },
    [
      activeHostId,
      language,
      removeFromSelection,
      runInboxBatchAction,
      selectedItemsList,
      selectedUnreadList,
      showUndo,
      tInbox,
    ],
  );

  const rows = useMemo<MobileInboxRow[]>(
    () =>
      buildMobileInboxRows({
        tab,
        items: effectiveSnapshot.items,
        unread: effectiveSnapshot.unread,
        resolved: effectiveSnapshot.resolved,
        focusedAttentionId,
        emptyPendingLabel: tInbox('inbox.empty.pending'),
        emptyHandledLabel: tInbox('inbox.empty.handled'),
      }),
    [effectiveSnapshot, focusedAttentionId, tab, tInbox],
  );

  const showHostAlias = scope === 'all' && multiHost;
  const hasBatchEligible = useMemo(
    () => effectiveSnapshot.items.some((e) => e.item.batchActions.length > 0) || effectiveSnapshot.unread.length > 0,
    [effectiveSnapshot.items, effectiveSnapshot.unread.length],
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
              : row.group === 'suggest'
                ? theme.colors.info
                : theme.colors.accent;
        return (
          <View style={styles.groupHeaderRow}>
            <View style={styles.groupHeader}>
              <View style={[styles.groupDot, { backgroundColor: dotColor }]} />
              <Text style={{ color: theme.colors.muted, fontSize: 12.5, fontWeight: '600' }}>
                {tInbox(`inbox.group.${row.group}`)}
              </Text>
              <Text style={{ color: theme.colors.muted, fontSize: 12, fontVariant: ['tabular-nums'] }}>
                {row.count}
              </Text>
            </View>
            {row.group === 'unread' && hasAnyUnifiedCap && !selectMode ? (
              <Pressable
                disabled={busy}
                hitSlop={6}
                onPress={() => void handleMarkAllUnread()}
                accessibilityRole="button"
                accessibilityLabel={tInbox('inbox.action.markAllRead')}
                style={styles.groupHeaderAction}
              >
                <Text style={{ color: theme.colors.accent, fontSize: 12.5, fontWeight: '600' }}>
                  {tInbox('inbox.action.markAllRead')}
                </Text>
              </Pressable>
            ) : null}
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
              onOpenSource={(botId, flowId, sessionId) =>
                handleOpenEntitySource(row.hostId, botId, flowId, sessionId, undefined, row.attention.runId)
              }
            />
          </View>
        );
      }

      if (row.kind === 'memory_group') {
        const keys = row.items.map((it) => selectionKey(row.hostId, it.id));
        const allSelected = keys.length > 0 && keys.every((k) => selectedIds.has(k));
        return (
          <MobileInboxMemoryGroupCard
            botName={row.botName}
            hostAlias={row.hostAlias}
            showHostAlias={showHostAlias}
            items={row.items}
            language={language}
            selectMode={selectMode}
            allSelected={allSelected}
            busy={busy}
            onToggleSelectGroup={() => {
              setSelectedIds((prev) => {
                const next = new Set(prev);
                for (const k of keys) {
                  if (allSelected) next.delete(k);
                  else next.add(k);
                }
                return next;
              });
            }}
            onBatchAction={async (batchAction, groupItems) => {
              setBusy(true);
              try {
                const res = await runInboxBatchAction(
                  batchAction,
                  groupItems.map((it) => ({ itemId: it.id, expectedVersion: it.version })),
                  row.hostId,
                );
                if (res.failedCount > 0) {
                  showUndo(
                    tInbox('inbox.batch.partialSummary', {
                      applied: res.appliedCount,
                      total: groupItems.length,
                      failed: res.failedCount,
                    }),
                    res.undoToken,
                    row.hostId,
                  );
                } else if (res.appliedCount > 0) {
                  showUndo(tInbox('inbox.batch.doneSummary', { count: res.appliedCount }), res.undoToken, row.hostId);
                }
                if (hasUnifiedCap) void fetchUnifiedInbox(row.hostId || activeHostId);
              } catch (err) {
                Alert.alert(tInbox('inbox.action.dismiss'), formatRemoteErrorMessage(err, language));
              } finally {
                setBusy(false);
              }
            }}
            actions={itemActions}
          />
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
        const rowKey = selectionKey(row.hostId, u.id);
        return (
          <MobileInboxUnreadRow
            item={u}
            language={language}
            showHostAlias={showHostAlias}
            isFirst={row.isFirst}
            isLast={row.isLast}
            selectMode={selectMode}
            selected={selectedIds.has(rowKey)}
            busy={busy}
            onToggleSelect={() => toggleSelect(rowKey)}
            onOpen={() =>
              void handleOpenEntitySource(
                row.hostId,
                u.entityKind === 'bot' ? u.entityId : undefined,
                undefined,
                u.sessionId,
                u.entityKind === 'group' ? u.entityId : undefined,
              )
            }
            onMarkRead={async () => {
              setBusy(true);
              try {
                const res = await runInboxBatchAction('mark_read', [{ itemId: u.id }], row.hostId);
                if (res.appliedCount > 0) {
                  showUndo(tInbox('inbox.batch.markedAllRead', { count: 1 }), res.undoToken, row.hostId);
                }
              } catch (err) {
                Alert.alert(tInbox('inbox.action.markRead'), formatRemoteErrorMessage(err, language));
              } finally {
                setBusy(false);
              }
            }}
          />
        );
      }

      const h = row.item;
      return (
        <MobileInboxResolvedRow
          item={h}
          language={language}
          expanded={expandedHandledKeys.has(row.key)}
          busy={busy}
          isFirst={row.isFirst}
          isLast={row.isLast}
          onToggleExpand={() => toggleHandledExpand(row.key)}
          onRollbackFlow={() => {
            void (async () => {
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
                            Alert.alert(tInbox('inbox.flowOpt.rollback'), formatRemoteErrorMessage(forceErr, language));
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
            })();
          }}
          onRollbackSkill={() => {
            void (async () => {
              if (!h.rollbackActionId) return;
              setBusy(true);
              try {
                await undoInboxControlAction(h.rollbackActionId, row.hostId);
                showUndo(
                  tInbox('inbox.skillLearning.rolledBackToast', {
                    name: h.summary || h.title,
                  }),
                );
              } catch (err) {
                Alert.alert(tInbox('inbox.flowOpt.rollback'), formatRemoteErrorMessage(err, language));
              } finally {
                setBusy(false);
              }
            })();
          }}
          onRestore={() => {
            void (async () => {
              setBusy(true);
              try {
                await undismissInboxItems([h.id], row.hostId);
              } finally {
                setBusy(false);
              }
            })();
          }}
        />
      );
    },
    [
      busy,
      expandedHandledKeys,
      getAttentionFullPayload,
      handleMarkAllUnread,
      handleOpenEntitySource,
      handleRespondPending,
      hasAnyUnifiedCap,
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
      toggleHandledExpand,
      toggleSelect,
      tInbox,
      undismissInboxItems,
      undoInboxControlAction,
    ],
  );

  const pendingTabCount = computeUnifiedInboxPendingCount(counts);
  const handleBack = useCallback(() => {
    if (router.canGoBack()) {
      router.back();
    } else {
      router.replace('/(tabs)/bots' as Href);
    }
  }, [router]);

  const listHeader = useMemo(
    () => (
      <MobileInboxHeader
        language={language}
        showBackButton={!shell.geometry.showRail}
        tab={tab}
        scope={scope}
        multiHost={multiHost}
        pendingTabCount={pendingTabCount}
        showSelectToggle={tab === 'pending' && hasBatchEligible && hasAnyUnifiedCap}
        selectMode={selectMode}
        onBack={handleBack}
        onToggleSelectMode={() => {
          if (selectMode) clearSelection();
          else setSelectMode(true);
        }}
        onChangeTab={(nextTab) => {
          setTab(nextTab);
          clearSelection();
        }}
        onChangeScope={(nextScope) => {
          setScope(nextScope);
          clearSelection();
        }}
      />
    ),
    [
      clearSelection,
      handleBack,
      hasAnyUnifiedCap,
      hasBatchEligible,
      language,
      multiHost,
      pendingTabCount,
      scope,
      selectMode,
      shell.geometry.showRail,
      tab,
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

  const dockBottomOffset = Math.max(insets.bottom, 16) + 10;

  return (
    <SafeAreaView
      testID="inbox.screen"
      edges={shell.geometry.showRail ? ['top', 'right'] : ['top']}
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
            Math.max(insets.bottom, 24) +
            16 +
            (selectMode && totalSelectedCount > 0 ? 78 : 0) +
            (keyboardHeight > 0 ? keyboardHeight + 16 : 0),
          ...(adaptive.isWide ? { maxWidth: 720, width: '100%', alignSelf: 'center' as const } : null),
        }}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode={Platform.OS === 'ios' ? 'interactive' : 'on-drag'}
        refreshControl={
          <RefreshControl refreshing={refreshing} onRefresh={handleRefresh} tintColor={theme.colors.accent} />
        }
      />

      <MobileInboxFloatingDock
        bottomOffset={dockBottomOffset}
        toastClearanceActive={isInboxFocused}
        language={language}
        busy={busy}
        selectMode={selectMode}
        totalSelectedCount={totalSelectedCount}
        selectedUnreadCount={selectedUnreadList.length}
        selectedItemsCount={selectedItemsList.length}
        selectedMemoryCount={selectedMemoryCount}
        selectedRetryCount={selectedRetryCount}
        selectedDismissCount={selectedDismissCount}
        onBatchAction={(action) => void handleBatchMobile(action)}
      />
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
  groupHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 4,
    marginTop: 8,
    marginBottom: 8,
  },
  groupHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 7,
  },
  groupHeaderAction: {
    paddingVertical: 2,
    paddingHorizontal: 4,
  },
  groupDot: { width: 7, height: 7, borderRadius: 999 },
  emptyWrap: { alignItems: 'center', justifyContent: 'center', paddingVertical: 72 },
});
