import { createSignal, For, Show } from 'solid-js';
import type { McpAuthKind, McpTransportKind } from '../../../shared/app-catalog';
import { HostFailure, invoke } from '../../app/host';
import { usePreferences } from '../../i18n/preferences';
import { LocalPathField } from '../../ui/LocalPathField';
import { Action, ChoiceGroup, Field, Modal } from '../../ui/components';
import { CheckField, ErrorNotice, LiveForm } from '../../ui/live';
import type { McpServer, RegistryInputFieldHint } from './capability-types';

export interface McpEditorPreset {
  name: string;
  transport: McpTransportKind;
  url?: string;
  authKind?: McpAuthKind;
  command?: string;
  args?: string[];
  envHints?: RegistryInputFieldHint[];
  headerHints?: RegistryInputFieldHint[];
  fromUntrustedLink?: boolean;
}

type PairRow = { key: string; value: string; secret?: boolean; savedSecret?: boolean; hint?: string };

function initialPairs(
  plain?: Record<string, string>,
  secretKeys?: string[],
  hints?: RegistryInputFieldHint[],
): PairRow[] {
  const rows: PairRow[] = Object.entries(plain ?? {}).map(([key, value]) => ({
    key,
    value,
    secret: false,
    savedSecret: false,
  }));
  for (const key of secretKeys ?? []) {
    rows.push({ key, value: '', secret: true, savedSecret: true });
  }
  if (rows.length === 0 && hints?.length) {
    for (const hint of hints) {
      rows.push({
        key: hint.name,
        value: hint.defaultValue ?? '',
        secret: Boolean(hint.secret),
        savedSecret: false,
        hint: hint.description,
      });
    }
  }
  return rows.length ? rows : [{ key: '', value: '', secret: false, savedSecret: false }];
}

