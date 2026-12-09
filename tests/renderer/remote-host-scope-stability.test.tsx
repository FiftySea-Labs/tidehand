import { createEffect, createSignal } from 'solid-js';
import { afterEach, describe, expect, it } from 'vitest';
import { createHostQuery, refreshHostViews } from '../../src/renderer/app/host';
import {
  clearAllQueryCache,
  clearQueryCacheForHost,
  getQueryCacheHostScope,
  setQueryCacheHostScope,
} from '../../src/renderer/app/query-cache';
import { buildRemoteHostAclSignature } from '../../src/renderer/app/remote-privilege-gates';
import { SidebarFooter } from '../../src/renderer/app/SidebarFooter';
import type {
  RemoteClientsPublicState,
  RemoteHostPublicEntry,
} from '../../src/renderer/features/remote/remote-clients-types';
import { RemoteClientHostsSection } from '../../src/renderer/features/settings/remote-settings/RemoteClientHostsSection';
import { isClientLocalQueryAction, isLocalAlwaysHostAction } from '../../src/shared/local-host-actions';
import { flushUi, renderWithProviders, type RenderedView } from './render-helper';

function makeRemoteHost(hostId: string, alias = 'Office Mac'): RemoteHostPublicEntry {
  return {
    hostId,
    alias,
    hostName: alias,
    fingerprint: 'abcd1234ef56',
    relayUrl: 'https://relay.tidehand.app',
    pairedAt: 1_760_000_000_000,
    connectionState: { kind: 'online', route: 'relay', connectedAt: 1_760_000_000_000 },
    route: 'relay',
    subscriptionMode: 'full',
    pendingAttentionCount: 0,
    capabilities: ['delta-sync-v1', 'sync-v1', 'compress-v1'],
    effectiveAcl: {
      principalId: 'owner',
      displayName: 'Owner',
      preset: 'owner',
      isOwner: true,
      aclVersion: 1,
      botModes: {},
      flowModes: {},
      capabilities: {
        canApproveTools: 'full',
        workspaceBrowseAndDiff: true,
        workspaceApplyUndo: true,
        artifactDownload: true,
        attachmentUpload: true,
        canSelectBotModel: true,
        canToggleSchedules: true,
      },
    },
  };
}

