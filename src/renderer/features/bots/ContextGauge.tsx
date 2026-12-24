import { formatCompactTokens as formatSharedCompactTokens } from '@tidehand/i18n';
import { createMemo, createSignal, onCleanup, Show } from 'solid-js';
import { EXTENDED_CONTEXT_SOFT_CAP, LEGACY_EXTENDED_CONTEXT_SOFT_CAP } from '../../../shared/context';
import { createHostAction, createHostQuery, invoke, refreshHostViews } from '../../app/host';
import { useRemoteContext } from '../../app/remote-context';
import { usePreferences } from '../../i18n/preferences';
import { Action } from '../../ui/components';
import { ErrorNotice, SwitchControl } from '../../ui/live';
import { createKeyedEffect } from '../../ui/reactivity';
import type { DesktopSettingsData } from '../settings/DesktopPreferences';
import type { Bot, ContextBreakdown } from './live-types';

export function formatCompactTokens(tokens: number): string {
  return formatSharedCompactTokens(tokens, { thousandDecimals: 'adaptive', millionDecimals: 2 });
}

export interface ContextGaugeMetrics {
  meterWindowTokens: number;
  share: number;
  percent: number;
  tone: 'quiet' | 'warning' | 'danger';
  thresholdTokens: number | null;
  thresholdPct: number | null;
  isSoftCapped: boolean;
  supportsExtendedContext: boolean;
}

/**
 * Resolves display metrics against the effective auto-compaction window so soft-capped 1M models
 * reflect real proximity to the 400K compaction line instead of appearing stuck at 38%-40%.
 */
export function resolveContextGaugeMetrics(data: ContextBreakdown | undefined): ContextGaugeMetrics {
  if (!data || !Number.isFinite(data.windowTokens) || data.windowTokens <= 0) {
    return {
      meterWindowTokens: 0,
      share: 0,
      percent: 0,
      tone: 'quiet',
      thresholdTokens: null,
      thresholdPct: null,
      isSoftCapped: false,
      supportsExtendedContext: false,
    };
  }
  const meterWindowTokens =
    typeof data.effectiveAutoCompactWindow === 'number' && data.effectiveAutoCompactWindow > 0
      ? data.effectiveAutoCompactWindow
      : data.windowTokens;
  const share = Math.min(1, Math.max(0, data.usedTokens / meterWindowTokens));
  const percent = Math.round(share * 100);
  const tone: 'quiet' | 'warning' | 'danger' = percent >= 85 ? 'danger' : percent >= 65 ? 'warning' : 'quiet';
  const thresholdTokens =
    typeof data.autoCompactAtTokens === 'number' &&
    data.autoCompactAtTokens > 0 &&
    data.autoCompactAtTokens < meterWindowTokens
      ? data.autoCompactAtTokens
      : null;
  const thresholdPct =
    thresholdTokens !== null ? Math.min(100, Math.max(0, (thresholdTokens / meterWindowTokens) * 100)) : null;
  return {
    meterWindowTokens,
    share,
    percent,
    tone,
    thresholdTokens,
    thresholdPct,
    isSoftCapped: data.windowTokens > meterWindowTokens,
    supportsExtendedContext:
      data.windowTokens > EXTENDED_CONTEXT_SOFT_CAP ||
      data.windowTokens > meterWindowTokens ||
      (data.allowExtendedContextWindow === true && data.windowTokens > LEGACY_EXTENDED_CONTEXT_SOFT_CAP),
  };
}

/**
 * Resolves the reported context residual beyond static persisted estimates (tool calls/results,
 * in-flight turn state, and native harness history), with a fallback for older remote hosts.
 */
