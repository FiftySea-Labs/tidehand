import { createMemo, createSignal, For, Match, Show, Switch } from 'solid-js';
import { providerOAuthDescriptor } from '../../../shared/provider-oauth';
import { providerPresets, type ProviderPreset } from '../../../shared/provider-presets';
import { createHostQuery, invoke } from '../../app/host';
import { usePreferences } from '../../i18n/preferences';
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
  const { t, tr, language } = usePreferences();
  const [query, setQuery] = createSignal('');
  const [active, setActive] = createSignal<ActiveChoice>();
  const [useApiKey, setUseApiKey] = createSignal(false);
  const guidance = createHostQuery<CloudGuidanceInfo>('models.cloudGuidance');
  const term = () => query().trim().toLocaleLowerCase();
  const official = (item: ProviderPreset) => Object.hasOwn(subscriptions, item.id);
  const shown = createMemo(() =>
    providerPresets.filter((item) =>
      [item.id, item.name, item.nameEn, subscriptions[item.id]].join(' ').toLocaleLowerCase().includes(term()),
    ),
  );

  const showAntigravityOfficial = createMemo(() => {
    const search = term();
    if (!search) return true;
    return 'antigravity google gemini agy acp 谷歌'.includes(search);
  });

  const showOpenCodeOfficial = createMemo(() => {
    const search = term();
    if (!search) return true;
    return 'opencode zen go free acp 免费 免账号'.includes(search);
  });

  const harnessEntries = createMemo(() => {
    const items: Array<{ id: 'acp-plugin'; name: string; subtitle: string; icon: IconName }> = [
      {
        id: 'acp-plugin',
        name: tr('ACP Plugin Engine', 'ACP 插件引擎'),
        subtitle: tr('Standalone local ACP · Explicit capabilities', '单机本地 ACP · 显式能力边界'),
        icon: 'plug',
      },
    ];
    return items.filter((item) =>
      (item.id + ' ' + item.name + ' ' + item.subtitle).toLocaleLowerCase().includes(term()),
    );
  });

  const name = () => {
    const item = active();
    if (item === 'custom') return tr('Custom provider', '自定义供应商');
    if (item === 'antigravity') return 'Antigravity';
    if (item === 'opencode') return 'OpenCode';
    if (item === 'acp-plugin') return tr('Standalone ACP Plugin Engine', '单机 ACP 插件引擎');
    return item ? presetLabel(item, language()) : t('addConnection');
  };

  const categoryIcon = (item: ProviderPreset): IconName => (item.local ? 'cpu' : official(item) ? 'user' : 'cloud');

  const capabilityBadge = (item: ProviderPreset) => {
    if (!item.available) return tr('Guidance', '配置说明');
    if (item.id === 'openai-api') return tr('Codex · API key', 'Codex · API Key');
    if (item.id === 'anthropic-api') return tr('Claude Code · API key', 'Claude Code · API Key');
    if (item.id === 'xai-api') return tr('SuperGrok OAuth · API key', 'SuperGrok 登录 · API Key');
    const oauth = providerOAuthDescriptor(item.id);
    if (oauth?.flow === 'pkce') return tr('OAuth · API key', 'OAuth · API Key');
    if (oauth?.flow === 'device-code') {
      return item.id === 'github-copilot'
        ? tr('Device code', '设备码登录')
        : tr('Device code · API key', '设备码 · API Key');
    }
    if (item.local) return tr('Local', '本机');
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
                aria-label={tr('Search providers', '搜索供应商')}
                placeholder={tr('Search providers…', '搜索供应商…')}
                value={query()}
                onInput={(event) => setQuery(event.currentTarget.value)}
              />
            </label>
            <Action icon="plug" onClick={() => setActive('custom')}>
              {tr('Custom provider', '自定义供应商')}
            </Action>
          </div>
          <div class="provider-list">
            <Show when={shown().filter(official).length > 0 || showAntigravityOfficial() || showOpenCodeOfficial()}>
              <section>
                <h3>{tr('Official providers', '官方供应商')}</h3>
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
                        <span>{tr('Google · API key', 'Google 登录 · API Key')}</span>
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
                        <span>{tr('Free models · No account', '免费模型 · 免账号')}</span>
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
                  label: tr('API & Subscription providers', 'API 与订阅供应商'),
                  items: shown().filter((item) => !official(item) && !item.local && item.id !== 'opencode'),
                },
                { label: tr('Local services', '本机服务'), items: shown().filter((item) => item.local) },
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
                <h3>{tr('Local harnesses & ACP engines', '本机 Harness 与 ACP 引擎')}</h3>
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
                  <span class="status-chip warn">{tr('Requires compatible gateway', '需通过兼容网关接入')}</span>
                  <Show when={activePreset()?.guidance?.kind === 'aws-bedrock'}>
                    <span class={`status-chip ${guidance.data()?.awsCredentialsDetected ? 'passed' : 'muted'}`}>
                      {guidance.data()?.awsCredentialsDetected
                        ? tr('Local AWS credentials detected', '检测到本机 AWS 凭据')
                        : tr('No local AWS credentials detected', '未检测到本机 AWS 凭据')}
                    </span>
                  </Show>
                  <Show when={activePreset()?.guidance?.kind === 'google-vertex'}>
                    <span class={`status-chip ${guidance.data()?.gcpAdcDetected ? 'passed' : 'muted'}`}>
                      {guidance.data()?.gcpAdcDetected
                        ? tr('Local GCP ADC detected', '检测到本机 GCP ADC 凭据')
                        : tr('No local GCP ADC detected', '未检测到本机 GCP ADC 凭据')}
                    </span>
                  </Show>
                </div>
                <p>
                  {language() === 'zh-CN'
                    ? (activePreset()?.guidance?.summaryZh ?? '该供应商要求的原生云签名协议暂未内置。')
                    : (activePreset()?.guidance?.summary ??
                      'This provider requires a native cloud protocol TideHand does not sign yet.')}
                </p>
                <Show when={activePreset()?.guidance}>
                  <p class="muted">
                    {language() === 'zh-CN'
                      ? activePreset()?.guidance?.credentialNoteZh
                      : activePreset()?.guidance?.credentialNote}
                  </p>
                </Show>
                <div class="actions">
                  <Action primary icon="plug" onClick={() => setActive('custom')}>
                    {tr('Connect compatible gateway', '通过自定义供应商接入')}
                  </Action>
                  <Show when={activePreset()?.docsUrl}>
                    <Action onClick={() => void invoke('models.openProviderDocs', { id: activePreset()?.id })}>
                      {tr('Provider documentation', '查看官方文档')}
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
