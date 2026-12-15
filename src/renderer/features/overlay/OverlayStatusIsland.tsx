import { createEffect, createMemo, createSignal, For, onCleanup, Show } from 'solid-js';
import type { OverlayActionableItem, OverlayStateSnapshot } from '../../../shared/overlay';
import { invoke } from '../../app/host';
import { usePreferences } from '../../i18n/preferences';
import './overlay.css';

export interface OverlayStatusIslandProps {
  state: OverlayStateSnapshot;
  idleHideDelayMs?: number;
}

/**
 * Top Status Island (`#overlay/island`):
 * Calm L3 floating surface showing active runs and `Your call` actionable items.
 * Low/medium approvals can be decided inline with `--cta-neutral`; high-risk
 * approvals always route to the main TideHand window for full review.
 */
export function OverlayStatusIsland(props: OverlayStatusIslandProps) {
  const { t } = usePreferences();
  const [expanded, setExpanded] = createSignal(false);
  const [visible, setVisible] = createSignal(false);
  const [busyApprovalId, setBusyApprovalId] = createSignal<string | null>(null);

  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  let visibleFlag = false;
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

  // Also collapse immediately on renderer window blur so subsequent hover never skips overlay.setInteractive(true).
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
    () => props.state.activeRunCount > 0 || props.state.actionableCount > 0 || props.state.islandPinned,
  );

  createEffect(
    () => ({
      enabled: props.state.statusIslandEnabled,
      pinned: props.state.islandPinned,
      active: hasActivity(),
      isOpen: expanded(),
    }),
    ({ enabled, pinned, active, isOpen }) => {
      if (!enabled && !pinned) {
        clearIdleTimer();
        applyVisible(false);
        return;
      }

      if (active || isOpen) {
        clearIdleTimer();
        applyVisible(true);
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
      // Fall back to main window if quick decision fails or requires full review.
      focusMain(item.route);
    } finally {
      setBusyApprovalId(null);
    }
  }

  const hasHighRisk = createMemo(() => props.state.actionableItems.some((item) => item.riskLevel === 'high'));

  const primaryLabel = createMemo(() => {
    if (props.state.actionableCount > 0) {
      return t('desktop.overlay.waitingCount', { count: props.state.actionableCount });
    }
    if (props.state.activeRunCount > 0) {
      return t('desktop.overlay.runningCount', { count: props.state.activeRunCount });
    }
    return t('desktop.overlay.idleLabel');
  });

  const headlineSummary = createMemo(() => {
    const firstAction = props.state.actionableItems[0];
    if (firstAction) return firstAction.title;
    const firstRun = props.state.activeRunSummaries[0];
    if (firstRun) {
      return firstRun.stepSummary ? `${firstRun.executorName} · ${firstRun.stepSummary}` : firstRun.executorName;
    }
    return '';
  });

  const dotClass = createMemo(() => {
    if (hasHighRisk()) return 'island-dot island-dot--high';
    if (props.state.actionableCount > 0) return 'island-dot island-dot--actionable';
    if (props.state.activeRunCount > 0) return 'island-dot island-dot--pulsing';
    return 'island-dot island-dot--idle';
  });

  return (
    <div class="overlay-stage" data-overlay-island="true">
      <div
        class={`island-shell${expanded() ? ' island-shell--expanded' : ''}${visible() ? '' : ' island-shell--hidden'}`}
        data-island-visible={visible() ? 'true' : 'false'}
        data-island-expanded={expanded() ? 'true' : 'false'}
        onMouseEnter={() => {
          if (visible()) setInteractiveState(true);
        }}
        onMouseLeave={() => {
          setInteractiveState(false);
        }}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            e.preventDefault();
            setInteractiveState(false);
          }
        }}
      >
        <button
          type="button"
          class="island-pill-trigger"
          aria-expanded={expanded() ? 'true' : 'false'}
          onClick={() => setInteractiveState(!expanded())}
        >
          <span class={dotClass()} aria-hidden="true" />
          <span class="island-count">{primaryLabel()}</span>
          <Show when={headlineSummary()}>
            <span class="island-sep" aria-hidden="true">
              ·
            </span>
            <span class="island-summary">{headlineSummary()}</span>
          </Show>
          <Show when={props.state.activeHostId !== 'local'}>
            <span class="island-host-tag">
              {t('desktop.overlay.remoteHostTag', { name: props.state.activeHostName ?? props.state.activeHostId })}
            </span>
          </Show>
        </button>

        <Show when={expanded()}>
          <div class="island-panel">
            <Show when={props.state.actionableItems.length > 0}>
              <div class="island-section" data-island-section="actionable">
                <div class="island-section-title">{t('desktop.overlay.yourCallHeading')}</div>
                <For each={props.state.actionableItems}>
                  {(item) => {
                    const isHighRisk = () => item.riskLevel === 'high' || item.kind !== 'attention_approval';
                    const isBusy = () => Boolean(item.approvalId && busyApprovalId() === item.approvalId);
                    return (
                      <div
                        class={`island-row${isHighRisk() ? ' island-row--high' : ''}`}
                        data-island-actionable-id={item.id}
                        data-risk-level={item.riskLevel}
                      >
                        <div class="island-row-main">
                          <span class="island-row-title">{item.title}</span>
                          <Show when={item.subtitle}>
                            <span class="island-row-sub">{item.subtitle}</span>
                          </Show>
                        </div>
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
                    const route = () =>
                      run.executorKind === 'flow'
                        ? `flows/${run.executorId}/runs/${run.runId}`
                        : run.sessionId
                          ? `bots/${run.executorId}/${run.sessionId}`
                          : `bots/${run.executorId}`;
                    return (
                      <button
                        type="button"
                        class="island-row island-row--clickable"
                        data-island-run-id={run.runId}
                        onClick={() => focusMain(route())}
                      >
                        <div class="island-row-main">
                          <span class="island-row-title">{run.executorName}</span>
                          <Show when={run.stepSummary}>
                            <span class="island-row-sub">{run.stepSummary}</span>
                          </Show>
                        </div>
                      </button>
                    );
                  }}
                </For>
              </div>
            </Show>
          </div>
        </Show>
      </div>
    </div>
  );
}
