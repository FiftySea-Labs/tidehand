import { translateForDesktop } from '@tidehand/i18n/desktop';
import { createMemo, createSignal, For, Match, Show, Switch } from 'solid-js';
import { providerOAuthDescriptor } from '../../../shared/provider-oauth';
import { providerPresets, type ProviderPreset } from '../../../shared/provider-presets';
import { createHostQuery, invoke } from '../../app/host';
import { useI18n, usePreferences } from '../../i18n/preferences';
import { Action, Empty, Modal } from '../../ui/components';
import { Icon, type IconName } from '../../ui/icons';
import { AntigravityConnect } from './AntigravityConnect';
import { ClaudeConnect } from './ClaudeConnect';
import { CodexConnect } from './CodexConnect';
import { AcpPluginConnect, OpenCodeConnect } from './HarnessConnect';
import { OAuthConnect } from './OAuthConnect';
import { presetLabel, ProviderEndpointForm } from './ProviderEndpointForm';

const subscriptions: Record<string, string> = {
  'openai-api': 'Codex',
  'anthropic-api': 'Claude Code',
  'xai-api': 'SuperGrok',
};

type CloudGuidanceInfo = {
  awsCredentialsDetected: boolean;
  gcpAdcDetected: boolean;
  localServices: {
    ollama: { reachable: boolean; baseUrl: string };
    lmstudio: { reachable: boolean; baseUrl: string };
    vllm: { reachable: boolean; baseUrl: string };
  };
};

type ActiveChoice = ProviderPreset | 'custom' | 'antigravity' | 'opencode' | 'acp-plugin';

/**
 * Searchable provider and standalone harness directory modal with integrated
 * Custom Provider, OpenCode ACP, ACP Plugin Engine, OAuth/Device-Code, and
 * cloud/local guidance flows.
 */
