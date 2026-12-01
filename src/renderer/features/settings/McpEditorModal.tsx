import { createSignal, For, Show } from 'solid-js';
import type { McpAuthKind, McpTransportKind } from '../../../shared/app-catalog';
import { HostFailure, invoke } from '../../app/host';
import { usePreferences } from '../../i18n/preferences';
import { LocalPathField } from '../../ui/LocalPathField';
import { Action, ChoiceGroup, Field, Modal } from '../../ui/components';
import { CheckField, ErrorNotice, LiveForm } from '../../ui/live';
import type { McpServer } from './capability-types';

type PairRow = { key: string; value: string; secret?: boolean };

function initialPairs(plain?: Record<string, string>, secretKeys?: string[]): PairRow[] {
  const rows: PairRow[] = Object.entries(plain ?? {}).map(([key, value]) => ({ key, value, secret: false }));
  for (const key of secretKeys ?? []) {
    rows.push({ key, value: '', secret: true });
  }
  return rows.length ? rows : [{ key: '', value: '', secret: false }];
}

function splitPairs(rows: PairRow[]) {
  const plain: Record<string, string> = {};
  const secret: Record<string, string> = {};
  let hasSecretEdits = false;
  for (const row of rows) {
    const key = row.key.trim();
    if (!key) continue;
    if (row.secret) {
      if (row.value.trim()) {
        secret[key] = row.value;
        hasSecretEdits = true;
      }
    } else {
      plain[key] = row.value;
    }
  }
  return { plain, secret, hasSecretEdits };
}

