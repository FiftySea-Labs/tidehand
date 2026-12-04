import { createSignal, For, onCleanup, Show } from 'solid-js';
import { createHostAction, createHostQuery, invoke } from '../../app/host';
import {
  APP_SHORTCUT_DEFINITIONS,
  type AppShortcutId,
  eventToShortcutChord,
  findShortcutConflict,
  formatShortcutDisplay,
  resolveShortcutChord,
  type ShortcutOverrides,
  syncShortcutOverrides,
} from '../../app/shortcuts';
import { usePreferences } from '../../i18n/preferences';
import { Action } from '../../ui/components';
import { ErrorNotice, Loading } from '../../ui/live';
import type { DesktopSettingsData } from './DesktopPreferences';

export function ShortcutsSettings(props: { desktop?: boolean }) {
  const { t } = usePreferences();
  const data = createHostQuery<DesktopSettingsData>('settings.get', () => (props.desktop ? {} : undefined), true);
  const action = createHostAction();
  const [recordingId, setRecordingId] = createSignal<AppShortcutId | null>(null);
  const [conflictNotice, setConflictNotice] = createSignal('');

  let activeCleanup: (() => void) | null = null;

  function stopRecording() {
    const cleanup = activeCleanup;
    activeCleanup = null;
    cleanup?.();
    setRecordingId(null);
    delete document.body.dataset.shortcutRecording;
  }

  onCleanup(() => {
    stopRecording();
  });

  function saveShortcuts(next: ShortcutOverrides) {
    setConflictNotice('');
    void action.execute(
      () => invoke<DesktopSettingsData>('settings.updateShortcuts', { shortcuts: next }),
      (saved) => {
        syncShortcutOverrides(saved?.shortcuts ?? next);
        data.refresh();
      },
    );
  }

  function toggleRecording(id: AppShortcutId) {
    if (recordingId() === id) {
      stopRecording();
      return;
    }
    stopRecording();
    setConflictNotice('');
    setRecordingId(id);
    document.body.dataset.shortcutRecording = 'true';

    const onKey = (event: KeyboardEvent) => {
      event.preventDefault();
      event.stopPropagation();
      if (event.key === 'Escape') {
        stopRecording();
        return;
      }
      const chord = eventToShortcutChord(event);
      if (!chord) return;
      const current = { ...(data.data()?.shortcuts ?? {}) };
      const conflict = findShortcutConflict(id, chord, current);
      stopRecording();
      if (conflict) {
        setConflictNotice(t('desktop.settingsGeneral.shortcutConflict', { action: t(conflict.labelKey) }));
        return;
      }
      current[id] = chord;
      saveShortcuts(current);
    };

    window.addEventListener('keydown', onKey, true);
    activeCleanup = () => {
      window.removeEventListener('keydown', onKey, true);
    };
  }

  return (
    <>
      <h2>{t('desktop.base.shortcuts')}</h2>
      <Show when={props.desktop} fallback={<p class="muted">{t('desktop.base.unavailable')}</p>}>
        <Loading active={data.loading()} />
        <ErrorNotice error={data.error() ?? action.error()} onRetry={data.refresh} />
        <Show when={conflictNotice()}>
          {(msg) => (
            <p class="danger-link" role="alert">
              {msg()}
            </p>
          )}
        </Show>
        <Show when={data.data()}>
          {(settings) => (
            <div class="settings-rows" data-setting-target="shortcuts.list">
              <For each={APP_SHORTCUT_DEFINITIONS}>
                {(def) => {
                  const currentChord = () => resolveShortcutChord(def.id, settings().shortcuts ?? {});
                  const isCustomized = () => Object.hasOwn(settings().shortcuts ?? {}, def.id);
                  const isDisabled = () => currentChord() === null;
                  return (
                    <div class="setting-row" data-setting-target={`shortcuts.item.${def.id}`}>
                      <span>{t(def.labelKey)}</span>
                      <div class="live-actions setting-inline-control">
                        <span class="shortcut-key-pill">
                          {recordingId() === def.id
                            ? t('desktop.settingsGeneral.pressShortcut')
                            : formatShortcutDisplay(currentChord(), t)}
                        </span>
                        <Action disabled={action.pending()} onClick={() => toggleRecording(def.id)}>
                          {recordingId() === def.id ? t('common.action.cancel') : t('desktop.settingsGeneral.record')}
                        </Action>
                        <Show when={!isDisabled() && recordingId() !== def.id}>
                          <Action
                            disabled={action.pending()}
                            onClick={() => {
                              const next = { ...(settings().shortcuts ?? {}) };
                              next[def.id] = null;
                              saveShortcuts(next);
                            }}
                          >
                            {t('desktop.settingsGeneral.disableShortcut')}
                          </Action>
                        </Show>
                        <Show when={isCustomized() && recordingId() !== def.id}>
                          <Action
                            disabled={action.pending()}
                            onClick={() => {
                              const next = { ...(settings().shortcuts ?? {}) };
                              delete next[def.id];
                              saveShortcuts(next);
                            }}
                          >
                            {t('desktop.settingsGeneral.reset')}
                          </Action>
                        </Show>
                      </div>
                    </div>
                  );
                }}
              </For>
              <Show when={Object.keys(settings().shortcuts ?? {}).length > 0}>
                <div class="setting-row">
                  <span class="muted">{t('desktop.settingsGeneral.restoreAllDefaultShortcuts')}</span>
                  <Action disabled={action.pending()} onClick={() => saveShortcuts({})}>
                    {t('desktop.settingsGeneral.resetAll')}
                  </Action>
                </div>
              </Show>
            </div>
          )}
        </Show>
      </Show>
    </>
  );
}
