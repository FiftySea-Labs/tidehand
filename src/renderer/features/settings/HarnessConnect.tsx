import { createSignal, Match, Show, Switch } from 'solid-js';
import { createHostAction, createHostQuery, invoke } from '../../app/host';
import { usePreferences } from '../../i18n/preferences';
import { Action, Field } from '../../ui/components';
import { Icon } from '../../ui/icons';
import { CheckField, ErrorNotice, LiveForm, SelectField } from '../../ui/live';
import type { ModelConnection } from './model-types';
import { createRuntimePreparation, RuntimeProgress } from './RuntimePreparation';

type LocalOpenCodeInfo = { available: boolean; executable?: string; detail?: string };
type OpenCodeSetupView = 'picker' | 'api-key' | 'advanced';

/**
 * OpenCode (ACP) connection selector offering opt-in zero-account free models
 * (via official signed OpenCode CLI + Zen anonymous lane), OpenCode API key
 * setup for Zen/Go, and advanced compatible/direct profile configuration.
 */
export function OpenCodeConnect(props: { onClose: () => void }) {
  const { t, tr } = usePreferences();
  const local = createHostQuery<LocalOpenCodeInfo>('models.localOpenCode');
  const action = createHostAction();
  const runtime = createRuntimePreparation('opencode');
  const [view, setView] = createSignal<OpenCodeSetupView>('picker');

  // OpenCode Zen / Go API key form state.
  const [keyName, setKeyName] = createSignal('OpenCode · Zen / Go');
  const [openCodeKey, setOpenCodeKey] = createSignal('');
  const [savedKeyConn, setSavedKeyConn] = createSignal<{ id: string; version: number }>();

  // Advanced compatible endpoint / custom profile state.
  const [name, setName] = createSignal('OpenCode (ACP)');
  const [mode, setMode] = createSignal<'compatible' | 'direct'>('compatible');
  const [baseUrl, setBaseUrl] = createSignal('https://api.openai.com/v1');
  const [apiKey, setApiKey] = createSignal('');
  const [modelId, setModelId] = createSignal('gpt-5.5');

  const localReady = () => local.data()?.available === true;
  const advancedReady = () =>
    !!name().trim() && !!modelId().trim() && (mode() === 'direct' ? !!apiKey().trim() : !!baseUrl().trim());

  function connectFree() {
    void action.execute(async () => {
      await runtime.prepare();
      return await invoke<ModelConnection>('models.connectFreeOpenCode');
    }, props.onClose);
  }

  return (
    <Switch>
      <Match when={view() === 'picker'}>
        <div class="provider-connect">
          <div class="connect-options">
            <button
              type="button"
              class="connect-option is-recommended"
              disabled={action.pending() || runtime.pending()}
              onClick={connectFree}
            >
              <span class="item-mark">
                <Icon name="sparkles" />
              </span>
              <span class="connect-option-copy">
                <strong>
                  {tr('Use free models (no account needed)', '免账号使用免费模型')}
                  <span class="status-chip picked">{tr('Free', '免费')}</span>
                  <Show when={localReady()}>
                    <span class="status-chip passed">{tr('CLI detected', '已检测到 CLI')}</span>
                  </Show>
                </strong>
                <span class="muted">
                  {localReady()
                    ? tr(
                        'Start immediately using your local OpenCode CLI and Zen free models.',
                        '直接使用本机已安装的 OpenCode CLI 接入 Zen 免费模型，无需登录。',
                      )
                    : tr(
                        'Downloads the official signed OpenCode CLI on demand (~106 MB) and connects Zen free models with no sign-in.',
                        '按需下载官方签名的 OpenCode CLI（约 106 MB），免登录直接启用 Zen 免费模型。',
                      )}
                </span>
              </span>
              <Icon name="next" />
            </button>

            <button
              type="button"
              class="connect-option"
              disabled={action.pending() || runtime.pending()}
              onClick={() => setView('api-key')}
            >
              <span class="item-mark">
                <Icon name="key" />
              </span>
              <span class="connect-option-copy">
                <strong>{tr('Use an OpenCode API key', '使用 OpenCode API Key')}</strong>
                <span class="muted">
                  {tr(
                    'Unlock OpenCode Go subscriptions and zero-retention paid Zen models.',
                    '填入个人 OpenCode API Key，解锁 OpenCode Go 订阅与零留存付费 Zen 模型。',
                  )}
                </span>
              </span>
              <Icon name="next" />
            </button>

            <button
              type="button"
              class="connect-option"
              disabled={action.pending() || runtime.pending()}
              onClick={() => setView('advanced')}
            >
              <span class="item-mark">
                <Icon name="terminal" />
              </span>
              <span class="connect-option-copy">
                <strong>{tr('Custom endpoint or provider profile', '自定义兼容端点或内置供应商')}</strong>
                <span class="muted">
                  {tr(
                    'Route OpenCode ACP through a TideHand-managed compatible endpoint or OpenAI/Anthropic key.',
                    '通过 TideHand 托管兼容端点或自有 OpenAI / Anthropic 密钥运行 OpenCode ACP。',
                  )}
                </span>
              </span>
              <Icon name="next" />
            </button>
          </div>

          <div class="guidance-note">
            <span class="status-chip warn">{tr('Free tier notice', '免费模型隐私与限流提示')}</span>
            <p class="muted">
              {tr(
                'Free models are served by OpenCode Zen with dynamic rate limits. Prompts sent to free models may be retained by upstream providers to improve models—avoid sending sensitive or confidential data.',
                '免费模型由 OpenCode Zen 提供并有动态速率限制；请求内容可能被上游留存用于模型改进，请勿发送敏感或机密信息。',
              )}
            </p>
          </div>

          <Show when={runtime.pending()}>
            <RuntimeProgress status={runtime.status()} onCancel={runtime.cancel} />
          </Show>
          <ErrorNotice error={action.error()} showCode={false} />
        </div>
      </Match>

      <Match when={view() === 'api-key'}>
        <div class="provider-connect">
          <div class="guidance-note">
            <span class="status-chip">{tr('OpenCode Zen / Go · Keychain', 'OpenCode Zen / Go · 钥匙串加密')}</span>
            <p class="muted">
              {tr(
                'Your OpenCode API key is stored in macOS Keychain and injected only into the isolated OpenCode process.',
                '你的 OpenCode API Key 仅存储在 macOS 钥匙串中，仅在隔离的 OpenCode 子进程内按需注入。',
              )}
            </p>
          </div>
          <LiveForm
            disabled={!keyName().trim() || !openCodeKey().trim() || runtime.pending()}
            onSubmit={async () => {
              await runtime.prepare();
              const existing = savedKeyConn();
              const saved = await invoke<ModelConnection>('models.saveConnection', {
                ...(existing ? { id: existing.id, expectedVersion: existing.version } : {}),
                kind: 'opencode',
                presetId: 'opencode',
                name: keyName().trim(),
                apiKey: openCodeKey().trim(),
              });
              setSavedKeyConn({ id: saved.id, version: saved.version });
              await invoke('models.refreshCatalog', { connectionId: saved.id });
              return saved;
            }}
            onSuccess={props.onClose}
          >
            <Field label={t('name')} required value={keyName()} onInput={setKeyName} />
            <Field
              label="OpenCode API Key"
              type="password"
              required
              value={openCodeKey()}
              placeholder="sk-..."
              onInput={setOpenCodeKey}
            />
          </LiveForm>
          <Show when={runtime.pending()}>
            <RuntimeProgress status={runtime.status()} onCancel={runtime.cancel} />
          </Show>
          <div class="actions">
            <Action onClick={() => setView('picker')}>
              {tr('Other OpenCode options', '返回其他 OpenCode 接入方式')}
            </Action>
          </div>
        </div>
      </Match>

      <Match when={view() === 'advanced'}>
        <div class="provider-connect">
          <LiveForm
            disabled={!advancedReady() || runtime.pending()}
            onSubmit={async () => {
              await runtime.prepare();
              return await invoke('models.saveConnection', {
                kind: 'opencode',
                name: name().trim(),
                ...(mode() === 'compatible' ? { baseUrl: baseUrl().trim() } : {}),
                ...(apiKey().trim() ? { apiKey: apiKey().trim() } : {}),
                configuredModels: true,
                models: [{ modelId: modelId().trim(), name: modelId().trim() }],
              });
            }}
            onSuccess={props.onClose}
          >
            <div class="guidance-note">
              <span class={`status-chip ${localReady() ? 'passed' : 'muted'}`}>
                {localReady()
                  ? tr('OpenCode CLI detected', '已检测到本机 OpenCode CLI')
                  : tr('OpenCode CLI prepared on demand', '按需自动准备 OpenCode CLI')}
              </span>
              <p class="muted">
                {tr(
                  'TideHand isolates OpenCode workspaces, disables project plugins/skills, and bridges only authorized tools.',
                  '搭把手会隔离 OpenCode 工作区、禁用项目插件与规则，并仅桥接当前运行获准的工具。',
                )}
              </p>
            </div>
            <Field label={t('name')} required value={name()} onInput={setName} />
            <SelectField
              label={tr('Connection mode', '接入模式')}
              value={mode()}
              items={[
                { value: 'compatible', label: tr('TideHand-managed compatible endpoint', 'TideHand 托管兼容端点') },
                {
                  value: 'direct',
                  label: tr('OpenCode built-in provider (provider/model)', 'OpenCode 内置供应商（provider/model）'),
                },
              ]}
              onChange={(value) => {
                setMode(value as 'compatible' | 'direct');
                if (value === 'direct' && !modelId().includes('/')) setModelId('openai/gpt-5.5');
              }}
            />
            <Show when={mode() === 'compatible'}>
              <Field
                label={t('endpoint')}
                type="url"
                required
                value={baseUrl()}
                placeholder="https://api.openai.com/v1"
                onInput={setBaseUrl}
              />
            </Show>
            <Field
              label="API Key"
              type="password"
              required={mode() === 'direct'}
              value={apiKey()}
              onInput={setApiKey}
            />
            <Field
              label={t('modelId')}
              required
              value={modelId()}
              placeholder={mode() === 'direct' ? 'openai/gpt-5.5' : 'gpt-5.5'}
              onInput={setModelId}
            />
          </LiveForm>
          <Show when={runtime.pending()}>
            <RuntimeProgress status={runtime.status()} onCancel={runtime.cancel} />
          </Show>
          <div class="actions">
            <Action onClick={() => setView('picker')}>
              {tr('Other OpenCode options', '返回其他 OpenCode 接入方式')}
            </Action>
          </div>
        </div>
      </Match>
    </Switch>
  );
}

