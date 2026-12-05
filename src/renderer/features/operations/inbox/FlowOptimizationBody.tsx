import { createEffect, createSignal, For, onCleanup, Show } from 'solid-js';
import { go } from '../../../app/navigation';
import { usePreferences } from '../../../i18n/preferences';
import { Action } from '../../../ui/components';
import { Icon } from '../../../ui/icons';
import {
  type FlowOptimizationBotOption,
  type FlowOptimizationPayloadView,
  parseFlowOptimizationView,
} from './flow-optimization-view';
import './inbox.css';

export { type FlowOptimizationBotOption, type FlowOptimizationPayloadView, parseFlowOptimizationView };

/**
 * Flat single-surface presentation of a cumulative Flow optimization suggestion:
 * - Category & failure metadata row
 * - Concise root-cause headline & summary
 * - Collapsible deterministic Diff disclosure (zero nested card boxes)
 * - Collapsible analyzed-runs jump links
 * - At most 3 aligned actions: Dismiss, Hand off to BOT, and Apply / contextual repair CTA
 */
export function FlowOptimizationBody(props: {
  view: FlowOptimizationPayloadView;
  busy: boolean;
  remoteActive?: boolean;
  defaultExpanded?: boolean;
  bots?: readonly FlowOptimizationBotOption[];
  onApply: (view: FlowOptimizationPayloadView) => void;
  onDismiss: (view: FlowOptimizationPayloadView) => void;
  onHandoffToBot: (view: FlowOptimizationPayloadView, botId?: string) => void;
  onOpenBrowserProfile?: (profileKey: string) => void;
  onOpenRun?: (flowId: string, runId: string) => void;
}) {
  const { t } = usePreferences();
  const translate = (key: string, params?: Record<string, string | number>) =>
    (t as (k: string, p?: Record<string, string | number>) => string)(key, params);

  const [diffOpen, setDiffOpen] = createSignal(Boolean(props.defaultExpanded));
  const [runsOpen, setRunsOpen] = createSignal(false);
  const [botPickerOpen, setBotPickerOpen] = createSignal(false);
  let handoffWrapRef: HTMLDivElement | undefined;

  createEffect(
    () => botPickerOpen(),
    (open) => {
      if (!open) return;
      const onPointerDown = (event: PointerEvent) => {
        if (handoffWrapRef && event.target instanceof Node && !handoffWrapRef.contains(event.target)) {
          setBotPickerOpen(false);
        }
      };
      const onKeyDown = (event: KeyboardEvent) => {
        if (event.key === 'Escape') {
          setBotPickerOpen(false);
        }
      };
      document.addEventListener('pointerdown', onPointerDown, true);
      document.addEventListener('keydown', onKeyDown, true);
      onCleanup(() => {
        document.removeEventListener('pointerdown', onPointerDown, true);
        document.removeEventListener('keydown', onKeyDown, true);
      });
    },
  );

  const view = () => props.view;
  const patch = () => view().proposedPatch;
  const nextVersion = () => view().baseFlowVersion + 1;
  const repair = () => view().repairContext;
  const activeBots = () => props.bots ?? [];

  const categoryTone = () =>
    view().rootCauseCategory === 'external_dependency'
      ? 'warning'
      : view().rootCauseCategory === 'model_routing'
        ? 'info'
        : 'neutral';

  function handleHandoffClick() {
    const list = activeBots();
    if (list.length > 1) {
      setBotPickerOpen((v) => !v);
      return;
    }
    props.onHandoffToBot(view(), list[0]?.id);
  }

  return (
    <div class="uinbox-flowopt">
      <div class="uinbox-inline-row">
        <div class="uinbox-inline-copy">
          <div class="uinbox-flowopt-meta">
            <span class="uinbox-flowopt-cat" data-tone={categoryTone()}>
              {translate(`inbox.flowOpt.category.${view().rootCauseCategory}`)}
            </span>
            <Show when={patch()}>
              <span class="uinbox-flowopt-ver">
                {translate('inbox.flowOpt.versionDraft', { from: view().baseFlowVersion, to: nextVersion() })}
              </span>
            </Show>
            <span class="uinbox-flowopt-count">
              {translate('inbox.flowOpt.failuresMeta', {
                count: view().failureCount,
                version: view().baseFlowVersion,
              })}
            </span>
          </div>

          <p class="uinbox-inline-title">{view().title}</p>
          <Show when={view().summary && view().summary !== view().title}>
            <p class="uinbox-inline-sub uinbox-flowopt-summary">{view().summary}</p>
          </Show>

          <div class="uinbox-flowopt-toggles">
            <Show when={patch()}>
              {(p) => (
                <button
                  type="button"
                  class="uinbox-tech-toggle"
                  aria-expanded={diffOpen() ? 'true' : 'false'}
                  onClick={() => setDiffOpen((v) => !v)}
                >
                  <Icon name={diffOpen() ? 'down' : 'next'} size="xs" />
                  <span>{translate('inbox.flowOpt.previewDiff', { count: p().changedCount })}</span>
                </button>
              )}
            </Show>
            <Show when={view().analyzedRunIds.length > 0}>
              <button
                type="button"
                class="uinbox-tech-toggle"
                aria-expanded={runsOpen() ? 'true' : 'false'}
                onClick={() => setRunsOpen((v) => !v)}
              >
                <Icon name={runsOpen() ? 'down' : 'next'} size="xs" />
                <span>{translate('inbox.flowOpt.analyzedRuns', { count: view().analyzedRunIds.length })}</span>
              </button>
            </Show>
          </div>
        </div>

        <div class="uinbox-inline-actions">
          <Action disabled={props.busy} onClick={() => props.onDismiss(view())}>
            {translate('inbox.action.dismiss')}
          </Action>

          <div class="uinbox-flowopt-handoff-wrap" ref={handoffWrapRef}>
            <Action
              primary={!patch() && !repair()?.browserProfileKey && !repair()?.settingsRoute}
              disabled={props.busy}
              onClick={handleHandoffClick}
            >
              {translate('inbox.flowOpt.handoffBot')}
            </Action>
            <Show when={botPickerOpen() && activeBots().length > 1}>
              <div class="uinbox-flowopt-bot-menu" role="menu" aria-label={translate('inbox.flowOpt.chooseBot')}>
                <For each={activeBots()}>
                  {(bot) => (
                    <button
                      type="button"
                      role="menuitem"
                      class="uinbox-flowopt-bot-option"
                      disabled={props.busy}
                      onClick={() => {
                        setBotPickerOpen(false);
                        props.onHandoffToBot(view(), bot.id);
                      }}
                    >
                      <span>{bot.name}</span>
                    </button>
                  )}
                </For>
              </div>
            </Show>
          </div>

          <Show when={patch()}>
            <Action primary disabled={props.busy} onClick={() => props.onApply(view())}>
              {translate('inbox.flowOpt.applyAsVersion', { version: nextVersion() })}
            </Action>
          </Show>

          <Show when={!patch() && repair()?.browserProfileKey && !props.remoteActive && props.onOpenBrowserProfile}>
            <Action
              primary
              disabled={props.busy}
              onClick={() => props.onOpenBrowserProfile?.(repair()!.browserProfileKey!)}
            >
              {translate('inbox.action.openBrowser')}
            </Action>
          </Show>

          <Show when={!patch() && !repair()?.browserProfileKey && repair()?.settingsRoute && !props.remoteActive}>
            <Action primary disabled={props.busy} onClick={() => go(repair()!.settingsRoute!)}>
              {translate('inbox.action.openSettings')}
            </Action>
          </Show>
        </div>
      </div>

      <Show when={diffOpen() && patch()}>
        {(p) => (
          <div
            class="uinbox-flowopt-diff"
            role="region"
            aria-label={translate('inbox.flowOpt.previewDiff', { count: p().changedCount })}
          >
            <For each={p().diffItems}>
              {(item) => (
                <div class="uinbox-flowopt-diff-row">
                  <div class="uinbox-flowopt-diff-key">
                    <span class="uinbox-flowopt-diff-target">{item.targetLabel}</span>
                    <span class="uinbox-flowopt-diff-field">{item.field}</span>
                  </div>
                  <div class="uinbox-flowopt-diff-val">
                    <Show when={item.beforeSummary !== undefined && item.kind !== 'added'}>
                      <span class="uinbox-diff-prev">{item.beforeSummary}</span>
                    </Show>
                    <Show when={item.kind === 'changed'}>
                      <span class="uinbox-flowopt-arrow" aria-hidden="true">
                        →
                      </span>
                    </Show>
                    <Show when={item.afterSummary !== undefined && item.kind !== 'removed'}>
                      <span class="uinbox-flowopt-diff-next">{item.afterSummary}</span>
                    </Show>
                  </div>
                </div>
              )}
            </For>
          </div>
        )}
      </Show>

      <Show when={runsOpen() && view().analyzedRunIds.length > 0}>
        <div class="uinbox-flowopt-runs">
          <For each={view().analyzedRunIds}>
            {(runId) => {
              const ev = () => view().evidence?.find((e) => e.runId === runId);
              return (
                <button
                  type="button"
                  class="uinbox-flowopt-run-link"
                  onClick={() =>
                    props.onOpenRun ? props.onOpenRun(view().flowId, runId) : go(`flows/${view().flowId}/runs/${runId}`)
                  }
                >
                  <span class="uinbox-flowopt-run-id">{runId.slice(0, 12)}</span>
                  <Show when={ev()?.detail}>
                    <span class="uinbox-flowopt-run-detail">{ev()!.detail}</span>
                  </Show>
                  <Icon name="next" size="xs" />
                </button>
              );
            }}
          </For>
        </div>
      </Show>
    </div>
  );
}