export function ProviderWizard(props: { onClose: () => void }) {
  const { t, language, i18nT } = usePreferences();
  const { t: ti } = useI18n();
  const [query, setQuery] = createSignal('');
  const [active, setActive] = createSignal<ActiveChoice>();
  const [useApiKey, setUseApiKey] = createSignal(false);
  const guidance = createHostQuery<CloudGuidanceInfo>('models.cloudGuidance');
  const term = () => query().trim().toLocaleLowerCase();
  const official = (item: ProviderPreset) => Object.hasOwn(subscriptions, item.id);
  const antigravitySearchIndex = `${translateForDesktop('en')('desktop.settingsModels.antigravitySearchKeywords')} ${translateForDesktop('zh-CN')('desktop.settingsModels.antigravitySearchKeywords')}`.toLocaleLowerCase();
  const opencodeSearchIndex = `${translateForDesktop('en')('desktop.settingsModels.opencodeSearchKeywords')} ${translateForDesktop('zh-CN')('desktop.settingsModels.opencodeSearchKeywords')}`.toLocaleLowerCase();
  const shown = createMemo(() =>
    providerPresets.filter((item) =>
      [item.id, item.name, item.englishName, subscriptions[item.id]].join(' ').toLocaleLowerCase().includes(term()),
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
    const items: Array<{ id: 'acp-plugin'; name: string; subtitle: string; icon: IconName }> = [
      {
        id: 'acp-plugin',
        name: i18nT('desktop.settingsModels.acpPluginEngine'),
        subtitle: i18nT('desktop.settingsModels.standaloneLocalAcpExplicitCapabilities'),
        icon: 'plug',
      },
    ];
    return items.filter((item) =>
      (item.id + ' ' + item.name + ' ' + item.subtitle).toLocaleLowerCase().includes(term()),
    );
  });

  const name = () => {
    const item = active();
    if (item === 'custom') return i18nT('desktop.settingsModels.customProvider');
    if (item === 'antigravity') return 'Antigravity';
    if (item === 'opencode') return 'OpenCode';
    if (item === 'acp-plugin') return i18nT('desktop.settingsModels.standaloneAcpPluginEngine');
    return item ? presetLabel(item, language()) : t('addConnection');
  };

  const categoryIcon = (item: ProviderPreset): IconName => (item.local ? 'cpu' : official(item) ? 'user' : 'cloud');

  const capabilityBadge = (item: ProviderPreset) => {
    if (!item.available) return i18nT('desktop.settingsModels.guidance');
    if (item.id === 'openai-api') return i18nT('desktop.settingsModels.codexApiKey');
    if (item.id === 'anthropic-api') return i18nT('desktop.settingsModels.claudeCodeApiKey');
    if (item.id === 'xai-api') return i18nT('desktop.settingsModels.supergrokOauthApiKey');
    const oauth = providerOAuthDescriptor(item.id);
    if (oauth?.flow === 'pkce') return i18nT('desktop.settingsModels.oauthApiKey');
    if (oauth?.flow === 'device-code') {
      return item.id === 'github-copilot'
        ? i18nT('desktop.settingsModels.deviceCode')
        : i18nT('desktop.settingsModels.deviceCodeApiKey');
    }
    if (item.local) return i18nT('desktop.settingsModels.local');
    return 'API key';
  };

  function back() {
    setUseApiKey(false);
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
                aria-label={i18nT('desktop.settingsModels.searchProviders')}
                placeholder={i18nT('desktop.settingsModels.searchProviders2')}
                value={query()}
                onInput={(event) => setQuery(event.currentTarget.value)}
              />
            </label>
            <Action icon="plug" onClick={() => setActive('custom')}>
              {i18nT('desktop.settingsModels.customProvider')}
            </Action>
          </div>
          <div class="provider-list">
            <Show when={shown().filter(official).length > 0 || showAntigravityOfficial() || showOpenCodeOfficial()}>
              <section>
                <h3>{i18nT('desktop.settingsModels.officialProviders')}</h3>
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
                        <span>{i18nT('desktop.settingsModels.googleApiKey')}</span>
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
                        <span>{i18nT('desktop.settingsModels.freeModelsNoAccount')}</span>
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
                  label: i18nT('desktop.settingsModels.apiSubscriptionProviders'),
                  items: shown().filter((item) => !official(item) && !item.local && item.id !== 'opencode'),
                },
                { label: i18nT('desktop.settingsModels.localServices'), items: shown().filter((item) => item.local) },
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
                <h3>{i18nT('desktop.settingsModels.localHarnessesAcpEngines')}</h3>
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
              <Empty icon="search" compact label={t('noMatches')} />
            </Show>
          </div>
        </Match>

        <Match when={active() === 'antigravity'}>
          <button type="button" class="breadcrumb" onClick={back}>
            <Icon name="back" />
            {t('back')}
          </button>
          <AntigravityConnect onClose={props.onClose} />
        </Match>

        <Match when={active() === 'opencode'}>
          <button type="button" class="breadcrumb" onClick={back}>
            <Icon name="back" />
            {t('back')}
          </button>
          <OpenCodeConnect onClose={props.onClose} />
        </Match>

        <Match when={active() === 'acp-plugin'}>
          <button type="button" class="breadcrumb" onClick={back}>
            <Icon name="back" />
            {t('back')}
          </button>
          <AcpPluginConnect onClose={props.onClose} />
        </Match>

        <Match when={active()}>
          <button type="button" class="breadcrumb" onClick={back}>
            <Icon name="back" />
            {t('back')}
          </button>
          <Switch>
            <Match when={activePreset() && !activePreset()!.available}>
              <div class="cloud-guidance-card">
                <div class="cloud-guidance-head">
                  <span class="status-chip warn">{i18nT('desktop.settingsModels.requiresCompatibleGateway')}</span>
                  <Show when={activePreset()?.guidance?.kind === 'aws-bedrock'}>
                    <span class={`status-chip ${guidance.data()?.awsCredentialsDetected ? 'passed' : 'muted'}`}>
                      {guidance.data()?.awsCredentialsDetected
                        ? i18nT('desktop.settingsModels.localAwsCredentialsDetected')
                        : i18nT('desktop.settingsModels.noLocalAwsCredentialsDetected')}
                    </span>
                  </Show>
                  <Show when={activePreset()?.guidance?.kind === 'google-vertex'}>
                    <span class={`status-chip ${guidance.data()?.gcpAdcDetected ? 'passed' : 'muted'}`}>
                      {guidance.data()?.gcpAdcDetected
                        ? i18nT('desktop.settingsModels.localGcpAdcDetected')
                        : i18nT('desktop.settingsModels.noLocalGcpAdcDetected')}
                    </span>
                  </Show>
                </div>
                <p>{ti(activePreset()?.guidance?.summaryKey ?? 'presets.providerGuidance.unsupportedFallback')}</p>
                <Show when={activePreset()?.guidance}>{(g) => <p class="muted">{ti(g().credentialNoteKey)}</p>}</Show>
                <div class="actions">
                  <Action primary icon="plug" onClick={() => setActive('custom')}>
                    {i18nT('desktop.settingsModels.connectCompatibleGateway')}
                  </Action>
                  <Show when={activePreset()?.docsUrl}>
                    <Action onClick={() => void invoke('models.openProviderDocs', { id: activePreset()?.id })}>
                      {i18nT('desktop.settingsModels.providerDocumentation')}
                    </Action>
                  </Show>
                </div>
              </div>
            </Match>

            <Match when={activePreset()?.id === 'openai-api' && !useApiKey()}>
              <CodexConnect onClose={props.onClose} onApi={() => setUseApiKey(true)} />
            </Match>

            <Match when={activePreset()?.id === 'anthropic-api' && !useApiKey()}>
              <ClaudeConnect onClose={props.onClose} onApi={() => setUseApiKey(true)} />
            </Match>

            <Match when={activePreset() && activeOAuth() && !useApiKey()}>
              <OAuthConnect
                preset={activePreset()!}
                descriptor={activeOAuth()!}
                onClose={props.onClose}
                onApi={activePreset()!.id === 'github-copilot' ? undefined : () => setUseApiKey(true)}
              />
            </Match>

            <Match when={true}>
              <ProviderEndpointForm
                preset={active() === 'custom' ? undefined : activePreset()}
                localGuidance={guidance.data()}
                onClose={props.onClose}
              />
            </Match>
          </Switch>
        </Match>
      </Switch>
    </Modal>
  );
}
