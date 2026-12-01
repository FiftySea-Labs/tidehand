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
  const { t, i18nT } = usePreferences();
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
      title={props.server ? i18nT('desktop.settingsCapabilities.editMcpServer') : i18nT('desktop.settingsCapabilities.addCustomMcp')}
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
            <span>{i18nT('desktop.settingsCapabilities.connectionType')}</span>
            <ChoiceGroup
              label={i18nT('desktop.settingsCapabilities.connectionType')}
              value={transport()}
              onChange={setTransport}
              items={[
                { value: 'http', label: i18nT('desktop.settingsCapabilities.remoteHttp') },
                { value: 'stdio', label: i18nT('desktop.settingsCapabilities.localCommand') },
              ]}
            />
          </div>
        </Show>

        <Field
          label={t('name')}
          required
          value={name()}
          onInput={setName}
          placeholder={i18nT('desktop.settingsCapabilities.eGNotionWorkspace')}
        />

        <Show
          when={transport() === 'http'}
          fallback={
            <>
              <div class="runtime-command-field">
                <LocalPathField
                  label={t('command')}
                  required
                  placeholder={i18nT('desktop.settingsCapabilities.commandNameNpxUvxOr')}
                  value={command()}
                  onChange={(value) => {
                    setCommand(value);
                    setResolvedPath('');
                    setResolveError(undefined);
                  }}
                  choices={['file']}
                />
                <Action onClick={() => void resolveRuntime()}>{i18nT('desktop.settingsCapabilities.locate')}</Action>
              </div>
              <Show when={resolvedPath()}>
                <p class="muted runtime-resolved">{resolvedPath()}</p>
              </Show>
              <ErrorNotice error={resolveError()} />
              <Field
                label={i18nT('desktop.settingsCapabilities.argumentsOnePerLine')}
                multiline
                value={argsText()}
                onInput={setArgsText}
                placeholder={'-y\nmcp-icloud@2.1.4'}
              />
              <LocalPathField
                label={i18nT('desktop.settingsCapabilities.workingDirectory')}
                value={cwd()}
                onChange={setCwd}
                choices={['directory']}
              />
              <details class="live-disclosure">
                <summary>{i18nT('desktop.settingsCapabilities.environmentVariables')}</summary>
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
                          placeholder={row.secret ? i18nT('desktop.settingsCapabilities.secretValue') : i18nT('desktop.settingsCapabilities.value')}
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
                          <span>{i18nT('desktop.settingsCapabilities.secret')}</span>
                        </label>
                        <Action onClick={() => removeRow(envRows, setEnvRows, index())}>{i18nT('desktop.settingsGeneral.remove2')}</Action>
                      </div>
                    )}
                  </For>
                  <Action icon="plus" onClick={() => setEnvRows([...envRows(), { key: '', value: '', secret: false }])}>
                    {i18nT('desktop.settingsCapabilities.addVariable')}
                  </Action>
                </div>
                <Show when={props.server?.secretNames?.length}>
                  <CheckField
                    label={i18nT('desktop.settingsCapabilities.clearSavedSecretVariables')}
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
            label={i18nT('desktop.settingsCapabilities.accountLabelOptional')}
            value={accountLabel()}
            onInput={setAccountLabel}
            placeholder={i18nT('desktop.settingsCapabilities.eGWorkOrPersonal')}
          />
          <div class="field">
            <span>{i18nT('desktop.settingsCapabilities.authentication')}</span>
            <ChoiceGroup
              label={i18nT('desktop.settingsCapabilities.authentication')}
              value={authKind()}
              onChange={setAuthKind}
              items={[
                { value: 'oauth', label: i18nT('desktop.settingsCapabilities.browserOauth') },
                { value: 'headers', label: i18nT('desktop.settingsCapabilities.apiKeyHeader') },
                { value: 'none', label: i18nT('desktop.settingsCapabilities.none') },
              ]}
            />
          </div>

          <Show when={authKind() === 'oauth'}>
            <details class="live-disclosure">
              <summary>{i18nT('desktop.settingsCapabilities.customOauthAppOptional2')}</summary>
              <Field
                label={i18nT('desktop.settingsCapabilities.clientId2')}
                value={oauthClientId()}
                onInput={setOauthClientId}
                placeholder={i18nT('desktop.settingsCapabilities.onlyNeededIfServerDoes')}
              />
              <p class="muted">
                {i18nT('desktop.settingsCapabilities.callbackUrlHttp1270')}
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
                        row.secret ? i18nT('desktop.settingsCapabilities.bearer') : i18nT('desktop.settingsCapabilities.headerValue')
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
                      <span>{i18nT('desktop.settingsCapabilities.secret')}</span>
                    </label>
                    <Action onClick={() => removeRow(headerRows, setHeaderRows, index())}>
                      {i18nT('desktop.settingsGeneral.remove2')}
                    </Action>
                  </div>
                )}
              </For>
              <Action
                icon="plus"
                onClick={() => setHeaderRows([...headerRows(), { key: '', value: '', secret: true }])}
              >
                {i18nT('desktop.settingsCapabilities.addHeader')}
              </Action>
            </div>
            <Show when={props.server?.secretHeaderNames?.length}>
              <CheckField
                label={i18nT('desktop.settingsCapabilities.clearSavedSecretHeaders')}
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
