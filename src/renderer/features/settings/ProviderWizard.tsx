import { translateForDesktop } from '@tidehand/i18n/desktop';
import { createMemo, createSignal, For, Match, Show, Switch } from 'solid-js';
import { providerOAuthDescriptor } from '../../../shared/provider-oauth';
import { providerPresets, type ProviderPreset } from '../../../shared/provider-presets';
import {
  findPresetIdForWizardKind,
  getPresetOnboardingDescriptor,
  isOfficialPresetId,
  type WizardRuntimeKind,
} from '../../../shared/runtime-descriptors';
import { createHostQuery, invoke } from '../../app/host';
import { useI18n, usePreferences } from '../../i18n/preferences';
import { Action, Empty, Modal } from '../../ui/components';
import { Icon, type IconName } from '../../ui/icons';
import { ChatGptConnect } from '../onboarding/ChatGptConnect';
import { AcpRegistryConnect } from './AcpRegistryConnect';
import { AntigravityConnect } from './AntigravityConnect';
import { ClaudeConnect } from './ClaudeConnect';
import { CodexConnect } from './CodexConnect';
import { DeepSeekHarnessConnect } from './DeepSeekHarnessConnect';
import { ExternalHarnessImportBanner } from './ExternalHarnessImportBanner';
import { AcpPluginConnect, OpenCodeConnect } from './HarnessConnect';
import { OAuthConnect } from './OAuthConnect';
import { presetLabel, ProviderEndpointForm } from './ProviderEndpointForm';

type CloudGuidanceInfo = {
  awsCredentialsDetected: boolean;
  gcpAdcDetected: boolean;
  localServices: {
    magpie: { reachable: boolean; baseUrl: string; version?: string };
    ollama: { reachable: boolean; baseUrl: string };
    lmstudio: { reachable: boolean; baseUrl: string };
    vllm: { reachable: boolean; baseUrl: string };
  };
};

type ActiveChoice =
  | ProviderPreset
  | 'custom'
  | 'antigravity'
  | 'opencode'
  | 'deepseek-harness'
  | 'acp-registry'
  | 'acp-plugin';

/**
 * Searchable provider and standalone harness directory modal with integrated
 * Custom Provider, OpenCode ACP, ACP Plugin Engine, OAuth/Device-Code, and
 * cloud/local guidance flows.
 */
function initialChoiceForWizard(kind?: WizardRuntimeKind, presetId?: string): ActiveChoice | undefined {
  if (presetId) {
    if (presetId === 'deepseek-harness') return 'deepseek-harness';
    if (presetId === 'antigravity') return 'antigravity';
    if (presetId === 'opencode') return 'opencode';
    const matched = providerPresets.find((item) => item.id === presetId);
    if (matched) return matched;
  }
  if (!kind) return undefined;
  if (kind === 'antigravity' || kind === 'opencode') return kind;
  const linkedPresetId = findPresetIdForWizardKind(kind);
  return linkedPresetId ? providerPresets.find((item) => item.id === linkedPresetId) : undefined;
}

