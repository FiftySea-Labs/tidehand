import assert from 'node:assert/strict';
import test from 'node:test';
import { formatMobileHostDisplayName } from './features/hosts/hostDisplayName';
import {
  __resetKeyCommandsForTest,
  dispatchKeyCommand,
  isTideHandKeyCommandId,
  subscribeKeyCommand,
} from './features/keyboard/keyCommands';
import { computeMobileInboxGroupCounts, mergeMobileInboxSnapshots } from './features/inbox/inboxSnapshotMerge';
import {
  isTabletTabRoot,
  isTabRouteHref,
  resolveTabletDomainNavigationPlan,
  resolveTabletRouteContext,
  shouldReserveFloatingTabBarToastClearance,
} from './features/navigation/tabletShell';
import { isStaleProjectsLoad, resolveProjectsTabViewState } from './features/projects/projectsTabState';
import { consumePendingHostSwitchId, interceptIncomingDeepLink } from './transport/pairIntentStore';

test('formatMobileHostDisplayName strips transport suffix and falls back for raw IP or empty input', () => {
  assert.equal(formatMobileHostDisplayName('Studio Mac · 192.168.1.9'), 'Studio Mac');
  assert.equal(formatMobileHostDisplayName('192.168.1.9:8787'), 'Mac');
  assert.equal(formatMobileHostDisplayName(''), 'Mac');
  assert.equal(formatMobileHostDisplayName(undefined), 'Mac');
});

test('resolveProjectsTabViewState avoids unsupportedHost flash during cold start, host switch, and offline unknown-cap states', () => {
  // Connecting right after host switch (capabilities cleared to empty set) -> loading, never unsupported.
  assert.equal(
    resolveProjectsTabViewState({
      supported: false,
      capabilitiesCount: 0,
      loading: false,
      itemCount: 0,
      isOnline: false,
      demoMode: false,
      hydrationState: 'empty',
      connectionKind: 'connecting',
    }),
    'loading',
  );

  // Offline with unknown capabilities (uncached host) -> ready (shows offline read-only banner), not unsupportedHost.
  assert.equal(
    resolveProjectsTabViewState({
      supported: false,
      capabilitiesCount: 0,
      loading: false,
      itemCount: 0,
      isOnline: false,
      demoMode: false,
      hydrationState: 'empty',
      connectionKind: 'host_offline',
    }),
    'ready',
  );

  // Online handshake finished without `projects-v1` -> unsupported.
  assert.equal(
    resolveProjectsTabViewState({
      supported: false,
      capabilitiesCount: 0,
      loading: false,
      itemCount: 0,
      isOnline: true,
      demoMode: false,
      hydrationState: 'live',
      connectionKind: 'online',
    }),
    'unsupported',
  );

  // Offline with hydrated capability set lacking `projects-v1` -> unsupported.
  assert.equal(
    resolveProjectsTabViewState({
      supported: false,
      capabilitiesCount: 5,
      loading: false,
      itemCount: 0,
      isOnline: false,
      demoMode: false,
      hydrationState: 'cached',
      connectionKind: 'host_offline',
    }),
    'unsupported',
  );

  // Demo mode without projects-v1 -> unsupported empty state; with projects-v1 -> ready showcase.
  assert.equal(
    resolveProjectsTabViewState({
      supported: false,
      capabilitiesCount: 0,
      loading: false,
      itemCount: 0,
      isOnline: false,
      demoMode: true,
      hydrationState: 'live',
      connectionKind: 'unpaired',
    }),
    'unsupported',
  );
  assert.equal(
    resolveProjectsTabViewState({
      supported: true,
      capabilitiesCount: 9,
      loading: false,
      itemCount: 2,
      isOnline: true,
      demoMode: true,
      hydrationState: 'live',
      connectionKind: 'online',
    }),
    'ready',
  );

  // Supported & loading without cached items -> loading; with cached items -> ready.
  assert.equal(
    resolveProjectsTabViewState({
      supported: true,
      capabilitiesCount: 8,
      loading: true,
      itemCount: 0,
      isOnline: true,
      demoMode: false,
      hydrationState: 'empty',
      connectionKind: 'online',
    }),
    'loading',
  );
  assert.equal(
    resolveProjectsTabViewState({
      supported: true,
      capabilitiesCount: 8,
      loading: true,
      itemCount: 2,
      isOnline: true,
      demoMode: false,
      hydrationState: 'cached',
      connectionKind: 'online',
    }),
    'ready',
  );
});

test('isStaleProjectsLoad rejects out-of-order responses and late host-switch completions', () => {
  assert.equal(
    isStaleProjectsLoad({ requestSeq: 1, latestSeq: 1, requestHostId: 'host-a', currentHostId: 'host-a' }),
    false,
  );
  assert.equal(
    isStaleProjectsLoad({ requestSeq: 1, latestSeq: 2, requestHostId: 'host-a', currentHostId: 'host-a' }),
    true,
  );
  assert.equal(
    isStaleProjectsLoad({ requestSeq: 2, latestSeq: 2, requestHostId: 'host-a', currentHostId: 'host-b' }),
    true,
  );
});

