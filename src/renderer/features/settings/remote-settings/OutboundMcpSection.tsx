import { createSignal, For, Show } from 'solid-js';
import { createHostAction, createHostQuery, invoke } from '../../../app/host';
import { usePreferences } from '../../../i18n/preferences';
import { Action } from '../../../ui/components';
import { ErrorNotice } from '../../../ui/live';
import type { AclBotOption, AclFlowOption, AclProjectOption } from '../PrincipalAclDrawer';

interface OutboundMcpGrantView {
  id: string;
  name: string;
  tokenPrefix: string;
  scopes: string[];
  allBots: boolean;
  botIds: string[];
  allProjects: boolean;
  projectIds: string[];
  allFlows: boolean;
  flowIds: string[];
  revoked: boolean;
  createdAt: number;
  lastUsedAt?: number;
}

interface OutboundMcpState {
  enabled: boolean;
  running: boolean;
  port?: number;
  url?: string;
  preferredPort: number;
  discoveryPath: string;
  shimPath: string;
  version: number;
  grants: OutboundMcpGrantView[];
}

const DEFAULT_SCOPES = ['bots:read', 'bots:ask', 'memory:read', 'projects:read', 'flows:read', 'flows:run'] as const;

export function OutboundMcpSection(props: {
  desktop?: boolean;
  bots: readonly AclBotOption[];
  projects: readonly AclProjectOption[];
  flows: readonly AclFlowOption[];
}) {
  const { t } = usePreferences();
  const query = props.desktop ? createHostQuery<OutboundMcpState>('outboundMcp.getState', () => ({}), true) : undefined;
  const action = createHostAction();
  const [createOpen, setCreateOpen] = createSignal(false);
  const [grantName, setGrantName] = createSignal('Claude Code');
  const [selectedScopes, setSelectedScopes] = createSignal<string[]>(['bots:read', 'bots:ask', 'projects:read']);
  const [allBots, setAllBots] = createSignal(true);
  const [selectedBotIds, setSelectedBotIds] = createSignal<string[]>([]);
  const [allProjects, setAllProjects] = createSignal(true);
  const [selectedProjectIds, setSelectedProjectIds] = createSignal<string[]>([]);
  const [allFlows, setAllFlows] = createSignal(true);
  const [selectedFlowIds, setSelectedFlowIds] = createSignal<string[]>([]);
  const [revealedToken, setRevealedToken] = createSignal<{ name: string; token: string; url: string } | undefined>();
  const [copiedKey, setCopiedKey] = createSignal<string | undefined>();

  const state = () => query?.data();

  function toggleScope(scope: string) {
    setSelectedScopes((prev) => (prev.includes(scope) ? prev.filter((s) => s !== scope) : [...prev, scope]));
  }

  function toggleId(setter: (fn: (prev: string[]) => string[]) => void, id: string) {
    setter((prev) => (prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]));
  }

  function formatBotTier(policy?: AclBotOption['permissionPolicy']): string {
    if (policy === 'trusted') return t('desktop.settingsRemote.outboundMcpTierTrusted');
    if (policy === 'ask') return t('desktop.settingsRemote.outboundMcpTierAsk');
    return t('desktop.settingsRemote.outboundMcpTierWorkspaceAuto');
  }

  function copySnippet(key: string, text: string) {
    void navigator.clipboard?.writeText(text).then(() => {
      setCopiedKey(key);
      setTimeout(() => setCopiedKey((cur) => (cur === key ? undefined : cur)), 1500);
    });
  }

  function buildHttpSnippet(url: string, token: string): string {
    return JSON.stringify(
      {
        mcpServers: {
          tidehand: {
            type: 'http',
            url,
            headers: { Authorization: `Bearer ${token}` },
          },
        },
      },
      null,
      2,
    );
  }

  function buildStdioSnippet(shimPath: string, discoveryPath: string, token: string): string {
    return JSON.stringify(
      {
        mcpServers: {
          tidehand: {
            command: 'node',
            args: [shimPath, '--discovery', discoveryPath],
            env: { TIDEHAND_MCP_TOKEN: token },
          },
        },
      },
      null,
      2,
    );
  }

  return (
    <Show when={props.desktop && state()}>
      {(current) => (
        <section id="mcp_server" class="settings-section" data-setting-target="remote.outboundMcp">
          <div class="settings-section-head">
            <div>
              <h3>{t('desktop.settingsRemote.outboundMcpTitle')}</h3>
              <p class="muted">{t('desktop.settingsRemote.outboundMcpDesc')}</p>
            </div>
            <Action
              primary={!current().enabled}
              disabled={action.pending()}
              onClick={() =>
                void action.execute(
                  () => invoke('outboundMcp.setEnabled', { enabled: !current().enabled }),
                  () => query?.refresh(),
                )
              }
            >
              {current().enabled
                ? t('desktop.settingsRemote.outboundMcpDisable')
                : t('desktop.settingsRemote.outboundMcpEnable')}
            </Action>
          </div>

          <ErrorNotice error={action.error()} />

          <Show when={current().enabled}>
            <div class="settings-row">
              <span class="muted">
                {t('desktop.settingsRemote.outboundMcpEndpoint')}:{' '}
                <code>{current().url ?? `http://127.0.0.1:${current().preferredPort}/mcp`}</code>
              </span>
              <Action primary disabled={action.pending()} onClick={() => setCreateOpen((v) => !v)}>
                {createOpen()
                  ? t('desktop.settingsRemote.outboundMcpClose')
                  : t('desktop.settingsRemote.outboundMcpNewConnection')}
              </Action>
            </div>
          </Show>

          <Show when={revealedToken()}>
            {(tok) => (
              <div class="settings-subsection">
                <p>
                  <strong>{tok().name}</strong> {t('desktop.settingsRemote.outboundMcpTokenOnce')}{' '}
                  <code>{tok().token}</code>
                </p>
                <div class="row-actions">
                  <Action onClick={() => copySnippet('token', tok().token)}>
                    {copiedKey() === 'token'
                      ? t('desktop.settingsRemote.outboundMcpCopiedToken')
                      : t('desktop.settingsRemote.outboundMcpCopyToken')}
                  </Action>
                  <Action onClick={() => copySnippet('http', buildHttpSnippet(tok().url, tok().token))}>
                    {copiedKey() === 'http'
                      ? t('desktop.settingsRemote.outboundMcpCopiedHttp')
                      : t('desktop.settingsRemote.outboundMcpCopyHttp')}
                  </Action>
                  <Action
                    onClick={() =>
                      copySnippet('stdio', buildStdioSnippet(current().shimPath, current().discoveryPath, tok().token))
                    }
                  >
                    {copiedKey() === 'stdio'
                      ? t('desktop.settingsRemote.outboundMcpCopiedStdio')
                      : t('desktop.settingsRemote.outboundMcpCopyStdio')}
                  </Action>
                  <Action onClick={() => setRevealedToken(undefined)}>
                    {t('desktop.settingsRemote.outboundMcpDismiss')}
                  </Action>
                </div>
              </div>
            )}
          </Show>

          <Show when={createOpen()}>
            <div class="settings-subsection">
              <label class="field">
                <span>{t('desktop.settingsRemote.outboundMcpConnectionName')}</span>
                <input
                  type="text"
                  value={grantName()}
                  onInput={(e) => setGrantName(e.currentTarget.value)}
                  placeholder={t('desktop.settingsRemote.outboundMcpConnectionPlaceholder')}
                />
              </label>

              <div class="field">
                <span>{t('desktop.settingsRemote.outboundMcpScopes')}</span>
                <div class="row-actions">
                  <For each={DEFAULT_SCOPES}>
                    {(scope) => (
                      <label class="checkbox-inline">
                        <input
                          type="checkbox"
                          checked={selectedScopes().includes(scope)}
                          onChange={() => toggleScope(scope)}
                        />
                        <span>{scope}</span>
                      </label>
                    )}
                  </For>
                </div>
              </div>

              <div class="field">
                <label class="checkbox-inline">
                  <input type="checkbox" checked={allBots()} onChange={(e) => setAllBots(e.currentTarget.checked)} />
                  <span>{t('desktop.settingsRemote.outboundMcpAllBots', { count: props.bots.length })}</span>
                </label>
                <Show when={!allBots()}>
                  <div class="row-actions">
                    <For each={props.bots}>
                      {(bot) => (
                        <label class="checkbox-inline">
                          <input
                            type="checkbox"
                            checked={selectedBotIds().includes(bot.id)}
                            onChange={() => toggleId(setSelectedBotIds, bot.id)}
                          />
                          <span>
                            {bot.name} <span class="muted">· {formatBotTier(bot.permissionPolicy)}</span>
                          </span>
                        </label>
                      )}
                    </For>
                  </div>
                </Show>
              </div>

              <div class="field">
                <label class="checkbox-inline">
                  <input
                    type="checkbox"
                    checked={allProjects()}
                    onChange={(e) => setAllProjects(e.currentTarget.checked)}
                  />
                  <span>{t('desktop.settingsRemote.outboundMcpAllProjects', { count: props.projects.length })}</span>
                </label>
                <Show when={!allProjects()}>
                  <div class="row-actions">
                    <For each={props.projects}>
                      {(project) => (
                        <label class="checkbox-inline">
                          <input
                            type="checkbox"
                            checked={selectedProjectIds().includes(project.id)}
                            onChange={() => toggleId(setSelectedProjectIds, project.id)}
                          />
                          <span>{project.name}</span>
                        </label>
                      )}
                    </For>
                  </div>
                </Show>
              </div>

              <div class="field">
                <label class="checkbox-inline">
                  <input type="checkbox" checked={allFlows()} onChange={(e) => setAllFlows(e.currentTarget.checked)} />
                  <span>{t('desktop.settingsRemote.outboundMcpAllFlows', { count: props.flows.length })}</span>
                </label>
                <Show when={!allFlows()}>
                  <div class="row-actions">
                    <For each={props.flows}>
                      {(flow) => (
                        <label class="checkbox-inline">
                          <input
                            type="checkbox"
                            checked={selectedFlowIds().includes(flow.id)}
                            onChange={() => toggleId(setSelectedFlowIds, flow.id)}
                          />
                          <span>{flow.name}</span>
                        </label>
                      )}
                    </For>
                  </div>
                </Show>
              </div>

              <Action
                primary
                disabled={action.pending() || !grantName().trim() || selectedScopes().length === 0}
                onClick={() =>
                  void action.execute(
                    () =>
                      invoke<{ grant: OutboundMcpGrantView; token: string; url?: string }>('outboundMcp.createGrant', {
                        name: grantName().trim(),
                        scopes: selectedScopes(),
                        allBots: allBots(),
                        botIds: selectedBotIds(),
                        allProjects: allProjects(),
                        projectIds: selectedProjectIds(),
                        allFlows: allFlows(),
                        flowIds: selectedFlowIds(),
                      }),
                    (res) => {
                      setCreateOpen(false);
                      setRevealedToken({
                        name: res.grant.name,
                        token: res.token,
                        url: res.url ?? current().url ?? `http://127.0.0.1:${current().preferredPort}/mcp`,
                      });
                      query?.refresh();
                    },
                  )
                }
              >
                {t('desktop.settingsRemote.outboundMcpCreateToken')}
              </Action>
            </div>
          </Show>

          <Show when={current().grants.length > 0}>
            <div class="settings-list">
              <For each={current().grants}>
                {(grant) => (
                  <div class="settings-row">
                    <div>
                      <strong>{grant.name}</strong>{' '}
                      <span class="muted">
                        · {grant.tokenPrefix}… · {grant.scopes.join(', ')}
                        {grant.revoked ? ` · ${t('desktop.settingsRemote.outboundMcpRevoked')}` : ''}
                      </span>
                    </div>
                    <div class="row-actions">
                      <Show when={!grant.revoked}>
                        <Action
                          disabled={action.pending()}
                          onClick={() =>
                            void action.execute(
                              () => invoke('outboundMcp.revokeGrant', { grantId: grant.id }),
                              () => query?.refresh(),
                            )
                          }
                        >
                          {t('desktop.settingsRemote.outboundMcpRevoke')}
                        </Action>
                      </Show>
                      <Action
                        disabled={action.pending()}
                        onClick={() =>
                          void action.execute(
                            () => invoke('outboundMcp.deleteGrant', { grantId: grant.id }),
                            () => query?.refresh(),
                          )
                        }
                      >
                        {t('desktop.settingsRemote.outboundMcpDelete')}
                      </Action>
                    </div>
                  </div>
                )}
              </For>
            </div>
          </Show>
        </section>
      )}
    </Show>
  );
}