function parseArgLines(raw: string): string[] {
  return raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

/**
 * Form-driven MCP server editor supporting both remote Streamable HTTP/OAuth
 * servers and local stdio commands with automatic runtime resolution.
 */
export function McpEditorModal(props: { server?: McpServer; onClose: () => void }) {
  const { t, tr } = usePreferences();
  const [transport, setTransport] = createSignal<McpTransportKind>(props.server?.transport ?? 'http');
  const [name, setName] = createSignal(props.server?.name ?? '');
  const [accountLabel, setAccountLabel] = createSignal(props.server?.accountLabel ?? '');
  // HTTP fields
  const [url, setUrl] = createSignal(props.server?.url ?? '');
  const [authKind, setAuthKind] = createSignal<McpAuthKind>(props.server?.authKind ?? 'oauth');
  const [oauthClientId, setOauthClientId] = createSignal(props.server?.oauthClientId ?? '');
  const [headerRows, setHeaderRows] = createSignal<PairRow[]>(
    initialPairs(props.server?.headers, props.server?.secretHeaderNames),
  );
  const [clearSecretHeaders, setClearSecretHeaders] = createSignal(false);
  // Stdio fields
  const [command, setCommand] = createSignal(props.server?.command ?? '');
  const [resolvedPath, setResolvedPath] = createSignal('');
  const [resolveError, setResolveError] = createSignal<unknown>();
  const [argsText, setArgsText] = createSignal((props.server?.args ?? []).join('\n'));
  const [cwd, setCwd] = createSignal(props.server?.cwd ?? '');
  const [envRows, setEnvRows] = createSignal<PairRow[]>(initialPairs(props.server?.env, props.server?.secretNames));
  const [clearSecretEnv, setClearSecretEnv] = createSignal(false);

  async function resolveRuntime() {
    setResolveError(undefined);
    setResolvedPath('');
    if (!command().trim()) return;
    try {
      const res = await invoke<{ command: string }>('apps.resolveRuntime', { command: command().trim() });
      setResolvedPath(res.command);
    } catch (error) {
      setResolveError(error);
    }
  }

  function updateRow(list: () => PairRow[], setter: (rows: PairRow[]) => void, index: number, patch: Partial<PairRow>) {
    setter(list().map((row, idx) => (idx === index ? { ...row, ...patch } : row)));
  }

  function removeRow(list: () => PairRow[], setter: (rows: PairRow[]) => void, index: number) {
    const next = list().filter((_, idx) => idx !== index);
    setter(next.length ? next : [{ key: '', value: '', secret: false }]);
  }

  const canSubmit = () =>
    Boolean(name().trim()) && (transport() === 'http' ? Boolean(url().trim()) : Boolean(command().trim()));

  return (
    <Modal
      title={props.server ? tr('Edit MCP server', '编辑 MCP 服务') : tr('Add custom MCP', '添加自定义 MCP')}
      onClose={props.onClose}
    >
      <LiveForm
        disabled={!canSubmit()}
        onSubmit={() => {
          if (transport() === 'http') {
            const { plain, secret, hasSecretEdits } = splitPairs(headerRows());
            if (
              authKind() === 'headers' &&
              !props.server?.secretHeaderNames?.length &&
              !hasSecretEdits &&
              !Object.keys(plain).length
            ) {
              throw new HostFailure('INVALID_INPUT');
            }
            return invoke('tools.save', {
              id: props.server?.id,
              expectedVersion: props.server?.version,
              transport: 'http',
              name: name().trim(),
              accountLabel: accountLabel().trim() || undefined,
              url: url().trim(),
              authKind: authKind(),
              oauthClientId: authKind() === 'oauth' ? oauthClientId().trim() || undefined : undefined,
              headers: plain,
              ...(clearSecretHeaders() ? { secretHeaders: {} } : hasSecretEdits ? { secretHeaders: secret } : {}),
            });
          }
          const { plain, secret, hasSecretEdits } = splitPairs(envRows());
          return invoke('tools.save', {
            id: props.server?.id,
            expectedVersion: props.server?.version,
            transport: 'stdio',
            name: name().trim(),
            command: command().trim(),
            args: parseArgLines(argsText()),
            cwd: cwd().trim() || undefined,
            env: plain,
            ...(clearSecretEnv() ? { secretEnv: {} } : hasSecretEdits ? { secretEnv: secret } : {}),
          });
        }}
        onSuccess={props.onClose}
      >
        <Show when={!props.server}>
          <div class="field">
            <span>{tr('Connection type', '连接方式')}</span>
            <ChoiceGroup
              label={tr('Connection type', '连接方式')}
              value={transport()}
              onChange={setTransport}
              items={[
                { value: 'http', label: tr('Remote HTTP', '远程 HTTP') },
                { value: 'stdio', label: tr('Local command', '本机命令 (stdio)') },
              ]}
            />
          </div>
        </Show>

        <Field
          label={t('name')}
          required
          value={name()}
          onInput={setName}
          placeholder={tr('e.g. Notion Workspace', '例如：Notion 工作区')}
        />

        <Show
          when={transport() === 'http'}
          fallback={
            <>
              <div class="runtime-command-field">
                <LocalPathField
                  label={t('command')}
                  required
                  placeholder={tr('Command name (npx, uvx) or path', '命令名（如 npx、uvx）或可执行路径')}
                  value={command()}
                  onChange={(value) => {
                    setCommand(value);
                    setResolvedPath('');
                    setResolveError(undefined);
                  }}
                  choices={['file']}
                />
                <Action onClick={() => void resolveRuntime()}>{tr('Locate', '定位路径')}</Action>
              </div>
              <Show when={resolvedPath()}>
                <p class="muted runtime-resolved">{resolvedPath()}</p>
              </Show>
              <ErrorNotice error={resolveError()} />
              <Field
                label={tr('Arguments (one per line)', '启动参数（每行一项）')}
                multiline
                value={argsText()}
                onInput={setArgsText}
                placeholder={'-y\nmcp-icloud@2.1.4'}
              />
              <LocalPathField
                label={tr('Working directory', '工作目录')}
                value={cwd()}
                onChange={setCwd}
                choices={['directory']}
              />
              <details class="live-disclosure">
                <summary>{tr('Environment variables', '环境变量')}</summary>
                <div class="kv-editor">
                  <For each={envRows()}>
                    {(row, index) => (
                      <div class="kv-row">
                        <input
                          class="setting-input"
                          value={row.key}
                          placeholder="NAME"
                          onInput={(e) => updateRow(envRows, setEnvRows, index(), { key: e.currentTarget.value })}
                        />
                        <input
                          class="setting-input"
                          type={row.secret ? 'password' : 'text'}
                          value={row.value}
                          placeholder={row.secret ? tr('Secret value', '敏感值（留空保持不变）') : tr('Value', '值')}
                          onInput={(e) => updateRow(envRows, setEnvRows, index(), { value: e.currentTarget.value })}
                        />
                        <label class="kv-secret-check">
                          <input
                            type="checkbox"
                            checked={Boolean(row.secret)}
                            onChange={(e) =>
                              updateRow(envRows, setEnvRows, index(), { secret: e.currentTarget.checked })
                            }
                          />
                          <span>{tr('Secret', '加密')}</span>
                        </label>
                        <Action onClick={() => removeRow(envRows, setEnvRows, index())}>{tr('Remove', '删除')}</Action>
                      </div>
                    )}
                  </For>
                  <Action icon="plus" onClick={() => setEnvRows([...envRows(), { key: '', value: '', secret: false }])}>
                    {tr('Add variable', '添加变量')}
                  </Action>
                </div>
                <Show when={props.server?.secretNames?.length}>
                  <CheckField
                    label={tr('Clear saved secret variables', '清除已保存的加密变量')}
                    checked={clearSecretEnv()}
                    onChange={setClearSecretEnv}
                  />
                </Show>
              </details>
            </>
          }
        >
          <Field
            label={t('endpoint')}
            required
            value={url()}
            onInput={setUrl}
            placeholder="https://mcp.example.com/mcp"
          />
          <Field
            label={tr('Account label (optional)', '账号标签（可选）')}
            value={accountLabel()}
            onInput={setAccountLabel}
            placeholder={tr('e.g. Work or Personal', '例如：工作 / 个人')}
          />
          <div class="field">
            <span>{tr('Authentication', '认证方式')}</span>
            <ChoiceGroup
              label={tr('Authentication', '认证方式')}
              value={authKind()}
              onChange={setAuthKind}
              items={[
                { value: 'oauth', label: tr('Browser OAuth', '浏览器 OAuth') },
                { value: 'headers', label: tr('API Key / Header', 'API Key / 请求头') },
                { value: 'none', label: tr('None', '免登录') },
              ]}
            />
          </div>

          <Show when={authKind() === 'oauth'}>
            <details class="live-disclosure">
              <summary>{tr('Custom OAuth app (optional)', '自定义 OAuth 应用（可选）')}</summary>
              <Field
                label={tr('Client ID', '客户端 ID (Client ID)')}
                value={oauthClientId()}
                onInput={setOauthClientId}
                placeholder={tr(
                  'Only needed if server does not support dynamic registration',
                  '仅当服务端不支持动态注册时填写',
                )}
              />
              <p class="muted">
                {tr('Callback URL: http://127.0.0.1:28417/callback', '回调地址：http://127.0.0.1:28417/callback')}
              </p>
            </details>
          </Show>

          <Show when={authKind() === 'headers'}>
            <div class="kv-editor">
              <For each={headerRows()}>
                {(row, index) => (
                  <div class="kv-row">
                    <input
                      class="setting-input"
                      value={row.key}
                      placeholder="Authorization"
                      onInput={(e) => updateRow(headerRows, setHeaderRows, index(), { key: e.currentTarget.value })}
                    />
                    <input
                      class="setting-input"
                      type={row.secret ? 'password' : 'text'}
                      value={row.value}
                      placeholder={
                        row.secret ? tr('Bearer ...', '敏感值（留空保持不变）') : tr('Header value', '请求头值')
                      }
                      onInput={(e) => updateRow(headerRows, setHeaderRows, index(), { value: e.currentTarget.value })}
                    />
                    <label class="kv-secret-check">
                      <input
                        type="checkbox"
                        checked={Boolean(row.secret)}
                        onChange={(e) =>
                          updateRow(headerRows, setHeaderRows, index(), { secret: e.currentTarget.checked })
                        }
                      />
                      <span>{tr('Secret', '加密')}</span>
                    </label>
                    <Action onClick={() => removeRow(headerRows, setHeaderRows, index())}>
                      {tr('Remove', '删除')}
                    </Action>
                  </div>
                )}
              </For>
              <Action
                icon="plus"
                onClick={() => setHeaderRows([...headerRows(), { key: '', value: '', secret: true }])}
              >
                {tr('Add header', '添加请求头')}
              </Action>
            </div>
            <Show when={props.server?.secretHeaderNames?.length}>
              <CheckField
                label={tr('Clear saved secret headers', '清除已保存的加密请求头')}
                checked={clearSecretHeaders()}
                onChange={setClearSecretHeaders}
              />
            </Show>
          </Show>
        </Show>
      </LiveForm>
    </Modal>
  );
}
