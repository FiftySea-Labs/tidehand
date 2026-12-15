import { resolveBotAvatar, resolveFlowAvatar } from '@tidehand/avatar-kit';
import { createEffect, createMemo, createSignal, For, onCleanup, Show } from 'solid-js';
import type {
  OverlayActionableItem,
  OverlayActiveRunSummary,
  OverlayEntityIdentity,
  OverlayStateSnapshot,
} from '../../../shared/overlay';
import { invoke } from '../../app/host';
import { usePreferences } from '../../i18n/preferences';
import { EntityAvatar } from '../../shared/avatar/EntityAvatar';
import { Icon } from '../../ui/icons';
import { type CollapsedIslandTone, formatIslandElapsed, resolveCollapsedIslandViewModel } from './island-format';
import './overlay.css';

export interface OverlayStatusIslandProps {
  state: OverlayStateSnapshot;
  idleHideDelayMs?: number;
}

function ClaspTideMiniMark(props: { size?: number }) {
  const size = () => props.size ?? 14;
  return (
    <svg
      class="island-brand-mark"
      width={size()}
      height={size()}
      viewBox="0 0 1024 1024"
      fill="none"
      aria-hidden="true"
    >
      <path
        d="M272 592V432C272 343.634 343.634 272 432 272C520.366 272 592 343.634 592 432V592"
        stroke="var(--brand-arm-accent)"
        stroke-width="112"
        stroke-linecap="round"
      />
      <path
        d="M752 432V592C752 680.366 680.366 752 592 752C503.634 752 432 680.366 432 592V432"
        stroke="var(--brand-arm-ink)"
        stroke-width="112"
        stroke-linecap="round"
      />
    </svg>
  );
}

function IslandEntityAvatar(props: {
  entity?: OverlayEntityIdentity;
  tone: CollapsedIslandTone;
  size: 'pill' | 'row';
}) {
  const dotClass = () => {
    if (props.tone === 'high' || props.tone === 'failed') return 'island-avatar-dot island-avatar-dot--danger';
    if (props.tone === 'attention') return 'island-avatar-dot island-avatar-dot--warning';
    if (props.tone === 'completed') return 'island-avatar-dot island-avatar-dot--success';
    if (props.tone === 'running') return 'island-avatar-dot island-avatar-dot--running';
    return 'island-avatar-dot island-avatar-dot--idle';
  };

  return (
    <span class={`island-avatar-wrap island-avatar-wrap--${props.size}`} aria-hidden="true">
      <Show
        when={props.entity}
        fallback={
          <span class="island-avatar-brand">
            <ClaspTideMiniMark size={props.size === 'pill' ? 14 : 16} />
          </span>
        }
      >
        {(entity) => (
          <Show
            when={entity().kind !== 'group'}
            fallback={
              <Show
                when={(entity().groupMemberAvatars ?? []).length > 0}
                fallback={
                  <span class="island-avatar-brand">
                    <ClaspTideMiniMark size={props.size === 'pill' ? 14 : 16} />
                  </span>
                }
              >
                <span class="island-group-mosaic">
                  <For each={(entity().groupMemberAvatars ?? []).slice(0, 4)}>
                    {(member) => (
                      <EntityAvatar
                        entity="bot"
                        config={resolveBotAvatar({ id: member.id, avatar: member.avatar })}
                        name={member.name}
                        size="mini"
                      />
                    )}
                  </For>
                </span>
              </Show>
            }
          >
            <span class={`island-avatar-box${entity().kind === 'flow' ? ' is-flow' : ''}`}>
              <EntityAvatar
                entity={entity().kind === 'flow' ? 'flow' : 'bot'}
                config={
                  entity().kind === 'flow'
                    ? resolveFlowAvatar({ id: entity().id, avatar: entity().avatar })
                    : resolveBotAvatar({ id: entity().id, avatar: entity().avatar })
                }
                name={entity().name}
                size="xs"
              />
            </span>
          </Show>
        )}
      </Show>
      <span class={dotClass()} />
    </span>
  );
}

/**
 * Top Status Island (`#overlay/island`):
 * Warm Glass adaptive floating pill (`156-268px x 34px`) with click-to-expand
 * `352px` detail panel. Displays sanitized human-readable activity, entity avatars,
 * elapsed time / Flow progress, and 3.5s terminal completion receipts.
 */
