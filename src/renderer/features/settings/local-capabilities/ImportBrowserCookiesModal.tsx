import { createEffect, createSignal, Show } from 'solid-js';
import { createHostQuery, invoke } from '../../../app/host';
import { usePreferences } from '../../../i18n/preferences';
import { Action, ChoiceGroup, Field, Modal } from '../../../ui/components';
import { ErrorNotice } from '../../../ui/live';
import { SelectMenu } from '../../../ui/SelectMenu';

type HostCookieSourceOption = {
  id: string;
  browser: string;
  profileName: string;
};

type CookieImportResponse = {
  ok: true;
  site: string;
  source: string;
  imported: number;
  skipped: number;
  refused: number;
};

export function ImportBrowserCookiesModal(props: {
  profileKey: string;
  profileName: string;
  onImported: () => void;
  onClose: () => void;
}) {
  const { t } = usePreferences();
  const sourcesQuery = createHostQuery<{ sources: HostCookieSourceOption[] }>(
    'browser.cookies.sources',
    () => ({}),
    true,
  );
  const [mode, setMode] = createSignal<'browser' | 'paste'>('browser');
  const [site, setSite] = createSignal('');
  const [sourceId, setSourceId] = createSignal('');
  const [payload, setPayload] = createSignal('');
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<unknown>();
  const [result, setResult] = createSignal<CookieImportResponse>();

  const sources = () => sourcesQuery.data()?.sources ?? [];

  createEffect(
    () => ({ data: sourcesQuery.data(), loading: sourcesQuery.loading() }),
    ({ data, loading }) => {
      const list = data?.sources ?? [];
      if (list.length > 0 && !sourceId()) {
        setSourceId(list[0]!.id);
      } else if (data !== undefined && !loading && list.length === 0 && mode() === 'browser') {
        setMode('paste');
      }
    },
  );

  const canSubmit = () => {
    if (busy() || !site().trim()) return false;
    if (mode() === 'browser') return Boolean(sourceId());
    return Boolean(payload().trim());
  };

  async function submit() {
    setError(undefined);
    setBusy(true);
    try {
      const res = await invoke<CookieImportResponse>('browser.cookies.import', {
        profileKey: props.profileKey,
        site: site().trim(),
        ...(mode() === 'browser' ? { sourceId: sourceId() } : { payload: payload() }),
      });
      setResult(res);
      setPayload('');
      props.onImported();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      title={t('desktop.settingsCapabilities.importCookies2', { profileName: props.profileName })}
      onClose={props.onClose}
    >
      <div class="app-connect-body">
        <ErrorNotice error={error()} />
        <Show
          when={result()}
          fallback={
            <>
              <Field
                label={t('desktop.settingsCapabilities.siteDomain')}
                required
                value={site()}
                onInput={setSite}
                placeholder="x.com"
              />
              <ChoiceGroup
                label={t('desktop.settingsCapabilities.source')}
                items={[
                  { value: 'browser', label: t('desktop.settingsCapabilities.localBrowser') },
                  { value: 'paste', label: t('desktop.settingsCapabilities.pasteJsonCookiesTxt') },
                ]}
                value={mode()}
                onChange={setMode}
              />
              <Show
                when={mode() === 'browser'}
                fallback={
                  <Field
                    label={t('desktop.settingsCapabilities.cookiePayload')}
                    required
                    multiline
                    value={payload()}
                    onInput={setPayload}
                    placeholder='[{"name":"auth_token","value":"...","domain":".x.com"}]'
                  />
                }
              >
                <div class="field">
                  <span>{t('desktop.settingsCapabilities.browserProfile')}</span>
                  <Show
                    when={sources().length > 0}
                    fallback={<p class="muted">{t('desktop.settingsCapabilities.noLocalChromiumProfileDetected')}</p>}
                  >
                    <SelectMenu
                      variant="field"
                      ariaLabel={t('desktop.settingsCapabilities.browserProfile')}
                      value={sourceId()}
                      options={sources().map((src) => ({
                        value: src.id,
                        label: `${src.browser} · ${src.profileName}`,
                      }))}
                      onChange={(next) => setSourceId(next)}
                    />
                  </Show>
                </div>
              </Show>
              <div class="dialog-footer-actions">
                <Action onClick={props.onClose}>{t('common.action.cancel')}</Action>
                <Action primary disabled={!canSubmit()} onClick={() => void submit()}>
                  {t('common.action.import')}
                </Action>
              </div>
            </>
          }
        >
          {(summary) => (
            <>
              <div class="app-connect-note">
                <strong>
                  {t('desktop.settingsCapabilities.importedCookiesFor', {
                    imported: summary().imported,
                    site: summary().site,
                  })}
                </strong>
                <Show when={summary().skipped > 0 || summary().refused > 0}>
                  <p class="muted">
                    {t('desktop.settingsCapabilities.skippedRefused', {
                      skipped: summary().skipped,
                      refused: summary().refused,
                    })}
                  </p>
                </Show>
              </div>
              <div class="dialog-footer-actions">
                <Action
                  onClick={() => {
                    setResult(undefined);
                    setSite('');
                  }}
                >
                  {t('desktop.settingsCapabilities.importAnother')}
                </Action>
                <Action primary onClick={props.onClose}>
                  {t('common.action.done')}
                </Action>
              </div>
            </>
          )}
        </Show>
      </div>
    </Modal>
  );
}