test('shouldReserveFloatingTabBarToastClearance zeroes clearance on pushed /inbox and detail routes as well as tablet rail', () => {
  assert.equal(shouldReserveFloatingTabBarToastClearance(false, resolveTabletRouteContext('/(tabs)/bots')), true);
  assert.equal(shouldReserveFloatingTabBarToastClearance(false, resolveTabletRouteContext('/(tabs)/projects')), true);
  assert.equal(shouldReserveFloatingTabBarToastClearance(false, resolveTabletRouteContext('/projects')), true);
  assert.equal(shouldReserveFloatingTabBarToastClearance(false, resolveTabletRouteContext('/inbox')), false);
  assert.equal(shouldReserveFloatingTabBarToastClearance(false, resolveTabletRouteContext('/bots/bot-1')), false);
  assert.equal(shouldReserveFloatingTabBarToastClearance(false, resolveTabletRouteContext('/projects/p-1')), false);
  assert.equal(shouldReserveFloatingTabBarToastClearance(true, resolveTabletRouteContext('/(tabs)/bots')), false);
});

test('Deep links, tabletShell routing, and hardware key commands handle Projects tab and standalone Inbox consistently', () => {
  assert.equal(interceptIncomingDeepLink('tidehand://inbox'), '/inbox');
  assert.equal(interceptIncomingDeepLink('tidehand://attention/att-1'), '/inbox?attentionId=att-1');
  assert.equal(interceptIncomingDeepLink('tidehand://projects'), '/(tabs)/projects');
  assert.equal(interceptIncomingDeepLink('tidehand://projects/p-42'), '/projects/p-42');

  assert.equal(interceptIncomingDeepLink('tidehand://host/mac-studio/projects'), '/(tabs)/projects');
  assert.equal(consumePendingHostSwitchId(), 'mac-studio');
  assert.equal(interceptIncomingDeepLink('tidehand://host/mac-studio/projects/p-42'), '/projects/p-42');
  assert.equal(consumePendingHostSwitchId(), 'mac-studio');
  assert.equal(interceptIncomingDeepLink('tidehand://host/mac-studio/inbox'), '/inbox');
  assert.equal(consumePendingHostSwitchId(), 'mac-studio');

  const projectsCtx = resolveTabletRouteContext('/(tabs)/projects');
  const inboxCtx = resolveTabletRouteContext('/inbox');
  assert.equal(isTabletTabRoot(projectsCtx), true);
  assert.equal(isTabletTabRoot(inboxCtx), false);
  assert.equal(isTabRouteHref('/(tabs)/projects'), true);
  assert.equal(isTabRouteHref('/projects'), true);
  assert.equal(isTabRouteHref('/inbox'), false);
  assert.deepEqual(resolveTabletDomainNavigationPlan(projectsCtx, 'inbox', { rootStackDepth: 1 }), {
    kind: 'push',
    href: '/inbox',
  });
  assert.deepEqual(resolveTabletDomainNavigationPlan(inboxCtx, 'projects', { canDismiss: true }), {
    kind: 'dismissToTab',
    href: '/(tabs)/projects',
  });

  // Both `tabProjects` and OTA-compatible `tabInbox` dispatch cleanly.
  __resetKeyCommandsForTest();
  assert.equal(isTideHandKeyCommandId('tabProjects'), true);
  assert.equal(isTideHandKeyCommandId('tabInbox'), true);
  const fired: string[] = [];
  const unsubProjects = subscribeKeyCommand('tabProjects', () => {
    fired.push('projects');
    return true;
  });
  const unsubInbox = subscribeKeyCommand('tabInbox', () => {
    fired.push('inbox');
    return true;
  });
  assert.equal(dispatchKeyCommand('tabProjects'), true);
  assert.equal(dispatchKeyCommand('tabInbox'), true);
  assert.deepEqual(fired, ['projects', 'inbox']);
  unsubProjects();
  unsubInbox();
});

test('mergeMobileInboxSnapshots and computeMobileInboxGroupCounts aggregate active fallback cleanly', () => {
  const merged = mergeMobileInboxSnapshots({
    scope: 'active',
    multiHost: false,
    activeHostId: 'host-1',
    activeHostAlias: 'Mac Studio',
    hostPoolEntries: [],
    unifiedInbox: null,
    unifiedInboxByHost: {},
    attentions: [],
    allPendingAttentions: [],
    bots: [],
    flows: [],
  });
  assert.deepEqual(computeMobileInboxGroupCounts(merged), {
    decide: 0,
    fix: 0,
    suggest: 0,
    actionable: 0,
    totalPending: 0,
    unread: 0,
  });
});
