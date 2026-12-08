import {
  cadenceToRhythm,
  rhythmToCadence,
  type BotNotificationLevel,
  type ProactiveAuditLogPublic,
  type ProactiveConfigPublic,
  type ProactiveOpenLoop,
  type ProactiveRhythm,
} from '@tidehand/remote-protocol';
import { createEffect, createSignal, For, Show } from 'solid-js';
import { createHostAction, createHostQuery, invoke, refreshHostViews } from '../../app/host';
import { useRemoteContext } from '../../app/remote-context';
import { usePreferences } from '../../i18n/preferences';
import { Icon } from '../../ui/icons';
import { ErrorNotice, Loading, SwitchControl, timestamp } from '../../ui/live';
import { SelectMenu } from '../../ui/SelectMenu';

/**
 * In-inspector drill-down subpage for configuring a BOT's Initiative (Proactive Presence):
 * rhythm, warm-bootstrapped focus items, auto-captured open loops, delivery guardrails,
 * and 7-day transparent activity log.
 */
export function ProactiveCheckinSubpage(props: {
  botId: string;
  archived: boolean;
  notificationLevel?: BotNotificationLevel;
}) {
  const { t, language } = usePreferences();
  const remote = useRemoteContext();
  const config = createHostQuery<ProactiveConfigPublic>('proactive.getConfig', () => ({ botId: props.botId }), true);
  const audits = createHostQuery<ProactiveAuditLogPublic[]>(
    'proactive.listAuditLogs',
    () => ({ botId: props.botId, limit: 25 }),
    true,
  );
  const action = createHostAction();
  const [newItemText, setNewItemText] = createSignal('');

  const presenceActionsSupported = () => {
    if (!remote.isRemote()) return true;
    const host = remote.activeHost() as { capabilities?: readonly string[] } | undefined;
    return Array.isArray(host?.capabilities) && host.capabilities.includes('proactive-presence-v1');
  };

  // Poll gently while warm bootstrap is running so generated suggestions appear automatically.
  createEffect(
    () => {
      const cfg = config.data();
      return Boolean(cfg && (cfg.readinessState === 'bootstrapping' || cfg.bootstrapStatus === 'running'));
    },
    (running) => {
      if (!running) return;
      let ticks = 0;
      const timer = window.setInterval(() => {
        ticks += 1;
        config.refresh();
        audits.refresh();
        if (ticks >= 15) {
          window.clearInterval(timer);
        }
      }, 2500);
      return () => window.clearInterval(timer);
    },
  );

  function refreshAll() {
    config.refresh();
    audits.refresh();
    refreshHostViews();
  }

  function saveConfig(patch: Record<string, unknown>) {
    const current = config.data();
    if (!current || props.archived) return;
    void action.execute(
      () =>
        invoke('proactive.saveConfig', {
          botId: props.botId,
          expectedVersion: current.version,
          ...patch,
        }),
      refreshAll,
    );
  }

  function addChecklistItem(event: Event) {
    event.preventDefault();
    const trimmed = newItemText().trim();
    const current = config.data();
    if (!trimmed || !current || props.archived || current.checklistItems.length >= 20) return;
    const now = Date.now();
    const nextItems = [
      ...current.checklistItems,
      { id: `chk_${now}`, text: trimmed, enabled: true, origin: 'user' as const, createdAt: now, updatedAt: now },
    ];
    setNewItemText('');
    saveConfig({ checklistItems: nextItems });
  }

  function toggleChecklistItem(itemId: string, enabled: boolean) {
    const current = config.data();
    if (!current || props.archived) return;
    saveConfig({
      checklistItems: current.checklistItems.map((item) => (item.id === itemId ? { ...item, enabled } : item)),
    });
  }

  function removeChecklistItem(itemId: string) {
    const current = config.data();
    if (!current || props.archived) return;
    saveConfig({
      checklistItems: current.checklistItems.filter((item) => item.id !== itemId),
    });
  }

  function manageLoop(loopId: string, loopAction: 'dismiss' | 'promote') {
    const current = config.data();
    if (props.archived || action.pending() || !presenceActionsSupported()) return;
    void action.execute(
      () =>
        invoke('proactive.manageLoop', {
          botId: props.botId,
          ...(current ? { expectedVersion: current.version } : {}),
          loopId,
          action: loopAction,
        }),
      refreshAll,
    );
  }

  function updateNotificationLevel(raw: string) {
    if (props.archived) return;
    void action.execute(
      () =>
        invoke('bots.setNotificationLevel', {
          botId: props.botId,
          level: raw === 'inherit' ? null : raw,
        }),
      () => refreshHostViews(),
    );
  }

  function runCheckNow() {
    if (props.archived || action.pending()) return;
    void action.execute(() => invoke('proactive.runCheckNow', { botId: props.botId }), refreshAll);
  }

  function triggerBootstrap() {
    if (props.archived || action.pending() || !presenceActionsSupported()) return;
    void action.execute(() => invoke('proactive.bootstrapNow', { botId: props.botId }), refreshAll);
  }

  function activeOpenLoops(cfg: ProactiveConfigPublic): ProactiveOpenLoop[] {
    return (cfg.openLoops ?? []).filter((loop) => loop.status === 'open');
  }

  function hasAnyFocus(cfg: ProactiveConfigPublic): boolean {
    return cfg.checklistItems.some((item) => item.enabled) || activeOpenLoops(cfg).length > 0;
  }

  function effectiveRhythm(cfg: ProactiveConfigPublic): ProactiveRhythm {
    return cfg.rhythm ?? cadenceToRhythm(cfg.cadence);
  }

  function readinessLabel(cfg: ProactiveConfigPublic): { text: string; tone: 'active' | 'warning' | 'muted' } {
    const state = cfg.readinessState;
    if (!cfg.enabled || state === 'off') {
      return { text: t('desktop.operations.proactiveOff'), tone: 'muted' };
    }
    if (state === 'bootstrapping' || cfg.bootstrapStatus === 'running') {
      return { text: t('desktop.operations.proactiveSuggesting'), tone: 'muted' };
    }
    if (state === 'waiting_for_focus' || !hasAnyFocus(cfg)) {
      return { text: t('desktop.operations.proactiveWaitingForFocus'), tone: 'warning' };
    }
    if (state === 'paused_budget') {
      return { text: t('desktop.operations.proactivePausedBudget'), tone: 'warning' };
    }
    if (state === 'paused_cap') {
      return { text: t('desktop.operations.proactivePausedCap'), tone: 'muted' };
    }
    if (state === 'quiet_hours') {
      return { text: t('desktop.operations.proactiveQuietHoursState'), tone: 'muted' };
    }
    return { text: t('desktop.operations.proactiveStateActive'), tone: 'active' };
  }

  function outcomeLabel(outcome: ProactiveAuditLogPublic['outcome']): string {
    switch (outcome) {
      case 'silent':
        return t('desktop.operations.proactiveAuditSilent');
      case 'emitted':
        return t('desktop.operations.proactiveAuditEmitted');
      case 'queued_briefing':
        return t('desktop.operations.proactiveAuditQueuedBriefing');
      case 'bootstrapped':
        return t('desktop.operations.proactiveAuditBootstrapped');
      case 'deferred_quiet_hours':
        return t('desktop.operations.proactiveAuditDeferred');
      case 'failed':
        return t('desktop.operations.proactiveAuditFailed');
      default:
        return t('desktop.operations.proactiveAuditSkipped');
    }
  }

  return (
    <div class="proactive-subpage">
      <Loading active={config.loading()} />
      <ErrorNotice error={config.error() ?? action.error()} onRetry={config.refresh} />

      <Show when={config.data()}>
        {(cfg) => {
          const isBootstrapping = () => cfg().readinessState === 'bootstrapping' || cfg().bootstrapStatus === 'running';
          const openLoops = () => activeOpenLoops(cfg());
          const statusInfo = () => readinessLabel(cfg());
          const showWaitingNotice = () => cfg().enabled && !isBootstrapping() && !hasAnyFocus(cfg());
          const showBootstrapFailed = () => cfg().enabled && cfg().bootstrapStatus === 'failed' && !hasAnyFocus(cfg());

          return (
            <>
              <section class="detail-section inspector-calm-section">
                <div class="detail-section-head">
                  <h3>{t('desktop.operations.proactiveCheckin')}</h3>
                  <Show
                    when={
                      !props.archived &&
                      !(showWaitingNotice() || showBootstrapFailed()) &&
                      (hasAnyFocus(cfg()) || presenceActionsSupported())
                    }
                  >
                    <button
                      type="button"
                      class="proactive-run-now-btn"
                      disabled={action.pending() || isBootstrapping()}
                      onClick={() => (hasAnyFocus(cfg()) ? runCheckNow() : triggerBootstrap())}
                    >
                      <Icon name={hasAnyFocus(cfg()) ? 'play' : 'sparkles'} />
                      <span>
                        {isBootstrapping()
                          ? t('desktop.operations.proactiveSuggesting')
                          : hasAnyFocus(cfg())
                            ? t('desktop.operations.proactiveRunNow')
                            : t('desktop.operations.proactiveSuggestFocus')}
                      </span>
                    </button>
                  </Show>
                </div>
                <div class="inspector-calm-list">
                  <div class="inspector-setting-row">
                    <span class="inspector-setting-label">{t('desktop.operations.proactiveEnabled')}</span>
                    <div class="inspector-setting-control">
                      <SwitchControl
                        checked={cfg().enabled}
                        disabled={props.archived || action.pending()}
                        label={t('desktop.operations.proactiveEnabled')}
                        onChange={(enabled) => saveConfig({ enabled })}
                      />
                    </div>
                  </div>
                  <div class="inspector-setting-row">
                    <span class="inspector-setting-label">{t('desktop.operations.proactiveCadence')}</span>
                    <div class="inspector-setting-control">
                      <SelectMenu
                        variant="compact"
                        align="end"
                        value={effectiveRhythm(cfg())}
                        disabled={props.archived || action.pending()}
                        ariaLabel={t('desktop.operations.proactiveCadence')}
                        options={[
                          { value: 'light', label: t('desktop.operations.proactiveRhythmLight') },
                          { value: 'balanced', label: t('desktop.operations.proactiveRhythmBalanced') },
                          { value: 'frequent', label: t('desktop.operations.proactiveRhythmFrequent') },
                        ]}
                        onChange={(value) => {
                          const nextRhythm = value as ProactiveRhythm;
                          saveConfig({ rhythm: nextRhythm, cadence: rhythmToCadence(nextRhythm) });
                        }}
                      />
                    </div>
                  </div>
                </div>

                <Show when={cfg().enabled}>
                  <div class="proactive-status-strip">
                    <span class="proactive-status-dot" data-tone={statusInfo().tone} aria-hidden="true" />
                    <span class="proactive-status-text">{statusInfo().text}</span>
                    <Show when={cfg().nextCheckAt && statusInfo().tone === 'active'}>
                      <span class="proactive-status-sep" aria-hidden="true">
                        ·
                      </span>
                      <span class="proactive-status-next">
                        {t('desktop.operations.proactiveNextWake', {
                          time: timestamp(cfg().nextCheckAt!, language()),
                        })}
                      </span>
                    </Show>
                  </div>
                </Show>

                <Show when={showBootstrapFailed() || showWaitingNotice()}>
                  <div class="proactive-notice-card">
                    <p class="proactive-notice-copy">
                      {showBootstrapFailed()
                        ? t('desktop.operations.proactiveBootstrapFailedNote')
                        : t('desktop.operations.proactiveWaitingForFocusNote')}
                    </p>
                    <Show when={!props.archived && presenceActionsSupported()}>
                      <button
                        type="button"
                        class="proactive-notice-action"
                        disabled={action.pending() || isBootstrapping()}
                        onClick={triggerBootstrap}
                      >
                        <Icon name="sparkles" />
                        <span>
                          {showBootstrapFailed()
                            ? t('desktop.operations.proactiveRetryBootstrap')
                            : t('desktop.operations.proactiveSuggestFocus')}
                        </span>
                      </button>
                    </Show>
                  </div>
                </Show>
              </section>

              <section class="detail-section inspector-calm-section">
                <div class="detail-section-head">
                  <h3>{t('desktop.operations.proactiveChecklist')}</h3>
                  <Show when={!props.archived && hasAnyFocus(cfg()) && presenceActionsSupported()}>
                    <button
                      type="button"
                      class="proactive-run-now-btn"
                      disabled={action.pending() || isBootstrapping()}
                      onClick={triggerBootstrap}
                    >
                      <Icon name="sparkles" />
                      <span>{t('desktop.operations.proactiveSuggestFocus')}</span>
                    </button>
                  </Show>
                </div>
                <Show
                  when={cfg().checklistItems.length > 0}
                  fallback={<p class="muted proactive-empty-note">{t('desktop.operations.proactiveChecklistEmpty')}</p>}
                >
                  <div class="inspector-calm-list">
                    <For each={cfg().checklistItems}>
                      {(item) => (
                        <div class="proactive-checklist-row">
                          <label class="proactive-checklist-toggle">
                            <input
                              type="checkbox"
                              checked={item.enabled}
                              disabled={props.archived || action.pending()}
                              onChange={(e) => toggleChecklistItem(item.id, e.currentTarget.checked)}
                            />
                            <span class="proactive-checklist-copy">
                              <span class={item.enabled ? '' : 'is-disabled'}>{item.text}</span>
                              <Show when={item.origin === 'bootstrap' || item.origin === 'promoted'}>
                                <span class="proactive-origin-meta">
                                  {item.origin === 'bootstrap'
                                    ? t('desktop.operations.proactiveOriginSuggested')
                                    : t('desktop.operations.proactiveOriginPromoted')}
                                </span>
                              </Show>
                            </span>
                          </label>
                          <Show when={!props.archived}>
                            <button
                              type="button"
                              class="icon-button proactive-row-remove"
                              aria-label={t('common.action.delete')}
                              disabled={action.pending()}
                              onClick={() => removeChecklistItem(item.id)}
                            >
                              <Icon name="trash" />
                            </button>
                          </Show>
                        </div>
                      )}
                    </For>
                  </div>
                </Show>
                <Show when={!props.archived}>
                  <form class="proactive-checklist-form" onSubmit={addChecklistItem}>
                    <input
                      type="text"
                      value={newItemText()}
                      placeholder={t('desktop.operations.proactiveChecklistPlaceholder')}
                      maxlength={400}
                      disabled={cfg().checklistItems.length >= 20 || action.pending()}
                      onInput={(e) => setNewItemText(e.currentTarget.value)}
                    />
                    <button
                      type="submit"
                      class="proactive-add-btn"
                      disabled={!newItemText().trim() || cfg().checklistItems.length >= 20 || action.pending()}
                    >
                      {t('desktop.operations.proactiveChecklistAdd')}
                    </button>
                  </form>
                </Show>

                <Show when={openLoops().length > 0}>
                  <div class="proactive-loops-block">
                    <h4 class="proactive-subhead">{t('desktop.operations.proactiveOpenLoops')}</h4>
                    <div class="inspector-calm-list">
                      <For each={openLoops()}>
                        {(loop) => (
                          <div class="proactive-loop-row">
                            <div class="proactive-loop-copy">
                              <span class="proactive-loop-title">{loop.title}</span>
                              <span class="proactive-loop-meta">
                                {t('desktop.operations.proactiveOpenLoopsRevisit', {
                                  time: timestamp(loop.revisitAt, language()),
                                })}
                              </span>
                            </div>
                            <Show when={!props.archived && presenceActionsSupported()}>
                              <div class="proactive-loop-actions">
                                <button
                                  type="button"
                                  class="proactive-loop-btn"
                                  disabled={action.pending()}
                                  onClick={() => manageLoop(loop.id, 'promote')}
                                >
                                  {t('desktop.operations.proactivePromoteLoop')}
                                </button>
                                <button
                                  type="button"
                                  class="proactive-loop-btn"
                                  disabled={action.pending()}
                                  onClick={() => manageLoop(loop.id, 'dismiss')}
                                >
                                  {t('desktop.operations.proactiveDismissLoop')}
                                </button>
                              </div>
                            </Show>
                          </div>
                        )}
                      </For>
                    </div>
                  </div>
                </Show>
              </section>

              <section class="detail-section inspector-calm-section">
                <h3>{t('desktop.operations.proactiveGuardrails')}</h3>
                <div class="inspector-calm-list">
                  <div class="inspector-setting-row">
                    <span class="inspector-setting-label">{t('desktop.operations.proactiveAutoCaptureLoops')}</span>
                    <div class="inspector-setting-control">
                      <SwitchControl
                        checked={cfg().autoCaptureLoops !== false}
                        disabled={props.archived || action.pending()}
                        label={t('desktop.operations.proactiveAutoCaptureLoops')}
                        onChange={(autoCaptureLoops) => saveConfig({ autoCaptureLoops })}
                      />
                    </div>
                  </div>
                  <div class="inspector-setting-row">
                    <span class="inspector-setting-label">{t('desktop.operations.proactiveNotificationLevel')}</span>
                    <div class="inspector-setting-control">
                      <SelectMenu
                        variant="compact"
                        align="end"
                        value={props.notificationLevel ?? 'inherit'}
                        disabled={props.archived || action.pending()}
                        ariaLabel={t('desktop.operations.proactiveNotificationLevel')}
                        options={[
                          { value: 'inherit', label: t('desktop.operations.proactiveNotifyInherit') },
                          { value: 'all', label: t('desktop.operations.proactiveNotifyAll') },
                          { value: 'needs_me', label: t('desktop.operations.proactiveNotifyNeedsMe') },
                          { value: 'muted', label: t('desktop.operations.proactiveNotifyMuted') },
                        ]}
                        onChange={(value) => updateNotificationLevel(value)}
                      />
                    </div>
                  </div>
                  <div class="inspector-setting-row">
                    <span class="inspector-setting-label">{t('desktop.operations.proactiveDailyCap')}</span>
                    <div class="inspector-setting-control">
                      <span class="proactive-metric-pill">
                        {cfg().todayNotificationCount ?? 0} / {cfg().dailyNotificationCap}
                      </span>
                      <SelectMenu
                        variant="compact"
                        align="end"
                        value={String(cfg().dailyNotificationCap)}
                        disabled={props.archived || action.pending()}
                        ariaLabel={t('desktop.operations.proactiveDailyCap')}
                        options={[
                          { value: '3', label: '3' },
                          { value: '5', label: '5' },
                          { value: '10', label: '10' },
                          { value: '20', label: '20' },
                        ]}
                        onChange={(value) => saveConfig({ dailyNotificationCap: Number(value) })}
                      />
                    </div>
                  </div>
                  <div class="inspector-setting-row">
                    <span class="inspector-setting-label">{t('desktop.operations.proactiveDailyBudget')}</span>
                    <div class="inspector-setting-control">
                      <span class="proactive-metric-pill">
                        {Math.round((cfg().dailyTokensUsed ?? 0) / 1000)}k / {Math.round(cfg().dailyTokenBudget / 1000)}
                        k
                      </span>
                      <SelectMenu
                        variant="compact"
                        align="end"
                        value={String(cfg().dailyTokenBudget)}
                        disabled={props.archived || action.pending()}
                        ariaLabel={t('desktop.operations.proactiveDailyBudget')}
                        options={[
                          { value: '50000', label: '50k' },
                          { value: '200000', label: '200k' },
                          { value: '500000', label: '500k' },
                          { value: '1000000', label: '1M' },
                        ]}
                        onChange={(value) => saveConfig({ dailyTokenBudget: Number(value) })}
                      />
                    </div>
                  </div>
                </div>
              </section>

              <section class="detail-section inspector-calm-section">
                <h3>{t('desktop.operations.proactiveAuditLogs')}</h3>
                <Show
                  when={(audits.data() ?? []).length > 0}
                  fallback={<p class="muted proactive-empty-note">{t('desktop.operations.proactiveAuditEmpty')}</p>}
                >
                  <div class="proactive-audit-list">
                    <For each={audits.data() ?? []}>
                      {(log) => (
                        <div class="proactive-audit-row" data-outcome={log.outcome}>
                          <div class="proactive-audit-top">
                            <span class="proactive-audit-outcome">{outcomeLabel(log.outcome)}</span>
                            <span class="proactive-audit-time">{timestamp(log.createdAt, language())}</span>
                          </div>
                          <Show when={log.innerNote || log.reason}>
                            <p class="proactive-audit-reason">{log.innerNote || log.reason}</p>
                          </Show>
                          <Show when={log.dataSources.length > 0 || log.tokensUsed > 0}>
                            <div class="proactive-audit-meta">
                              <Show when={log.dataSources.length > 0}>
                                <span>{log.dataSources.join(' · ')}</span>
                              </Show>
                              <Show when={log.tokensUsed > 0}>
                                <span>{log.tokensUsed.toLocaleString()} tok</span>
                              </Show>
                            </div>
                          </Show>
                        </div>
                      )}
                    </For>
                  </div>
                </Show>
              </section>
            </>
          );
        }}
      </Show>
    </div>
  );
}
