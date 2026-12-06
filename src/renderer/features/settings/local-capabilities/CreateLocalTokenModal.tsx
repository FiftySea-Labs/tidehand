import { createSignal, For, Show } from 'solid-js';
import { invoke } from '../../../app/host';
import { usePreferences } from '../../../i18n/preferences';
import { Action, Field, Modal } from '../../../ui/components';
import { ErrorNotice } from '../../../ui/live';
import type { LocalApiScope } from '../capability-types';
import { ALL_SCOPES } from './types';

export function CreateLocalTokenModal(props: { baseUrl?: string; onCreated: () => void; onClose: () => void }) {
  const { t } = usePreferences();
  const [appName, setAppName] = createSignal('Local CLI');
  const [scopes, setScopes] = createSignal<LocalApiScope[]>(['bots:read', 'flows:read', 'runs:write']);
  const [createdToken, setCreatedToken] = createSignal('');
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<unknown>();
  const [copied, setCopied] = createSignal(false);

  function toggleScope(scope: LocalApiScope) {
    const current = scopes();
    setScopes(current.includes(scope) ? current.filter((item) => item !== scope) : [...current, scope]);
  }

  async function submit() {
    setError(undefined);
    setBusy(true);
    try {
      const res = await invoke<{ token: string }>('localApi.createToken', {
        appName: appName().trim(),
        scopes: scopes(),
      });
      setCreatedToken(res.token);
      props.onCreated();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  const curlSnippet = () =>
    `curl -H "Authorization: Bearer ${createdToken()}" "${props.baseUrl ?? 'http://127.0.0.1:<port>'}/v1/bots"`;

  return (
    <Modal title={t('desktop.settingsCapabilities.newLocalCliToken')} onClose={props.onClose}>
      <div class="app-connect-body">
        <ErrorNotice error={error()} />
        <Show
          when={createdToken()}
          fallback={
            <>
              <Field
                label={t('desktop.settingsCapabilities.applicationOrScriptName')}
                required
                value={appName()}
                onInput={setAppName}
                placeholder="Raycast / Shell CLI"
              />
              <div class="field">
                <span>{t('desktop.settingsCapabilities.allowedScopes')}</span>
                <div class="route-day-pills">
                  <For each={ALL_SCOPES}>
                    {(item) => (
                      <button
                        type="button"
                        class="day-pill"
                        aria-pressed={scopes().includes(item.value) ? 'true' : 'false'}
                        onClick={() => toggleScope(item.value)}
                      >
                        {t(item.labelKey)}
                      </button>
                    )}
                  </For>
                </div>
              </div>
              <div class="dialog-footer-actions">
                <Action onClick={props.onClose}>{t('common.action.cancel')}</Action>
                <Action
                  primary
                  disabled={busy() || !appName().trim() || scopes().length === 0}
                  onClick={() => void submit()}
                >
                  {t('desktop.settingsCapabilities.createToken')}
                </Action>
              </div>
            </>
          }
        >
          <p class="muted">{t('desktop.settingsCapabilities.copyThisTokenNowTidehand')}</p>
          <div class="app-connect-note">
            <p class="runtime-resolved">{createdToken()}</p>
            <p class="muted runtime-resolved">{curlSnippet()}</p>
            <div class="live-actions">
              <Action
                primary
                onClick={() => {
                  void navigator.clipboard?.writeText(createdToken()).catch(() => {});
                  setCopied(true);
                }}
              >
                {copied() ? t('desktop.settingsCapabilities.copiedToken') : t('desktop.settingsCapabilities.copyToken')}
              </Action>
              <Action onClick={props.onClose}>{t('common.action.done')}</Action>
            </div>
          </div>
        </Show>
      </div>
    </Modal>
  );
}
