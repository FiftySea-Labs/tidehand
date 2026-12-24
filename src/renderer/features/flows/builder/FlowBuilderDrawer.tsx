import { type DesktopMessageKey, type DesktopTranslate, enDesktopCatalog } from '@tidehand/i18n/desktop';
import { createEffect, createMemo, createSignal, For, Show } from 'solid-js';
import { invoke, refreshHostViews, requestId } from '../../../app/host';
import { usePreferences } from '../../../i18n/preferences';
import { Icon } from '../../../ui/icons';
import { createPresence } from '../../../ui/motion/createPresence';
import { createKeyedEffect } from '../../../ui/reactivity';
import { toast } from '../../../ui/toast';
import type { Flow } from '../live-types';
import type { FlowBuilderStepChangeKind, FlowBuilderStepDiffItem } from './flow-builder-diff';
import './flow-builder.css';

export interface FlowBuilderDrawerMessage {
  id: string;
  flowId: string;
  role: 'user' | 'assistant';
  text: string;
  selectedStepId?: string;
  beforeVersion?: number;
  afterVersion?: number;
  stepDiff?: FlowBuilderStepDiffItem[];
  error?: string;
  createdAt: number;
}

export interface FlowBuilderDrawerProps {
  flow: Flow;
  selectedStepId?: string;
  readOnly?: boolean;
  onFocusStep: (stepId: string) => void;
  onAfterEdit?: (result: { flowVersion: number; stepDiff: FlowBuilderStepDiffItem[] }) => void;
  onRollbackVersion?: (input: {
    targetVersion: number;
    expectedVersion: number;
    afterVersion?: number;
  }) => Promise<void> | void;
}

interface FlowBuilderStatePayload {
  flowId: string;
  messages: FlowBuilderDrawerMessage[];
  activeRunId?: string;
}

interface FlowBuilderSendPayload {
  ok: true;
  message: FlowBuilderDrawerMessage;
  flowVersion: number;
  stepDiff: FlowBuilderStepDiffItem[];
}

const FLOW_BUILDER_FALLBACK_COPY = {
  'desktop.flows.builder.trigger': 'AI Edit',
  'desktop.flows.builder.title': 'AI Flow Builder',
  'desktop.flows.builder.placeholder': 'Describe a Flow edit…',
  'desktop.flows.builder.empty': 'Ask to add, edit, or rewire steps.',
  'desktop.flows.builder.selectedStep': 'Selected: {label}',
  'desktop.flows.builder.clearHistory': 'Clear history',
  'desktop.flows.builder.collapse': 'Collapse',
  'desktop.flows.builder.thinking': 'Updating Flow…',
  'desktop.flows.builder.diffAdded': 'Added',
  'desktop.flows.builder.diffChanged': 'Changed',
  'desktop.flows.builder.diffRemoved': 'Removed',
  'desktop.flows.builder.diffLinked': 'Linked',
  'desktop.flows.builder.versionDelta': 'v{before} → v{after}',
  'desktop.flows.builder.rollbackConflict':
    'Flow changed after this edit (now v{current}). Review current steps before rolling back.',
} as const;

type BuilderCopyKey = keyof typeof FLOW_BUILDER_FALLBACK_COPY;

function resolveBuilderText(
  t: DesktopTranslate,
  key: BuilderCopyKey,
  params?: Record<string, string | number>,
): string {
  if (Object.hasOwn(enDesktopCatalog, key)) {
    const translateDynamic = t as (k: DesktopMessageKey, p?: Record<string, string | number>) => string;
    return params ? translateDynamic(key as DesktopMessageKey, params) : translateDynamic(key as DesktopMessageKey);
  }
  const template = FLOW_BUILDER_FALLBACK_COPY[key];
  if (!params) return template;
  return template.replace(/\{(\w+)\}/g, (match, name: string) =>
    Object.hasOwn(params, name) ? String(params[name]) : match,
  );
}

