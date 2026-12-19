import { createSignal, onCleanup, Show } from 'solid-js';
import { pickPreferredChatModel } from '../../../shared/onboarding';
import { providerPresets, type ProviderModel } from '../../../shared/provider-presets';
import { invoke } from '../../app/host';
import { usePreferences } from '../../i18n/preferences';
import { ErrorNotice } from '../../ui/live';
import { SelectMenu } from '../../ui/SelectMenu';
import { refreshCatalogBounded } from '../settings/catalog-refresh';
import { presetLabel } from '../settings/ProviderEndpointForm';
import { ProviderWizard } from '../settings/ProviderWizard';
import { createRuntimePreparation, RuntimeProgress } from '../settings/RuntimePreparation';

const supported = [
  'openai-api',
  'anthropic-api',
  'google-gemini-api',
  'deepseek',
  'openrouter',
  'moonshot-kimi-cn',
  'minimax-cn',
];
const presets = providerPresets.filter((p) => supported.includes(p.id) && p.available);

export function FirstApiKey(props: { onConnected: (id: string) => void }) {
  const { language, t } = usePreferences();
  const [provider, setProvider] = createSignal(presets[0]!);
  const [advanced, setAdvanced] = createSignal(false);
  const [error, setError] = createSignal<unknown>();
  const [pending, setPending] = createSignal(false);
  const runtime = createRuntimePreparation('pi');
  let key!: HTMLInputElement;
  let active = true;
  onCleanup(() => {
    active = false;
    key.value = '';
  });
  async function connect() {
    if (pending() || !key.value.trim()) return;
    const preset = provider();
    const config = {
      presetId: preset.id,
      baseUrl: preset.baseUrl,
      protocol: preset.protocol,
      apiKey: key.value.trim(),
    };
    setPending(true);
    setError(undefined);
    try {
      const models = await invoke<ProviderModel[]>('models.catalogPreview', config);
      if (!active) return;
      const presetPreferredId = preset.models.find((m) => models.some((entry) => entry.modelId === m.modelId))?.modelId;
      const recommended = pickPreferredChatModel(models, presetPreferredId);
      if (!recommended) {
        setError('no-models');
        return;
      }
      const orderedModels = [recommended, ...models.filter((entry) => entry.modelId !== recommended.modelId)].slice(
        0,
        30,
      );
      await runtime.prepare();
      if (!active) return;
      const saved = await invoke<{ id: string }>('models.saveConnection', {
        ...config,
        kind: 'pi',
        name: presetLabel(preset, language()),
        configuredModels: true,
        models: orderedModels,
      });
      if (!active) return;
      await refreshCatalogBounded(saved.id).catch(() => {});
      if (active) {
        key.value = '';
        props.onConnected(saved.id);
      }
    } catch (err) {
      if (active) setError(err);
    } finally {
      if (active) setPending(false);
    }
  }
  return (
    <>
      <form
        class="first-key"
        onSubmit={(e) => {
          e.preventDefault();
          void connect();
        }}
      >
        <SelectMenu
          variant="compact"
          ariaLabel={t('desktop.onboarding.firstProvider')}
          disabled={pending()}
          value={provider().id}
          options={presets.map((preset) => ({
            value: preset.id,
            label: presetLabel(preset, language()),
          }))}
          onChange={(id) => {
            const next = presets.find((preset) => preset.id === id);
            if (!next) return;
            key.value = '';
            setProvider(next);
            setError(undefined);
            key.focus();
          }}
        />
        <input
          ref={key}
          type="password"
          disabled={pending()}
          autocomplete="off"
          spellcheck={false}
          required
          aria-label={t('desktop.settingsCapabilities.apiKey')}
          placeholder={t('desktop.settingsCapabilities.apiKey')}
        />
        <button type="submit" class="first-primary" disabled={pending()}>
          {pending() ? t('desktop.onboarding.connecting') : t('desktop.onboarding.connectBtn')}
        </button>
      </form>
      <Show
        when={runtime.pending()}
        fallback={
          <Show when={pending()}>
            <div role="status">{t('desktop.onboarding.firstCatalog')}</div>
          </Show>
        }
      >
        <RuntimeProgress status={runtime.status()} onCancel={runtime.cancel} />
      </Show>
      <Show when={error() === 'no-models'} fallback={<ErrorNotice error={error()} />}>
        <p role="alert">{t('desktop.onboarding.firstNoModels')}</p>
      </Show>
      <button type="button" class="first-link" disabled={pending()} onClick={() => setAdvanced(true)}>
        {t('desktop.onboarding.firstAdvanced')}
      </button>
      <Show when={advanced()}>
        <ProviderWizard onConnected={props.onConnected} onClose={() => setAdvanced(false)} />
      </Show>
    </>
  );
}
