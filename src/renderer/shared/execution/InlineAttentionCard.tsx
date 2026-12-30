import {
  attentionMatchesScopedRuns,
  formatDelegationChainLabel,
  isDelegatedAttention,
  isReadonlyDelegatedApproval,
  normalizeReadonlyApprovalOutcome,
  resolveAttentionExecutor,
  type AttentionLineageScope,
  type ReadonlyApprovalOutcome,
} from '@tidehand/remote-protocol';
import { createEffect, createMemo, createSignal, For, onCleanup, Show } from 'solid-js';
import type { Run } from '../../../shared/host';
import { createHostAction, createHostQuery, invoke, refreshHostViews, requestId } from '../../app/host';
import { useRemoteContext } from '../../app/remote-context';
import type { Bot } from '../../features/bots/live-types';
import type { Flow } from '../../features/flows/live-types';
import { isPending } from '../../features/operations/live-types';
import type { AttentionItem } from '../../features/operations/live-types';
import { usePreferences } from '../../i18n/preferences';
import { Icon } from '../../ui/icons';
import { SwapNumber } from '../../ui/motion/SwapNumber';
import { toast } from '../../ui/toast';
import { hasApprovalContext } from './approval-context';
import { AttentionCardView, resolveDesktopPresentation } from './AttentionCardView';
import { ReadonlyApprovalWaitingBar } from './ReadonlyApprovalWaitingBar';
import { UnsentFormDraftPanel } from './UnsentFormDraftPanel';
import { unsentFormDraftStore } from './unsent-form-draft-store';

const RESOLVED_ATTENTION_STATUSES = new Set(['approved', 'denied', 'responded', 'resolved', 'answered', 'allowed']);

const ABNORMAL_CLOSED_RUN_STATUSES = new Set(['cancelled', 'failed', 'interrupted']);

/**
 * Inline F10 approval and input prompt stack shared by BOT conversations and Flow workspaces.
 * Delegates rendering to the unified `AttentionCardView` and enforces global shortcuts
 * (`Cmd/Ctrl+Enter` for safe non-high-risk approvals only; `Esc` to deny).
 */
