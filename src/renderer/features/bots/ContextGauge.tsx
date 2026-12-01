import { createSignal, onCleanup, Show } from 'solid-js';
import { createHostAction, createHostQuery, invoke, refreshHostViews } from '../../app/host';
import { usePreferences } from '../../i18n/preferences';
import { Action } from '../../ui/components';
import { ErrorNotice } from '../../ui/live';
import type { ContextBreakdown } from './live-types';

export function formatCompactTokens(tokens: number): string {
  if (tokens < 1000) return String(tokens);
  if (tokens < 1_000_000) return `${(tokens / 1000).toFixed(tokens >= 100_000 ? 0 : 1)}K`;
  return `${(tokens / 1_000_000).toFixed(2)}M`;
}

/**
 * Minimal radial context window meter in the composer footer.
 * Opens a compact anchored popover with category breakdown, manual compaction, and new conversation actions.
 */
export function ContextGauge(props: {
  botId: string;
  sessionId?: string;
  disabled?: boolean;
  busy?: boolean;
  onNewConversation: () => void;
}) {
  const { i18nT } = usePreferences();
  let wrapRef: HTMLDivElement | undefined;
  const [open, setOpen] = createSignal(false);
  const compactAction = createHostAction();
  const [compactedNote, setCompactedNote] = createSignal<string>();

  const onPointerDown = (event: PointerEvent) => {
    if (!open()) return;
    if (wrapRef && !wrapRef.contains(event.target as Node)) setOpen(false);
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (open() && event.key === 'Escape') {
      event.preventDefault();
      setOpen(false);
    }
  };
  document.addEventListener('pointerdown', onPointerDown);
  document.addEventListener('keydown', onKeyDown);
  onCleanup(() => {
    document.removeEventListener('pointerdown', onPointerDown);
    document.removeEventListener('keydown', onKeyDown);
  });

  const context = createHostQuery<ContextBreakdown>(
    'conversations.context',
    () => ({
      botId: props.botId,
      ...(props.sessionId ? { sessionId: props.sessionId } : {}),
    }),
    true,
  );

  const share = () => {
    const data = context.data();
    if (!data || !data.windowTokens) return 0;
    return Math.min(1, Math.max(0, data.usedTokens / data.windowTokens));
  };

  const percent = () => Math.round(share() * 100);

  const tone = () => {
    const pct = percent();
    if (pct >= 85) return 'danger';
    if (pct >= 65) return 'warning';
    return 'quiet';
  };

  const radius = 7.5;
  const circumference = 2 * Math.PI * radius;
  const dashOffset = () => circumference * (1 - share());

  function compact() {
    if (!props.sessionId || props.busy || props.disabled) return;
    setCompactedNote(undefined);
    void compactAction.execute(
      () =>
        invoke<{ beforeTokens: number; afterTokens: number }>('conversations.compact', {
          botId: props.botId,
          sessionId: props.sessionId,
        }),
      (result) => {
        setCompactedNote(`${formatCompactTokens(result.beforeTokens)} → ${formatCompactTokens(result.afterTokens)}`);
        refreshHostViews();
      },
    );
  }

  return (
    <div ref={wrapRef} class="context-gauge-wrap">
      <button
        type="button"
        class={`context-gauge-trigger tone-${tone()}`}
        aria-expanded={open() ? 'true' : 'false'}
        aria-haspopup="dialog"
        aria-label={i18nT('desktop.bots.contextUsage', { p0: percent() })}
        title={
          context.data()
            ? `${i18nT('desktop.bots.context')}: ${formatCompactTokens(context.data()!.usedTokens)} / ${formatCompactTokens(context.data()!.windowTokens)} (${percent()}%)`
            : i18nT('desktop.bots.contextUsage2')
        }
        onClick={() => setOpen((v) => !v)}
      >
        <svg width="20" height="20" viewBox="0 0 20 20" aria-hidden="true">
          <circle class="gauge-track" cx="10" cy="10" r={radius} fill="none" stroke-width="2" />
          <circle
            class="gauge-fill"
            cx="10"
            cy="10"
            r={radius}
            fill="none"
            stroke-width="2"
            stroke-linecap="round"
            stroke-dasharray={String(circumference)}
            stroke-dashoffset={String(dashOffset())}
            transform="rotate(-90 10 10)"
          />
        </svg>
      </button>

      <Show when={open()}>
        <div role="dialog" aria-label={i18nT('desktop.bots.contextWindow')} class="action-popover context-popover">
          <Show when={context.data()} fallback={<p class="muted">{i18nT('desktop.bots.calculatingContext')}</p>}>
            {(info) => {
              const total = () => Math.max(1, info().windowTokens);
              const cat = () => info().categories;
              const segPct = (tokens: number) => `${Math.min(100, (tokens / total()) * 100).toFixed(2)}%`;
              return (
                <div class="context-popover-body">
                  <div class="context-popover-head">
                    <strong>{i18nT('desktop.bots.contextWindow')}</strong>
                    <span class={`context-pct tone-${tone()}`}>{percent()}%</span>
                  </div>
                  <p class="muted context-tokens-line">
                    {formatCompactTokens(info().usedTokens)} / {formatCompactTokens(info().windowTokens)}
                    {' · '}
                    {info().estimated ? i18nT('desktop.bots.estimated') : i18nT('desktop.bots.reported')}
                  </p>
                  <div class="context-bar" aria-hidden="true">
                    <span class="ctx-seg ctx-system" style={{ width: segPct(cat().system) }} />
                    <span class="ctx-seg ctx-memory" style={{ width: segPct(cat().memory) }} />
                    <span class="ctx-seg ctx-tools" style={{ width: segPct(cat().tools + cat().skills) }} />
                    <span class="ctx-seg ctx-messages" style={{ width: segPct(cat().messages) }} />
                  </div>
                  <dl class="context-legend">
                    <div>
                      <dt>
                        <i class="ctx-dot ctx-system" />
                        {i18nT('desktop.bots.systemRules')}
                      </dt>
                      <dd>{formatCompactTokens(cat().system)}</dd>
                    </div>
                    <div>
                      <dt>
                        <i class="ctx-dot ctx-memory" />
                        {i18nT('desktop.bots.memory')}
                      </dt>
                      <dd>{formatCompactTokens(cat().memory)}</dd>
                    </div>
                    <div>
                      <dt>
                        <i class="ctx-dot ctx-tools" />
                        {i18nT('desktop.bots.toolsSkills')}
                      </dt>
                      <dd>{formatCompactTokens(cat().tools + cat().skills)}</dd>
                    </div>
                    <div>
                      <dt>
                        <i class="ctx-dot ctx-messages" />
                        {i18nT('desktop.bots.messages')}
                      </dt>
                      <dd>{formatCompactTokens(cat().messages)}</dd>
                    </div>
                  </dl>
                  <Show when={info().lastCompaction}>
                    {(last) => (
                      <p class="muted context-compaction-note">
                        {i18nT('desktop.bots.lastCompacted')} {formatCompactTokens(last().beforeTokens)} →{' '}
                        {formatCompactTokens(last().afterTokens)}
                      </p>
                    )}
                  </Show>
                  <Show when={compactedNote()}>
                    {(note) => (
                      <p class="context-compaction-ok">
                        {i18nT('desktop.bots.compacted')} {note()}
                      </p>
                    )}
                  </Show>
                  <ErrorNotice error={compactAction.error()} />
                  <div class="context-popover-actions">
                    <Action
                      disabled={
                        !props.sessionId ||
                        props.busy ||
                        props.disabled ||
                        compactAction.pending() ||
                        info().messageCount < 2
                      }
                      onClick={compact}
                    >
                      {compactAction.pending() ? i18nT('desktop.bots.compacting') : i18nT('desktop.bots.compact')}
                    </Action>
                    <Action
                      disabled={props.disabled}
                      onClick={() => {
                        setOpen(false);
                        props.onNewConversation();
                      }}
                    >
                      {i18nT('desktop.bots.newChat')}
                    </Action>
                  </div>
                </div>
              );
            }}
          </Show>
        </div>
      </Show>
    </div>
  );
}