export function resolveContextRuntimeTokens(data: ContextBreakdown): number {
  const explicit = data.categories.runtime;
  if (typeof explicit === 'number' && Number.isFinite(explicit) && explicit >= 0) {
    return explicit;
  }
  if (!data.estimated) {
    const baseSum =
      data.categories.system +
      data.categories.memory +
      data.categories.tools +
      data.categories.skills +
      data.categories.messages;
    return Math.max(0, data.usedTokens - baseSum);
  }
  return 0;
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
  const { t } = usePreferences();
  const remote = useRemoteContext();
  let wrapRef: HTMLDivElement | undefined;
  const [open, setOpen] = createSignal(false);
  const compactAction = createHostAction();
  const extendedAction = createHostAction();
  const preCompactAction = createHostAction();
  const [compactedNote, setCompactedNote] = createSignal<string>();

  const closePopover = () => {
    setOpen(false);
    compactAction.clearError();
    extendedAction.clearError();
    preCompactAction.clearError();
  };

  createKeyedEffect(
    () => `${props.botId}:${props.sessionId ?? ''}`,
    () => {
      setOpen(false);
      setCompactedNote(undefined);
      compactAction.clearError();
      extendedAction.clearError();
      preCompactAction.clearError();
    },
    { skipInitial: true },
  );

  const onPointerDown = (event: PointerEvent) => {
    if (!open()) return;
    if (wrapRef && !wrapRef.contains(event.target as Node)) closePopover();
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (open() && event.key === 'Escape') {
      event.preventDefault();
      closePopover();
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
  const canTogglePreCompact = () => !remote.isRemote();
  const desktopSettings = createHostQuery<DesktopSettingsData>(
    'settings.get',
    () => (open() && canTogglePreCompact() ? {} : undefined),
    true,
  );

  const metrics = createMemo(() => resolveContextGaugeMetrics(context.data()));
  const share = () => metrics().share;
  const percent = () => metrics().percent;
  const tone = () => metrics().tone;
  const canToggleExtended = () => !remote.isRemote() || remote.canManage();

  function toggleBackgroundPreCompaction(backgroundPreCompaction: boolean) {
    const current = desktopSettings.data();
    if (!current || props.disabled || preCompactAction.pending() || !canTogglePreCompact()) return;
    void preCompactAction.execute(
      () =>
        invoke('settings.updateBehavior', {
          expectedVersion: current.version,
          behavior: {
            keepRunningInBackground: current.behavior?.keepRunningInBackground ?? true,
            preventSleepDuringRuns: current.behavior?.preventSleepDuringRuns ?? true,
            remoteChatContentEnabled: current.behavior?.remoteChatContentEnabled ?? false,
            sshEnabled: current.behavior?.sshEnabled ?? true,
            statusIslandEnabled: current.behavior?.statusIslandEnabled ?? true,
            statusIslandQuietOnFocusedRoute: current.behavior?.statusIslandQuietOnFocusedRoute ?? true,
            idleSessionAutoArchive: current.behavior?.idleSessionAutoArchive ?? true,
            backgroundPreCompaction,
          },
        }),
      () => {
        desktopSettings.refresh();
        refreshHostViews();
      },
    );
  }

  const radius = 7.5;
  const circumference = 2 * Math.PI * radius;
  const dashOffset = () => circumference * (1 - share());

  function toggleExtendedContext(allowExtendedContextWindow: boolean) {
    if (props.disabled || extendedAction.pending() || !canToggleExtended()) return;
    void extendedAction.execute(
      async () => {
        const bot = await invoke<Bot>('bots.get', { id: props.botId });
        // In remote mode, omit projected/redacted name & role so host preserves existing instructions verbatim.
        if (remote.isRemote()) {
          return invoke('bots.save', {
            id: bot.id,
            ...(typeof bot.version === 'number' ? { expectedVersion: bot.version } : {}),
            allowExtendedContextWindow,
          });
        }
        return invoke('bots.save', {
          id: bot.id,
          expectedVersion: bot.version,
          name: bot.name,
          role: bot.role,
          allowExtendedContextWindow,
        });
      },
      () => {
        refreshHostViews();
      },
    );
  }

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
        aria-label={t('desktop.bots.contextUsage', { p0: percent() })}
        title={
          context.data()
            ? `${t('desktop.bots.context')}: ${formatCompactTokens(context.data()!.usedTokens)} / ${formatCompactTokens(metrics().meterWindowTokens)} (${percent()}%)${
                metrics().thresholdTokens !== null
                  ? ` · ${t('desktop.bots.autoCompactAt', { tokens: formatCompactTokens(metrics().thresholdTokens!) })}`
                  : ''
              }`
            : t('desktop.bots.contextUsage2')
        }
        onClick={() => (open() ? closePopover() : setOpen(true))}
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
        <div role="dialog" aria-label={t('desktop.bots.contextWindow')} class="action-popover context-popover">
          <Show when={context.data()} fallback={<p class="muted">{t('desktop.bots.calculatingContext')}</p>}>
            {(info) => {
              const m = () => metrics();
              const total = () => Math.max(1, m().meterWindowTokens || info().windowTokens);
              const cat = () => info().categories;
              const runtime = () => resolveContextRuntimeTokens(info());
              const catSum = () =>
                cat().system + cat().memory + cat().tools + cat().skills + cat().messages + runtime();
              const barDenom = () => Math.max(total(), catSum());
              const segPct = (tokens: number) => `${Math.max(0, (tokens / barDenom()) * 100).toFixed(2)}%`;
              const isLiveReported = () => !info().estimated && info().reportedSource === 'live_run';
              const canCompact = () =>
                info().messageCount >= 2 || (info().messageCount >= 1 && !info().estimated && runtime() > 0);
              return (
                <div class="context-popover-body">
                  <div class="context-popover-head">
                    <strong>{t('desktop.bots.contextWindow')}</strong>
                    <span class={`context-pct tone-${m().tone}`}>{m().percent}%</span>
                  </div>
                  <div class="muted context-tokens-line">
                    <span
                      title={
                        info().estimated
                          ? undefined
                          : isLiveReported()
                            ? t('desktop.bots.reportedLiveHint')
                            : t('desktop.bots.reportedLastRunHint')
                      }
                    >
                      {formatCompactTokens(info().usedTokens)} / {formatCompactTokens(total())}
                      {' · '}
                      {info().estimated
                        ? t('desktop.bots.estimated')
                        : isLiveReported()
                          ? t('desktop.bots.reportedLive')
                          : t('desktop.bots.reported')}
                    </span>
                    <Show when={m().thresholdTokens !== null}>
                      <span class="context-auto-compact-note">
                        {t('desktop.bots.autoCompactAt', { tokens: formatCompactTokens(m().thresholdTokens!) })}
                      </span>
                    </Show>
                  </div>
                  <div
                    class="context-bar-wrap"
                    title={
                      m().thresholdTokens !== null
                        ? t('desktop.bots.autoCompactAt', { tokens: formatCompactTokens(m().thresholdTokens!) })
                        : undefined
                    }
                  >
                    <div class="context-bar" aria-hidden="true">
                      <span class="ctx-seg ctx-system" style={{ width: segPct(cat().system) }} />
                      <span class="ctx-seg ctx-memory" style={{ width: segPct(cat().memory) }} />
                      <span class="ctx-seg ctx-tools" style={{ width: segPct(cat().tools + cat().skills) }} />
                      <span class="ctx-seg ctx-messages" style={{ width: segPct(cat().messages) }} />
                      <Show when={runtime() > 0}>
                        <span
                          class="ctx-seg ctx-runtime"
                          data-testid="context-seg-runtime"
                          style={{ width: segPct(runtime()) }}
                        />
                      </Show>
                    </div>
                    <Show when={m().thresholdPct !== null}>
                      <span
                        class="context-bar-threshold"
                        data-testid="context-auto-compact-threshold"
                        style={{ left: `${m().thresholdPct!.toFixed(2)}%` }}
                        aria-hidden="true"
                      />
                    </Show>
                  </div>
                  <dl class="context-legend">
                    <div>
                      <dt>
                        <i class="ctx-dot ctx-system" />
                        {t('desktop.bots.systemRules')}
                      </dt>
                      <dd>{formatCompactTokens(cat().system)}</dd>
                    </div>
                    <div>
                      <dt>
                        <i class="ctx-dot ctx-memory" />
                        {t('desktop.bots.memory')}
                      </dt>
                      <dd>{formatCompactTokens(cat().memory)}</dd>
                    </div>
                    <div>
                      <dt>
                        <i class="ctx-dot ctx-tools" />
                        {t('desktop.bots.toolsSkills')}
                      </dt>
                      <dd>{formatCompactTokens(cat().tools + cat().skills)}</dd>
                    </div>
                    <div>
                      <dt>
                        <i class="ctx-dot ctx-messages" />
                        {t('desktop.bots.messages')}
                      </dt>
                      <dd>{formatCompactTokens(cat().messages)}</dd>
                    </div>
                    <Show when={runtime() > 0}>
                      <div data-testid="context-legend-runtime">
                        <dt>
                          <i class="ctx-dot ctx-runtime" />
                          {t('desktop.bots.toolRuntimeContext')}
                        </dt>
                        <dd>{formatCompactTokens(runtime())}</dd>
                      </div>
                    </Show>
                  </dl>
                  <Show when={info().lastCompaction}>
                    {(last) => (
                      <p class="muted context-compaction-note">
                        {t('desktop.bots.lastCompacted')} {formatCompactTokens(last().beforeTokens)} →{' '}
                        {formatCompactTokens(last().afterTokens)}
                      </p>
                    )}
                  </Show>
                  <Show when={compactedNote()}>
                    {(note) => (
                      <p class="context-compaction-ok">
                        {t('desktop.bots.compacted')} {note()}
                      </p>
                    )}
                  </Show>
                  <Show when={info().preCompactionReady}>
                    <p class="context-compaction-ok" data-testid="context-precompaction-ready">
                      {t('desktop.bots.backgroundPreCompactionReady')}
                    </p>
                  </Show>
                  <Show when={m().supportsExtendedContext && canToggleExtended()}>
                    <div class="context-extended-row" data-testid="context-popover-extended-toggle">
                      <span class="context-extended-label" title={t('desktop.bots.extendedContextHint')}>
                        <span>{t('desktop.bots.extendedContext')}</span>
                        <span class="muted context-extended-max">{formatCompactTokens(info().windowTokens)}</span>
                      </span>
                      <SwitchControl
                        checked={info().allowExtendedContextWindow === true}
                        disabled={props.disabled || extendedAction.pending()}
                        label={t('desktop.bots.extendedContext')}
                        onChange={toggleExtendedContext}
                      />
                    </div>
                  </Show>
                  <Show when={canTogglePreCompact() && desktopSettings.data()}>
                    {(settings) => (
                      <div class="context-extended-row" data-testid="context-popover-precompact-toggle">
                        <span
                          class="context-extended-label"
                          title={t('desktop.settingsGeneral.backgroundPreCompactionDesc')}
                        >
                          <span>{t('desktop.settingsGeneral.backgroundPreCompaction')}</span>
                        </span>
                        <SwitchControl
                          checked={settings().behavior?.backgroundPreCompaction === true}
                          disabled={props.disabled || preCompactAction.pending()}
                          label={t('desktop.settingsGeneral.backgroundPreCompaction')}
                          onChange={toggleBackgroundPreCompaction}
                        />
                      </div>
                    )}
                  </Show>
                  <ErrorNotice error={compactAction.error() ?? extendedAction.error() ?? preCompactAction.error()} />
                  <div class="context-popover-actions">
                    <Action
                      disabled={
                        !props.sessionId || props.busy || props.disabled || compactAction.pending() || !canCompact()
                      }
                      onClick={compact}
                    >
                      {compactAction.pending() ? t('desktop.bots.compacting') : t('desktop.bots.compact')}
                    </Action>
                    <Action
                      disabled={props.disabled}
                      onClick={() => {
                        closePopover();
                        props.onNewConversation();
                      }}
                    >
                      {t('desktop.bots.newChat')}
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