function splitPairs(rows: PairRow[], existingSecretKeys: readonly string[] = [], caseInsensitive = false) {
  const plain: Record<string, string> = {};
  const secret: Record<string, string> = {};
  const keptSecretKeys = new Set<string>();
  const norm = (key: string) => (caseInsensitive ? key.toLowerCase() : key);
  let hasSecretEdits = false;
  for (const row of rows) {
    const key = row.key.trim();
    if (!key) continue;
    if (row.secret) {
      keptSecretKeys.add(norm(key));
      if (row.value.trim()) {
        secret[key] = row.value;
        hasSecretEdits = true;
      }
    } else {
      plain[key] = row.value;
    }
  }
  const removedSecretKeys = existingSecretKeys.filter((key) => !keptSecretKeys.has(norm(key)));
  return { plain, secret, hasSecretEdits, removedSecretKeys, remainingSavedSecretCount: keptSecretKeys.size };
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
export function McpEditorModal(props: { server?: McpServer; preset?: McpEditorPreset; onClose: () => void }) {
  const { t } = usePreferences();
  const preset = props.preset;
  const [transport, setTransport] = createSignal<McpTransportKind>(
    props.server?.transport ?? preset?.transport ?? 'http',
  );
  const [name, setName] = createSignal(props.server?.name ?? preset?.name ?? '');
  const [accountLabel, setAccountLabel] = createSignal(props.server?.accountLabel ?? '');
  const [switchedToHttpHint, setSwitchedToHttpHint] = createSignal(false);
  // HTTP fields
  const [url, setUrl] = createSignal(props.server?.url ?? preset?.url ?? '');
  const [authKind, setAuthKind] = createSignal<McpAuthKind>(
    props.server?.authKind ?? preset?.authKind ?? (preset?.headerHints?.length ? 'headers' : 'oauth'),
  );
  const [oauthClientId, setOauthClientId] = createSignal(props.server?.oauthClientId ?? '');
  const [headerRows, setHeaderRows] = createSignal<PairRow[]>(
    initialPairs(props.server?.headers, props.server?.secretHeaderNames, preset?.headerHints),
  );
  const [clearSecretHeaders, setClearSecretHeaders] = createSignal(false);
  // Stdio fields
  const [command, setCommand] = createSignal(props.server?.command ?? preset?.command ?? '');
  const [resolvedPath, setResolvedPath] = createSignal('');
  const [resolveError, setResolveError] = createSignal<unknown>();
  const [argsText, setArgsText] = createSignal((props.server?.args ?? preset?.args ?? []).join('\n'));
  const [cwd, setCwd] = createSignal(props.server?.cwd ?? '');
  const [envRows, setEnvRows] = createSignal<PairRow[]>(
    initialPairs(props.server?.env, props.server?.secretNames, preset?.envHints),
  );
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
    setter(
      list().map((row, idx) => {
        if (idx !== index) return row;
        const next = { ...row, ...patch };
        if (patch.key !== undefined && patch.key !== row.key) next.savedSecret = false;
        if (patch.secret === false) next.savedSecret = false;
        return next;
      }),
    );
  }

  function removeRow(list: () => PairRow[], setter: (rows: PairRow[]) => void, index: number) {
    const next = list().filter((_, idx) => idx !== index);
    setter(next.length ? next : [{ key: '', value: '', secret: false }]);
  }

  const canSubmit = () =>
    Boolean(name().trim()) && (transport() === 'http' ? Boolean(url().trim()) : Boolean(command().trim()));

  return (
    <Modal
      title={
        props.server ? t('desktop.settingsCapabilities.editMcpServer') : t('desktop.settingsCapabilities.addCustomMcp')
      }
      onClose={props.onClose}
    >
      <LiveForm
        disabled={!canSubmit()}
        onSubmit={() => {
          if (transport() === 'http') {
            const { plain, secret, hasSecretEdits, removedSecretKeys, remainingSavedSecretCount } = splitPairs(
              headerRows(),
              props.server?.secretHeaderNames ?? [],
              true,
            );
            const hasRemainingSecrets = !clearSecretHeaders() && (hasSecretEdits || remainingSavedSecretCount > 0);
            if (authKind() === 'headers' && !hasRemainingSecrets && !Object.keys(plain).length) {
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
              ...(clearSecretHeaders()
                ? { clearSecretHeaders: true }
                : {
                    ...(hasSecretEdits ? { secretHeaders: secret } : {}),
                    ...(removedSecretKeys.length ? { removeSecretHeaders: removedSecretKeys } : {}),
                  }),
            });
          }
          const { plain, secret, hasSecretEdits, removedSecretKeys } = splitPairs(
            envRows(),
            props.server?.secretNames ?? [],
            false,
          );
          return invoke('tools.save', {
            id: props.server?.id,
            expectedVersion: props.server?.version,
            transport: 'stdio',
            name: name().trim(),
            command: command().trim(),
            args: parseArgLines(argsText()),
            cwd: cwd().trim() || undefined,
            env: plain,
            ...(clearSecretEnv()
              ? { clearSecretEnv: true }
              : {
                  ...(hasSecretEdits ? { secretEnv: secret } : {}),
                  ...(removedSecretKeys.length ? { removeSecretEnv: removedSecretKeys } : {}),
                }),
          });
        }}
        onSuccess={props.onClose}
      >
        <Show when={preset?.fromUntrustedLink && !props.server}>
          <div class="mcp-untrusted-link-notice" role="status" data-testid="mcp-install-link-review-notice">
            <strong>{t('desktop.settingsCapabilities.mcpInstallLinkNoticeTitle')}</strong>
            <p class="muted">{t('desktop.settingsCapabilities.mcpInstallLinkNoticeBody')}</p>
          </div>
        </Show>

        <Show when={!props.server}>
          <div class="field">
            <span>{t('desktop.settingsCapabilities.connectionType')}</span>
            <ChoiceGroup
              label={t('desktop.settingsCapabilities.connectionType')}
              value={transport()}
              onChange={setTransport}
              items={[
                { value: 'http', label: t('desktop.settingsCapabilities.remoteHttp') },
                { value: 'stdio', label: t('desktop.settingsCapabilities.localCommand') },
              ]}
            />
          </div>
        </Show>

        <Field
          label={t('desktop.base.name')}
          required
          value={name()}
          onInput={setName}
          placeholder={t('desktop.settingsCapabilities.eGNotionWorkspace')}
        />

        <Show
          when={transport() === 'http'}
          fallback={
            <>
              <div class="runtime-command-field">
                <LocalPathField
                  label={t('desktop.base.command')}
                  required
                  placeholder={t('desktop.settingsCapabilities.commandNameNpxUvxOr')}
                  value={command()}
                  onChange={(value) => {
                    const trimmed = value.trim();
                    if (!props.server && /^https?:\/\/\S+$/iu.test(trimmed)) {
                      setTransport('http');
                      setUrl(trimmed);
                      setCommand('');
                      setSwitchedToHttpHint(true);
                      setResolvedPath('');
                      setResolveError(undefined);
                      return;
                    }
                    setCommand(value);
                    setResolvedPath('');
                    setResolveError(undefined);
                  }}
                  choices={['file']}
                />
                <Action onClick={() => void resolveRuntime()}>{t('desktop.settingsCapabilities.locate')}</Action>
              </div>
              <Show when={resolvedPath()}>
                <p class="muted runtime-resolved">{resolvedPath()}</p>
              </Show>
              <ErrorNotice error={resolveError()} />
              <Field
                label={t('desktop.settingsCapabilities.argumentsOnePerLine')}
                multiline
                value={argsText()}
                onInput={setArgsText}
                placeholder={'-y\nmcp-icloud@2.1.4'}
              />
              <LocalPathField
                label={t('desktop.settingsCapabilities.workingDirectory')}
                value={cwd()}
                onChange={setCwd}
                choices={['directory']}
              />
              <details class="live-disclosure" open={Boolean(preset?.envHints?.length)}>
                <summary>{t('desktop.settingsCapabilities.environmentVariables')}</summary>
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
                          placeholder={
                            row.secret
                              ? row.savedSecret
                                ? t('desktop.settingsCapabilities.savedLeaveBlankToKeep')
                                : t('desktop.settingsCapabilities.secretValue')
                              : t('desktop.settingsCapabilities.value')
                          }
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
                          <span>{t('desktop.settingsCapabilities.secret')}</span>
                        </label>
                        <Action onClick={() => removeRow(envRows, setEnvRows, index())}>
                          {t('desktop.settingsGeneral.remove2')}
                        </Action>
                      </div>
                    )}
                  </For>
                  <Action icon="plus" onClick={() => setEnvRows([...envRows(), { key: '', value: '', secret: false }])}>
                    {t('desktop.settingsCapabilities.addVariable')}
                  </Action>
                </div>
                <Show when={props.server?.secretNames?.length}>
                  <CheckField
                    label={t('desktop.settingsCapabilities.clearSavedSecretVariables')}
                    checked={clearSecretEnv()}
                    onChange={setClearSecretEnv}
                  />
                </Show>
              </details>
            </>
          }
        >
          <Show when={switchedToHttpHint()}>
            <p class="muted">{t('desktop.settingsCapabilities.switchedToRemoteHttp')}</p>
          </Show>
          <Field
            label={t('desktop.base.endpoint')}
            required
            value={url()}
            onInput={setUrl}
            placeholder="https://mcp.example.com/mcp"
          />
          <Field
            label={t('desktop.settingsCapabilities.accountLabelOptional')}
            value={accountLabel()}
            onInput={setAccountLabel}
            placeholder={t('desktop.settingsCapabilities.eGWorkOrPersonal')}
          />
          <div class="field">
            <span>{t('desktop.settingsCapabilities.authentication')}</span>
            <ChoiceGroup
              label={t('desktop.settingsCapabilities.authentication')}
              value={authKind()}
              onChange={setAuthKind}
              items={[
                { value: 'oauth', label: t('desktop.settingsCapabilities.browserOauth') },
                { value: 'headers', label: t('desktop.settingsCapabilities.apiKeyHeader') },
                { value: 'none', label: t('desktop.settingsCapabilities.none') },
              ]}
            />
          </div>

          <Show when={authKind() === 'oauth'}>
            <details class="live-disclosure">
              <summary>{t('desktop.settingsCapabilities.customOauthAppOptional2')}</summary>
              <Field
                label={t('desktop.settingsCapabilities.clientId2')}
                value={oauthClientId()}
                onInput={setOauthClientId}
                placeholder={t('desktop.settingsCapabilities.onlyNeededIfServerDoes')}
              />
              <p class="muted">{t('desktop.settingsCapabilities.callbackUrlHttp1270')}</p>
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
                        row.secret
                          ? row.savedSecret
                            ? t('desktop.settingsCapabilities.savedLeaveBlankToKeep')
                            : t('desktop.settingsCapabilities.bearer')
                          : t('desktop.settingsCapabilities.headerValue')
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
                      <span>{t('desktop.settingsCapabilities.secret')}</span>
                    </label>
                    <Action onClick={() => removeRow(headerRows, setHeaderRows, index())}>
                      {t('desktop.settingsGeneral.remove2')}
                    </Action>
                  </div>
                )}
              </For>
              <Action
                icon="plus"
                onClick={() => setHeaderRows([...headerRows(), { key: '', value: '', secret: true }])}
              >
                {t('desktop.settingsCapabilities.addHeader')}
              </Action>
            </div>
            <Show when={props.server?.secretHeaderNames?.length}>
              <CheckField
                label={t('desktop.settingsCapabilities.clearSavedSecretHeaders')}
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