export function InlineAttentionCard(props: {
  runs?: Run[];
  sessionRuns?: Run[];
  executorKind?: 'bot' | 'flow';
  bot?: Bot;
  flow?: Flow;
  lineageScope?: AttentionLineageScope;
}) {
  const { t } = usePreferences();
  const remote = useRemoteContext();
  const items = createHostQuery<AttentionItem[]>('attention.list', () => ({}), true);
  const action = createHostAction();

  const scopedRuns = () => props.runs ?? props.sessionRuns ?? [];
  const scopedRunsById = createMemo(() => new Map(scopedRuns().map((run) => [run.id, run])));
  const scopedRunIds = createMemo(() => new Set(scopedRuns().map((run) => run.id)));
  const scopedAllItems = createMemo(() =>
    (items.data() ?? []).filter((item) => attentionMatchesScopedRuns(item, scopedRunIds(), props.lineageScope)),
  );
  const pendingItems = createMemo(() => scopedAllItems().filter((item) => isPending(item)));
  const actionablePendingItems = createMemo(() => pendingItems().filter((item) => !isReadonlyDelegatedApproval(item)));
  const readonlyPendingItems = createMemo(() => pendingItems().filter((item) => isReadonlyDelegatedApproval(item)));

  const [cancellingId, setCancellingId] = createSignal<string | null>(null);
  const [settledReadonly, setSettledReadonly] = createSignal<
    Array<{ item: AttentionItem; outcome: ReadonlyApprovalOutcome }>
  >([]);
  const seenReadonlyById = new Map<string, AttentionItem>();
  const settledTimers = new Map<string, ReturnType<typeof setTimeout>>();

  const scopeResetKey = createMemo(() => {
    const scope = props.lineageScope;
    if (!scope) return '';
    return [
      scope.botId ?? '',
      scope.sessionId ?? '',
      scope.groupChatId ?? '',
      scope.groupSessionId ?? '',
      scope.flowId ?? '',
    ].join('|');
  });

  createEffect(scopeResetKey, () => {
    seenReadonlyById.clear();
    for (const timer of settledTimers.values()) clearTimeout(timer);
    settledTimers.clear();
    setSettledReadonly([]);
  });

  onCleanup(() => {
    for (const timer of settledTimers.values()) clearTimeout(timer);
    settledTimers.clear();
  });

  createEffect(
    () => ({ all: scopedAllItems(), readonlyPending: readonlyPendingItems() }),
    ({ all, readonlyPending }) => {
      const activeIds = new Set(readonlyPending.map((item) => item.id));
      for (const item of readonlyPending) {
        seenReadonlyById.set(item.id, item);
      }

      const byId = new Map(all.map((item) => [item.id, item]));
      const newlySettled: Array<{ item: AttentionItem; outcome: ReadonlyApprovalOutcome }> = [];
      for (const [id, prevItem] of [...seenReadonlyById.entries()]) {
        if (activeIds.has(id)) continue;
        seenReadonlyById.delete(id);
        const latest = byId.get(id);
        const outcome = normalizeReadonlyApprovalOutcome(latest?.status);
        if (!outcome) continue;
        newlySettled.push({ item: latest ?? prevItem, outcome });
      }

      if (newlySettled.length === 0) {
        if (readonlyPending.length > 0 && settledTimers.size > 0) {
          for (const timer of settledTimers.values()) clearTimeout(timer);
          settledTimers.clear();
          setSettledReadonly([]);
        }
        return;
      }
      // Keep only the most recent settled L1 status bar so rapid consecutive settlements never stack vertically.
      const latestEntry = newlySettled[newlySettled.length - 1]!;
      for (const timer of settledTimers.values()) clearTimeout(timer);
      settledTimers.clear();
      const holdMs = latestEntry.outcome === 'approved' ? 1_800 : latestEntry.outcome === 'cancelled' ? 2_500 : 4_000;
      const timer = setTimeout(() => {
        settledTimers.delete(latestEntry.item.id);
        setSettledReadonly((curr) => curr.filter((row) => row.item.id !== latestEntry.item.id));
      }, holdMs);
      settledTimers.set(latestEntry.item.id, timer);
      setSettledReadonly([latestEntry]);
    },
  );

  const resolvedSessionId = () => props.lineageScope?.sessionId;
  const closedUnsentAskDrafts = createMemo(() => {
    const sid = resolvedSessionId();
    if (!sid) return [];
    const loadedItems = items.data();
    const pendingIds = new Set(pendingItems().map((item) => item.id));
    const allItemsById = new Map((loadedItems ?? []).map((item) => [item.id, item]));
    const runsById = scopedRunsById();
    return unsentFormDraftStore.listForSession(sid).filter((draft) => {
      if (draft.kind !== 'ask_user') return false;
      if (pendingIds.has(draft.requestId)) return false;
      const item = allItemsById.get(draft.requestId);
      if (item) {
        // Never show retained drafts if the card was answered/approved/resolved/denied locally or remotely.
        return !RESOLVED_ATTENTION_STATUSES.has(item.status);
      }
      // If `attention.list` has loaded and the item is absent (e.g. answered and scrolled out of the 200-item
      // window), only surface the draft when its originating run ended abnormally (cancelled/failed/interrupted).
      if (loadedItems !== undefined) {
        const run = runsById.get(draft.turnId);
        return Boolean(run && ABNORMAL_CLOSED_RUN_STATUSES.has(run.status));
      }
      return false;
    });
  });

  // Purge stale drafts from the store once an ask_user item is resolved remotely or its run succeeds.
  createEffect(
    () => {
      const sid = resolvedSessionId();
      const loadedItems = items.data();
      if (!sid || loadedItems === undefined) return [] as string[];
      const allItemsById = new Map(loadedItems.map((item) => [item.id, item]));
      const runsById = scopedRunsById();
      const keysToClear: string[] = [];
      for (const draft of unsentFormDraftStore.listForSession(sid)) {
        if (draft.kind !== 'ask_user') continue;
        const item = allItemsById.get(draft.requestId);
        if (item) {
          if (RESOLVED_ATTENTION_STATUSES.has(item.status)) {
            keysToClear.push(draft.key);
          }
          continue;
        }
        const run = runsById.get(draft.turnId);
        if (run && run.status === 'succeeded') {
          keysToClear.push(draft.key);
        }
      }
      return keysToClear;
    },
    (keysToClear) => {
      for (const key of keysToClear) {
        unsentFormDraftStore.clearByKey(key);
      }
    },
  );
  const [selectedIndex, setSelectedIndex] = createSignal(0);
  const activeIndex = createMemo(() => {
    const total = actionablePendingItems().length;
    if (total === 0) return 0;
    return Math.min(Math.max(0, selectedIndex()), total - 1);
  });
  const activeItem = createMemo(() => actionablePendingItems()[activeIndex()]);
  const delegatedChildBotId = createMemo(() => {
    const current = activeItem();
    if (!current) return undefined;
    const exec = resolveAttentionExecutor(current);
    if (exec?.kind === 'bot' && exec.id && exec.id !== props.bot?.id) {
      return exec.id;
    }
    return undefined;
  });
  const delegatedChildBot = createHostQuery<Bot | undefined>(
    'bots.get',
    () => {
      const id = delegatedChildBotId();
      return id ? { id } : undefined;
    },
    true,
  );
  const effectiveBot = createMemo(() => {
    const childId = delegatedChildBotId();
    if (childId) {
      const fetched = delegatedChildBot.data();
      return fetched && fetched.id === childId ? fetched : undefined;
    }
    return props.bot;
  });
  let stackRef: HTMLDivElement | undefined;

  createEffect(
    () => actionablePendingItems().length,
    (len) => {
      if (len === 0) setSelectedIndex(0);
      else setSelectedIndex((prev) => (prev >= len ? len - 1 : prev));
    },
  );

  function cancelOwnRequest(item: AttentionItem) {
    if (cancellingId() === item.id || action.pending()) return;
    setCancellingId(item.id);
    void invoke('attention.cancelRequest', {
      attentionId: item.id,
      expectedVersion: item.version,
      requestId: requestId(),
    })
      .then(() => {
        toast.info((t as (k: string) => string)('attention.ui.cancelOwnRequestDone'));
        refreshHostViews();
      })
      .catch((err) => {
        const code = (err as { code?: string } | null)?.code;
        if (code !== 'ATTENTION_INACTIVE' && code !== 'VERSION_CONFLICT') {
          const fallbackMsg = err instanceof Error && err.message ? err.message : t('desktop.base.failed');
          toast.error(fallbackMsg);
        }
        refreshHostViews();
      })
      .finally(() => {
        setCancellingId((curr) => (curr === item.id ? null : curr));
      });
  }

  function respond(
    item: AttentionItem,
    decision: 'allow' | 'deny',
    options?: { rememberForRun?: boolean; rememberForSession?: boolean; rememberRule?: boolean; answer?: string },
  ) {
    // Explicit user submit (allow) or explicit user dismiss/cancel (deny) clears any unsent draft.
    const draftSessionId =
      resolvedSessionId() ??
      (typeof item.details.sessionId === 'string' && item.details.sessionId.trim()
        ? item.details.sessionId.trim()
        : item.runId);
    unsentFormDraftStore.clear({
      sessionId: draftSessionId,
      turnId: item.runId,
      requestId: item.id,
    });
    const isApproval = item.kind === 'approval';
    const rememberForRun = options?.rememberForRun === true;
    const rememberForSession = options?.rememberForSession === true;
    const rememberRule = options?.rememberRule === true;
    void action
      .execute(
        () =>
          invoke('attention.respond', {
            attentionId: item.id,
            expectedVersion: item.version,
            requestId: requestId(),
            decision,
            ...(decision === 'allow' && isApproval ? { confirmedHighRisk: true } : {}),
            ...(rememberForRun && isApproval && decision === 'allow' ? { rememberForRun: true } : {}),
            ...(rememberForSession && isApproval && decision === 'allow' ? { rememberForSession: true } : {}),
            ...(rememberRule && isApproval && decision === 'allow' ? { rememberRule: true } : {}),
            answer: decision === 'allow' && !isApproval ? options?.answer : undefined,
          }),
        () => {
          refreshHostViews();
        },
      )
      .then((ok) => {
        if (ok === undefined) refreshHostViews();
      });
  }

  function upgradeToWorkspaceAutoAndAllow(item: AttentionItem) {
    if (action.pending()) return;
    if (!remote.canElevatePrivilege()) {
      remote.notifyPrivilegeElevationUnavailable();
      return;
    }
    const targetExec = resolveAttentionExecutor(item);
    if (targetExec?.kind === 'bot' && targetExec.id !== props.bot?.id) {
      void action.execute(
        async () => {
          const latestBot = await invoke<Bot>('bots.get', { id: targetExec.id });
          if (!latestBot || latestBot.archived) return;
          await invoke('bots.save', {
            id: latestBot.id,
            expectedVersion: latestBot.version,
            ...(remote.isRemote() ? {} : { name: latestBot.name, role: latestBot.role }),
            permissionPolicy: 'workspace_auto',
            confirmedHighRisk: true,
          });
          await invoke('attention.respond', {
            attentionId: item.id,
            expectedVersion: item.version,
            requestId: requestId(),
            decision: 'allow',
            confirmedHighRisk: true,
            rememberForSession: true,
          });
        },
        () => refreshHostViews(),
      );
      return;
    }
    const bot = props.bot;
    if (!bot || bot.archived) return;
    if (targetExec && (targetExec.kind !== 'bot' || targetExec.id !== bot.id)) return;
    void action.execute(
      async () => {
        await invoke('bots.save', {
          id: bot.id,
          expectedVersion: bot.version,
          ...(remote.isRemote() ? {} : { name: bot.name, role: bot.role }),
          permissionPolicy: 'workspace_auto',
          confirmedHighRisk: true,
        });
        await invoke('attention.respond', {
          attentionId: item.id,
          expectedVersion: item.version,
          requestId: requestId(),
          decision: 'allow',
          confirmedHighRisk: true,
          rememberForSession: true,
        });
      },
      () => refreshHostViews(),
    );
  }

  function upgradeToTrustedAndAllow(item: AttentionItem) {
    if (action.pending()) return;
    if (!remote.canElevatePrivilege()) {
      remote.notifyPrivilegeElevationUnavailable();
      return;
    }
    const targetExec = resolveAttentionExecutor(item);
    if (targetExec?.kind === 'flow') {
      void action.execute(
        async () => {
          const latestFlow = await invoke<Flow>('flows.get', { flowId: targetExec.id });
          if (!latestFlow || latestFlow.archived) return;
          await invoke('flows.save', {
            id: latestFlow.id,
            expectedVersion: latestFlow.version,
            name: latestFlow.name,
            goal: latestFlow.goal,
            steps: latestFlow.steps,
            edges: latestFlow.edges,
            layout: latestFlow.layout,
            executionMode: latestFlow.executionMode,
            paused: latestFlow.paused,
            inputFields: latestFlow.inputFields,
            output: latestFlow.output,
            completion: latestFlow.completion,
            permissionPolicy: 'trusted',
            confirmedHighRisk: true,
          });
          // Host auto-settles eligible pending Flow approvals on trusted upgrade;
          // respond explicitly as a fallback in case the item remained pending.
          try {
            await invoke('attention.respond', {
              attentionId: item.id,
              expectedVersion: item.version,
              requestId: requestId(),
              decision: 'allow',
              confirmedHighRisk: true,
            });
          } catch (err) {
            const code = (err as { code?: string } | null)?.code;
            if (code !== 'ATTENTION_INACTIVE') throw err;
          }
        },
        () => refreshHostViews(),
      );
      return;
    }

    if (targetExec?.kind === 'bot' && targetExec.id !== props.bot?.id) {
      void action.execute(
        async () => {
          const latestBot = await invoke<Bot>('bots.get', { id: targetExec.id });
          if (!latestBot || latestBot.archived) return;
          await invoke('bots.save', {
            id: latestBot.id,
            expectedVersion: latestBot.version,
            ...(remote.isRemote() ? {} : { name: latestBot.name, role: latestBot.role }),
            permissionPolicy: 'trusted',
            confirmedHighRisk: true,
          });
          // Host auto-settles eligible pending BOT approvals on trusted upgrade;
          // respond explicitly as a fallback in case the item remained pending.
          try {
            await invoke('attention.respond', {
              attentionId: item.id,
              expectedVersion: item.version,
              requestId: requestId(),
              decision: 'allow',
              confirmedHighRisk: true,
            });
          } catch (err) {
            const code = (err as { code?: string } | null)?.code;
            if (code !== 'ATTENTION_INACTIVE') throw err;
          }
        },
        () => refreshHostViews(),
      );
      return;
    }

    const bot = props.bot;
    if (!bot || bot.archived) return;
    if (targetExec && (targetExec.kind !== 'bot' || targetExec.id !== bot.id)) return;
    void action.execute(
      async () => {
        await invoke('bots.save', {
          id: bot.id,
          expectedVersion: bot.version,
          ...(remote.isRemote() ? {} : { name: bot.name, role: bot.role }),
          permissionPolicy: 'trusted',
          confirmedHighRisk: true,
        });
        // Host auto-settles eligible pending BOT approvals on trusted upgrade;
        // respond explicitly as a fallback in case the item remained pending.
        try {
          await invoke('attention.respond', {
            attentionId: item.id,
            expectedVersion: item.version,
            requestId: requestId(),
            decision: 'allow',
            confirmedHighRisk: true,
          });
        } catch (err) {
          const code = (err as { code?: string } | null)?.code;
          if (code !== 'ATTENTION_INACTIVE') throw err;
        }
      },
      () => refreshHostViews(),
    );
  }

  // Global keyboard shortcuts for the currently focused pending approval/input card:
  // Cmd/Ctrl+Enter approves safe non-high-risk, non-truncated approvals only;
  // Esc denies once any higher-priority popover/palette/find-bar has not consumed it.
  // Solid 2.0 `createEffect` requires returning the cleanup callback directly.
  createEffect(activeItem, (current) => {
    if (!current) return;
    const pres = resolveDesktopPresentation(current);
    const allowShortcutSafe =
      current.kind === 'approval' &&
      hasApprovalContext(pres) &&
      !pres.capabilities.requireStrongConfirm &&
      !pres.technical.truncated;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.defaultPrevented || action.pending()) return;
      if (document.body.dataset.shortcutRecording === 'true') return;
      if (document.querySelector('dialog[open], :popover-open, [role="menu"]')) return;
      if (!stackRef || !stackRef.isConnected || stackRef.offsetParent === null) return;

      // In split-pane mode, yield to another visible attention card if focus lives inside its pane.
      const allActiveStacks = Array.from(
        document.querySelectorAll<HTMLElement>('[data-inline-attention-active="true"]'),
      );
      if (allActiveStacks.length > 1) {
        const activeEl = document.activeElement;
        const myPane = stackRef.closest('.split-pane, .workspace-shell, .entity-workspace');
        const otherOwnsFocus = allActiveStacks.some((other) => {
          if (other === stackRef) return false;
          const otherPane = other.closest('.split-pane, .workspace-shell, .entity-workspace');
          return Boolean(otherPane && otherPane !== myPane && activeEl instanceof Node && otherPane.contains(activeEl));
        });
        if (otherOwnsFocus) return;
      }

      if (
        allowShortcutSafe &&
        (current.expiresAt === undefined || current.expiresAt > Date.now()) &&
        event.key === 'Enter' &&
        (event.metaKey || event.ctrlKey)
      ) {
        event.preventDefault();
        respond(current, 'allow');
        return;
      }
      if (event.key === 'Escape') {
        const targetEl = event.target as HTMLElement | null;
        const insideCardEditable = Boolean(
          targetEl && stackRef.contains(targetEl) && targetEl.closest('input, textarea, [contenteditable="true"]'),
        );
        if (insideCardEditable) {
          const val =
            targetEl instanceof HTMLInputElement || targetEl instanceof HTMLTextAreaElement
              ? targetEl.value.trim()
              : '';
          if (val.length > 0) {
            targetEl?.blur();
            event.preventDefault();
            return;
          }
        }
        event.preventDefault();
        respond(current, 'deny');
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  });

  return (
    <>
      <Show when={closedUnsentAskDrafts().length > 0}>
        <div class="inline-attention-closed-drafts">
          <For each={closedUnsentAskDrafts()}>
            {(draft) => (
              <UnsentFormDraftPanel
                draft={draft}
                heading={t('desktop.execution.questionsCancelledDraft')}
                onDismiss={() => unsentFormDraftStore.clearByKey(draft.key)}
              />
            )}
          </For>
        </div>
      </Show>
      <Show when={activeItem() || readonlyPendingItems().length > 0 || settledReadonly().length > 0}>
        <div
          ref={stackRef}
          class="inline-attention-stack"
          role="region"
          data-inline-attention-active={activeItem() ? 'true' : 'false'}
          aria-label={t('desktop.base.request')}
        >
          <For each={readonlyPendingItems()}>
            {(readonlyItem) => (
              <ReadonlyApprovalWaitingBar
                item={readonlyItem}
                cancelling={cancellingId() === readonlyItem.id}
                onCancelRequest={readonlyItem.canCancelRequest ? cancelOwnRequest : undefined}
              />
            )}
          </For>
          <For each={settledReadonly()}>
            {(entry) => <ReadonlyApprovalWaitingBar item={entry.item} outcome={entry.outcome} />}
          </For>
          <Show when={activeItem()}>
            {(current) => (
              <>
                <Show when={actionablePendingItems().length > 1}>
                  <div class="inline-attention-queue-bar">
                    <span class="inline-attention-queue-count">
                      {t('desktop.base.request')} · <SwapNumber value={activeIndex() + 1} /> /{' '}
                      <SwapNumber value={actionablePendingItems().length} />
                    </span>
                    <div class="inline-attention-queue-nav">
                      <button
                        type="button"
                        class="mini-icon-btn"
                        disabled={activeIndex() <= 0}
                        aria-label={t('desktop.base.back')}
                        onClick={() => setSelectedIndex((idx) => Math.max(0, idx - 1))}
                      >
                        <Icon name="back" size="xs" />
                      </button>
                      <button
                        type="button"
                        class="mini-icon-btn"
                        disabled={activeIndex() >= actionablePendingItems().length - 1}
                        aria-label={t('desktop.bots.next')}
                        onClick={() =>
                          setSelectedIndex((idx) => Math.min(actionablePendingItems().length - 1, idx + 1))
                        }
                      >
                        <Icon name="next" size="xs" />
                      </button>
                    </div>
                  </div>
                </Show>
                <AttentionCardView
                  item={current()}
                  surface="inline"
                  shortcutsActive={true}
                  executorKind={props.executorKind}
                  bot={effectiveBot()}
                  flow={props.flow}
                  delegatedFromLabel={
                    isDelegatedAttention(current(), scopedRunIds())
                      ? formatDelegationChainLabel(current(), { omitThroughRunIds: scopedRunIds() })
                      : undefined
                  }
                  pending={true}
                  actionPending={action.pending()}
                  error={action.error()}
                  onRespond={respond}
                  onUpgradeWorkspaceAuto={remote.canElevatePrivilege() ? upgradeToWorkspaceAutoAndAllow : undefined}
                  onUpgradeTrusted={remote.canElevatePrivilege() ? upgradeToTrustedAndAllow : undefined}
                />
              </>
            )}
          </Show>
        </div>
      </Show>
    </>
  );
}