/**
 * Standalone local ACP plugin engine registration form.
 * Declares local manifest metadata and explicit capability boundaries (fail-closed).
 */
export function AcpPluginConnect(props: { onClose: () => void }) {
  const { t, tr } = usePreferences();
  const [name, setName] = createSignal('');
  const [pluginId, setPluginId] = createSignal('');
  const [engineId, setEngineId] = createSignal('');
  const [command, setCommand] = createSignal('');
  const [argsText, setArgsText] = createSignal('');
  const [modelsText, setModelsText] = createSignal('');
  const [capTools, setCapTools] = createSignal(true);
  const [capGate, setCapGate] = createSignal(false);
  const [capEfforts, setCapEfforts] = createSignal(false);

  const ready = () => !!name().trim() && !!pluginId().trim() && !!engineId().trim() && !!command().trim();

  return (
    <LiveForm
      disabled={!ready()}
      onSubmit={() => {
        const args = argsText().trim() ? argsText().trim().split(/\s+/u) : [];
        const models = modelsText()
          .split(/[,\n]+/u)
          .map((item) => item.trim())
          .filter(Boolean)
          .map((id) => ({ id, name: id }));
        return invoke('models.registerAcpPlugin', {
          protocol: 'acp',
          name: name().trim(),
          pluginId: pluginId().trim(),
          engineId: engineId().trim(),
          command: command().trim(),
          args,
          capabilities: { tools: capTools(), permissionGate: capGate(), efforts: capEfforts(), models: true },
          models,
        });
      }}
      onSuccess={props.onClose}
    >
      <div class="guidance-note">
        <span class="status-chip">{tr('Standalone local ACP only', '仅单机本地 ACP 引擎')}</span>
        <p class="muted">
          {tr(
            'Undeclared capabilities fail closed and never silently fall back to Claude Code or Pi.',
            '未声明的能力会显式 fail-closed 拒绝，绝不静默回落到其他引擎。',
          )}
        </p>
      </div>
      <Field
        label={t('name')}
        required
        value={name()}
        placeholder={tr('e.g. Local ACP Harness', '例如：本机 ACP 引擎')}
        onInput={setName}
      />
      <div class="provider-headers">
        <Field
          label={tr('Plugin ID', '插件 ID')}
          required
          value={pluginId()}
          placeholder="my-plugin"
          onInput={setPluginId}
        />
        <Field
          label={tr('Engine ID', '引擎 ID')}
          required
          value={engineId()}
          placeholder="default"
          onInput={setEngineId}
        />
      </div>
      <Field
        label={tr('Local executable path', '本机插件入口路径')}
        required
        value={command()}
        placeholder="/usr/local/bin/my-acp-agent"
        onInput={setCommand}
      />
      <Field
        label={tr('Arguments (optional)', '启动参数（可选）')}
        value={argsText()}
        placeholder="--acp"
        onInput={setArgsText}
      />
      <Field
        label={tr('Initial model IDs (comma-separated, optional)', '初始模型 ID（逗号分隔，可选）')}
        value={modelsText()}
        placeholder="agent-default"
        onInput={setModelsText}
      />
      <div class="acp-cap-checks">
        <CheckField
          label={tr('Declares controlled tools (MCP)', '声明支持受控工具调用（MCP）')}
          checked={capTools()}
          onChange={setCapTools}
        />
        <CheckField
          label={tr('Declares per-turn permission gate', '声明支持每轮权限闸')}
          checked={capGate()}
          onChange={setCapGate}
        />
        <CheckField
          label={tr('Declares reasoning efforts', '声明支持推理强度')}
          checked={capEfforts()}
          onChange={setCapEfforts}
        />
      </div>
    </LiveForm>
  );
}
