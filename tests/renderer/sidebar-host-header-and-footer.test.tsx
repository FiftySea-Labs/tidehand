import { createSignal } from 'solid-js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HostSwitcher, resolveHostSwitcherTriggerId } from '../../src/renderer/app/HostSwitcher';
import { Sidebar } from '../../src/renderer/app/Sidebar';
import type { SidebarEntityRow } from '../../src/renderer/app/sidebar-types';
import type { BotGroup, SidebarSortMode } from '../../src/renderer/features/groups/live-types';
import type { RemoteHostPublicEntry } from '../../src/renderer/features/remote/remote-clients-types';
import { flushUi, renderWithProviders, type RenderedView } from './render-helper';

function makeRemoteHost(hostId: string, alias: string, pendingAttentionCount = 0): RemoteHostPublicEntry {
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
    pendingAttentionCount,
    capabilities: ['flow-groups-v1'],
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

const SAMPLE_BOTS: SidebarEntityRow[] = [
  { id: 'bot-1', name: 'Harbor', title: 'Weekly planning', updatedAt: 200 },
  { id: 'bot-2', name: 'Atlas', title: 'Research notes', updatedAt: 100 },
];

describe('Desktop sidebar top-left host switcher, slim footer, and zero-group inline sort', () => {
  let view: RenderedView | undefined;

  afterEach(() => {
    view?.unmount();
    view = undefined;
    localStorage.clear();
  });

  it('keeps static Clasp Tide emblem when single-host, evolves top-left into bare host switcher when paired, and removes duplicated inbox from footer', async () => {
    const [hosts, setHosts] = createSignal<RemoteHostPublicEntry[]>([]);
    const [activeHostId, setActiveHostId] = createSignal<string | 'local'>('local');
    const onSelectHost = vi.fn((id: string | 'local') => setActiveHostId(id));

    view = renderWithProviders(
      () => (
        <Sidebar
          page="bots"
          kind="bots"
          desktop
          examples={false}
          attentionCount={3}
          inboxUnreadCount={2}
          bots={SAMPLE_BOTS}
          flows={[]}
          activeHostId={activeHostId()}
          remoteHosts={hosts()}
          onSelectHost={onSelectHost}
          onSetSortMode={() => {}}
          onKindChange={() => {}}
          onSearch={() => {}}
          onNew={() => {}}
          onToggleExamples={() => {}}
          onNavigate={() => {}}
        />
      ),
      { language: 'zh-CN' },
    );
    await flushUi();

    // Single-host mode: static non-interactive <span> brand emblem in top-left, zero host switcher in header or footer.
    const brandEmblem = view.container.querySelector('.sidebar-tools .brand-emblem');
    expect(brandEmblem).not.toBeNull();
    expect(brandEmblem?.tagName).toBe('SPAN');
    expect(brandEmblem?.getAttribute('role')).toBe('img');
    expect(view.container.querySelector('[data-testid="sidebar-host-switcher"]')).toBeNull();

    // Top tool buttons are bare-at-rest (no `.outlined` border box).
    const topButtons = Array.from(view.container.querySelectorAll('.sidebar-tool-buttons .icon-button'));
    expect(topButtons.length).toBe(3);
    expect(topButtons.every((el) => !el.classList.contains('outlined'))).toBe(true);

    // Top Inbox button carries the single authoritative attention badge.
    expect(view.container.querySelector('#workspace-inbox .sidebar-inbox-badge')?.textContent).toBe('3');

    // Bottom footer is slim single-row without duplicated Inbox badge or Inbox menu item.
    const footer = view.container.querySelector('.sidebar-footer')!;
    expect(footer.querySelector('.sidebar-host-switcher')).toBeNull();
    expect(footer.querySelector('.sidebar-menu-trigger .nav-count')).toBeNull();
    expect(footer.querySelector('.sidebar-menu-trigger .nav-unread-dot')).toBeNull();
    expect(footer.querySelector('.sidebar-settings-btn')?.classList.contains('outlined')).toBe(false);
    const workspaceLinks = Array.from(footer.querySelectorAll<HTMLAnchorElement>('#workspace-actions a.nav-link'));
    expect(workspaceLinks.some((link) => link.getAttribute('href') === '#/inbox')).toBe(false);
    expect(workspaceLinks.some((link) => link.getAttribute('href') === '#/schedules')).toBe(true);
    expect(workspaceLinks.some((link) => link.getAttribute('href') === '#/runs')).toBe(true);
    expect(workspaceLinks.some((link) => link.getAttribute('href') === '#/library')).toBe(true);

    // Pairing a remote host evolves top-left into the host scope switcher in place (+0 rows in footer).
    setHosts([makeRemoteHost('host-home', 'Home', 2)]);
    await flushUi();

    expect(view.container.querySelector('.sidebar-tools .brand-emblem')).toBeNull();
    const switcher = view.container.querySelector<HTMLButtonElement>(
      '.sidebar-tools [data-testid="sidebar-host-switcher"]',
    );
    expect(switcher).not.toBeNull();
    expect(switcher?.textContent).toContain('本机');
    expect(switcher?.querySelector('.host-switcher-pending')?.textContent).toBe('2');
    expect(switcher?.getAttribute('aria-label')).toContain('2');
    expect(footer.querySelector('[data-testid="sidebar-host-switcher"]')).toBeNull();

    // Switch to remote host "Home": trigger displays Home + ConnectionDot, pending badge hides.
    setActiveHostId('host-home');
    await flushUi();
    expect(switcher?.textContent).toContain('Home');
    expect(switcher?.querySelector('.connection-dot.is-relay')).not.toBeNull();
    expect(switcher?.querySelector('.host-switcher-pending')).toBeNull();
  });

  it('renders collapsed remote host chip only while viewing a remote host (omitted on local)', async () => {
    const [activeHostId, setActiveHostId] = createSignal<string | 'local'>('local');
    const hosts = [makeRemoteHost('host-home', 'Home')];

    view = renderWithProviders(
      () => (
        <HostSwitcher
          variant="collapsed-chip"
          activeHostId={activeHostId()}
          remoteHosts={hosts}
          onSelectHost={(id) => setActiveHostId(id)}
        />
      ),
      { language: 'zh-CN' },
    );
    await flushUi();

    // Local host: collapsed chip stays hidden.
    expect(view.container.querySelector('[data-testid="collapsed-host-switcher"]')).toBeNull();

    // Remote host: compact clickable chip mounts with connection dot and local switch option.
    setActiveHostId('host-home');
    await flushUi();
    const chip = view.container.querySelector<HTMLButtonElement>('[data-testid="collapsed-host-switcher"]');
    expect(chip).not.toBeNull();
    expect(chip?.textContent).toContain('Home');
    expect(chip?.querySelector('.connection-dot.is-relay')).not.toBeNull();

    // Clicking "This Mac" option inside collapsed chip popover switches back to local.
    const localOpt = view.container.querySelector<HTMLButtonElement>('[data-testid="host-option-local"]');
    expect(localOpt).not.toBeNull();
    localOpt?.click();
    await flushUi();
    expect(activeHostId()).toBe('local');
    expect(view.container.querySelector('[data-testid="collapsed-host-switcher"]')).toBeNull();
  });

  it('folds sort button inline beside BOTs | Flows when zero custom groups exist and avoids a dedicated sort-only filter bar', async () => {
    const [groups, setGroups] = createSignal<BotGroup[]>([]);
    const [sortMode, setSortMode] = createSignal<SidebarSortMode>('recent');

    view = renderWithProviders(
      () => (
        <Sidebar
          page="bots"
          kind="bots"
          desktop
          examples={false}
          attentionCount={0}
          bots={SAMPLE_BOTS}
          flows={[]}
          botGroups={groups()}
          sortMode={sortMode()}
          onSetSortMode={setSortMode}
          onKindChange={() => {}}
          onSearch={() => {}}
          onNew={() => {}}
          onToggleExamples={() => {}}
          onNavigate={() => {}}
        />
      ),
      { language: 'zh-CN' },
    );
    await flushUi();

    // Zero groups: no standalone `.sidebar-filter-bar`, sort button lives inline inside `.sidebar-kind-row`.
    expect(view.container.querySelector('.sidebar-filter-bar')).toBeNull();
    const inlineSortBtn = view.container.querySelector<HTMLButtonElement>(
      '.sidebar-kind-row .sidebar-sort-icon-btn.is-inline',
    );
    expect(inlineSortBtn).not.toBeNull();

    // Clicking inline sort button opens explicit sort menu and switches mode.
    inlineSortBtn?.click();
    await flushUi();
    const radios = Array.from(
      document.querySelectorAll<HTMLButtonElement>('.sidebar-sort-menu [role="menuitemradio"]'),
    );
    expect(radios).toHaveLength(2);
    radios[1]?.click();
    await flushUi();
    expect(sortMode()).toBe('manual');
    expect(inlineSortBtn?.classList.contains('is-manual')).toBe(true);

    // Adding a custom group restores `.sidebar-filter-bar` with the sort button and removes inline duplicate.
    setGroups([{ id: 'g1', version: 1, name: '研发', order: 0, createdAt: 1, updatedAt: 1 }]);
    await flushUi();
    expect(view.container.querySelector('.sidebar-kind-row .sidebar-sort-icon-btn')).toBeNull();
    expect(view.container.querySelector('.sidebar-filter-bar .sidebar-sort-icon-btn')).not.toBeNull();
  });

  it('routes Mod+Shift+H shortcut across expanded, collapsed-remote, and collapsed-local states and closes compact drawer on connect', async () => {
    expect(resolveHostSwitcherTriggerId({ sidebarHidden: false, hasActiveRemoteHost: false })).toBe(
      'host-switcher-trigger',
    );
    expect(resolveHostSwitcherTriggerId({ sidebarHidden: false, hasActiveRemoteHost: true })).toBe(
      'host-switcher-trigger',
    );
    expect(resolveHostSwitcherTriggerId({ sidebarHidden: true, hasActiveRemoteHost: true })).toBe(
      'collapsed-host-switcher-trigger',
    );
    expect(resolveHostSwitcherTriggerId({ sidebarHidden: true, hasActiveRemoteHost: false })).toBeUndefined();

    const onConnectRemoteHost = vi.fn();
    const onNavigate = vi.fn();
    view = renderWithProviders(
      () => (
        <HostSwitcher
          variant="sidebar-header"
          activeHostId="local"
          remoteHosts={[makeRemoteHost('host-home', 'Home', 1)]}
          onConnectRemoteHost={onConnectRemoteHost}
          onNavigate={onNavigate}
        />
      ),
      { language: 'zh-CN' },
    );
    await flushUi();

    const connectBtn = Array.from(view.container.querySelectorAll<HTMLButtonElement>('.host-switcher-menu button')).at(
      -1,
    );
    connectBtn?.click();
    expect(onConnectRemoteHost).toHaveBeenCalledTimes(1);
    expect(onNavigate).toHaveBeenCalledTimes(1);
  });
});
