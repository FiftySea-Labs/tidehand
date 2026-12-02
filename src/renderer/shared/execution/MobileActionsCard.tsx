import {
  buildCalendarIcsContent,
  buildSafeMapsUrl,
  normalizeMobileActionCard,
  type MobileActionCardBlock,
  type MobileHandoffAction,
} from '@tidehand/remote-protocol';
import { createMemo, createSignal, For, Show } from 'solid-js';
import { usePreferences } from '../../i18n/preferences';

/**
 * Graceful Desktop renderer for `kind: 'mobile_actions'` UI blocks (P1-1).
 * Uses semantic CSS tokens exclusively: validates via `normalizeMobileActionCard`,
 * opens web Maps, downloads standard `.ics` files for Calendar events, copies shared
 * text, and clearly marks phone-only reminders.
 */
export function MobileActionsCard(props: { block: MobileActionCardBlock; onNotice?: (text: string) => void }) {
  const { t } = usePreferences();
  const normalized = createMemo(() => normalizeMobileActionCard(props.block));
  const [doneIds, setDoneIds] = createSignal<Record<string, boolean>>({});
  const [localNotice, setLocalNotice] = createSignal<string | null>(null);

  function markDone(actionId: string) {
    setDoneIds((prev) => ({ ...prev, [actionId]: true }));
  }

  function notify(text: string) {
    if (props.onNotice) {
      props.onNotice(text);
      return;
    }
    setLocalNotice(text);
    setTimeout(() => {
      if (localNotice() === text) setLocalNotice(null);
    }, 3500);
  }

  async function handleAction(action: MobileHandoffAction) {
    if (action.kind === 'open_maps') {
      const url = buildSafeMapsUrl(action, 'web');
      window.open(url, '_blank', 'noopener,noreferrer');
      markDone(action.id);
      return;
    }
    if (action.kind === 'add_calendar_event') {
      const ics = buildCalendarIcsContent(action);
      const blob = new Blob([ics], { type: 'text/calendar;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = `${action.title.replace(/[^a-zA-Z0-9\u4e00-\u9fa5_-]+/g, '_').slice(0, 48) || 'event'}.ics`;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      markDone(action.id);
      notify(t('desktop.execution.mobileActionCalendarExported'));
      return;
    }
    if (action.kind === 'share_text') {
      await navigator.clipboard?.writeText(action.text).catch(() => {});
      markDone(action.id);
      notify(t('desktop.execution.mobileActionCopied'));
      return;
    }
    // `schedule_local_reminder` runs natively on TideHand Mobile; copy summary on Desktop.
    const reminderSummary = action.body ? `${action.title} — ${action.body}` : action.title;
    await navigator.clipboard?.writeText(reminderSummary).catch(() => {});
    notify(t('desktop.execution.mobileActionReminderPhoneOnly'));
  }

  function actionSubtitle(action: MobileHandoffAction): string {
    if (action.kind === 'open_maps') return action.query;
    if (action.kind === 'add_calendar_event') {
      return `${action.title} · ${new Date(action.startAt).toLocaleString()}`;
    }
    if (action.kind === 'schedule_local_reminder') {
      return action.delayMinutes
        ? `${action.title} · +${action.delayMinutes}m`
        : `${action.title}${action.triggerAt ? ` · ${new Date(action.triggerAt).toLocaleString()}` : ''}`;
    }
    return action.text.slice(0, 80);
  }

  return (
    <Show when={normalized()}>
      {(safeBlock) => (
        <div class="a2ui-card" data-testid="mobile-actions-card">
          <div class="a2ui-card-head">
            <strong>{safeBlock().title}</strong>
            <Show when={safeBlock().description}>{(desc) => <span class="muted">{desc()}</span>}</Show>
          </div>
          <div class="a2ui-card-body">
            <For each={safeBlock().actions}>
              {(action) => (
                <div
                  class="a2ui-row"
                  style={{ 'justify-content': 'space-between', 'align-items': 'center', gap: '12px' }}
                >
                  <div style={{ display: 'flex', 'flex-direction': 'column', gap: '4px', 'min-width': 0, flex: 1 }}>
                    <span style={{ 'font-weight': '600', 'font-size': '13px' }}>{action.label}</span>
                    <span
                      class="muted"
                      style={{
                        'font-size': '12px',
                        overflow: 'hidden',
                        'text-overflow': 'ellipsis',
                        'white-space': 'nowrap',
                      }}
                    >
                      {actionSubtitle(action)}
                    </span>
                  </div>
                  <button type="button" class="secondary-button" onClick={() => void handleAction(action)}>
                    {doneIds()[action.id]
                      ? t('desktop.execution.mobileActionDone')
                      : action.kind === 'open_maps'
                        ? t('desktop.execution.mobileActionOpenMaps')
                        : action.kind === 'add_calendar_event'
                          ? t('desktop.execution.mobileActionExportIcs')
                          : action.kind === 'share_text'
                            ? t('desktop.execution.mobileActionCopy')
                            : t('desktop.execution.mobileActionPhoneReminder')}
                  </button>
                </div>
              )}
            </For>
            <Show when={localNotice()}>
              {(msg) => (
                <div class="muted" style={{ 'font-size': '12px', 'padding-top': '4px' }}>
                  {msg()}
                </div>
              )}
            </Show>
          </div>
        </div>
      )}
    </Show>
  );
}