export function OverlayStatusIsland(props: OverlayStatusIslandProps) {
  const { t } = usePreferences();
  const [expanded, setExpanded] = createSignal(false);
  const [visible, setVisible] = createSignal(false);
  const [busyApprovalId, setBusyApprovalId] = createSignal<string | null>(null);
  const [stoppingRunId, setStoppingRunId] = createSignal<string | null>(null);
  const [nowMs, setNowMs] = createSignal(Date.now());

  let shellEl: HTMLDivElement | undefined;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  let visibleFlag = false;
  let hadRecentCompletion = false;
  let interactiveReqSeq = 0;
  let pendingInteractive = false;
  const idleDelayMs = () => props.idleHideDelayMs ?? 3_000;

  function applyVisible(next: boolean) {
    visibleFlag = next;
    setVisible(next);
  }

  function clearIdleTimer() {
    if (idleTimer !== null) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  }

  // Keep local expanded state synchronized with main-process collapses (e.g. window blur or idle hide).
  createEffect(
    () => ({ remoteExpanded: props.state.islandExpanded, updatedAt: props.state.updatedAt }),
    ({ remoteExpanded }) => {
      if (pendingInteractive) return;
      if (typeof remoteExpanded === 'boolean') {
        setExpanded(remoteExpanded);
      }
    },
  );

  // Collapse immediately on renderer window blur so subsequent interaction stays synchronized.
  const onWindowBlur = () => {
    if (expanded()) {
      setInteractiveState(false);
    }
  };
  if (typeof window !== 'undefined') {
    window.addEventListener('blur', onWindowBlur);
  }

  onCleanup(() => {
    clearIdleTimer();
    if (typeof window !== 'undefined') {
      window.removeEventListener('blur', onWindowBlur);
    }
  });

  const hasActivity = createMemo(
    () =>
      props.state.activeRunCount > 0 ||
      props.state.actionableCount > 0 ||
      Boolean(props.state.recentCompletion) ||
      props.state.islandPinned,
  );

  createEffect(
    () => ({
      enabled: props.state.statusIslandEnabled,
      quietSuppressed: Boolean(props.state.quietSuppressed),
      pinned: props.state.islandPinned,
      hasCompletion: Boolean(props.state.recentCompletion),
      active: hasActivity(),
      isOpen: expanded(),
    }),
    ({ enabled, quietSuppressed, pinned, hasCompletion, active, isOpen }) => {
      if ((!enabled && !pinned) || (quietSuppressed && !pinned && !isOpen)) {
        hadRecentCompletion = false;
        clearIdleTimer();
        applyVisible(false);
        return;
      }

      if (active || isOpen) {
        hadRecentCompletion = hasCompletion;
        clearIdleTimer();
        applyVisible(true);
        return;
      }

      // After a 3.5s terminal completion receipt expires cleanly, fade out immediately
      // instead of falling back to a 3-second cold gray "Idle" pill.
      if (hadRecentCompletion) {
        hadRecentCompletion = false;
        clearIdleTimer();
        applyVisible(false);
        return;
      }

      if (visibleFlag && idleTimer === null) {
        idleTimer = setTimeout(() => {
          idleTimer = null;
          applyVisible(false);
        }, idleDelayMs());
      }
    },
  );

  // Live 1-second timer only while visible with active runs (zero background ticks when idle).
  createEffect(
    () => visible() && props.state.activeRunCount > 0,
    (ticking) => {
      if (!ticking) return;
      setNowMs(Date.now());
      const timer = setInterval(() => setNowMs(Date.now()), 1_000);
      return () => clearInterval(timer);
    },
  );

  // Report exact collapsed pill hit rect so transparent margins around narrow pills stay click-through.
  createEffect(
    () => ({ isVisible: visible(), isExpanded: expanded() }),
    ({ isVisible, isExpanded }) => {
      if (!isVisible || isExpanded || !shellEl || typeof ResizeObserver === 'undefined') return;
      const reportRect = () => {
        if (!shellEl) return;
        const r = shellEl.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) return;
        void invoke('overlay.reportHitRect', {
          kind: 'island',
          rect: {
            x: Math.round(r.left),
            y: Math.round(r.top),
            width: Math.round(r.width),
            height: Math.round(r.height),
          },
        }).catch(() => {});
      };
      reportRect();
      const observer = new ResizeObserver(reportRect);
      observer.observe(shellEl);
      if (typeof window !== 'undefined') {
        window.addEventListener('resize', reportRect);
      }
      return () => {
        observer.disconnect();
        if (typeof window !== 'undefined') {
          window.removeEventListener('resize', reportRect);
        }
      };
    },
  );

  function setInteractiveState(nextExpanded: boolean) {
    if (expanded() === nextExpanded) return;
    const reqSeq = ++interactiveReqSeq;
    pendingInteractive = true;
    setExpanded(nextExpanded);
    void invoke('overlay.setInteractive', {
      kind: 'island',
      interactive: nextExpanded,
      focusable: nextExpanded,
    })
      .catch(() => {
        // Ignore IPC errors in standalone renderer tests.
      })
      .finally(() => {
        if (reqSeq === interactiveReqSeq) {
          pendingInteractive = false;
        }
      });
  }

  function focusMain(route?: string) {
    setInteractiveState(false);
    void invoke('overlay.focusMain', route ? { route } : {}).catch(() => {
      // Ignore IPC errors in standalone renderer tests.
    });
  }

  async function decideItem(item: OverlayActionableItem, decision: 'allow' | 'deny') {
    if (item.riskLevel === 'high' || item.kind !== 'attention_approval' || !item.approvalId) {
      focusMain(item.route);
      return;
    }
    setBusyApprovalId(item.approvalId);
    try {
      await invoke('overlay.quickDecide', {
        approvalId: item.approvalId,
        expectedVersion: item.expectedVersion,
        decision,
        hostId: props.state.activeHostId,
      });
    } catch {
      focusMain(item.route);
    } finally {
      setBusyApprovalId(null);
    }
  }

  async function stopRun(run: OverlayActiveRunSummary, event: MouseEvent) {
    event.stopPropagation();
    if (stoppingRunId() === run.runId) return;
    setStoppingRunId(run.runId);
    try {
      await invoke('overlay.stopRun', {
        runId: run.runId,
        hostId: props.state.activeHostId,
      });
    } catch {
      // Best-effort cancel; keep UI responsive.
    } finally {
      setStoppingRunId(null);
    }
  }

  const rawCollapsed = createMemo(() => resolveCollapsedIslandViewModel(props.state, t('desktop.overlay.idleLabel')));
  let lastNonIdleVm: ReturnType<typeof resolveCollapsedIslandViewModel> | undefined;
  const collapsed = createMemo(() => {
    const next = rawCollapsed();
    if (next.mode !== 'idle') {
      lastNonIdleVm = next;
      return next;
    }
    if (!visible() && lastNonIdleVm) {
      return lastNonIdleVm;
    }
    return next;
  });

  const collapsedElapsed = createMemo(() => {
    const start = collapsed().startedAt;
    if (typeof start !== 'number') return '';
    return formatIslandElapsed(start, nowMs());
  });

  const panelHeaderSummary = createMemo(() => {
    const running = props.state.activeRunCount;
    const waiting = props.state.actionableCount;
    if (running > 0 && waiting > 0) {
      return t('desktop.overlay.summaryRunningAndWaiting', { running, waiting });
    }
    if (waiting > 0) {
      return t('desktop.overlay.waitingCount', { count: waiting });
    }
    if (running > 0) {
      return t('desktop.overlay.runningCount', { count: running });
    }
    return t('desktop.overlay.noActiveTasks');
  });

  function handlePillClick() {
    const vm = collapsed();
    if (!expanded() && vm.mode === 'completion' && vm.route) {
      focusMain(vm.route);
      return;
    }
    setInteractiveState(!expanded());
  }

  function handleMouseEnter() {
    if (!visible()) return;
    if (!expanded() && collapsed().mode === 'completion') {
      void invoke('overlay.setReceiptHover', { hovered: true }).catch(() => {});
    }
  }

  function handleMouseLeave() {
    if (!expanded() && collapsed().mode === 'completion') {
      void invoke('overlay.setReceiptHover', { hovered: false }).catch(() => {});
    }
  }

  function resolveRunRoute(run: OverlayActiveRunSummary): string {
    if (run.route) return run.route;
    if (run.executorKind === 'flow') return `flows/${run.executorId}/runs/${run.runId}`;
    if (run.executorKind === 'group') {
      return run.sessionId ? `groups/${run.executorId}/${run.sessionId}` : `groups/${run.executorId}`;
    }
    return run.sessionId ? `bots/${run.executorId}/${run.sessionId}` : `bots/${run.executorId}`;
  }

  return (
    <div class="overlay-stage" data-overlay-island="true">
      <div
        ref={shellEl}
        class={`island-shell${expanded() ? ' island-shell--expanded' : ''}${visible() ? '' : ' island-shell--hidden'}`}
        data-island-visible={visible() ? 'true' : 'false'}
        data-island-expanded={expanded() ? 'true' : 'false'}
        data-island-mode={collapsed().mode}
        onMouseEnter={handleMouseEnter}
        onMouseLeave={handleMouseLeave}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            e.preventDefault();
            setInteractiveState(false);
          }
        }}
      >
        <Show
          when={expanded()}
          fallback={
            <button type="button" class="island-pill-trigger" aria-expanded="false" onClick={handlePillClick}>
              <IslandEntityAvatar entity={collapsed().entity} tone={collapsed().tone} size="pill" />
              <span class="island-copy">
                <Show when={collapsed().entityName}>
                  {(name) => (
                    <>
                      <span class="island-entity-name">{name()}</span>
                      <Show when={collapsed().detail}>
                        <span class="island-sep" aria-hidden="true">
                          ·
                        </span>
                      </Show>
                    </>
                  )}
                </Show>
                <Show when={collapsed().detail}>
                  <span class="island-detail">{collapsed().detail}</span>
                </Show>
              </span>

              <Show when={collapsed().progressRatio}>
                {(ratio) => <span class="island-metric island-metric--strong">{ratio()}</span>}
              </Show>
              <Show when={!collapsed().progressRatio && collapsedElapsed()}>
                <span class="island-metric">{collapsedElapsed()}</span>
              </Show>
              <Show when={collapsed().attentionBadge}>
                {(count) => (
                  <span class={`island-count-badge${collapsed().tone === 'high' ? ' island-count-badge--danger' : ''}`}>
                    {count()}
                  </span>
                )}
              </Show>
              <Show when={collapsed().extraCount}>{(extra) => <span class="island-extra-count">+{extra()}</span>}</Show>
              <Show when={props.state.activeHostId !== 'local'}>
                <span
                  class="island-remote-icon"
                  title={t('desktop.overlay.remoteHostTag', {
                    name: props.state.activeHostName ?? props.state.activeHostId,
                  })}
                >
                  <Icon name="globe" size="xs" />
                </span>
              </Show>
              <Show when={typeof collapsed().progressPercent === 'number'}>
                <span class="island-pill-rail" aria-hidden="true">
                  <span
                    class="island-pill-rail-fill"
                    style={{ width: `${Math.max(4, collapsed().progressPercent ?? 0)}%` }}
                  />
                </span>
              </Show>
            </button>
          }
        >
          <div class="island-panel-header">
            <div class="island-panel-header-main">
              <ClaspTideMiniMark size={14} />
              <span class="island-panel-title">{panelHeaderSummary()}</span>
              <Show when={props.state.activeHostId !== 'local'}>
                <span class="island-host-tag">
                  {t('desktop.overlay.remoteHostTag', {
                    name: props.state.activeHostName ?? props.state.activeHostId,
                  })}
                </span>
              </Show>
            </div>
            <div class="island-panel-header-actions">
              <button
                type="button"
                class="overlay-icon-btn island-header-btn"
                title={t('desktop.overlay.openConversation')}
                aria-label={t('desktop.overlay.openConversation')}
                onClick={() => focusMain()}
              >
                <Icon name="arrowUpRight" size="sm" />
              </button>
              <button
                type="button"
                class="overlay-icon-btn island-header-btn"
                title={t('desktop.overlay.collapse')}
                aria-label={t('desktop.overlay.collapse')}
                onClick={() => setInteractiveState(false)}
              >
                <Icon name="close" size="sm" />
              </button>
            </div>
          </div>

          <div class="island-panel">
            <Show
              when={props.state.actionableItems.length > 0 || props.state.activeRunSummaries.length > 0}
              fallback={<div class="island-empty">{t('desktop.overlay.noActiveTasks')}</div>}
            >
              <Show when={props.state.actionableItems.length > 0}>
                <div class="island-section" data-island-section="actionable">
                  <div class="island-section-title">{t('desktop.overlay.yourCallHeading')}</div>
                  <For each={props.state.actionableItems}>
                    {(item) => {
                      const isHighRisk = () => item.riskLevel === 'high' || item.kind !== 'attention_approval';
                      const isBusy = () => Boolean(item.approvalId && busyApprovalId() === item.approvalId);
                      const rowHeading = () => (item.entity?.name ? `${item.entity.name} · ${item.title}` : item.title);
                      return (
                        <div
                          class={`island-row${isHighRisk() ? ' island-row--high' : ''}`}
                          data-island-actionable-id={item.id}
                          data-risk-level={item.riskLevel}
                        >
                          <IslandEntityAvatar
                            entity={item.entity}
                            tone={isHighRisk() ? 'high' : 'attention'}
                            size="row"
                          />
                          <div class="island-row-main">
                            <div class="island-row-top">
                              <span class="island-row-title">{rowHeading()}</span>
                              <Show when={item.riskLevel === 'high'}>
                                <span class="island-row-meta island-row-meta--danger">
                                  {t('desktop.overlay.highRiskBadge')}
                                </span>
                              </Show>
                            </div>
                            <Show when={item.subtitle}>
                              <span class="island-row-sub">{item.subtitle}</span>
                            </Show>
                            <div class="island-row-actions">
                              <Show
                                when={!isHighRisk()}
                                fallback={
                                  <button
                                    type="button"
                                    class="overlay-btn overlay-btn--cta"
                                    onClick={() => focusMain(item.route)}
                                  >
                                    {t('desktop.overlay.reviewInMain')}
                                  </button>
                                }
                              >
                                <button
                                  type="button"
                                  class="overlay-btn"
                                  disabled={isBusy()}
                                  onClick={() => void decideItem(item, 'deny')}
                                >
                                  {t('desktop.overlay.deny')}
                                </button>
                                <button
                                  type="button"
                                  class="overlay-btn overlay-btn--cta"
                                  disabled={isBusy()}
                                  onClick={() => void decideItem(item, 'allow')}
                                >
                                  {t('desktop.overlay.approve')}
                                </button>
                              </Show>
                            </div>
                          </div>
                        </div>
                      );
                    }}
                  </For>
                </div>
              </Show>

              <Show when={props.state.activeRunSummaries.length > 0}>
                <div class="island-section" data-island-section="runs">
                  <div class="island-section-title">{t('desktop.overlay.activeRunsHeading')}</div>
                  <For each={props.state.activeRunSummaries}>
                    {(run) => {
                      const route = () => resolveRunRoute(run);
                      const isDeterminate = () =>
                        run.progressMode === 'determinate' && typeof run.stepTotal === 'number' && run.stepTotal > 0;
                      const progressPct = () =>
                        isDeterminate()
                          ? Math.round((Math.min(run.stepTotal!, run.stepCompleted ?? 0) / run.stepTotal!) * 100)
                          : 0;
                      const elapsed = () => formatIslandElapsed(run.startedAt, nowMs());
                      const metaLabel = () =>
                        isDeterminate() ? `${run.stepCompleted ?? 0} / ${run.stepTotal} · ${elapsed()}` : elapsed();
                      const detailText = () => run.detail || run.stepSummary || run.phaseLabel || '';
                      const entity = (): OverlayEntityIdentity =>
                        run.identity ?? {
                          kind: run.executorKind,
                          id: run.executorId,
                          name: run.executorName,
                        };
                      return (
                        <div class="island-run-item" data-island-run-id={run.runId}>
                          <button
                            type="button"
                            class="island-row island-row--clickable"
                            onClick={() => focusMain(route())}
                          >
                            <IslandEntityAvatar entity={entity()} tone="running" size="row" />
                            <div class="island-row-main">
                              <div class="island-row-top">
                                <span class="island-row-title">{entity().name}</span>
                                <span class="island-row-meta">{metaLabel()}</span>
                              </div>
                              <Show when={detailText()}>
                                <span class="island-row-sub">{detailText()}</span>
                              </Show>
                              <Show when={isDeterminate()}>
                                <div class="island-row-progress" aria-hidden="true">
                                  <div
                                    class="island-row-progress-fill"
                                    style={{ width: `${Math.max(4, progressPct())}%` }}
                                  />
                                </div>
                              </Show>
                            </div>
                          </button>
                          <div class="island-run-hover-actions">
                            <button
                              type="button"
                              class="island-micro-btn"
                              title={t('desktop.overlay.stopRun')}
                              aria-label={t('desktop.overlay.stopRun')}
                              disabled={stoppingRunId() === run.runId}
                              onClick={(e) => void stopRun(run, e)}
                            >
                              <Icon name="stop" size="xs" />
                            </button>
                            <button
                              type="button"
                              class="island-micro-btn"
                              title={t('desktop.overlay.openConversation')}
                              aria-label={t('desktop.overlay.openConversation')}
                              onClick={() => focusMain(route())}
                            >
                              <Icon name="arrowUpRight" size="xs" />
                            </button>
                          </div>
                        </div>
                      );
                    }}
                  </For>
                </div>
              </Show>
            </Show>
          </div>
        </Show>
      </div>
    </div>
  );
}
