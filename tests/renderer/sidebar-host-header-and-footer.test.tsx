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

function makeDragEvent(type: string, data?: Record<string, string>, clientY = 0): Event {
  const store = new Map<string, string>(Object.entries(data ?? {}));
  const event = new Event(type, { bubbles: true, cancelable: true }) as Event & {
    clientY: number;
    dataTransfer: {
      effectAllowed: string;
      dropEffect: string;
      setData: (k: string, v: string) => void;
      getData: (k: string) => string;
    };
  };
  event.clientY = clientY;
  event.dataTransfer = {
    effectAllowed: 'move',
    dropEffect: 'move',
    setData: (k: string, v: string) => {
      store.set(k, v);
    },
    getData: (k: string) => store.get(k) ?? '',
  };
  return event;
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

  it('renders ActivityRail in default order, supports real drag reorder, drop onto More, right-click move-out guard, and unread-dot forwarding', async () => {
    const [visible, setVisible] = createSignal<CustomizableRailDomain[]>([...DEFAULT_VISIBLE_RAIL_DOMAINS]);
    const [hosts, setHosts] = createSignal<RemoteHostPublicEntry[]>([]);
    const [activeHostId, setActiveHostId] = createSignal<string | 'local'>('local');
    const [inboxBadge, setInboxBadge] = createSignal({ count: 3, dot: false, actionable: 3, unread: 2 });

    view = renderWithProviders(
      () => (
        <ActivityRail
          page="bots"
          activeKind="bots"
          desktop
          examples={false}
          activeHostId={activeHostId()}
          remoteHosts={hosts()}
          inboxBadge={inboxBadge()}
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

    // Default 6 visible domains in exact order: sessions -> bots -> flows -> projects -> schedules -> inbox.
    const readOrder = () =>
      Array.from(view!.container.querySelectorAll<HTMLElement>('.rail-nav [data-rail-domain]')).map(
        (el) => el.dataset.railDomain,
      );
    expect(readOrder()).toEqual(['sessions', 'bots', 'flows', 'projects', 'schedules', 'inbox']);
    expect(view.container.querySelector('#workspace-inbox .sidebar-inbox-badge')?.textContent).toBe('3');

    // Single-host -> Multi-host progressive disclosure.
    expect(view.container.querySelector('[data-testid="rail-brand-emblem"] .brand-emblem')).not.toBeNull();
    expect(view.container.querySelector('[data-testid="sidebar-host-switcher"]')).toBeNull();
    setHosts([makeRemoteHost('host-home', 'Home', 2)]);
    await flushUi();
    expect(view.container.querySelector('[data-testid="sidebar-host-switcher"]')).not.toBeNull();
    setActiveHostId('host-home');
    await flushUi();
    expect(view.container.querySelector('.rail-host-status-dot .connection-dot.is-relay')).not.toBeNull();

    // Real dragstart + dragover + drop: drag `inbox` before `flows`.
    const inboxBtn = view.container.querySelector<HTMLElement>('[data-rail-domain="inbox"]')!;
    const flowsBtn = view.container.querySelector<HTMLElement>('[data-rail-domain="flows"]')!;
    inboxBtn.dispatchEvent(makeDragEvent('dragstart'));
    flowsBtn.dispatchEvent(makeDragEvent('dragover', undefined, -10));
    flowsBtn.dispatchEvent(makeDragEvent('drop', undefined, -10));
    await flushUi();
    expect(readOrder()).toEqual(['sessions', 'bots', 'inbox', 'flows', 'projects', 'schedules']);

    // Real drag onto `···` button moves `inbox` into overflow and forwards numeric badge + aria-label.
    const movedInboxBtn = view.container.querySelector<HTMLElement>('[data-rail-domain="inbox"]')!;
    const moreBtn = view.container.querySelector<HTMLButtonElement>('[data-testid="rail-more-trigger"]')!;
    movedInboxBtn.dispatchEvent(makeDragEvent('dragstart'));
    moreBtn.dispatchEvent(makeDragEvent('dragover'));
    moreBtn.dispatchEvent(makeDragEvent('drop'));
    await flushUi();
    expect(readOrder()).toEqual(['sessions', 'bots', 'flows', 'projects', 'schedules']);
    expect(moreBtn.querySelector('.rail-inbox-badge')?.textContent).toBe('3');
    expect(moreBtn.getAttribute('aria-label')).toContain('待处理 3');

    // Switch inbox badge to unread-only dot and verify both `···` button and opened menu row show dot.
    setInboxBadge({ count: 0, dot: true, actionable: 0, unread: 4 });
    await flushUi();
    expect(moreBtn.querySelector('.rail-inbox-dot')).not.toBeNull();
    moreBtn.click();
    await flushUi();
    const overflowInboxRow = document.querySelector<HTMLElement>('[data-testid="rail-overflow-item-inbox"]');
    expect(overflowInboxRow?.querySelector('.nav-unread-dot')).not.toBeNull();
    expect(overflowInboxRow?.querySelector('a')?.getAttribute('draggable')).toBe('false');

    // Drag `runs` from overflow menu onto `flows` in rail.
    const overflowRunsRow = document.querySelector<HTMLElement>('[data-testid="rail-overflow-item-runs"]')!;
    overflowRunsRow.dispatchEvent(makeDragEvent('dragstart'));
    const currentFlowsBtn = view.container.querySelector<HTMLElement>('[data-rail-domain="flows"]')!;
    currentFlowsBtn.dispatchEvent(makeDragEvent('dragover', undefined, -10));
    currentFlowsBtn.dispatchEvent(makeDragEvent('drop', undefined, -10));
    await flushUi();
    expect(readOrder()).toEqual(['sessions', 'bots', 'runs', 'flows', 'projects', 'schedules']);

    // Right-click context menu on a rail item moves it out; when only 1 item remains, move-out is disabled.
    setVisible(['bots']);
    await flushUi();
    const onlyBtn = view.container.querySelector<HTMLElement>('[data-rail-domain="bots"]')!;
    onlyBtn.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 40, clientY: 80 }));
    await flushUi();
    const moveOutBtn = document.querySelector<HTMLButtonElement>('[data-testid="rail-move-out-bots"]');
    expect(moveOutBtn?.disabled).toBe(true);

    // Reset layout restores exact default 6 items.
    moreBtn.click();
    await flushUi();
    document.querySelector<HTMLButtonElement>('[data-testid="rail-reset-layout"]')?.click();
    await flushUi();
    expect(readOrder()).toEqual(['sessions', 'bots', 'flows', 'projects', 'schedules', 'inbox']);
  });

  it('renders streamlined Context List with zero footer, inline live filter, IME Enter guard, Enter global search handoff, and inline sort', async () => {
    const [groups, setGroups] = createSignal<BotGroup[]>([]);
    const [sortMode, setSortMode] = createSignal<SidebarSortMode>('recent');
    const [hosts, setHosts] = createSignal<RemoteHostPublicEntry[]>([]);
    const onSearch = vi.fn();

    view = renderWithProviders(
      () => (
        <Sidebar
          page="bots"
          kind="bots"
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

    expect(view.container.querySelector('.sidebar-footer')).toBeNull();
    expect(view.container.querySelector('[data-testid="sidebar-host-subtitle"]')).toBeNull();

    setHosts([makeRemoteHost('host-home', 'Home')]);
    await flushUi();
    expect(view.container.querySelector('[data-testid="sidebar-host-subtitle"]')).not.toBeNull();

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

    setGroups([{ id: 'g1', version: 1, name: '研发', order: 0, createdAt: 1, updatedAt: 1 }]);
    await flushUi();
    expect(view.container.querySelector('.sidebar-list-header .sidebar-sort-icon-btn')).toBeNull();
    expect(view.container.querySelector('.sidebar-filter-bar .sidebar-sort-icon-btn')).not.toBeNull();

    const searchInput = view.container.querySelector<HTMLInputElement>('#workspace-search')!;
    searchInput.value = 'Atlas';
    searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    await flushUi();
    expect(view.container.textContent).toContain('Atlas');
    expect(view.container.textContent).not.toContain('Harbor');

    // IME composing Enter must NOT trigger global search modal.
    searchInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true }));
    expect(onSearch).not.toHaveBeenCalled();

    // Non-composing Enter hands off query to global search.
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