describe('AC-8: Desktop remote host scope stability & client-local query exemption', () => {
  let view: RenderedView | undefined;

  afterEach(() => {
    view?.unmount();
    view = undefined;
    clearAllQueryCache();
  });

  it('classifies client-local actions consistently with HostRouter while keeping remote domain queries host-scoped', () => {
    expect(isClientLocalQueryAction('remoteClients.getState')).toBe(true);
    expect(isClientLocalQueryAction('remoteClients.getOfflineCache')).toBe(true);
    expect(isClientLocalQueryAction('desktop.platformCapabilities')).toBe(true);
    expect(isClientLocalQueryAction('remote.getState')).toBe(true);
    expect(isClientLocalQueryAction('remote.listAuditLogs')).toBe(true);
    expect(isClientLocalQueryAction('appearance.get')).toBe(true);
    expect(isClientLocalQueryAction('settings.get')).toBe(true);
    expect(isClientLocalQueryAction('updates.getState')).toBe(true);
    expect(isClientLocalQueryAction('diagnostics.getState')).toBe(true);

    expect(isLocalAlwaysHostAction('diagnostics.queryRunLogs')).toBe(false);
    expect(isClientLocalQueryAction('diagnostics.queryRunLogs')).toBe(false);
    expect(isClientLocalQueryAction('bots.list')).toBe(false);
    expect(isClientLocalQueryAction('flows.list')).toBe(false);
    expect(isClientLocalQueryAction('runs.list')).toBe(false);
    expect(isClientLocalQueryAction('conversations.page')).toBe(false);
    expect(isClientLocalQueryAction('remote.syncSnapshot')).toBe(false);
    expect(isClientLocalQueryAction('remote.flowSave')).toBe(false);
  });

  it('keeps host switchers mounted and eliminates local<->remote scope oscillation on cold start into a remote host', async () => {
    const remoteHost = makeRemoteHost('host-relay-1', 'Studio Mac');
    const remoteState: RemoteClientsPublicState = {
      activeHostId: 'host-relay-1',
      startupTarget: { mode: 'host', hostId: 'host-relay-1' },
      hosts: [remoteHost],
      discoveredLanHosts: [],
    };
    const scopeTransitions: string[] = [];
    let knownHostIds = new Set<string>();
    let cacheClears = 0;

    view = renderWithProviders(
      () => {
        const liveRemoteClients = createHostQuery<RemoteClientsPublicState>('remoteClients.getState', () => ({}), true);
        const liveBots = createHostQuery<Array<{ id: string; name: string }>>(
          'bots.list',
          () => ({ includeArchived: true }),
          true,
        );
        const localRemoteSettings = createHostQuery<{ enabled: boolean }>('remote.getState', () => ({}), true);

        const activeHostId = () => liveRemoteClients.data()?.activeHostId ?? 'local';
        const remoteHosts = () => liveRemoteClients.data()?.hosts ?? [];

        createEffect(
          () => {
            const state = liveRemoteClients.data();
            if (!state) return undefined;
            return {
              hostId: state.activeHostId ?? 'local',
              hostSignatures: state.hosts.map((h) => ({
                hostId: h.hostId,
                aclSig: buildRemoteHostAclSignature(h.effectiveAcl),
              })),
            };
          },
          (snapshot) => {
            if (!snapshot) return;
            const prev = getQueryCacheHostScope();
            if (prev !== snapshot.hostId) {
              scopeTransitions.push(`${prev}->${snapshot.hostId}`);
            }
            setQueryCacheHostScope(snapshot.hostId);
            const nextSet = new Set(snapshot.hostSignatures.map((item) => item.hostId));
            for (const prevId of knownHostIds) {
              if (!nextSet.has(prevId)) {
                cacheClears++;
                clearQueryCacheForHost(prevId);
              }
            }
            knownHostIds = nextSet;
          },
        );

        return (
          <div>
            <span data-testid="bot-count">{liveBots.data()?.length ?? -1}</span>
            <span data-testid="local-remote-enabled">{String(localRemoteSettings.data()?.enabled ?? 'missing')}</span>
            <SidebarFooter
              page="home"
              kind="bots"
              desktop
              examples={false}
              attentionCount={0}
              activeHostId={activeHostId()}
              remoteHosts={remoteHosts()}
              onToggleExamples={() => {}}
              onNavigate={() => {}}
            />
            <RemoteClientHostsSection
              desktop
              clientState={liveRemoteClients.data()}
              pending={false}
              executeAction={(fn) => void fn()}
              updatePreviewClientState={() => {}}
              onOpenConnectModal={() => {}}
            />
          </div>
        );
      },
      {
        language: 'zh-CN',
        handlers: {
          'remoteClients.getState': async () => {
            await new Promise((r) => setTimeout(r, 2));
            return structuredClone(remoteState);
          },
          'bots.list': async () => {
            await new Promise((r) => setTimeout(r, 2));
            return [{ id: 'bot-1', name: 'Remote Helper' }];
          },
          'remote.getState': async () => {
            await new Promise((r) => setTimeout(r, 2));
            return { enabled: true };
          },
        },
      },
    );

    await new Promise((r) => setTimeout(r, 80));
    await flushUi();

    expect(getQueryCacheHostScope()).toBe('host-relay-1');
    expect(scopeTransitions).toEqual(['local->host-relay-1']);
    expect(cacheClears).toBe(0);

    const getStateCalls = view.bridge.calls.filter((c) => c.action === 'remoteClients.getState');
    const botsListCalls = view.bridge.calls.filter((c) => c.action === 'bots.list');
    const remoteSettingsCalls = view.bridge.calls.filter((c) => c.action === 'remote.getState');

    expect(getStateCalls.length).toBe(1);
    expect(botsListCalls.length).toBeLessThanOrEqual(2);
    expect(remoteSettingsCalls.length).toBe(1);

    // Host switcher capsule & "This Mac" local switch option remain mounted and visible.
    const switcher = view.container.querySelector('[data-testid="sidebar-host-switcher"]');
    expect(switcher).not.toBeNull();
    expect(switcher?.textContent).toContain('Studio Mac');
    expect(view.container.querySelector('[data-testid="host-option-local"]')).not.toBeNull();

    // Settings -> Remote connected hosts section also stays populated (never flickers to empty state).
    const remoteSection = view.container.querySelector('[data-testid="remote-client-hosts-section"]');
    expect(remoteSection?.textContent).toContain('Studio Mac');
    expect(view.container.querySelector('[data-testid="bot-count"]')?.textContent).toBe('1');
    expect(view.container.querySelector('[data-testid="local-remote-enabled"]')?.textContent).toBe('true');
  });

  it('switches cleanly between local and remote hosts without dropping remoteClients state or oscillating', async () => {
    const remoteHost = makeRemoteHost('host-relay-2', 'Lab Mac');
    let currentActiveHostId: string | 'local' = 'local';
    const scopeTransitions: string[] = [];

    const [switchTrigger, setSwitchTrigger] = createSignal(0);

    view = renderWithProviders(
      () => {
        const liveRemoteClients = createHostQuery<RemoteClientsPublicState>('remoteClients.getState', () => ({}), true);
        const activeHostId = () => liveRemoteClients.data()?.activeHostId ?? 'local';
        const remoteHosts = () => liveRemoteClients.data()?.hosts ?? [];

        createEffect(
          () => {
            const state = liveRemoteClients.data();
            if (!state) return undefined;
            return state.activeHostId ?? 'local';
          },
          (hostId) => {
            if (!hostId) return;
            const prev = getQueryCacheHostScope();
            if (prev !== hostId) scopeTransitions.push(`${prev}->${hostId}`);
            setQueryCacheHostScope(hostId);
          },
        );

        createEffect(switchTrigger, () => {
          // Track signal so test can verify live reactivity across host switches.
        });

        return (
          <SidebarFooter
            page="home"
            kind="bots"
            desktop
            examples={false}
            attentionCount={0}
            activeHostId={activeHostId()}
            remoteHosts={remoteHosts()}
            onToggleExamples={() => {}}
            onNavigate={() => {}}
          />
        );
      },
      {
        language: 'en',
        handlers: {
          'remoteClients.getState': () => ({
            activeHostId: currentActiveHostId,
            startupTarget: { mode: 'last_used' },
            hosts: [remoteHost],
            discoveredLanHosts: [],
          }),
        },
      },
    );

    await flushUi();
    expect(getQueryCacheHostScope()).toBe('local');
    expect(view.container.querySelector('[data-testid="sidebar-host-switcher"]')?.textContent).toContain('This Mac');

    // Simulate `selectActiveHost('host-relay-2')`: set scope eagerly + refresh views.
    currentActiveHostId = 'host-relay-2';
    setQueryCacheHostScope('host-relay-2');
    refreshHostViews();
    setSwitchTrigger((n) => n + 1);

    await new Promise((r) => setTimeout(r, 60));
    await flushUi();

    expect(getQueryCacheHostScope()).toBe('host-relay-2');
    expect(view.container.querySelector('[data-testid="sidebar-host-switcher"]')?.textContent).toContain('Lab Mac');
    expect(view.container.querySelector('[data-testid="host-option-local"]')).not.toBeNull();
    // Initial mount + 1 refresh on switch = 2 calls (zero loop).
    const callsAfterSwitch = view.bridge.calls.filter((c) => c.action === 'remoteClients.getState').length;
    expect(callsAfterSwitch).toBe(2);

    // Switch back to local.
    currentActiveHostId = 'local';
    setQueryCacheHostScope('local');
    refreshHostViews();
    await new Promise((r) => setTimeout(r, 40));
    await flushUi();

    expect(getQueryCacheHostScope()).toBe('local');
    expect(view.container.querySelector('[data-testid="sidebar-host-switcher"]')?.textContent).toContain('This Mac');
    expect(scopeTransitions).toEqual([]);
  });
});
