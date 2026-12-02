import type {
  BotNotificationLevel,
  ProactiveAuditLogPublic,
  ProactiveCadence,
  ProactiveConfigPublic,
  QuietHoursConfig,
} from '@tidehand/remote-protocol';
import { createSignal, For, Show } from 'solid-js';
import { createHostAction, createHostQuery, invoke, refreshHostViews } from '../../app/host';
import { usePreferences } from '../../i18n/preferences';
import { Icon } from '../../ui/icons';
import { ErrorNotice, Loading, SwitchControl, timestamp } from '../../ui/live';
import { SelectMenu } from '../../ui/SelectMenu';

type ProactiveConfigView = ProactiveConfigPublic & {
  dailyTokensUsed?: number;
  todayNotificationCount?: number;
  effectiveQuietHours?: QuietHoursConfig;
};

/**
 * In-inspector drill-down subpage for configuring a BOT's Proactive Check-in (Heartbeat),
 * checklist items, notification level, budget guardrails, and 7-day transparent audit log.
 */
export function ProactiveCheckinSubpage(props: {
  botId: string;
  archived: boolean;
  notificationLevel?: BotNotificationLevel;
}) {
  const { t, language } = usePreferences();
  const config = createHostQuery<ProactiveConfigView>('proactive.getConfig', () => ({ botId: props.botId }), true);
  const audits = createHostQuery<ProactiveAuditLogPublic[]>(
    'proactive.listAuditLogs',
    () => ({ botId: props.botId, limit: 20 }),
    true,
  );
  const action = createHostAction();
  const [newItemText, setNewItemText] = createSignal('');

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
      () => {
        config.refresh();
        refreshHostViews();
      },
    );
  }

  function addChecklistItem(event: Event) {
    event.preventDefault();
    const trimmed = newItemText().trim();
    const current = config.data();
    if (!trimmed || !current || props.archived) return;
    const nextItems = [
      ...current.checklistItems,
      { id: `chk_${Date.now()}`, text: trimmed, enabled: true, updatedAt: Date.now() },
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
    void action.execute(
      () => invoke('proactive.runCheckNow', { botId: props.botId }),
      () => {
        audits.refresh();
        refreshHostViews();
      },
    );
  }

  function outcomeLabel(outcome: ProactiveAuditLogPublic['outcome']): string {
    switch (outcome) {
      case 'silent':
        return t('desktop.operations.proactiveAuditSilent');
      case 'emitted':
        return t('desktop.operations.proactiveAuditEmitted');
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
        {(cfg) => (
          <>
            <section class="detail-section inspector-calm-section">
              <div class="detail-section-head">
                <h3>{t('desktop.operations.proactiveCheckin')}</h3>
                <Show when={!props.archived && cfg().checklistItems.some((item) => item.enabled)}>
                  <button type="button" class="proactive-run-now-btn" disabled={action.pending()} onClick={runCheckNow}>
                    <Icon name="play" />
                    <span>{t('desktop.operations.proactiveRunNow')}</span>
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
                      value={cfg().cadence}
                      disabled={props.archived || action.pending()}
                      ariaLabel={t('desktop.operations.proactiveCadence')}
                      options={[
                        { value: '1h', label: t('desktop.operations.proactiveCadence1h') },
                        { value: '2h', label: t('desktop.operations.proactiveCadence2h') },
                        { value: '4h', label: t('desktop.operations.proactiveCadence4h') },
                        { value: 'twice_daily', label: t('desktop.operations.proactiveCadenceTwiceDaily') },
                      ]}
                      onChange={(value) => saveConfig({ cadence: value as ProactiveCadence })}
                    />
                  </div>
                </div>
              </div>
            </section>

            <section class="detail-section inspector-calm-section">
              <h3>{t('desktop.operations.proactiveChecklist')}</h3>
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
                          <span class={item.enabled ? '' : 'is-disabled'}>{item.text}</span>
                        </label>
                        <Show when={!props.archived}>
                          <button
                            type="button"
                            class="icon-button proactive-row-remove"
                            aria-label={t('common.action.delete')}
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
                    onInput={(e) => setNewItemText(e.currentTarget.value)}
                  />
                  <button type="submit" class="proactive-add-btn" disabled={!newItemText().trim() || action.pending()}>
                    {t('desktop.operations.proactiveChecklistAdd')}
                  </button>
                </form>
              </Show>
            </section>

            <section class="detail-section inspector-calm-section">
              <h3>{t('desktop.operations.proactiveGuardrails')}</h3>
              <div class="inspector-calm-list">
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
                      {Math.round((cfg().dailyTokensUsed ?? 0) / 1000)}k / {Math.round(cfg().dailyTokenBudget / 1000)}k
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
                        <Show when={log.reason}>
                          <p class="proactive-audit-reason">{log.reason}</p>
                        </Show>
                        <Show when={log.dataSources.length > 0 || log.tokensUsed > 0}>
                          <div class="proactive-audit-meta">
                            <Show when={log.dataSources.length > 0}>
                              <span>{log.dataSources.join(', ')}</span>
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
        )}
      </Show>
    </div>
  );
}