function diffChangeLabel(t: DesktopTranslate, change: FlowBuilderStepChangeKind): string {
  switch (change) {
    case 'added':
      return resolveBuilderText(t, 'desktop.flows.builder.diffAdded');
    case 'changed':
      return resolveBuilderText(t, 'desktop.flows.builder.diffChanged');
    case 'removed':
      return resolveBuilderText(t, 'desktop.flows.builder.diffRemoved');
    case 'linked':
      return resolveBuilderText(t, 'desktop.flows.builder.diffLinked');
  }
}

/**
 * Collapsible AI Flow Builder drawer anchored at the bottom-right of the Flow canvas.
 * Starts collapsed by default so the canvas remains unobstructed.
 */
export function FlowBuilderDrawer(props: FlowBuilderDrawerProps) {
  const { t, formatError } = usePreferences();
  const [open, setOpen] = createSignal(false);
  const [messages, setMessages] = createSignal<FlowBuilderDrawerMessage[]>([]);
  const [draft, setDraft] = createSignal('');
  const [busy, setBusy] = createSignal(false);
  const [loadingState, setLoadingState] = createSignal(false);
  const [rollingBackId, setRollingBackId] = createSignal<string | undefined>();
  const [conflictNotice, setConflictNotice] = createSignal<string | undefined>();
  const [requestError, setRequestError] = createSignal<string | undefined>();

  let loadedFlowId: string | undefined;
  let hydratedActiveRun = false;
  let streamRef: HTMLDivElement | undefined;
  let inputRef: HTMLTextAreaElement | undefined;

  const selectedStepInfo = createMemo(() => {
    const sid = props.selectedStepId;
    if (!sid) return undefined;
    const idx = props.flow.steps.findIndex((step) => step.id === sid);
    if (idx < 0) return undefined;
    const step = props.flow.steps[idx]!;
    return {
      id: step.id,
      label: `${idx + 1}. ${step.title?.trim() || step.id}`,
    };
  });

  function scrollStreamToBottom() {
    requestAnimationFrame(() => {
      if (streamRef) {
        streamRef.scrollTop = streamRef.scrollHeight;
      }
    });
  }

  async function loadBuilderState(flowId: string) {
    setLoadingState(true);
    setRequestError(undefined);
    try {
      const state = await invoke<FlowBuilderStatePayload>('flows.builder.getState', { flowId });
      if (props.flow.id !== flowId) return;
      const hasActiveRun = Boolean(state?.activeRunId);
      setMessages(Array.isArray(state?.messages) ? state.messages : []);
      setBusy(hasActiveRun);
      hydratedActiveRun = hasActiveRun;
      loadedFlowId = flowId;
      scrollStreamToBottom();
    } catch (err) {
      if (props.flow.id !== flowId) return;
      setRequestError(formatError(err).message);
    } finally {
      if (props.flow.id === flowId) {
        setLoadingState(false);
      }
    }
  }

  createKeyedEffect(
    () => props.flow.id,
    () => {
      setOpen(false);
      setMessages([]);
      setDraft('');
      setBusy(false);
      setLoadingState(false);
      setRollingBackId(undefined);
      setConflictNotice(undefined);
      setRequestError(undefined);
      loadedFlowId = undefined;
      hydratedActiveRun = false;
    },
  );

  createEffect(
    () => ({ isOpen: open(), flowId: props.flow.id }),
    (next) => {
      if (!next.isOpen) return;
      if (loadedFlowId !== next.flowId || hydratedActiveRun) {
        void loadBuilderState(next.flowId);
      }
      requestAnimationFrame(() => inputRef?.focus());
      const onKeyDown = (event: KeyboardEvent) => {
        if (event.key === 'Escape') {
          event.stopPropagation();
          setOpen(false);
        }
      };
      window.addEventListener('keydown', onKeyDown);
      return () => window.removeEventListener('keydown', onKeyDown);
    },
  );

  async function handleSend() {
    if (props.readOnly || busy()) return;
    const promptText = draft().trim();
    if (!promptText) return;

    const targetFlowId = props.flow.id;
    const beforeFlowVersion = props.flow.version;
    const selectedStepId = props.selectedStepId;
    const optimisticId = `local_${requestId()}`;
    const optimisticUser: FlowBuilderDrawerMessage = {
      id: optimisticId,
      flowId: targetFlowId,
      role: 'user',
      text: promptText,
      ...(selectedStepId ? { selectedStepId } : {}),
      createdAt: Date.now(),
    };

    setMessages((prev) => [...prev.slice(-29), optimisticUser]);
    setDraft('');
    setConflictNotice(undefined);
    setRequestError(undefined);
    setBusy(true);
    scrollStreamToBottom();

    try {
      const res = await invoke<FlowBuilderSendPayload>('flows.builder.send', {
        flowId: targetFlowId,
        text: promptText,
        ...(selectedStepId ? { selectedStepId } : {}),
        requestId: requestId(),
      });
      if (props.flow.id !== targetFlowId) return;
      if (res?.message) {
        setMessages((prev) => [...prev.slice(-29), res.message]);
        scrollStreamToBottom();
      }
      const diff = Array.isArray(res?.stepDiff) ? res.stepDiff : [];
      const nextVersion = typeof res?.flowVersion === 'number' ? res.flowVersion : beforeFlowVersion;
      if (diff.length > 0 || nextVersion !== beforeFlowVersion) {
        if (props.onAfterEdit) {
          props.onAfterEdit({ flowVersion: nextVersion, stepDiff: diff });
        } else {
          refreshHostViews();
        }
      }
    } catch (err) {
      if (props.flow.id !== targetFlowId) return;
      setMessages((prev) => prev.filter((item) => item.id !== optimisticId));
      setDraft((current) => (current.trim().length === 0 ? promptText : current));
      setRequestError(formatError(err).message);
    } finally {
      if (props.flow.id === targetFlowId) {
        setBusy(false);
      }
    }
  }

  async function handleClear() {
    if (props.readOnly || busy() || messages().length === 0) return;
    const targetFlowId = props.flow.id;
    setRequestError(undefined);
    setConflictNotice(undefined);
    try {
      await invoke('flows.builder.clear', { flowId: targetFlowId });
      if (props.flow.id !== targetFlowId) return;
      setMessages([]);
    } catch (err) {
      if (props.flow.id !== targetFlowId) return;
      setRequestError(formatError(err).message);
    }
  }

  async function handleRollback(msg: FlowBuilderDrawerMessage) {
    if (props.readOnly || rollingBackId()) return;
    if (typeof msg.beforeVersion !== 'number') return;

    setConflictNotice(undefined);
    setRequestError(undefined);

    if (typeof msg.afterVersion === 'number' && props.flow.version !== msg.afterVersion) {
      const conflictText = resolveBuilderText(t, 'desktop.flows.builder.rollbackConflict', {
        current: props.flow.version,
      });
      setConflictNotice(conflictText);
      toast.warning(conflictText);
      return;
    }

    setRollingBackId(msg.id);
    try {
      if (props.onRollbackVersion) {
        await props.onRollbackVersion({
          targetVersion: msg.beforeVersion,
          expectedVersion: props.flow.version,
          afterVersion: msg.afterVersion,
        });
      } else {
        const restored = await invoke<Flow>('flows.rollbackVersion', {
          flowId: props.flow.id,
          targetVersion: msg.beforeVersion,
          expectedVersion: props.flow.version,
        });
        refreshHostViews();
        toast.success(
          t('desktop.flows.restoredVersionToast', {
            from: msg.beforeVersion,
            to: restored?.version ?? props.flow.version + 1,
          }),
        );
      }
    } catch (err) {
      const code = (err as { code?: string } | undefined)?.code;
      if (code === 'VERSION_CONFLICT') {
        const conflictText = resolveBuilderText(t, 'desktop.flows.builder.rollbackConflict', {
          current: props.flow.version,
        });
        setConflictNotice(conflictText);
        toast.warning(conflictText);
      } else {
        const errText = formatError(err).message;
        setConflictNotice(errText);
        toast.error(errText);
      }
    } finally {
      setRollingBackId(undefined);
    }
  }

  function onComposerKeyDown(event: KeyboardEvent) {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      void handleSend();
    }
  }

  const drawerPresence = createPresence(open, { exitMs: 140 });

  return (
    <Show when={!props.readOnly}>
      <div class="flow-builder-dock" data-flow-builder-dock="true">
        <Show
          when={drawerPresence.mounted()}
          fallback={
            <button
              type="button"
              class="flow-builder-trigger"
              data-flow-builder-trigger="true"
              aria-expanded="false"
              onClick={() => setOpen(true)}
            >
              <span class="flow-builder-trigger-icon" aria-hidden="true">
                <Icon name="sparkles" size="sm" />
              </span>
              <span>{resolveBuilderText(t, 'desktop.flows.builder.trigger')}</span>
            </button>
          }
        >
          <section
            class="flow-builder-drawer"
            data-flow-builder-drawer="true"
            data-state={drawerPresence.state()}
            aria-label={resolveBuilderText(t, 'desktop.flows.builder.title')}
            onAnimationEnd={drawerPresence.onAnimationEnd}
          >
            <header class="flow-builder-header">
              <div class="flow-builder-title-group">
                <span class="flow-builder-trigger-icon" aria-hidden="true">
                  <Icon name="sparkles" size="sm" />
                </span>
                <h2 class="flow-builder-title">{resolveBuilderText(t, 'desktop.flows.builder.title')}</h2>
              </div>
              <div class="flow-builder-header-actions">
                <Show when={messages().length > 0}>
                  <button
                    type="button"
                    class="flow-builder-icon-btn"
                    data-flow-builder-clear="true"
                    disabled={busy()}
                    title={resolveBuilderText(t, 'desktop.flows.builder.clearHistory')}
                    aria-label={resolveBuilderText(t, 'desktop.flows.builder.clearHistory')}
                    onClick={() => void handleClear()}
                  >
                    <Icon name="trash" size="sm" />
                  </button>
                </Show>
                <button
                  type="button"
                  class="flow-builder-icon-btn"
                  data-flow-builder-close="true"
                  title={resolveBuilderText(t, 'desktop.flows.builder.collapse')}
                  aria-label={resolveBuilderText(t, 'desktop.flows.builder.collapse')}
                  onClick={() => setOpen(false)}
                >
                  <Icon name="close" size="sm" />
                </button>
              </div>
            </header>

            <Show when={selectedStepInfo()}>
              {(selected) => (
                <div class="flow-builder-context-bar" data-flow-builder-selected-step={selected().id}>
                  <span class="flow-builder-context-dot" aria-hidden="true" />
                  <span class="flow-builder-context-label">
                    {resolveBuilderText(t, 'desktop.flows.builder.selectedStep', { label: selected().label })}
                  </span>
                </div>
              )}
            </Show>

            <div ref={streamRef} class="flow-builder-stream">
              <Show when={messages().length === 0 && !busy() && !loadingState()}>
                <p class="flow-builder-empty">{resolveBuilderText(t, 'desktop.flows.builder.empty')}</p>
              </Show>

              <For each={messages()}>
                {(msg) => {
                  const hasDiff = Array.isArray(msg.stepDiff) && msg.stepDiff.length > 0;
                  const hasVersionBump =
                    typeof msg.beforeVersion === 'number' &&
                    typeof msg.afterVersion === 'number' &&
                    msg.afterVersion > msg.beforeVersion;
                  const canRollback = hasVersionBump;

                  return (
                    <div class={['flow-builder-turn', msg.role === 'user' ? 'is-user' : 'is-assistant']}>
                      <Show
                        when={msg.role === 'user'}
                        fallback={
                          <>
                            <Show when={msg.text}>
                              <p class="flow-builder-assistant-text">{msg.text}</p>
                            </Show>
                            <Show when={msg.error}>
                              {(errText) => (
                                <div class="flow-builder-notice is-error" role="alert">
                                  <span class="flow-builder-notice-icon" aria-hidden="true">
                                    <Icon name="alertCircle" size="sm" />
                                  </span>
                                  <p class="flow-builder-notice-text">{errText()}</p>
                                </div>
                              )}
                            </Show>
                            <Show when={hasDiff || canRollback}>
                              <div class="flow-builder-diff" data-flow-builder-diff="true">
                                <div class="flow-builder-diff-head">
                                  <Show
                                    when={typeof msg.beforeVersion === 'number' && typeof msg.afterVersion === 'number'}
                                  >
                                    <span class="flow-builder-version-meta">
                                      {resolveBuilderText(t, 'desktop.flows.builder.versionDelta', {
                                        before: msg.beforeVersion!,
                                        after: msg.afterVersion!,
                                      })}
                                    </span>
                                  </Show>
                                  <Show when={canRollback}>
                                    <button
                                      type="button"
                                      class="flow-builder-undo-btn"
                                      data-flow-builder-undo={msg.id}
                                      disabled={Boolean(rollingBackId()) || busy()}
                                      onClick={() => void handleRollback(msg)}
                                    >
                                      <Icon name="undo" size="xs" />
                                      <span>{t('desktop.flows.undo')}</span>
                                    </button>
                                  </Show>
                                </div>
                                <Show when={hasDiff}>
                                  <div class="flow-builder-diff-list">
                                    <For each={msg.stepDiff!}>
                                      {(item) => (
                                        <button
                                          type="button"
                                          class={['flow-builder-diff-item', `is-${item.change}`]}
                                          data-flow-builder-diff-step={item.stepId}
                                          data-flow-builder-diff-change={item.change}
                                          onClick={() => props.onFocusStep(item.stepId)}
                                        >
                                          <span class="flow-builder-diff-dot" aria-hidden="true" />
                                          <span class="flow-builder-diff-kind">{diffChangeLabel(t, item.change)}</span>
                                          <span class="flow-builder-diff-step-title">{item.title}</span>
                                        </button>
                                      )}
                                    </For>
                                  </div>
                                </Show>
                              </div>
                            </Show>
                          </>
                        }
                      >
                        <div class="flow-builder-user-pill">{msg.text}</div>
                      </Show>
                    </div>
                  );
                }}
              </For>

              <Show when={busy()}>
                <div class="flow-builder-thinking" role="status" aria-live="polite">
                  <span class="flow-builder-thinking-dot" aria-hidden="true" />
                  <span>{resolveBuilderText(t, 'desktop.flows.builder.thinking')}</span>
                </div>
              </Show>

              <Show when={conflictNotice()}>
                {(notice) => (
                  <div class="flow-builder-notice is-warning" data-flow-builder-conflict="true" role="alert">
                    <span class="flow-builder-notice-icon" aria-hidden="true">
                      <Icon name="alertCircle" size="sm" />
                    </span>
                    <p class="flow-builder-notice-text">{notice()}</p>
                  </div>
                )}
              </Show>

              <Show when={requestError()}>
                {(errText) => (
                  <div class="flow-builder-notice is-error" data-flow-builder-error="true" role="alert">
                    <span class="flow-builder-notice-icon" aria-hidden="true">
                      <Icon name="alertCircle" size="sm" />
                    </span>
                    <p class="flow-builder-notice-text">{errText()}</p>
                  </div>
                )}
              </Show>
            </div>

            <form
              class="flow-builder-composer"
              onSubmit={(event) => {
                event.preventDefault();
                void handleSend();
              }}
            >
              <textarea
                ref={inputRef}
                class="flow-builder-input"
                rows={1}
                value={draft()}
                disabled={busy()}
                placeholder={resolveBuilderText(t, 'desktop.flows.builder.placeholder')}
                aria-label={resolveBuilderText(t, 'desktop.flows.builder.placeholder')}
                onInput={(event) => setDraft(event.currentTarget.value)}
                onKeyDown={onComposerKeyDown}
              />
              <button
                type="submit"
                class="flow-builder-send-btn"
                data-flow-builder-send="true"
                disabled={busy() || draft().trim().length === 0}
                aria-label={t('common.action.send')}
                title={t('common.action.send')}
              >
                <Icon name="send" size="sm" />
              </button>
            </form>
          </section>
        </Show>
      </div>
    </Show>
  );
}