export function ProviderWizard(props: {
  initialKind?: WizardRuntimeKind;
  initialPresetId?: string;
  onClose: () => void;
  autoStartOAuth?: boolean;
  onConnected?: (connectionId: string) => void;
}) {
  const { t, language } = usePreferences();
  const { t: ti } = useI18n();
  const [query, setQuery] = createSignal('');
  const [active, setActive] = createSignal<ActiveChoice | undefined>(
    initialChoiceForWizard(props.initialKind, props.initialPresetId),
  );
  const [useApiKey, setUseApiKey] = createSignal(false);
  const [useCodexCli, setUseCodexCli] = createSignal(props.initialKind === 'codex');
  const [allowAutoStartOAuth, setAllowAutoStartOAuth] = createSignal(Boolean(props.autoStartOAuth));
  const guidance = createHostQuery<CloudGuidanceInfo>('models.cloudGuidance');
  const term = () => query().trim().toLocaleLowerCase();
  const official = (item: ProviderPreset) => isOfficialPresetId(item.id);
  const antigravitySearchIndex =
    `${translateForDesktop('en')('desktop.settingsModels.antigravitySearchKeywords')} ${translateForDesktop('zh-CN')('desktop.settingsModels.antigravitySearchKeywords')}`.toLocaleLowerCase();
  const opencodeSearchIndex =
    `${translateForDesktop('en')('desktop.settingsModels.opencodeSearchKeywords')} ${translateForDesktop('zh-CN')('desktop.settingsModels.opencodeSearchKeywords')}`.toLocaleLowerCase();
  const deepseekHarnessSearchIndex =
    `${translateForDesktop('en')('desktop.settingsModels.deepseekHarnessSearchKeywords')} ${translateForDesktop('zh-CN')('desktop.settingsModels.deepseekHarnessSearchKeywords')}`.toLocaleLowerCase();
  const shown = createMemo(() =>
    providerPresets.filter((item) =>
      [item.id, item.name, item.englishName, getPresetOnboardingDescriptor(item.id)?.subscriptionName]
        .join(' ')
        .toLocaleLowerCase()
        .includes(term()),
    ),
  );

  const showAntigravityOfficial = createMemo(() => {
    const search = term();
    if (!search) return true;
    return antigravitySearchIndex.includes(search);
  });

  const showOpenCodeOfficial = createMemo(() => {
    const search = term();
    if (!search) return true;
    return opencodeSearchIndex.includes(search);
  });

  const harnessEntries = createMemo(() => {
    const items: Array<{
      id: 'deepseek-harness' | 'acp-registry' | 'acp-plugin';
      name: string;
      subtitle: string;
      icon: IconName;
      searchExtra?: string;
    }> = [
      {
        id: 'deepseek-harness',
        name: t('desktop.settingsModels.deepseekHarnessTitle'),
        subtitle: t('desktop.settingsModels.deepseekHarnessSubtitle'),
        icon: 'terminal',
        searchExtra: deepseekHarnessSearchIndex,
      },
      {
        id: 'acp-registry',
        name: t('desktop.settingsModels.acpRegistryTitle'),
        subtitle: t('desktop.settingsModels.acpRegistrySubtitle'),
        icon: 'sparkles',
        searchExtra: 'acp registry gemini kimi qwen cline goose cursor mistral copilot',
      },
      {
        id: 'acp-plugin',
        name: t('desktop.settingsModels.acpPluginEngine'),
        subtitle: t('desktop.settingsModels.standaloneLocalAcpExplicitCapabilities'),
        icon: 'plug',
      },
    ];
    return items.filter((item) =>
      [item.id, item.name, item.subtitle, item.searchExtra ?? ''].join(' ').toLocaleLowerCase().includes(term()),
    );
  });

  const name = () => {
    const item = active();
    if (item === 'custom') return t('desktop.settingsModels.customProvider');
    if (item === 'antigravity') return 'Antigravity';
    if (item === 'opencode') return 'OpenCode';
    if (item === 'deepseek-harness') return t('desktop.settingsModels.deepseekHarnessTitle');
    if (item === 'acp-registry') return t('desktop.settingsModels.acpRegistryTitle');
    if (item === 'acp-plugin') return t('desktop.settingsModels.standaloneAcpPluginEngine');
    return item ? presetLabel(item, language()) : t('desktop.base.addConnection');
  };

  const categoryIcon = (item: ProviderPreset): IconName => (item.local ? 'cpu' : official(item) ? 'user' : 'cloud');

  const capabilityBadge = (item: ProviderPreset) => {
    if (!item.available) return t('desktop.settingsModels.guidance');
    const onboarding = getPresetOnboardingDescriptor(item.id);
    if (onboarding?.capabilityBadgeKey) return t(onboarding.capabilityBadgeKey);
    const oauth = providerOAuthDescriptor(item.id);
    if (oauth?.flow === 'pkce') return t('desktop.settingsModels.oauthApiKey');
    if (oauth?.flow === 'device-code') return t('desktop.settingsModels.deviceCodeApiKey');
    if (item.local) return t('desktop.settingsModels.local');
    return 'API key';
  };

  function back() {
    setUseApiKey(false);
    setUseCodexCli(false);
    setAllowAutoStartOAuth(false);
    setActive(undefined);
  }

  const activePreset = () => {
    const item = active();
    return typeof item === 'object' ? item : undefined;
  };

  const activeOAuth = () => {
    const preset = activePreset();
    return preset ? providerOAuthDescriptor(preset.id) : undefined;
  };

  return (
    <Modal title={name()} onClose={props.onClose} class="provider-wizard">
      <Switch>
        <Match when={!active()}>
          <div class="provider-wizard-top">
            <label class="search-field compact-search">
              <Icon name="search" />
              <input
                type="search"
                aria-label={t('desktop.settingsModels.searchProviders')}
                placeholder={t('desktop.settingsModels.searchProviders2')}
                value={query()}
                onInput={(event) => setQuery(event.currentTarget.value)}
              />
            </label>
            <Action icon="plug" onClick={() => setActive('custom')}>
              {t('desktop.settingsModels.customProvider')}
            </Action>
          </div>
          <div class="provider-list">
            <Show when={shown().filter(official).length > 0 || showAntigravityOfficial() || showOpenCodeOfficial()}>
              <section>
                <h3>{t('desktop.settingsModels.officialProviders')}</h3>
                <div class="provider-grid">
                  <For each={shown().filter(official)}>
                    {(item) => (
                      <button
                        class={['entry provider-card-entry', { 'is-unavailable': !item.available }]}
                        type="button"
                        onClick={() => setActive(item)}
                      >
                        <span class="provider-card-icon">
                          <Icon name={categoryIcon(item)} />
                        </span>
                        <span class="entry-copy">
                          <strong>{presetLabel(item, language())}</strong>
                          <span>{capabilityBadge(item)}</span>
                        </span>
                        <Icon name="next" />
                      </button>
                    )}
                  </For>
                  <Show when={showAntigravityOfficial()}>
                    <button class="entry provider-card-entry" type="button" onClick={() => setActive('antigravity')}>
                      <span class="provider-card-icon">
                        <Icon name="sparkles" />
                      </span>
                      <span class="entry-copy">
                        <strong>Antigravity</strong>
                        <span>{t('desktop.settingsModels.googleApiKey')}</span>
                      </span>
                      <Icon name="next" />
                    </button>
                  </Show>
                  <Show when={showOpenCodeOfficial()}>
                    <button class="entry provider-card-entry" type="button" onClick={() => setActive('opencode')}>
                      <span class="provider-card-icon">
                        <Icon name="terminal" />
                      </span>
                      <span class="entry-copy">
                        <strong>OpenCode</strong>
                        <span>{t('desktop.settingsModels.freeModelsNoAccount')}</span>
                      </span>
                      <Icon name="next" />
                    </button>
                  </Show>
                </div>
              </section>
            </Show>

            <For
              each={[
                {
                  label: t('desktop.settingsModels.apiSubscriptionProviders'),
                  items: shown().filter((item) => !official(item) && !item.local && item.id !== 'opencode'),
                },
                { label: t('desktop.settingsModels.localServices'), items: shown().filter((item) => item.local) },
              ]}
            >
              {(group) => (
                <Show when={group.items.length > 0}>
                  <section>
                    <h3>{group.label}</h3>
                    <div class="provider-grid">
                      <For each={group.items}>
                        {(item) => (
                          <button
                            class={['entry provider-card-entry', { 'is-unavailable': !item.available }]}
                            type="button"
                            onClick={() => setActive(item)}
                          >
                            <span class="provider-card-icon">
                              <Icon name={categoryIcon(item)} />
                            </span>
                            <span class="entry-copy">
                              <strong>{presetLabel(item, language())}</strong>
                              <span>{capabilityBadge(item)}</span>
                            </span>
                            <Icon name="next" />
                          </button>
                        )}
                      </For>
                    </div>
                  </section>
                </Show>
              )}
            </For>

            <Show when={harnessEntries().length > 0}>
              <section>
                <h3>{t('desktop.settingsModels.localHarnessesAcpEngines')}</h3>
                <div class="provider-grid harness-grid">
                  <For each={harnessEntries()}>
                    {(entry) => (
                      <button class="entry provider-card-entry" type="button" onClick={() => setActive(entry.id)}>
                        <span class="provider-card-icon">
                          <Icon name={entry.icon} />
                        </span>
                        <span class="entry-copy">
                          <strong>{entry.name}</strong>
                          <span>{entry.subtitle}</span>
                        </span>
                        <Icon name="next" />
                      </button>
                    )}
                  </For>
                </div>
              </section>
            </Show>

            <Show
              when={
                shown().length === 0 &&
                !showAntigravityOfficial() &&
                !showOpenCodeOfficial() &&
                harnessEntries().length === 0
              }
            >
              <Empty icon="search" compact label={t('desktop.base.noMatches')} />
            </Show>
          </div>
        </Match>

        <Match when={active() === 'antigravity'}>
          <button type="button" class="breadcrumb" onClick={back}>
            <Icon name="back" />
            {t('desktop.base.back')}
          </button>
          <AntigravityConnect onClose={props.onClose} onConnected={props.onConnected} />
          <ExternalHarnessImportBanner onNavigate={props.onClose} />
        </Match>

        <Match when={active() === 'opencode'}>
          <button type="button" class="breadcrumb" onClick={back}>
            <Icon name="back" />
            {t('desktop.base.back')}
          </button>
          <OpenCodeConnect onClose={props.onClose} onConnected={props.onConnected} />
          <ExternalHarnessImportBanner onNavigate={props.onClose} />
        </Match>

        <Match when={active() === 'deepseek-harness'}>
          <button type="button" class="breadcrumb" onClick={back}>
            <Icon name="back" />
            {t('desktop.base.back')}
          </button>
          <DeepSeekHarnessConnect onClose={props.onClose} onConnected={props.onConnected} />
          <ExternalHarnessImportBanner onNavigate={props.onClose} />
        </Match>

        <Match when={active() === 'acp-registry'}>
          <button type="button" class="breadcrumb" onClick={back}>
            <Icon name="back" />
            {t('desktop.base.back')}
          </button>
          <AcpRegistryConnect
            onClose={props.onClose}
            onConnected={props.onConnected}
            onSwitchCustom={() => setActive('acp-plugin')}
          />
          <ExternalHarnessImportBanner onNavigate={props.onClose} />
        </Match>

        <Match when={active() === 'acp-plugin'}>
          <button type="button" class="breadcrumb" onClick={back}>
            <Icon name="back" />
            {t('desktop.base.back')}
          </button>
          <AcpPluginConnect onClose={props.onClose} onConnected={props.onConnected} />
          <ExternalHarnessImportBanner onNavigate={props.onClose} />
        </Match>

        <Match when={active()}>
          <button type="button" class="breadcrumb" onClick={back}>
            <Icon name="back" />
            {t('desktop.base.back')}
          </button>
          <Switch>
            <Match when={activePreset() && !activePreset()!.available}>
              <div class="cloud-guidance-card">
                <div class="cloud-guidance-head">
                  <span class="status-chip warn">{t('desktop.settingsModels.requiresCompatibleGateway')}</span>
                  <Show when={activePreset()?.guidance?.kind === 'aws-bedrock'}>
                    <span class={`status-chip ${guidance.data()?.awsCredentialsDetected ? 'passed' : 'muted'}`}>
                      {guidance.data()?.awsCredentialsDetected
                        ? t('desktop.settingsModels.localAwsCredentialsDetected')
                        : t('desktop.settingsModels.noLocalAwsCredentialsDetected')}
                    </span>
                  </Show>
                  <Show when={activePreset()?.guidance?.kind === 'google-vertex'}>
                    <span class={`status-chip ${guidance.data()?.gcpAdcDetected ? 'passed' : 'muted'}`}>
                      {guidance.data()?.gcpAdcDetected
                        ? t('desktop.settingsModels.localGcpAdcDetected')
                        : t('desktop.settingsModels.noLocalGcpAdcDetected')}
                    </span>
                  </Show>
                </div>
                <p>{ti(activePreset()?.guidance?.summaryKey ?? 'presets.providerGuidance.unsupportedFallback')}</p>
                <Show when={activePreset()?.guidance}>{(g) => <p class="muted">{ti(g().credentialNoteKey)}</p>}</Show>
                <div class="actions">
                  <Action primary icon="plug" onClick={() => setActive('custom')}>
                    {t('desktop.settingsModels.connectCompatibleGateway')}
                  </Action>
                  <Show when={activePreset()?.docsUrl}>
                    <Action onClick={() => void invoke('models.openProviderDocs', { id: activePreset()?.id })}>
                      {t('desktop.settingsModels.providerDocumentation')}
                    </Action>
                  </Show>
                </div>
              </div>
            </Match>

            <Match when={activePreset()?.id === 'openai-api' && !useApiKey() && !useCodexCli()}>
              <ChatGptConnect
                onClose={props.onClose}
                onConnected={(connectionId) => {
                  if (connectionId) props.onConnected?.(connectionId);
                }}
                onUseCodex={() => setUseCodexCli(true)}
                onUseApi={() => setUseApiKey(true)}
              />
            </Match>

            <Match when={activePreset()?.id === 'openai-api' && !useApiKey() && useCodexCli()}>
              <CodexConnect onClose={props.onClose} onApi={() => setUseApiKey(true)} onConnected={props.onConnected} />
              <ExternalHarnessImportBanner onNavigate={props.onClose} />
            </Match>

            <Match when={activePreset()?.id === 'anthropic-api' && !useApiKey()}>
              <ClaudeConnect onClose={props.onClose} onApi={() => setUseApiKey(true)} onConnected={props.onConnected} />
              <ExternalHarnessImportBanner onNavigate={props.onClose} />
            </Match>

            <Match when={activePreset() && activeOAuth() && !useApiKey()}>
              <OAuthConnect
                autoStart={allowAutoStartOAuth()}
                onConnected={props.onConnected}
                preset={activePreset()!}
                descriptor={activeOAuth()!}
                onClose={props.onClose}
                onApi={
                  getPresetOnboardingDescriptor(activePreset()!.id)?.allowApiKeyFallback === false
                    ? undefined
                    : () => setUseApiKey(true)
                }
              />
            </Match>

            <Match when={true}>
              <ProviderEndpointForm
                preset={active() === 'custom' ? undefined : activePreset()}
                localGuidance={guidance.data()}
                onConnected={props.onConnected}
                onClose={props.onClose}
              />
            </Match>
          </Switch>
        </Match>
      </Switch>
    </Modal>
  );
}
