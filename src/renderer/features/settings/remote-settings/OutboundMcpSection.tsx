import { createSignal, For, Show } from 'solid-js';
import { createHostAction, createHostQuery, invoke } from '../../../app/host';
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
  const query = props.desktop ? createHostQuery<OutboundMcpState>('outboundMcp.getState', () => ({}), true) : undefined;
  const action = createHostAction();
  const [createOpen, setCreateOpen] = createSignal(false);
  const [grantName, setGrantName] = createSignal('Claude Code');
  const [selectedScopes, setSelectedScopes] = createSignal<string[]>(['bots:read', 'bots:ask', 'projects:read']);
  const [allBots, setAllBots] = createSignal(true);
  const [selectedBotIds, setSelectedBotIds] = createSignal<string[]>([]);
  const [allProjects, setAllProjects] = createSignal(true);
  const [allFlows, setAllFlows] = createSignal(true);
  const [revealedToken, setRevealedToken] = createSignal<{ name: string; token: string; url: string } | undefined>();
  const [copiedKey, setCopiedKey] = createSignal<string | undefined>();

  const state = () => query?.data();

  function toggleScope(scope: string) {
    setSelectedScopes((prev) => (prev.includes(scope) ? prev.filter((s) => s !== scope) : [...prev, scope]));
  }

  function toggleBotId(id: string) {
    setSelectedBotIds((prev) => (prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]));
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

  function buildStdioSnippet(discoveryPath: string, token: string): string {
    return JSON.stringify(
      {
        mcpServers: {
          tidehand: {
            command: 'node',
            args: ['tidehand-mcp.mjs', '--discovery', discoveryPath],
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
        <section id="mcp_server" class="settings-section" data-settings-anchor="remote.outboundMcp">
          <div class="settings-section-head">
            <div>
              <h3>Outbound MCP Server</h3>
              <p class="muted">
                Expose authorized BOTs, memories, Projects, and Flows to local agents over 127.0.0.1 Streamable HTTP MCP
                or stdio shim.
              </p>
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
              {current().enabled ? 'Disable' : 'Enable'}
            </Action>
          </div>

          <ErrorNotice error={action.error()} />

          <Show when={current().enabled}>
            <div class="settings-row">
              <span class="muted">
                Endpoint: <code>{current().url ?? `http://127.0.0.1:${current().preferredPort}/mcp`}</code>
              </span>
              <Action primary disabled={action.pending()} onClick={() => setCreateOpen((v) => !v)}>
                {createOpen() ? 'Close' : 'New connection'}
              </Action>
            </div>
          </Show>

          <Show when={revealedToken()}>
            {(tok) => (
              <div class="settings-subsection">
                <p>
                  <strong>{tok().name}</strong> token (shown once): <code>{tok().token}</code>
                </p>
                <div class="row-actions">
                  <Action onClick={() => copySnippet('token', tok().token)}>
                    {copiedKey() === 'token' ? 'Copied token' : 'Copy token'}
                  </Action>
                  <Action onClick={() => copySnippet('http', buildHttpSnippet(tok().url, tok().token))}>
                    {copiedKey() === 'http' ? 'Copied HTTP JSON' : 'Copy Streamable HTTP config'}
                  </Action>
                  <Action onClick={() => copySnippet('stdio', buildStdioSnippet(current().discoveryPath, tok().token))}>
                    {copiedKey() === 'stdio' ? 'Copied Stdio JSON' : 'Copy Stdio config'}
                  </Action>
                  <Action onClick={() => setRevealedToken(undefined)}>Dismiss</Action>
                </div>
              </div>
            )}
          </Show>

          <Show when={createOpen()}>
            <div class="settings-subsection">
              <label class="field">
                <span>Connection name</span>
                <input
                  type="text"
                  value={grantName()}
                  onInput={(e) => setGrantName(e.currentTarget.value)}
                  placeholder="Claude Code / Cursor / Codex"
                />
              </label>

              <div class="field">
                <span>Scopes</span>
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
                  <span>All unarchived BOTs ({props.bots.length})</span>
                </label>
                <Show when={!allBots()}>
                  <div class="row-actions">
                    <For each={props.bots}>
                      {(bot) => (
                        <label class="checkbox-inline">
                          <input
                            type="checkbox"
                            checked={selectedBotIds().includes(bot.id)}
                            onChange={() => toggleBotId(bot.id)}
                          />
                          <span>{bot.name}</span>
                        </label>
                      )}
                    </For>
                  </div>
                </Show>
              </div>

              <div class="row-actions">
                <label class="checkbox-inline">
                  <input
                    type="checkbox"
                    checked={allProjects()}
                    onChange={(e) => setAllProjects(e.currentTarget.checked)}
                  />
                  <span>All Projects ({props.projects.length})</span>
                </label>
                <label class="checkbox-inline">
                  <input type="checkbox" checked={allFlows()} onChange={(e) => setAllFlows(e.currentTarget.checked)} />
                  <span>All Flows ({props.flows.length})</span>
                </label>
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
                        allFlows: allFlows(),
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
                Create token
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
                        {grant.revoked ? ' · Revoked' : ''}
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
                          Revoke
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
                        Delete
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
