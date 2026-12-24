import { createSignal, For, Show } from 'solid-js';
import type { TrustedLanEndpoint } from '../../../shared/trusted-lan';
import { createHostQuery, invoke, refreshHostViews } from '../../app/host';
import { useRemoteContext } from '../../app/remote-context';
import { usePreferences } from '../../i18n/preferences';
import { Action, Empty, Modal } from '../../ui/components';
import { ErrorNotice } from '../../ui/live';
import { SelectMenu } from '../../ui/SelectMenu';
import { toast } from '../../ui/toast';

export function TrustedLanEndpointsSection() {
  const { t } = usePreferences();
  const remote = useRemoteContext();
  const [addingOpen, setAddingOpen] = createSignal(false);
  const [lanLabel, setLanLabel] = createSignal('');
  const [lanScheme, setLanScheme] = createSignal<'http' | 'https'>('http');
  const [lanHost, setLanHost] = createSignal('');
  const [lanPort, setLanPort] = createSignal('7125');
  const [lanPathPrefix, setLanPathPrefix] = createSignal('');
  const [savingLan, setSavingLan] = createSignal(false);

  const lanQuery = createHostQuery<{ endpoints: TrustedLanEndpoint[] }>(
    'trustedLan.list',
    () => (remote.isRemote() ? undefined : {}),
    false,
  );

  async function handleAddLan(e: Event) {
    e.preventDefault();
    if (!lanLabel().trim() || !lanHost().trim() || savingLan()) return;
    setSavingLan(true);
    try {
      await invoke('trustedLan.save', {
        label: lanLabel().trim(),
        scheme: lanScheme(),
        host: lanHost().trim(),
        port: Number(lanPort()),
        ...(lanPathPrefix().trim() ? { allowedPathPrefixes: [lanPathPrefix().trim()] } : {}),
      });
      setLanLabel('');
      setLanHost('');
      setLanPort('7125');
      setLanPathPrefix('');
      setAddingOpen(false);
      lanQuery.refresh();
      refreshHostViews();
      toast.success(t('desktop.projects.saved'));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingLan(false);
    }
  }

  async function handleDeleteLan(id: string) {
    try {
      await invoke('trustedLan.delete', { id });
      lanQuery.refresh();
      refreshHostViews();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  }

  return (
    <>
      <header class="settings-section-head settings-subsection-head" data-setting-target="permissions.trustedLan">
        <h3>{t('desktop.projects.trustedLanSectionTitle')}</h3>
        <Action icon="plus" onClick={() => setAddingOpen(true)}>
          {t('desktop.projects.trustedLanAddBtn')}
        </Action>
      </header>
      <ErrorNotice error={lanQuery.error()} onRetry={lanQuery.refresh} />
      <Show
        when={(lanQuery.data()?.endpoints ?? []).length > 0}
        fallback={
          <Show when={!lanQuery.loading()}>
            <Empty icon="globe" compact label={t('desktop.settingsGeneral.noTrustedLanEndpoints')} />
          </Show>
        }
      >
        <ul class="live-rows">
          <For each={lanQuery.data()?.endpoints ?? []}>
            {(ep) => (
              <li class="live-row">
                <div class="live-step-head">
                  <div class="apps-catalog-title">
                    <strong>{ep.label}</strong>
                    <span class="status-chip" style={{ 'font-variant-numeric': 'tabular-nums' }}>
                      {ep.scheme}://{ep.host}:{ep.port}
                    </span>
                    <Show when={ep.allowedPathPrefixes?.length}>
                      <span class="muted">{ep.allowedPathPrefixes!.join(', ')}</span>
                    </Show>
                  </div>
                  <Action onClick={() => void handleDeleteLan(ep.id)}>
                    {t('desktop.projects.trustedLanDeleteBtn')}
                  </Action>
                </div>
              </li>
            )}
          </For>
        </ul>
      </Show>

      <Show when={addingOpen()}>
        <Modal title={t('desktop.projects.trustedLanSectionTitle')} onClose={() => setAddingOpen(false)}>
          <form class="form" onSubmit={(e) => void handleAddLan(e)}>
            <label class="field">
              <span>{t('desktop.projects.trustedLanLabelPlaceholder')}</span>
              <input
                type="text"
                class="field-input"
                value={lanLabel()}
                onInput={(e) => setLanLabel(e.currentTarget.value)}
                required
              />
            </label>
            <div class="lan-endpoint-form-row">
              <label class="field" style={{ width: '110px' }}>
                <span>{t('desktop.settingsGeneral.trustedLanScheme')}</span>
                <SelectMenu
                  value={lanScheme()}
                  options={[
                    { value: 'http', label: 'http' },
                    { value: 'https', label: 'https' },
                  ]}
                  onChange={(v) => setLanScheme(v === 'https' ? 'https' : 'http')}
                  ariaLabel={t('desktop.settingsGeneral.trustedLanScheme')}
                />
              </label>
              <label class="field" style={{ flex: 1 }}>
                <span>{t('desktop.settingsGeneral.trustedLanHost')}</span>
                <input
                  type="text"
                  class="field-input"
                  value={lanHost()}
                  placeholder="192.168.1.50 / octopi.local"
                  onInput={(e) => setLanHost(e.currentTarget.value)}
                  required
                />
              </label>
              <label class="field" style={{ width: '96px' }}>
                <span>{t('desktop.settingsGeneral.trustedLanPort')}</span>
                <input
                  type="number"
                  class="field-input"
                  value={lanPort()}
                  min={1}
                  max={65535}
                  onInput={(e) => setLanPort(e.currentTarget.value)}
                  required
                />
              </label>
            </div>
            <label class="field">
              <span>{t('desktop.projects.trustedLanPathPlaceholder')}</span>
              <input
                type="text"
                class="field-input"
                value={lanPathPrefix()}
                onInput={(e) => setLanPathPrefix(e.currentTarget.value)}
              />
            </label>
            <div class="modal-actions">
              <Action onClick={() => setAddingOpen(false)}>{t('common.action.cancel')}</Action>
              <button
                type="submit"
                class="button primary"
                disabled={savingLan() || !lanLabel().trim() || !lanHost().trim()}
              >
                {t('desktop.projects.trustedLanAddBtn')}
              </button>
            </div>
          </form>
        </Modal>
      </Show>
    </>
  );
}
