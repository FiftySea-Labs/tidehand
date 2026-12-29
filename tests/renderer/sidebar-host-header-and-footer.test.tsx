import { createSignal } from 'solid-js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ActivityRail } from '../../src/renderer/app/ActivityRail';
import {
  DEFAULT_VISIBLE_RAIL_DOMAINS,
  moveRailDomainToOverflow,
  moveRailDomainToVisible,
  reorderRailDomain,
  type CustomizableRailDomain,
} from '../../src/renderer/app/activity-rail-config';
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

describe('Desktop Activity Rail & streamlined Context List', () => {
  let view: RenderedView | undefined;

  afterEach(() => {
    view?.unmount();
    view = undefined;
    localStorage.clear();
  });

  it('renders ActivityRail in default order (BOTs, Flows, Projects, Schedules, Inbox) with drag reorder, move in/out of More, and Inbox badge forwarding', async () => {
    const [visible, setVisible] = createSignal<CustomizableRailDomain[]>([...DEFAULT_VISIBLE_RAIL_DOMAINS]);
    const [hosts, setHosts] = createSignal<RemoteHostPublicEntry[]>([]);
    const [activeHostId, setActiveHostId] = createSignal<string | 'local'>('local');

    view = renderWithProviders(
      () => (
        <ActivityRail
          page="bots"
          activeKind="bots"
          desktop
          examples={false}
          activeHostId={activeHostId()}
          remoteHosts={hosts()}
          inboxBadge={{ count: 3, dot: false, actionable: 3, unread: 2 }}
          inboxAriaLabel="待处理 3"
          botsHasSignal={false}
          visibleDomains={visible()}
          listOpen
          listSupported
          sidebarToggleLabel="收起侧栏"
          onSelectHost={setActiveHostId}
          onSelectEntityDomain={() => {}}
          onToggleInbox={() => {}}
          onReorderDomain={(dragged, target, pos) => setVisible((cur) => reorderRailDomain(cur, dragged, target, pos))}
          onMoveDomainToOverflow={(domain) => setVisible((cur) => moveRailDomainToOverflow(cur, domain))}
          onMoveDomainToVisible={(domain, idx) => setVisible((cur) => moveRailDomainToVisible(cur, domain, idx))}
          onResetRailLayout={() => setVisible([...DEFAULT_VISIBLE_RAIL_DOMAINS])}
          onToggleList={() => {}}
          onNewWindow={() => {}}
          onToggleExamples={() => {}}
          onNavigate={() => {}}
        />
      ),
      { language: 'zh-CN' },
    );
    await flushUi();

    // Default 5 visible domains in exact order: bots -> flows -> projects -> schedules -> inbox.
    const railDomainEls = Array.from(view.container.querySelectorAll<HTMLElement>('.rail-nav [data-rail-domain]'));
    expect(railDomainEls.map((el) => el.dataset.railDomain)).toEqual([
      'bots',
      'flows',
      'projects',
      'schedules',
      'inbox',
    ]);

    // Inbox badge sits on #workspace-inbox.
    expect(view.container.querySelector('#workspace-inbox .sidebar-inbox-badge')?.textContent).toBe('3');

    // Single-host mode: Clasp Tide brand mark at top without remote switcher testid.
    expect(view.container.querySelector('[data-testid="rail-brand-emblem"] .brand-emblem')).not.toBeNull();
    expect(view.container.querySelector('[data-testid="sidebar-host-switcher"]')).toBeNull();

    // Pairing a remote host upgrades top slot in place.
    setHosts([makeRemoteHost('host-home', 'Home', 2)]);
    await flushUi();
    expect(view.container.querySelector('[data-testid="sidebar-host-switcher"]')).not.toBeNull();
    expect(view.container.querySelector('.rail-host-pending-dot')).not.toBeNull();

    // Switch to remote host: displays devices icon + cutout connection dot.
    setActiveHostId('host-home');
    await flushUi();
    expect(view.container.querySelector('.rail-host-status-dot .connection-dot.is-relay')).not.toBeNull();

    // Open `···` overflow menu: contains Runs & Library; moving Runs in adds it to rail.
    view.container.querySelector<HTMLButtonElement>('[data-testid="rail-more-trigger"]')?.click();
    await flushUi();
    const moveInRuns = document.querySelector<HTMLButtonElement>('[data-testid="rail-move-in-runs"]');
    expect(moveInRuns).not.toBeNull();
    moveInRuns?.click();
    await flushUi();
    expect(visible()).toEqual(['bots', 'flows', 'projects', 'schedules', 'inbox', 'runs']);

    // Moving Inbox into overflow forwards the badge onto the `···` button so urgent items stay visible.
    setVisible((cur) => moveRailDomainToOverflow(cur, 'inbox'));
    await flushUi();
    expect(view.container.querySelector('[data-testid="rail-more-trigger"] .rail-inbox-badge')?.textContent).toBe('3');

    // Reset default order restores exact default 5 items.
    const resetBtn = document.querySelector<HTMLButtonElement>('[data-testid="rail-reset-layout"]');
    expect(resetBtn).not.toBeNull();
    resetBtn?.click();
    await flushUi();
    expect(visible()).toEqual(['bots', 'flows', 'projects', 'schedules', 'inbox']);
  });

  it('renders streamlined Context List with zero bottom footer, inline live filter, Enter global search handoff, and inline sort when zero groups exist', async () => {
    const [groups, setGroups] = createSignal<BotGroup[]>([]);
    const [sortMode, setSortMode] = createSignal<SidebarSortMode>('recent');
    const [hosts, setHosts] = createSignal<RemoteHostPublicEntry[]>([]);
    const onSearch = vi.fn();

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
          activeHostId="local"
          remoteHosts={hosts()}
          onSetSortMode={setSortMode}
          onSearch={onSearch}
          onNew={() => {}}
          onNavigate={() => {}}
        />
      ),
      { language: 'zh-CN' },
    );
    await flushUi();

    // Zero bottom footer and zero single-host subtitle clutter.
    expect(view.container.querySelector('.sidebar-footer')).toBeNull();
    expect(view.container.querySelector('[data-testid="sidebar-host-subtitle"]')).toBeNull();

    // Multi-host pairs reveal quiet clickable host subtitle beneath domain heading.
    setHosts([makeRemoteHost('host-home', 'Home')]);
    await flushUi();
    expect(view.container.querySelector('[data-testid="sidebar-host-subtitle"]')).not.toBeNull();

    // Zero groups: inline sort sits inside header tool buttons without a standalone filter bar.
    expect(view.container.querySelector('.sidebar-filter-bar')).toBeNull();
    const inlineSortBtn = view.container.querySelector<HTMLButtonElement>(
      '.sidebar-list-header .sidebar-sort-icon-btn.is-inline',
    );
    expect(inlineSortBtn).not.toBeNull();
    inlineSortBtn?.click();
    await flushUi();
    const radios = Array.from(
      document.querySelectorAll<HTMLButtonElement>('.sidebar-sort-menu [role="menuitemradio"]'),
    );
    expect(radios).toHaveLength(2);
    radios[1]?.click();
    await flushUi();
    expect(sortMode()).toBe('manual');

    // Adding a custom group renders the horizontal group filter bar and removes inline sort duplicate.
    setGroups([{ id: 'g1', version: 1, name: '研发', order: 0, createdAt: 1, updatedAt: 1 }]);
    await flushUi();
    expect(view.container.querySelector('.sidebar-list-header .sidebar-sort-icon-btn')).toBeNull();
    expect(view.container.querySelector('.sidebar-filter-bar .sidebar-sort-icon-btn')).not.toBeNull();

    // Inline live filter filters entities immediately and hands off query on Enter.
    const searchInput = view.container.querySelector<HTMLInputElement>('#workspace-search')!;
    searchInput.value = 'Atlas';
    searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    await flushUi();
    expect(view.container.textContent).toContain('Atlas');
    expect(view.container.textContent).not.toContain('Harbor');

    searchInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    expect(onSearch).toHaveBeenCalledWith('Atlas');

    // No matches renders empty state with global search handoff CTA.
    searchInput.value = 'nonexistent-query';
    searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    await flushUi();
    expect(view.container.querySelector('[data-testid="sidebar-filter-empty"]')).not.toBeNull();
    view.container.querySelector<HTMLButtonElement>('.sidebar-filter-global-btn')?.click();
    expect(onSearch).toHaveBeenCalledWith('nonexistent-query');
  });

  it('resolves Mod+Shift+H trigger cleanly via permanent Activity Rail and closes menu on connect', async () => {
    expect(resolveHostSwitcherTriggerId({ railHidden: false })).toBe('host-switcher-trigger');
    expect(resolveHostSwitcherTriggerId({ railHidden: true })).toBeUndefined();

    const onConnectRemoteHost = vi.fn();
    const onNavigate = vi.fn();
    view = renderWithProviders(
      () => (
        <HostSwitcher
          variant="rail-icon"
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
