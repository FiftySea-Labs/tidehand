import { createSignal, Show } from 'solid-js';
import type { AppLockState, AppLockTimeout } from '../../../shared/app-lock';
import { createHostAction, createHostQuery, invoke } from '../../app/host';
import { usePreferences } from '../../i18n/preferences';
import { Action, Modal } from '../../ui/components';
import { ErrorNotice, SwitchField } from '../../ui/live';
import { SelectMenu } from '../../ui/SelectMenu';
import { toast } from '../../ui/toast';

export function AppLockSettingsSection() {
  const { t, formatError } = usePreferences();
  const stateQuery = createHostQuery<AppLockState>('appLock.getState', () => ({}), true);
  const action = createHostAction();

  const [modalMode, setModalMode] = createSignal<'set' | 'clear' | null>(null);
  const [currentPasscode, setCurrentPasscode] = createSignal('');
  const [newPasscode, setNewPasscode] = createSignal('');
  const [confirmPasscode, setConfirmPasscode] = createSignal('');
  const [modalError, setModalError] = createSignal<string | undefined>(undefined);
  const [modalSubmitting, setModalSubmitting] = createSignal(false);
  const [pendingEnableAfterPasscode, setPendingEnableAfterPasscode] = createSignal(false);

  const timeoutOptions = () => [
    { value: 'off' as AppLockTimeout, label: t('desktop.settingsGeneral.appLockTimeoutOff') },
    { value: 'immediate' as AppLockTimeout, label: t('desktop.settingsGeneral.appLockTimeoutImmediate') },
    { value: '1m' as AppLockTimeout, label: t('desktop.settingsGeneral.appLockTimeout1m') },
    { value: '5m' as AppLockTimeout, label: t('desktop.settingsGeneral.appLockTimeout5m') },
    { value: '15m' as AppLockTimeout, label: t('desktop.settingsGeneral.appLockTimeout15m') },
  ];

  function openPasscodeModal(mode: 'set' | 'clear', enableAfter = false) {
    setCurrentPasscode('');
    setNewPasscode('');
    setConfirmPasscode('');
    setModalError(undefined);
    setPendingEnableAfterPasscode(enableAfter);
    setModalMode(mode);
  }

  function configure(patch: Partial<Pick<AppLockState, 'enabled' | 'timeout' | 'lockOnScreenLock' | 'lockOnSuspend'>>) {
    const cur = stateQuery.data();
    if (patch.enabled === true && cur && !cur.hasPasscode && !cur.systemAuthAvailable && !cur.touchIdAvailable) {
      openPasscodeModal('set', true);
      return;
    }
    void action.execute(
      () => invoke<AppLockState>('appLock.configure', patch),
      () => stateQuery.refresh(),
    );
  }

  async function submitPasscodeModal(event: Event) {
    event.preventDefault();
    if (modalSubmitting()) return;
    const mode = modalMode();
    if (!mode) return;
    const cur = stateQuery.data();
    setModalError(undefined);

    if (mode === 'set') {
      if (newPasscode().trim().length < 6) {
        setModalError(t('errors.host.APP_LOCK_PASSCODE_POLICY'));
        return;
      }
      if (newPasscode().trim() !== confirmPasscode().trim()) {
        setModalError(t('desktop.settingsGeneral.appLockPasscodeMismatch'));
        return;
      }
      setModalSubmitting(true);
      try {
        await invoke<AppLockState>('appLock.setPasscode', {
          passcode: newPasscode().trim(),
          ...(cur?.hasPasscode ? { currentPasscode: currentPasscode().trim() } : {}),
        });
        if (pendingEnableAfterPasscode()) {
          await invoke<AppLockState>('appLock.configure', { enabled: true });
        }
        setModalMode(null);
        setPendingEnableAfterPasscode(false);
        stateQuery.refresh();
        toast.success(t('desktop.settingsGeneral.appLockPasscodeSaved'));
      } catch (err) {
        setModalError(formatError(err).message);
      } finally {
        setModalSubmitting(false);
      }
      return;
    }

    setModalSubmitting(true);
    try {
      await invoke<AppLockState>('appLock.clearPasscode', {
        currentPasscode: currentPasscode().trim(),
      });
      setModalMode(null);
      stateQuery.refresh();
      toast.success(t('desktop.settingsGeneral.appLockPasscodeCleared'));
    } catch (err) {
      setModalError(formatError(err).message);
    } finally {
      setModalSubmitting(false);
    }
  }

  return (
    <Show when={stateQuery.data()}>
      {(lockState) => (
        <div class="settings-rows" data-setting-target="general.appLock">
          <h3>{t('desktop.settingsGeneral.appLockSection')}</h3>
          <ErrorNotice error={stateQuery.error() ?? action.error()} onRetry={stateQuery.refresh} />

          <div class="setting-row">
            <SwitchField
              label={t('desktop.settingsGeneral.appLockEnable')}
              description={t('desktop.settingsGeneral.appLockEnableDesc')}
              checked={lockState().enabled}
              disabled={action.pending()}
              onChange={(checked) => configure({ enabled: checked })}
            />
          </div>

          <Show when={lockState().enabled}>
            <div class="setting-row">
              <span>{t('desktop.settingsGeneral.appLockTimeout')}</span>
              <SelectMenu
                variant="compact"
                align="end"
                class="setting-select"
                ariaLabel={t('desktop.settingsGeneral.appLockTimeout')}
                value={lockState().timeout}
                options={timeoutOptions()}
                onChange={(val) => configure({ timeout: val as AppLockTimeout })}
              />
            </div>

            <div class="setting-row">
              <SwitchField
                label={t('desktop.settingsGeneral.appLockOnScreenLock')}
                checked={lockState().lockOnScreenLock}
                disabled={action.pending()}
                onChange={(checked) => configure({ lockOnScreenLock: checked })}
              />
            </div>

            <div class="setting-row">
              <SwitchField
                label={t('desktop.settingsGeneral.appLockOnSuspend')}
                checked={lockState().lockOnSuspend}
                disabled={action.pending()}
                onChange={(checked) => configure({ lockOnSuspend: checked })}
              />
            </div>
          </Show>

          <div class="setting-row">
            <div class="setting-label">
              <span>{t('desktop.settingsGeneral.appLockPasscode')}</span>
              <small class="muted">
                {lockState().hasPasscode
                  ? t('desktop.settingsGeneral.appLockPasscodeConfigured')
                  : t('desktop.settingsGeneral.appLockPasscodeNotSet')}
                <Show when={lockState().systemAuthAvailable || lockState().touchIdAvailable}>
                  {` · ${t('desktop.settingsGeneral.appLockSystemAuthAvailable')}`}
                </Show>
              </small>
            </div>
            <div style={{ display: 'flex', gap: '8px', 'align-items': 'center' }}>
              <Action disabled={action.pending()} onClick={() => openPasscodeModal('set', false)}>
                {lockState().hasPasscode
                  ? t('desktop.settingsGeneral.appLockChangePasscode')
                  : t('desktop.settingsGeneral.appLockSetPasscode')}
              </Action>
              <Show
                when={
                  lockState().hasPasscode &&
                  (!lockState().enabled || lockState().systemAuthAvailable || lockState().touchIdAvailable)
                }
              >
                <Action disabled={action.pending()} onClick={() => openPasscodeModal('clear', false)}>
                  {t('desktop.settingsGeneral.appLockClearPasscode')}
                </Action>
              </Show>
              <Show when={lockState().hasPasscode || lockState().systemAuthAvailable || lockState().touchIdAvailable}>
                <Action
                  disabled={action.pending()}
                  onClick={() => void action.execute(() => invoke('appLock.lockNow', {}))}
                >
                  {t('desktop.settingsGeneral.appLockLockNow')}
                </Action>
              </Show>
            </div>
          </div>

          <Show when={modalMode() !== null}>
            <Modal
              title={
                modalMode() === 'clear'
                  ? t('desktop.settingsGeneral.appLockClearPasscode')
                  : lockState().hasPasscode
                    ? t('desktop.settingsGeneral.appLockChangePasscode')
                    : t('desktop.settingsGeneral.appLockSetPasscode')
              }
              onClose={() => {
                setModalMode(null);
                setPendingEnableAfterPasscode(false);
              }}
            >
              <form class="form" onSubmit={(e) => void submitPasscodeModal(e)}>
                <Show when={lockState().hasPasscode}>
                  <label class="field">
                    <span class="field-label">{t('desktop.settingsGeneral.appLockCurrentPasscode')}</span>
                    <input
                      type="password"
                      class="setting-input"
                      autocomplete="current-password"
                      value={currentPasscode()}
                      onInput={(e) => setCurrentPasscode(e.currentTarget.value)}
                      required
                    />
                  </label>
                </Show>

                <Show when={modalMode() === 'set'}>
                  <label class="field">
                    <span class="field-label">{t('desktop.settingsGeneral.appLockNewPasscode')}</span>
                    <input
                      type="password"
                      class="setting-input"
                      autocomplete="new-password"
                      value={newPasscode()}
                      onInput={(e) => setNewPasscode(e.currentTarget.value)}
                      required
                    />
                  </label>
                  <label class="field">
                    <span class="field-label">{t('desktop.settingsGeneral.appLockConfirmPasscode')}</span>
                    <input
                      type="password"
                      class="setting-input"
                      autocomplete="new-password"
                      value={confirmPasscode()}
                      onInput={(e) => setConfirmPasscode(e.currentTarget.value)}
                      required
                    />
                  </label>
                </Show>

                <Show when={modalError()}>
                  {(msg) => (
                    <p class="form-error" role="alert">
                      {msg()}
                    </p>
                  )}
                </Show>

                <div class="project-modal-actions">
                  <Action
                    disabled={modalSubmitting()}
                    onClick={() => {
                      setModalMode(null);
                      setPendingEnableAfterPasscode(false);
                    }}
                  >
                    {t('common.action.cancel')}
                  </Action>
                  <button type="submit" class="project-neutral-cta" disabled={modalSubmitting()}>
                    {t('common.action.save')}
                  </button>
                </div>
              </form>
            </Modal>
          </Show>
        </div>
      )}
    </Show>
  );
}
