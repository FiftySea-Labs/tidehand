import {
  computeUnifiedInboxPendingCount,
  inboxEntityKey,
  UNIFIED_INBOX_DISPLAY_GROUPS,
  UNIFIED_INBOX_GROUPS,
  type InboxBatchActionResponse,
  type InboxBatchActionType,
  type InboxDismissResponse,
  type InboxMarkAllReadResponse,
  type InboxUndoResponse,
  type ResolvedInboxItem,
  type UnifiedInboxDisplayGroup,
  type UnifiedInboxItem,
  type UnifiedInboxSnapshot,
  type UnreadConversationItem,
} from '@tidehand/remote-protocol';
import { createEffect, createMemo, createSignal, For, onCleanup, Show } from 'solid-js';
import { createHostAction, createHostQuery, invoke, refreshHostViews, requestId } from '../../../app/host';
import { go } from '../../../app/navigation';
import { usePreferences } from '../../../i18n/preferences';
import { Action, ChoiceGroup, Empty } from '../../../ui/components';
import { ErrorNotice, Loading } from '../../../ui/live';
import { toast } from '../../../ui/toast';
import { InboxBatchBar, type UndoToastState } from './InboxBatchBar';
import type { FlowOptimizationBotOption, FlowOptimizationPayloadView } from './FlowOptimizationBody';
import { InboxHandledList } from './InboxHandledList';
import { buildSectionDisplayEntries, isEditableEventTarget } from './inbox-helpers';
import type { InboxItemHandlers } from './InboxItemBody';
import { InboxMemoryGroupCard } from './InboxMemoryGroupCard';
import { InboxTriageCard, sourceLinkForItem } from './InboxTriageCard';
import { InboxUnreadList } from './InboxUnreadList';
import { createLeavingTracker, mergeWithLeavingInPlace } from './useLeaving';
import './inbox.css';

type InboxTab = 'pending' | 'handled';

interface FrozenInboxView {
  items: readonly UnifiedInboxItem[];
  unread: readonly UnreadConversationItem[];
}

const UNDO_TOAST_MS = 5_000;

/**
 * Unified Desktop Operations Inbox (`/inbox`):
 * - Two-tab layout (`Pending` | `Handled`) with 4 priority groups (`decide > fix > suggest > unread`)
 * - Zero nested chrome single-container triage cards + lightweight L1 unread reply rows
 * - 900ms anti-misclick grace strip + pointer-hover layout freeze across triage & unread rows
 * - Conflict-free keyboard triage (`↑↓`/`J`/`K`, `X`, `Shift+↑↓`, `E`, `R`, `O`, `⌘Z`, `Esc`)
 * - Strict D2-A batch safety (never batch-approves `decide` items; allows mixed non-high-risk & unread selection)
 */
