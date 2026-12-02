import { createSignal, For, Show } from 'solid-js';
import { invoke } from '../../app/host';
import { usePreferences } from '../../i18n/preferences';
import { Action, Field, Modal } from '../../ui/components';
import { ErrorNotice } from '../../ui/live';
import type { BrowserProfileColor, BrowserProfileSummary } from './capability-types';

const PROFILE_COLORS = [
  { value: 'coral' as BrowserProfileColor, labelKey: 'desktop.settingsCapabilities.profileColor.coral' as const },
  { value: 'slate' as BrowserProfileColor, labelKey: 'desktop.settingsCapabilities.profileColor.slate' as const },
  { value: 'sage' as BrowserProfileColor, labelKey: 'desktop.settingsCapabilities.profileColor.sage' as const },
  { value: 'amber' as BrowserProfileColor, labelKey: 'desktop.settingsCapabilities.profileColor.amber' as const },
  { value: 'ink' as BrowserProfileColor, labelKey: 'desktop.settingsCapabilities.profileColor.ink' as const },
] as const;

/**
 * Create or edit a built-in browser profile (`browser.profiles.create` / `browser.profiles.update`).
 */
export function BrowserProfileModal(props: {
  profile?: BrowserProfileSummary;
  onSaved: () => void;
  onClose: () => void;
}) {
  const { t } = usePreferences();
  const isEdit = Boolean(props.profile);
  const isDefault = Boolean(props.profile?.isDefault);
  const [name, setName] = createSignal(props.profile?.name ?? '');
  const [color, setColor] = createSignal<BrowserProfileColor>(props.profile?.color ?? 'coral');
  const [proxyUrl, setProxyUrl] = createSignal(props.profile?.proxyUrl ?? '');
  const [allowedDomains, setAllowedDomains] = createSignal((props.profile?.allowedDomains ?? []).join(', '));
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<unknown>();

  async function submit() {
    setError(undefined);
    setBusy(true);
    try {
      const parsedDomains = allowedDomains()
        .split(',')
        .map((item) => item.trim())
        .filter(Boolean);
      const trimmedProxy = proxyUrl().trim();
      if (props.profile) {
        await invoke('browser.profiles.update', {
          id: props.profile.id,
          expectedVersion: props.profile.version,
          ...(isDefault ? {} : { name: name().trim() }),
          color: color(),
          proxyUrl: trimmedProxy,
          allowedDomains: parsedDomains,
        });
      } else {
        await invoke('browser.profiles.create', {
          name: name().trim(),
          color: color(),
          ...(trimmedProxy ? { proxyUrl: trimmedProxy } : {}),
          ...(parsedDomains.length > 0 ? { allowedDomains: parsedDomains } : {}),
        });
      }
      props.onSaved();
      props.onClose();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      title={
        isEdit
          ? t('desktop.settingsCapabilities.editBrowserProfile')
          : t('desktop.settingsCapabilities.newBrowserProfile')
      }
      onClose={props.onClose}
    >
      <div class="app-connect-body">
        <ErrorNotice error={error()} />
        <Show when={!isDefault}>
          <Field
            label={t('desktop.settingsCapabilities.profileName')}
            required
            value={name()}
            onInput={setName}
            placeholder={t('desktop.settingsCapabilities.workXResearchPersonal')}
          />
        </Show>
        <div class="field">
          <span>{t('desktop.settingsCapabilities.color')}</span>
          <div class="browser-color-picker" role="radiogroup" aria-label={t('desktop.settingsCapabilities.color')}>
            <For each={PROFILE_COLORS}>
              {(item) => (
                <button
                  type="button"
                  role="radio"
                  class={`browser-color-swatch profile-color-${item.value}`}
                  aria-checked={color() === item.value ? 'true' : 'false'}
                  aria-label={t(item.labelKey)}
                  title={t(item.labelKey)}
                  onClick={() => setColor(item.value)}
                />
              )}
            </For>
          </div>
        </div>
        <Field
          label={t('desktop.settingsCapabilities.proxyUrlOptional')}
          value={proxyUrl()}
          onInput={setProxyUrl}
          placeholder="http://127.0.0.1:7890"
        />
        <Field
          label={t('desktop.settingsCapabilities.profileAllowedDomainsOptional')}
          value={allowedDomains()}
          onInput={setAllowedDomains}
          placeholder="github.com, x.com"
        />
        <div class="dialog-footer-actions">
          <Action onClick={props.onClose}>{t('common.action.cancel')}</Action>
          <Action primary disabled={busy() || (!isDefault && !name().trim())} onClick={() => void submit()}>
            {isEdit ? t('desktop.base.save') : t('common.action.create')}
          </Action>
        </div>
      </div>
    </Modal>
  );
}

/**
 * Confirmation dialog guarding destructive capability actions (Clear Data, Delete Profile, Revoke Token/All).
 */
export function ConfirmActionModal(props: {
  title: string;
  body: string;
  confirmLabel: string;
  danger?: boolean;
  onConfirm: () => Promise<void>;
  onClose: () => void;
}) {
  const { t } = usePreferences();
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<unknown>();

  async function confirm() {
    setError(undefined);
    setBusy(true);
    try {
      await props.onConfirm();
      props.onClose();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal title={props.title} onClose={props.onClose}>
      <div class="app-connect-body">
        <ErrorNotice error={error()} />
        <p class="muted">{props.body}</p>
        <div class="dialog-footer-actions">
          <Action disabled={busy()} onClick={props.onClose}>
            {t('common.action.cancel')}
          </Action>
          <Action primary={!props.danger} danger={props.danger} disabled={busy()} onClick={() => void confirm()}>
            {props.confirmLabel}
          </Action>
        </div>
      </div>
    </Modal>
  );
}