export function InboxPage(props: { remoteActive?: boolean; onClose?: () => void }) {
  const { t } = usePreferences();
  const translate = (key: string, params?: Record<string, string | number>) =>
    (t as (k: string, p?: Record<string, string | number>) => string)(key, params);

  const [tab, setTab] = createSignal<InboxTab>('pending');
  const [sourceFilter, setSourceFilter] = createSignal<string>('all');
  const [groupFilter, setGroupFilter] = createSignal<UnifiedInboxDisplayGroup | 'all'>('all');
  const [selectedIds, setSelectedIds] = createSignal<ReadonlySet<string>>(new Set());
  const [focusedId, setFocusedId] = createSignal<string | undefined>(undefined);
  const [undoToast, setUndoToast] = createSignal<UndoToastState | undefined>(undefined);
  const [hoverFrozen, setHoverFrozen] = createSignal<FrozenInboxView | undefined>(undefined);

  let lastToggledId: string | undefined;
  const rowRefs = new Map<string, HTMLElement>();
  const isMacPlatform = typeof navigator !== 'undefined' && /Mac|iPhone|iPad|iPod/i.test(navigator.platform ?? '');

  const snapshotQuery = createHostQuery<UnifiedInboxSnapshot>(
    'inbox.snapshot',
    () => ({ includeResolved: true }),
    true,
  );
  const botsQuery = createHostQuery<Array<{ id: string; name: string; archived?: boolean }>>('bots.list', () => ({}));
  const activeBotOptions = createMemo<FlowOptimizationBotOption[]>(() =>
    (botsQuery.data() ?? []).filter((b) => !b.archived).map((b) => ({ id: b.id, name: b.name })),
  );
  const action = createHostAction();

  onCleanup(() => {
    toast.dismiss('inbox-undo');
  });

  function showUndoToast(
    message: string,
    undoToken?: string,
    options?: Pick<UndoToastState, 'undoKind' | 'secondaryAction'>,
  ) {
    const nextState: UndoToastState = { message, undoToken, ...options };
    setUndoToast(nextState);
    toast.show(message, {
      id: 'inbox-undo',
      tone: undoToken ? 'success' : 'neutral',
      duration: UNDO_TOAST_MS,
      ...(options?.secondaryAction
        ? {
            secondaryAction: {
              label: options.secondaryAction.label,
              onClick: options.secondaryAction.onClick,
            },
          }
        : {}),
      ...(undoToken
        ? {
            action: {
              label: translate('inbox.action.undo'),
              icon: 'undo',
              accent: true,
              shortcut: isMacPlatform ? '⌘Z' : 'Ctrl+Z',
              onClick: () => handleUndo(undoToken),
            },
          }
        : {}),
      onDismiss: () => {
        setUndoToast((cur) => (cur === nextState ? undefined : cur));
      },
    });
  }

  const liveItems = () => snapshotQuery.data()?.items ?? [];
  const unreadItems = () => snapshotQuery.data()?.unreadConversations ?? [];
  const resolvedItems = () => snapshotQuery.data()?.resolved ?? [];
  const counts = () =>
    snapshotQuery.data()?.counts ?? { decide: 0, fix: 0, suggest: 0, actionable: 0, totalPending: 0, unread: 0 };
  const pendingTabCount = () => computeUnifiedInboxPendingCount(counts());

  // Pointer-hover layout freeze: when hovering over an active card or unread row action,
  // hold row order steady and reveal a subtle "+N new pending · Refresh" pill instead of shifting rows under cursor.
  const displayBaseItems = createMemo<readonly UnifiedInboxItem[]>(() => {
    const frozen = hoverFrozen()?.items;
    if (!frozen) return liveItems();
    const liveById = new Map(liveItems().map((item) => [item.id, item]));
    return frozen.map((item) => liveById.get(item.id)).filter((item): item is UnifiedInboxItem => Boolean(item));
  });

  const displayBaseUnread = createMemo<readonly UnreadConversationItem[]>(() => {
    const frozen = hoverFrozen()?.unread;
    if (!frozen) return unreadItems();
    const liveById = new Map(unreadItems().map((item) => [item.id, item]));
    return frozen.map((item) => liveById.get(item.id)).filter((item): item is UnreadConversationItem => Boolean(item));
  });

  const deferredNewCount = createMemo(() => {
    const frozen = hoverFrozen();
    if (!frozen) return 0;
    const frozenItemIds = new Set(frozen.items.map((item) => item.id));
    const frozenUnreadIds = new Set(frozen.unread.map((item) => item.id));
    return (
      liveItems().filter((item) => !frozenItemIds.has(item.id)).length +
      unreadItems().filter((item) => !frozenUnreadIds.has(item.id)).length
    );
  });

  const leavingMap = createLeavingTracker(displayBaseItems);
  const leavingUnreadMap = createLeavingTracker(displayBaseUnread);
  const leavingUnreadIds = createMemo(() => new Set(leavingUnreadMap().keys()));

  const visibleWithLeaving = createMemo<UnifiedInboxItem[]>(() =>
    mergeWithLeavingInPlace(displayBaseItems(), leavingMap()),
  );

  const visibleUnreadWithLeaving = createMemo<UnreadConversationItem[]>(() =>
    mergeWithLeavingInPlace(displayBaseUnread(), leavingUnreadMap()),
  );

  // Dynamic source filter pills aggregating both triage items and unread conversations
  const sourceOptions = createMemo(() => {
    const map = new Map<string, { key: string; label: string; count: number }>();
    for (const item of visibleWithLeaving()) {
      const key = item.entity.kind === 'system' ? 'system' : inboxEntityKey(item.entity);
      const label = item.entity.kind === 'system' ? translate('inbox.filter.system') : item.entity.name;
      const existing = map.get(key);
      if (existing) existing.count += 1;
      else map.set(key, { key, label, count: 1 });
    }
    for (const unread of visibleUnreadWithLeaving()) {
      const key = inboxEntityKey({ kind: unread.entityKind, id: unread.entityId });
      const label = unread.entityName;
      const existing = map.get(key);
      if (existing) existing.count += 1;
      else map.set(key, { key, label, count: 1 });
    }
    return [...map.values()];
  });

  createEffect(
    () => ({ activeSource: sourceFilter(), opts: sourceOptions() }),
    ({ activeSource, opts }) => {
      if (activeSource !== 'all' && !opts.some((opt) => opt.key === activeSource)) {
        setSourceFilter('all');
      }
    },
  );

  createEffect(
    () => ({
      activeGroup: groupFilter(),
      items: visibleWithLeaving(),
      unread: visibleUnreadWithLeaving(),
    }),
    ({ activeGroup, items, unread }) => {
      if (activeGroup === 'all') return;
      const hasVisible =
        activeGroup === 'unread' ? unread.length > 0 : items.some((item) => item.group === activeGroup);
      if (!hasVisible) {
        setGroupFilter('all');
      }
    },
  );

  const filteredItems = createMemo(() =>
    visibleWithLeaving().filter((item) => {
      const src = sourceFilter();
      if (src !== 'all') {
        const key = item.entity.kind === 'system' ? 'system' : inboxEntityKey(item.entity);
        if (key !== src) return false;
      }
      const grp = groupFilter();
      if (grp !== 'all' && item.group !== grp) return false;
      return true;
    }),
  );

  const filteredUnread = createMemo(() => {
    const grp = groupFilter();
    if (grp !== 'all' && grp !== 'unread') return [];
    const src = sourceFilter();
    return visibleUnreadWithLeaving().filter((u) => {
      if (src === 'all') return true;
      return inboxEntityKey({ kind: u.entityKind, id: u.entityId }) === src;
    });
  });

  const liveFilteredUnread = createMemo(() => filteredUnread().filter((u) => !leavingUnreadMap().has(u.id)));

  const sections = createMemo(() =>
    UNIFIED_INBOX_GROUPS.map((group) => {
      const rows = filteredItems().filter((item) => item.group === group);
      return { group, rows };
    }).filter((sec) => sec.rows.length > 0),
  );

  // Prune selection when items disappear or tab changes
  createEffect(
    () => ({ currentTab: tab(), items: liveItems(), unread: unreadItems() }),
    ({ currentTab, items, unread }) => {
      const validIds = new Set<string>(
        currentTab === 'pending'
          ? [...items.filter((i) => i.batchActions.length > 0).map((i) => i.id), ...unread.map((u) => u.id)]
          : [],
      );
      setSelectedIds((prev) => {
        let changed = false;
        const next = new Set<string>();
        for (const id of prev) {
          if (validIds.has(id)) next.add(id);
          else changed = true;
        }
        return changed ? next : prev;
      });
    },
  );

  const orderedNavIds = createMemo(() => {
    if (tab() === 'pending') {
      const itemIds = sections()
        .flatMap((s) => s.rows)
        .filter((i) => !leavingMap().has(i.id))
        .map((i) => i.id);
      const unreadIds = liveFilteredUnread().map((u) => u.id);
      return [...itemIds, ...unreadIds];
    }
    return [];
  });

  function toggleSelect(id: string, shiftKey = false) {
    const navIds = orderedNavIds();
    const eligibleSet = new Set(
      tab() === 'pending'
        ? [
            ...liveItems()
              .filter((i) => i.batchActions.length > 0)
              .map((i) => i.id),
            ...unreadItems().map((u) => u.id),
          ]
        : [],
    );
    if (!eligibleSet.has(id)) return;

    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (shiftKey && lastToggledId && navIds.includes(lastToggledId) && navIds.includes(id)) {
        const a = navIds.indexOf(lastToggledId);
        const b = navIds.indexOf(id);
        const [start, end] = a < b ? [a, b] : [b, a];
        for (let i = start; i <= end; i += 1) {
          const rangeId = navIds[i]!;
          if (eligibleSet.has(rangeId)) next.add(rangeId);
        }
      } else if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
    lastToggledId = id;
  }

  const toggleSelectMany = (ids: readonly string[]) => {
    if (ids.length === 0) return;
    setSelectedIds((prev) => {
      const next = new Set(prev);
      const allSelected = ids.every((id) => next.has(id));
      for (const id of ids) allSelected ? next.delete(id) : next.add(id);
      return next;
    });
  };
  const handleGroupMemoryBatch = (batchAction: 'apply_memory' | 'reject_memory', groupItems: UnifiedInboxItem[]) => {
    if (groupItems.length === 0) return;
    void action.execute(
      async () => {
        const res = await invoke<InboxBatchActionResponse>('inbox.batchAction', {
          action: batchAction,
          targets: groupItems.map((item) => ({ itemId: item.id, expectedVersion: item.version })),
        });
        if (res.appliedCount > 0)
          showUndoToast(translate('inbox.batch.doneSummary', { count: res.appliedCount }), res.undoToken);
      },
      () => void runRefresh(),
    );
  };
  function clearSelection() {
    setSelectedIds(new Set<string>());
    lastToggledId = undefined;
  }

  const selectedPendingItems = createMemo(() => {
    const sel = selectedIds();
    return liveItems().filter((i) => sel.has(i.id));
  });

  const selectedUnreadIds = createMemo(() => {
    const sel = selectedIds();
    return unreadItems()
      .filter((u) => sel.has(u.id))
      .map((u) => u.id);
  });

  async function runRefresh() {
    setHoverFrozen(undefined);
    refreshHostViews();
    await snapshotQuery.refresh();
  }

  const itemHandlers: InboxItemHandlers = {
    onRespondAttention(att, decision, options) {
      const isApproval = att.kind === 'approval';
      void action.execute(
        () =>
          invoke('attention.respond', {
            attentionId: att.id,
            expectedVersion: att.version,
            requestId: requestId(),
            decision,
            ...(decision === 'allow' && isApproval ? { confirmedHighRisk: true } : {}),
            ...(options?.rememberForSession && isApproval && decision === 'allow' ? { rememberForSession: true } : {}),
            ...(options?.rememberRule && isApproval && decision === 'allow' ? { rememberRule: true } : {}),
            answer: decision === 'allow' && !isApproval ? options?.answer : undefined,
          }),
        () => void runRefresh(),
      );
    },
    onDismiss(item) {
      void action.execute(
        async () => {
          const res = await invoke<InboxDismissResponse>('inbox.dismiss', { itemIds: [item.id] });
          if (res.dismissedIds.length > 0) {
            showUndoToast(translate('inbox.batch.doneSummary', { count: res.dismissedIds.length }), res.undoToken);
          }
        },
        () => void runRefresh(),
      );
    },
    onRetryRun(item) {
      void action.execute(
        async () => {
          await invoke<InboxBatchActionResponse>('inbox.batchAction', {
            action: 'retry_run',
            targets: [{ itemId: item.id }],
          });
        },
        () => void runRefresh(),
      );
    },
    onSwitchOfferRespond(runId, accept) {
      void action.execute(
        () => invoke('remote.switchOfferRespond', { runId, accept, requestId: requestId() }),
        () => void runRefresh(),
      );
    },
    onDecidePairing(reqId, approve) {
      void action.execute(
        () => invoke('remote.decidePairing', { requestId: reqId, approve }),
        () => void runRefresh(),
      );
    },
    onReleaseBrowserLock(profileKey) {
      void action.execute(
        () => invoke('browser.setHumanTakeover', { active: false, profileKey }),
        () => void runRefresh(),
      );
    },
    onOpenBrowserProfile(profileKey) {
      void invoke('browser.openWindow', { profileKey }).catch(() => {});
    },
    onOpenMacPrivacy(area) {
      void invoke('apps.openMacPrivacy', { area }).catch(() => {});
    },
    onApplyMemory(item, editedText, tier) {
      void action.execute(
        () =>
          invoke('memory.applyCandidate', {
            botId: item.payload.botId,
            candidateId: item.payload.candidateId,
            expectedVersion: item.payload.version,
            ...(editedText ? { editedText } : {}),
            ...(tier ? { tier } : {}),
          }),
        () => void runRefresh(),
      );
    },
    onRejectMemory(item) {
      void action.execute(
        async () => {
          const res = await invoke<InboxBatchActionResponse>('inbox.batchAction', {
            action: 'reject_memory',
            targets: [{ itemId: item.id, expectedVersion: item.version }],
          });
          if (res.appliedCount > 0) {
            showUndoToast(translate('inbox.batch.doneSummary', { count: res.appliedCount }), res.undoToken);
          }
        },
        () => void runRefresh(),
      );
    },
    activeBots: () => activeBotOptions(),
    onApplyFlowOptimization(view: FlowOptimizationPayloadView) {
      void action.execute(
        async () => {
          const res = await invoke<{ flow: { id: string; name: string; version: number }; undoToken?: string }>(
            'flows.retrospective.apply',
            {
              suggestionId: view.suggestionId,
              expectedFlowVersion: view.baseFlowVersion,
            },
          );
          showUndoToast(
            translate('inbox.flowOpt.appliedToast', {
              name: res.flow.name || view.flowName || view.flowId,
              version: res.flow.version,
            }),
            res.undoToken,
            {
              undoKind: 'flow_retro',
              secondaryAction: {
                label: translate('inbox.flowOpt.runNow'),
                onClick: () => {
                  const lastRunId = view.analyzedRunIds[0];
                  void (async () => {
                    try {
                      const started = lastRunId
                        ? await invoke<{ id?: string; runId?: string }>('flows.rerun', {
                            flowId: res.flow.id,
                            runId: lastRunId,
                            reuseInput: true,
                            requestId: requestId(),
                          })
                        : await invoke<{ id?: string; runId?: string }>('flows.start', {
                            flowId: res.flow.id,
                            requestId: requestId(),
                          });
                      const nextRunId = started.runId ?? started.id;
                      if (nextRunId) {
                        go(`flows/${res.flow.id}/runs/${nextRunId}`);
                      } else {
                        go(`flows/${res.flow.id}`);
                      }
                    } catch {
                      // Fall back to Flow page (e.g. when required inputs need manual entry).
                      go(`flows/${res.flow.id}`);
                    }
                  })();
                },
              },
            },
          );
        },
        () => void runRefresh(),
      );
    },
    onDismissFlowOptimization(view: FlowOptimizationPayloadView) {
      void action.execute(
        async () => {
          const res = await invoke<{ undoToken?: string }>('flows.retrospective.dismiss', {
            suggestionId: view.suggestionId,
          });
          showUndoToast(translate('inbox.batch.doneSummary', { count: 1 }), res.undoToken, {
            undoKind: 'flow_retro',
          });
        },
        () => void runRefresh(),
      );
    },
    onHandoffFlowOptimization(view: FlowOptimizationPayloadView, botId?: string) {
      void action.execute(
        async () => {
          const res = await invoke<{ botId: string; sessionId: string }>('flows.retrospective.handoffToBot', {
            suggestionId: view.suggestionId,
            ...(botId ? { botId } : {}),
            requestId: requestId(),
          });
          refreshHostViews();
          go(`bots/${res.botId}/${res.sessionId}`);
        },
        () => void runRefresh(),
      );
    },
    onApplySkillSuggestion(item) {
      const suggestionId = typeof item.payload.suggestionId === 'string' ? item.payload.suggestionId : item.ref;
      const expectedRevision =
        typeof item.payload.expectedRevision === 'number' ? item.payload.expectedRevision : undefined;
      void action.execute(
        async () => {
          const res = await invoke<{ skillName?: string; controlActionId?: string }>('skills.suggestions.apply', {
            id: suggestionId,
            ...(expectedRevision !== undefined ? { expectedRevision } : {}),
          });
          showUndoToast(
            translate('inbox.skillLearning.appliedToast', {
              name: res?.skillName || String(item.payload.targetSkillName ?? item.title),
            }),
            res?.controlActionId,
            res?.controlActionId ? { undoKind: 'control_action' } : undefined,
          );
          refreshHostViews();
        },
        () => void runRefresh(),
      );
    },
    onDismissSkillSuggestion(item) {
      void action.execute(
        async () => {
          const res = await invoke<InboxDismissResponse>('inbox.dismiss', { itemIds: [item.id] });
          showUndoToast(translate('inbox.batch.doneSummary', { count: 1 }), res.undoToken);
          refreshHostViews();
        },
        () => void runRefresh(),
      );
    },
    onFocusSuggestion(suggestionId: string) {
      const targetId = `flow_optimization:${suggestionId}`;
      setTab('pending');
      setGroupFilter('all');
      setFocusedId(targetId);
      queueMicrotask(() => {
        const el = rowRefs.get(targetId);
        el?.scrollIntoView({ behavior: 'smooth', block: 'center' });
        el?.focus({ preventScroll: true });
      });
    },
    onFollowUpReply(item, replyText) {
      const fu = item.payload.followUp as { id?: string; botId?: string; version?: number } | undefined;
      if (!fu?.id || !fu?.botId) return;
      void action.execute(
        () =>
          invoke('followUps.respond', {
            botId: fu.botId,
            id: fu.id,
            expectedVersion: fu.version,
            text: replyText,
            requestId: requestId(),
          }),
        () => void runRefresh(),
      );
    },
    onFollowUpClose(item, mode) {
      const fu = item.payload.followUp as { id?: string; botId?: string; version?: number } | undefined;
      if (!fu?.id || !fu?.botId) return;
      void action.execute(
        () =>
          invoke(mode === 'ignore' ? 'followUps.ignore' : 'followUps.close', {
            botId: fu.botId,
            id: fu.id,
            expectedVersion: fu.version,
          }),
        () => void runRefresh(),
      );
    },
    onProactiveAction(item, act) {
      void action.execute(
        () =>
          invoke('proactive.feedbackAction', {
            botId: item.payload.botId,
            sessionId: item.payload.sessionId,
            messageId: item.payload.messageId,
            blockId: item.payload.blockId,
            action: act,
          }),
        () => void runRefresh(),
      );
    },
    onResumeAutomation(item) {
      if (item.payload.kind === 'watcher' && item.payload.watcherId) {
        void action.execute(
          () => invoke('watchers.setEnabled', { botId: item.payload.botId, id: item.payload.watcherId, enabled: true }),
          () => void runRefresh(),
        );
      }
    },
  };

  function handleMarkOneRead(entry: UnreadConversationItem) {
    void action.execute(
      async () => {
        const res = await invoke<InboxBatchActionResponse>('inbox.batchAction', {
          action: 'mark_read',
          targets: [{ itemId: entry.id }],
        });
        if (res.appliedCount > 0) {
          showUndoToast(translate('inbox.batch.markedAllRead', { count: 1 }), res.undoToken);
        }
      },
      () => void runRefresh(),
    );
  }

  function handleMarkVisibleUnreadRead() {
    const visible = liveFilteredUnread();
    if (visible.length === 0) return;
    // When filtered by source or frozen on hover (hiding deferred new unread rows), only mark visible rows read.
    const markVisibleSubset = sourceFilter() !== 'all' || Boolean(hoverFrozen());
    void action.execute(
      async () => {
        if (!markVisibleSubset) {
          const res = await invoke<InboxMarkAllReadResponse>('inbox.markAllRead', { scope: 'all' });
          if (res.markedCount > 0) {
            showUndoToast(translate('inbox.batch.markedAllRead', { count: res.markedCount }), res.undoToken);
          }
          return;
        }
        const res = await invoke<InboxBatchActionResponse>('inbox.batchAction', {
          action: 'mark_read',
          targets: visible.map((u) => ({ itemId: u.id })),
        });
        if (res.appliedCount > 0) {
          showUndoToast(translate('inbox.batch.markedAllRead', { count: res.appliedCount }), res.undoToken);
        }
      },
      () => void runRefresh(),
    );
  }

  function handleRestoreHandled(entry: ResolvedInboxItem) {
    void action.execute(
      () => invoke('inbox.undismiss', { itemIds: [entry.id] }),
      () => void runRefresh(),
    );
  }

  function handleRollbackFlowOptimization(entry: ResolvedInboxItem) {
    void action.execute(
      async () => {
        let res: { flow: { name: string; version: number } };
        try {
          res = await invoke<{ flow: { name: string; version: number } }>('flows.retrospective.rollback', {
            suggestionId: entry.ref,
          });
        } catch (err) {
          const code = (err as { code?: string } | undefined)?.code;
          if (code === 'FLOW_MODIFIED_SINCE_APPLY') {
            if (!window.confirm(translate('inbox.flowOpt.forceRollbackConfirm'))) return;
            res = await invoke<{ flow: { name: string; version: number } }>('flows.retrospective.rollback', {
              suggestionId: entry.ref,
              force: true,
            });
          } else {
            throw err;
          }
        }
        showUndoToast(
          translate('inbox.flowOpt.rolledBackToast', {
            name: res.flow.name || entry.entity.name,
            version: res.flow.version,
          }),
        );
      },
      () => void runRefresh(),
    );
  }

  function handleRollbackSkillSuggestion(entry: ResolvedInboxItem) {
    if (!entry.rollbackActionId) return;
    const actionId = entry.rollbackActionId;
    void action.execute(
      async () => {
        await invoke('controlActions.undo', { actionId });
        showUndoToast(
          translate('inbox.skillLearning.rolledBackToast', {
            name: entry.summary || entry.title,
          }),
        );
        refreshHostViews();
      },
      () => void runRefresh(),
    );
  }

  function handleUndo(token: string) {
    const kind = undoToast()?.undoKind ?? 'inbox';
    void action.execute(
      async () => {
        if (kind === 'flow_retro') {
          await invoke('flows.retrospective.undo', { undoToken: token });
          setUndoToast(undefined);
          showUndoToast(translate('inbox.batch.undone', { count: 1 }));
          return;
        }
        if (kind === 'control_action') {
          await invoke('controlActions.undo', { actionId: token });
          setUndoToast(undefined);
          showUndoToast(translate('inbox.batch.undone', { count: 1 }));
          return;
        }
        const res = await invoke<InboxUndoResponse>('inbox.undo', { undoToken: token });
        setUndoToast(undefined);
        if (res.restoredCount > 0) {
          showUndoToast(translate('inbox.batch.undone', { count: res.restoredCount }));
        } else {
          toast.dismiss('inbox-undo');
        }
      },
      () => void runRefresh(),
    );
  }

  function handleBatchAction(batchAction: InboxBatchActionType) {
    const targets =
      batchAction === 'mark_read'
        ? selectedUnreadIds().map((itemId) => ({ itemId }))
        : batchAction === 'dismiss'
          ? selectedPendingItems()
              .filter(
                (i) =>
                  i.batchActions.includes('dismiss') ||
                  i.batchActions.includes('close_follow_up') ||
                  i.batchActions.includes('dismiss_proactive'),
              )
              .map((item) => ({ itemId: item.id, expectedVersion: item.version }))
          : selectedPendingItems()
              .filter((i) => i.batchActions.includes(batchAction))
              .map((item) => ({ itemId: item.id, expectedVersion: item.version }));
    if (targets.length === 0) return;

    void action.execute(
      async () => {
        let res: InboxBatchActionResponse;
        if (batchAction === 'dismiss') {
          // Fan out mixed dismissible kinds cleanly across dismiss / close_follow_up / dismiss_proactive.
          const byKind = {
            dismiss: [] as Array<{ itemId: string; expectedVersion?: number }>,
            close_follow_up: [] as Array<{ itemId: string; expectedVersion?: number }>,
            dismiss_proactive: [] as Array<{ itemId: string; expectedVersion?: number }>,
          };
          for (const item of selectedPendingItems()) {
            if (item.batchActions.includes('dismiss'))
              byKind.dismiss.push({ itemId: item.id, expectedVersion: item.version });
            else if (item.batchActions.includes('close_follow_up'))
              byKind.close_follow_up.push({ itemId: item.id, expectedVersion: item.version });
            else if (item.batchActions.includes('dismiss_proactive'))
              byKind.dismiss_proactive.push({ itemId: item.id, expectedVersion: item.version });
          }
          let totalApplied = 0;
          let totalFailed = 0;
          let undoToken: string | undefined;
          for (const [act, list] of Object.entries(byKind) as Array<
            ['dismiss' | 'close_follow_up' | 'dismiss_proactive', typeof byKind.dismiss]
          >) {
            if (list.length === 0) continue;
            const part = await invoke<InboxBatchActionResponse>('inbox.batchAction', { action: act, targets: list });
            totalApplied += part.appliedCount;
            totalFailed += part.failedCount;
            if (part.undoToken) undoToken = part.undoToken;
          }
          res = { action: 'dismiss', results: [], appliedCount: totalApplied, failedCount: totalFailed, undoToken };
        } else {
          res = await invoke<InboxBatchActionResponse>('inbox.batchAction', { action: batchAction, targets });
        }

        const actedIds = new Set(targets.map((t) => t.itemId));
        setSelectedIds((prev) => {
          const next = new Set<string>();
          for (const id of prev) {
            if (!actedIds.has(id)) next.add(id);
          }
          if (next.size === 0) lastToggledId = undefined;
          return next;
        });
        const hasCapped = res.results.some((r) => r.errorCode === 'BATCH_CONCURRENCY_CAPPED');
        if (hasCapped) {
          showUndoToast(translate('inbox.batch.retryCapped', { applied: res.appliedCount }));
        } else if (res.failedCount > 0) {
          showUndoToast(
            translate('inbox.batch.partialSummary', {
              applied: res.appliedCount,
              total: targets.length,
              failed: res.failedCount,
            }),
            res.undoToken,
          );
        } else if (res.appliedCount > 0) {
          showUndoToast(
            batchAction === 'mark_read'
              ? translate('inbox.batch.markedAllRead', { count: res.appliedCount })
              : translate('inbox.batch.doneSummary', { count: res.appliedCount }),
            res.undoToken,
          );
        }
      },
      () => void runRefresh(),
    );
  }

  // Conflict-free keyboard triage: ↑↓/J/K navigate, X select, E dismiss/read, R retry, O open, ⌘Z undo, Esc clear/close
  function handleKeyDown(event: KeyboardEvent) {
    if (event.defaultPrevented || event.isComposing) return;
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'z' && !event.shiftKey) {
      const token = undoToast()?.undoToken;
      if (token && !isEditableEventTarget(event.target)) {
        event.preventDefault();
        handleUndo(token);
      }
      return;
    }
    if (event.metaKey || event.ctrlKey || event.altKey) return;

    if (event.key === 'Escape') {
      if (isEditableEventTarget(event.target)) return;
      if (selectedIds().size > 0) {
        event.preventDefault();
        clearSelection();
      } else if (props.onClose) {
        event.preventDefault();
        props.onClose();
      }
      return;
    }

    if (isEditableEventTarget(event.target)) return;
    const ids = orderedNavIds();
    if (ids.length === 0) return;

    const key = event.key;
    if (key === 'ArrowDown' || key === 'j' || key === 'J' || key === 'ArrowUp' || key === 'k' || key === 'K') {
      event.preventDefault();
      const step = key === 'ArrowDown' || key === 'j' || key === 'J' ? 1 : -1;
      const cur = focusedId();
      const idx = cur ? ids.indexOf(cur) : -1;
      const nextIdx = idx === -1 ? 0 : Math.max(0, Math.min(ids.length - 1, idx + step));
      const nextId = ids[nextIdx]!;
      setFocusedId(nextId);
      if (event.shiftKey && (key === 'ArrowDown' || key === 'ArrowUp')) {
        toggleSelect(nextId, true);
      }
      const el = rowRefs.get(nextId);
      el?.focus({ preventScroll: false });
      el?.scrollIntoView({ block: 'nearest' });
      return;
    }

    const activeId = focusedId();
    if (!activeId || !ids.includes(activeId)) return;

    if (key === 'x' || key === 'X') {
      event.preventDefault();
      toggleSelect(activeId, event.shiftKey);
      return;
    }

    if (tab() === 'pending') {
      const activeItem = liveItems().find((i) => i.id === activeId);
      if (activeItem) {
        if ((key === 'e' || key === 'E') && activeItem.group !== 'decide') {
          event.preventDefault();
          if (activeItem.batchActions.includes('dismiss')) itemHandlers.onDismiss(activeItem);
          else if (activeItem.batchActions.includes('close_follow_up'))
            itemHandlers.onFollowUpClose(activeItem, 'close');
          else if (activeItem.batchActions.includes('dismiss_proactive'))
            itemHandlers.onProactiveAction(activeItem, 'dismiss');
          else if (activeItem.batchActions.includes('reject_memory')) itemHandlers.onRejectMemory(activeItem);
        } else if ((key === 'r' || key === 'R') && activeItem.batchActions.includes('retry_run')) {
          event.preventDefault();
          itemHandlers.onRetryRun(activeItem);
        } else if (key === 'o' || key === 'O') {
          const link = sourceLinkForItem(activeItem);
          if (link) {
            event.preventDefault();
            const hash = link.href.replace(/^#\/?/, '');
            go(hash);
          }
        }
        return;
      }
      const entry = unreadItems().find((u) => u.id === activeId);
      if (!entry) return;
      const isEnterOnRow =
        key === 'Enter' && !(event.target instanceof Element && event.target.closest('button, a, input'));
      if (key === 'e' || key === 'E') {
        event.preventDefault();
        handleMarkOneRead(entry);
      } else if (key === 'o' || key === 'O' || isEnterOnRow) {
        event.preventDefault();
        const route =
          entry.entityKind === 'group'
            ? `groups/${encodeURIComponent(entry.entityId)}?sessionId=${encodeURIComponent(entry.sessionId)}`
            : `bots/${encodeURIComponent(entry.entityId)}?sessionId=${encodeURIComponent(entry.sessionId)}`;
        go(route);
      }
    }
  }

  const activeGroupsCount = createMemo(() => {
    const groups = new Set<UnifiedInboxDisplayGroup>(visibleWithLeaving().map((i) => i.group));
    if (visibleUnreadWithLeaving().length > 0) groups.add('unread');
    return groups.size;
  });

  const freezeLayoutOnHover = () => {
    if (!hoverFrozen()) {
      setHoverFrozen({ items: liveItems(), unread: unreadItems() });
    }
  };
  const releaseHoverFreezeIfClean = () => {
    if (deferredNewCount() === 0) setHoverFrozen(undefined);
  };

  const onWindowKeyDown = (event: KeyboardEvent) => {
    // Yield to any open modal dialog or popover.
    if (document.querySelector('dialog[open]')) return;
    handleKeyDown(event);
  };
  if (typeof window !== 'undefined') {
    window.addEventListener('keydown', onWindowKeyDown);
    onCleanup(() => window.removeEventListener('keydown', onWindowKeyDown));
  }

  return (
    <section class="page uinbox-page">
      <header class="uinbox-header">
        <div class="uinbox-header-top">
          <div class="uinbox-title-group">
            <h1 class="uinbox-title">{t('desktop.base.inbox')}</h1>
            <ChoiceGroup
              label={t('desktop.base.inbox')}
              items={[
                {
                  value: 'pending',
                  label:
                    pendingTabCount() > 0
                      ? `${translate('inbox.tab.pending')} ${pendingTabCount()}`
                      : translate('inbox.tab.pending'),
                },
                { value: 'handled', label: translate('inbox.tab.handled') },
              ]}
              value={tab()}
              onChange={(next) => {
                setTab(next as InboxTab);
                clearSelection();
                setHoverFrozen(undefined);
              }}
            />
          </div>

          <div class="uinbox-header-actions">
            <Show when={deferredNewCount() > 0}>
              <button type="button" class="uinbox-new-pill" onClick={() => setHoverFrozen(undefined)}>
                {translate('inbox.status.pendingNew', { count: deferredNewCount() })}
              </button>
            </Show>
          </div>
        </div>

        <Show when={tab() === 'pending' && (sourceOptions().length > 1 || activeGroupsCount() > 1)}>
          <div class="uinbox-filters" role="group" aria-label={translate('inbox.filter.bySource')}>
            <Show when={activeGroupsCount() > 1}>
              <button
                type="button"
                class="uinbox-filter-pill"
                aria-pressed={groupFilter() === 'all' ? 'true' : 'false'}
                onClick={() => setGroupFilter('all')}
              >
                {translate('inbox.filter.all')}
              </button>
              <For each={UNIFIED_INBOX_DISPLAY_GROUPS}>
                {(grp) => (
                  <Show when={counts()[grp] > 0}>
                    <button
                      type="button"
                      class="uinbox-filter-pill"
                      aria-pressed={groupFilter() === grp ? 'true' : 'false'}
                      onClick={() => setGroupFilter((cur) => (cur === grp ? 'all' : grp))}
                    >
                      <span class="uinbox-group-dot" data-group={grp} aria-hidden="true" />
                      <span>{translate(`inbox.group.${grp}`)}</span>
                      <span class="uinbox-filter-count">{counts()[grp]}</span>
                    </button>
                  </Show>
                )}
              </For>
            </Show>

            <Show when={activeGroupsCount() > 1 && sourceOptions().length > 1}>
              <span class="uinbox-filter-sep" aria-hidden="true" />
            </Show>

            <Show when={sourceOptions().length > 1}>
              <For each={sourceOptions()}>
                {(opt) => (
                  <button
                    type="button"
                    class="uinbox-filter-pill"
                    aria-pressed={sourceFilter() === opt.key ? 'true' : 'false'}
                    onClick={() => setSourceFilter((cur) => (cur === opt.key ? 'all' : opt.key))}
                  >
                    <span>{opt.label}</span>
                    <span class="uinbox-filter-count">{opt.count}</span>
                  </button>
                )}
              </For>
            </Show>
          </div>
        </Show>
      </header>

      <Loading active={snapshotQuery.loading()} />
      <ErrorNotice error={snapshotQuery.error() ?? action.error()} onRetry={() => void runRefresh()} />

      <Show when={tab() === 'pending'}>
        <Show
          when={sections().length > 0 || filteredUnread().length > 0}
          fallback={
            <Show when={!snapshotQuery.loading()}>
              <div class="uinbox-empty-wrap">
                <Empty
                  icon="inbox"
                  label={translate(
                    sourceFilter() !== 'all' || groupFilter() !== 'all'
                      ? 'inbox.empty.filtered'
                      : 'inbox.empty.pending',
                  )}
                />
                <Show when={sourceFilter() !== 'all' || groupFilter() !== 'all'}>
                  <Action
                    onClick={() => {
                      setSourceFilter('all');
                      setGroupFilter('all');
                    }}
                  >
                    {translate('inbox.action.showAll')}
                  </Action>
                </Show>
              </div>
            </Show>
          }
        >
          <div class="uinbox-sections">
            <For each={sections()}>
              {(section) => {
                const liveCount = () => section.rows.filter((r) => !leavingMap().has(r.id)).length;
                return (
                  <section class="uinbox-section">
                    <h2 class="uinbox-section-head">
                      <span class="uinbox-group-dot" data-group={section.group} aria-hidden="true" />
                      <span>{translate(`inbox.group.${section.group}`)}</span>
                      <Show when={liveCount() > 0}>
                        <span class="uinbox-section-count">{liveCount()}</span>
                      </Show>
                    </h2>
                    <div class="uinbox-list">
                      <For each={buildSectionDisplayEntries(section.rows)}>
                        {(entry) =>
                          entry.kind === 'memory_group' ? (
                            <InboxMemoryGroupCard
                              items={entry.items}
                              leavingIds={leavingMap()}
                              selectedIds={selectedIds()}
                              busy={action.pending()}
                              remoteActive={props.remoteActive}
                              error={action.error()}
                              onToggleSelectMany={toggleSelectMany}
                              onBatchMemoryAction={handleGroupMemoryBatch}
                              onPointerEnterActions={freezeLayoutOnHover}
                              onPointerLeaveActions={releaseHoverFreezeIfClean}
                              handlers={itemHandlers}
                            />
                          ) : (
                            <InboxTriageCard
                              item={entry.item}
                              leaving={leavingMap().has(entry.item.id)}
                              selected={selectedIds().has(entry.item.id)}
                              focused={focusedId() === entry.item.id}
                              busy={action.pending()}
                              remoteActive={props.remoteActive}
                              error={action.error()}
                              onToggleSelect={toggleSelect}
                              onFocusItem={setFocusedId}
                              onPointerEnterActions={freezeLayoutOnHover}
                              onPointerLeaveActions={releaseHoverFreezeIfClean}
                              setCardRef={(id, el) => {
                                if (el) rowRefs.set(id, el);
                                else rowRefs.delete(id);
                              }}
                              handlers={itemHandlers}
                            />
                          )
                        }
                      </For>
                    </div>
                  </section>
                );
              }}
            </For>

            <Show when={filteredUnread().length > 0}>
              <section class="uinbox-section" data-section-group="unread">
                <div class="uinbox-section-head uinbox-section-head-split">
                  <h2 class="uinbox-section-head uinbox-section-head-main">
                    <span class="uinbox-group-dot" data-group="unread" aria-hidden="true" />
                    <span>{translate('inbox.group.unread')}</span>
                    <Show when={liveFilteredUnread().length > 0}>
                      <span class="uinbox-section-count">{liveFilteredUnread().length}</span>
                    </Show>
                  </h2>
                  <Show when={liveFilteredUnread().length > 0}>
                    <Action disabled={action.pending()} onClick={handleMarkVisibleUnreadRead}>
                      {translate('inbox.action.markAllRead')}
                    </Action>
                  </Show>
                </div>
                <InboxUnreadList
                  items={filteredUnread()}
                  leavingIds={leavingUnreadIds()}
                  selectedIds={selectedIds()}
                  focusedId={focusedId()}
                  busy={action.pending()}
                  onToggleSelect={toggleSelect}
                  onMarkOneRead={handleMarkOneRead}
                  onFocusItem={setFocusedId}
                  onPointerEnterActions={freezeLayoutOnHover}
                  onPointerLeaveActions={releaseHoverFreezeIfClean}
                  setRowRef={(id, el) => {
                    if (el) rowRefs.set(id, el);
                    else rowRefs.delete(id);
                  }}
                />
              </section>
            </Show>
          </div>
        </Show>
      </Show>

      <Show when={tab() === 'handled'}>
        <Show
          when={resolvedItems().length > 0}
          fallback={
            <Show when={!snapshotQuery.loading()}>
              <Empty icon="inbox" label={translate('inbox.empty.handled')} />
            </Show>
          }
        >
          <InboxHandledList
            items={resolvedItems()}
            busy={action.pending()}
            onRestore={handleRestoreHandled}
            onRollbackFlowOptimization={handleRollbackFlowOptimization}
            onRollbackSkillSuggestion={handleRollbackSkillSuggestion}
          />
        </Show>
      </Show>

      <InboxBatchBar
        selectedItems={selectedPendingItems()}
        selectedUnreadIds={selectedUnreadIds()}
        busy={action.pending()}
        onBatchAction={handleBatchAction}
        onClearSelection={clearSelection}
      />
    </section>
  );
}
