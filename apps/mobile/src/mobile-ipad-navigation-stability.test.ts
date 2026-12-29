import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import {
  isTabRouteHref,
  isTabletTabRoot,
  readRootStackDepth,
  resolveMasterSelectNavigationMode,
  resolveTabletDomainNavigationPlan,
  resolveTabletRouteContext,
  resolveTabReturnAction,
} from './features/navigation/tabletShell';

const require = createRequire(import.meta.url);
const mobileRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');

test('iPad stability (AC-1): resolveTabletDomainNavigationPlan handles tabSwitch, dismissToTab, cold-start replace, and 2-deep sub-detail safely', () => {
  const sessionsRoot = resolveTabletRouteContext('/(tabs)/sessions');
  const botsRoot = resolveTabletRouteContext('/(tabs)/bots');
  const projectsRoot = resolveTabletRouteContext('/(tabs)/projects');
  const inboxRoute = resolveTabletRouteContext('/inbox');
  const botDetail = resolveTabletRouteContext('/bots/bot-1');
  const flowDetail = resolveTabletRouteContext('/flows/flow-1');
  const runSubDetail = resolveTabletRouteContext('/flows/flow-1/runs/run-1');
  const libraryRoute = resolveTabletRouteContext('/library');
  const pairRoute = resolveTabletRouteContext('/pair');

  assert.equal(isTabletTabRoot(sessionsRoot), true);
  assert.equal(sessionsRoot.supportsSplitMaster, true);
  assert.equal(isTabletTabRoot(botsRoot), true);
  assert.equal(isTabletTabRoot(projectsRoot), true);
  assert.equal(isTabletTabRoot(inboxRoute), false);
  assert.equal(isTabletTabRoot(botDetail), false);
  assert.equal(isTabletTabRoot(libraryRoute), false);
  assert.equal(isTabletTabRoot(pairRoute), false);

  // Switching between peer tabs while on `(tabs)` root MUST ALWAYS stay inside TabRouter (`tabSwitch`),
  // even if `canDismiss` is true (e.g., stale route underneath `(tabs)`), because TabRouter drops `POP_TO`.
  assert.deepEqual(resolveTabletDomainNavigationPlan(botsRoot, 'projects', { canDismiss: false }), {
    kind: 'tabSwitch',
    href: '/(tabs)/projects',
  });
  assert.deepEqual(resolveTabletDomainNavigationPlan(projectsRoot, 'settings', { canDismiss: false }), {
    kind: 'tabSwitch',
    href: '/(tabs)/settings',
  });
  assert.deepEqual(resolveTabletDomainNavigationPlan(projectsRoot, 'bots', { canDismiss: true }), {
    kind: 'tabSwitch',
    href: '/(tabs)/bots',
  });

  // Entering standalone `/inbox` from a tab root pushes onto the root stack cleanly, and replaces from pushed routes.
  assert.deepEqual(resolveTabletDomainNavigationPlan(botsRoot, 'inbox', { rootStackDepth: 1 }), {
    kind: 'push',
    href: '/inbox',
  });
  assert.deepEqual(resolveTabletDomainNavigationPlan(botDetail, 'inbox', { rootStackDepth: 2 }), {
    kind: 'replace',
    href: '/inbox',
  });
  assert.deepEqual(resolveTabletDomainNavigationPlan(inboxRoute, 'inbox'), {
    kind: 'noop',
  });

  // Returning to any tab from a pushed detail screen, sub-detail, `/inbox`, or `/library` MUST unwind via dismissTo (`POP_TO`).
  for (const pushed of [botDetail, flowDetail, runSubDetail, inboxRoute, libraryRoute]) {
    for (const tabDomain of ['bots', 'flows', 'projects', 'settings'] as const) {
      assert.deepEqual(resolveTabletDomainNavigationPlan(pushed, tabDomain, { canDismiss: true }), {
        kind: 'dismissToTab',
        href: `/(tabs)/${tabDomain}`,
      });
    }
  }

  // Cold-started non-tab screen (`canDismiss: false`) replaces cleanly with `(tabs)`.
  assert.deepEqual(resolveTabletDomainNavigationPlan(botDetail, 'bots', { canDismiss: false }), {
    kind: 'replace',
    href: '/(tabs)/bots',
  });

  // Entering `/library` keeps stack depth <= 2 without ever discarding `(tabs)`.
  assert.deepEqual(resolveTabletDomainNavigationPlan(botsRoot, 'library', { rootStackDepth: 1 }), {
    kind: 'push',
    href: '/library',
  });
  assert.deepEqual(resolveTabletDomainNavigationPlan(botDetail, 'library', { rootStackDepth: 2 }), {
    kind: 'replace',
    href: '/library',
  });
  // Sub-detail pushed directly from Flows tab (`[(tabs), runs/[runId]]`, depth 2) MUST use `replace`, NOT `dismissAndReplace`!
  assert.deepEqual(resolveTabletDomainNavigationPlan(runSubDetail, 'library', { rootStackDepth: 2 }), {
    kind: 'replace',
    href: '/library',
  });
  // Sub-detail pushed from Flow detail (`[(tabs), flow, run]`, depth 3) uses `dismissAndReplace`.
  assert.deepEqual(resolveTabletDomainNavigationPlan(runSubDetail, 'library', { rootStackDepth: 3 }), {
    kind: 'dismissAndReplace',
    href: '/library',
  });
  assert.deepEqual(resolveTabletDomainNavigationPlan(libraryRoute, 'library'), {
    kind: 'noop',
  });

  // Master-pane entity selection obeys the exact same stack-depth guard on sub-details.
  assert.equal(resolveMasterSelectNavigationMode(runSubDetail, { rootStackDepth: 2 }), 'replace');
  assert.equal(resolveMasterSelectNavigationMode(runSubDetail, { rootStackDepth: 3 }), 'dismissAndReplace');

  // Custom href overrides (e.g. schedules query) preserve the exact unwind vs tabSwitch rule.
  assert.deepEqual(
    resolveTabletDomainNavigationPlan(botDetail, 'flows', {
      canDismiss: true,
      hrefOverride: '/(tabs)/flows?segment=schedules',
    }),
    {
      kind: 'dismissToTab',
      href: '/(tabs)/flows?segment=schedules',
    },
  );
});

test('iPad stability (AC-1b): tab-return helper and root-stack depth reader prevent duplicate `(tabs)` stacking', () => {
  // Tab href classification.
  assert.equal(isTabRouteHref('/(tabs)/projects'), true);
  assert.equal(isTabRouteHref('/(tabs)/bots'), true);
  assert.equal(isTabRouteHref('/settings'), true);
  assert.equal(isTabRouteHref('/projects'), true);
  assert.equal(isTabRouteHref('/inbox?attentionId=att-1'), false);
  assert.equal(isTabRouteHref('/bots/bot-1'), false);
  assert.equal(isTabRouteHref('/library'), false);
  assert.equal(isTabRouteHref('/pair'), false);

  // On a tab root, ALWAYS use `navigate` even if `canDismiss` is true.
  assert.equal(resolveTabReturnAction('/(tabs)/bots', false), 'navigate');
  assert.equal(resolveTabReturnAction('/(tabs)/projects', true), 'navigate');
  assert.equal(resolveTabReturnAction('/inbox', true), 'dismissTo');

  // From `/pair`: first-time cold-start (`canDismiss: false`) uses `replace`; adding a second host (`canDismiss: true`) uses `dismissTo`.
  assert.equal(resolveTabReturnAction('/pair', false), 'replace');
  assert.equal(resolveTabReturnAction('/pair', true), 'dismissTo');

  // From a detail screen (`bots/bot-1`), returning to a tab uses `dismissTo` when `canDismiss` is true.
  assert.equal(resolveTabReturnAction('/bots/bot-1', true), 'dismissTo');
  assert.equal(resolveTabReturnAction('/library', true), 'dismissTo');

  // Root-stack depth reader handles both Expo Router's `__root` wrapper and flat React Navigation stacks.
  assert.equal(
    readRootStackDepth({
      type: 'stack',
      routes: [
        {
          name: '__root',
          state: {
            type: 'stack',
            routes: [{ name: '(tabs)', state: { type: 'tab', routes: [{ name: 'bots' }] } }, { name: 'runs/[id]' }],
          },
        },
      ],
    }),
    2,
  );
  assert.equal(
    readRootStackDepth({
      type: 'stack',
      routes: [{ name: '(tabs)', state: { type: 'tab', routes: [{ name: 'bots' }] } }],
    }),
    1,
  );
  assert.equal(
    readRootStackDepth({
      type: 'stack',
      routes: [{ name: '(tabs)' }, { name: 'flows/[id]' }, { name: 'runs/[id]' }],
    }),
    3,
  );
  assert.equal(readRootStackDepth(null), undefined);
});

test('iPad stability (AC-2 & AC-3): AdaptiveTabletShell keeps permanent native child slots, full-height rail, and tab-return guards everywhere', () => {
  const shellSrc = fs.readFileSync(path.join(mobileRoot, 'src/components/AdaptiveTabletShell.tsx'), 'utf8');
  assert.match(shellSrc, /key="rail-slot"/);
  assert.match(shellSrc, /key="master-slot"/);
  assert.match(shellSrc, /key="detail-stage"/);
  assert.match(shellSrc, /resolveTabletDomainNavigationPlan/);
  assert.match(shellSrc, /readRootStackDepth/);
  assert.match(shellSrc, /router\.dismissTo\(/);

  // Rail must stretch to full slot height inside the permanent `rail-slot` column container.
  const railSrc = fs.readFileSync(path.join(mobileRoot, 'src/components/TabletNavigationRail.tsx'), 'utf8');
  assert.match(railSrc, /rail:\s*\{\s*flex:\s*1,/);

  // Secondary tab jumps from detail, pairing, and notification deep-links must use resolveTabReturnAction.
  const telemetryPillSrc = fs.readFileSync(
    path.join(mobileRoot, 'src/components/MobileTelemetryNoticePill.tsx'),
    'utf8',
  );
  assert.doesNotMatch(telemetryPillSrc, /router\.push\(['"]\/\(tabs\)\/settings['"]\)/);
  assert.match(telemetryPillSrc, /resolveTabReturnAction/);

  const appliedActionsSrc = fs.readFileSync(path.join(mobileRoot, 'src/components/AppliedActionList.tsx'), 'utf8');
  assert.doesNotMatch(appliedActionsSrc, /router\.push\(['"]\/\(tabs\)\/settings['"]\)/);
  assert.match(appliedActionsSrc, /resolveTabReturnAction/);

  const pairSrc = fs.readFileSync(path.join(mobileRoot, 'app/pair/index.tsx'), 'utf8');
  assert.match(pairSrc, /resolveTabReturnAction/);

  const remoteCtxSrc = fs.readFileSync(path.join(mobileRoot, 'src/context/RemoteAppContext.tsx'), 'utf8');
  assert.match(remoteCtxSrc, /isTabRouteHref/);
  assert.match(remoteCtxSrc, /resolveTabReturnAction/);
});

test('iPad stability (AC-4): with-ios-rnscreens-fabric-fix plugin patches RNScreens idempotently and fails closed on anchor mismatch', () => {
  const appConfigSrc = fs.readFileSync(path.join(mobileRoot, 'app.config.ts'), 'utf8');
  assert.match(appConfigSrc, /\.\/plugins\/with-ios-rnscreens-fabric-fix/);

  // Apply the idempotent RNScreens patch during `postinstall` so `@expo/fingerprint`
  // hashes the exact same patched native source before and after `expo prebuild` in EAS builds.
  const mobilePkg = JSON.parse(fs.readFileSync(path.join(mobileRoot, 'package.json'), 'utf8')) as {
    scripts?: Record<string, string>;
  };
  assert.match(mobilePkg.scripts?.postinstall ?? '', /with-ios-rnscreens-fabric-fix\.js\s+--apply-project\s+\./);

  const plugin = require(path.join(mobileRoot, 'plugins/with-ios-rnscreens-fabric-fix.js')) as {
    applyPodfilePatch: (src: string) => string;
    applyRnsScreenHeaderPatch: (src: string) => string;
    applyRnsScreenImplPatch: (src: string) => string;
    applyRnsScreenStackPatch: (src: string) => string;
    resolveRnscreensIosDir: (projectRoot: string) => string;
  };

  // Strict failure on drifted/missing anchors — never silently pass or emit half-patched ObjC++.
  assert.throws(() => plugin.applyRnsScreenHeaderPatch('// drifted header'), /Anchor not found/);
  assert.throws(() => plugin.applyRnsScreenImplPatch('// drifted impl'), /Anchor not found/);
  assert.throws(() => plugin.applyRnsScreenStackPatch('// drifted stack'), /Anchor not found/);
  assert.throws(() => plugin.applyPodfilePatch('post_install do |installer|\nend'), /Anchor not found/);

  // Podfile patch injects hook and is idempotent.
  const podfileOrig =
    '  post_install do |installer|\n    installer.target_installation_results.pod_target_installation_results\n  end\n';
  const podfilePatched = plugin.applyPodfilePatch(podfileOrig);
  assert.match(podfilePatched, /\[tidehand:rnscreens-fabric-fix\]/);
  assert.match(podfilePatched, /--apply-project/);
  assert.equal(plugin.applyPodfilePatch(podfilePatched), podfilePatched, 'Podfile patch must be idempotent');

  // Validate against the real installed react-native-screens sources (fail if package cannot be resolved).
  const rnscreensIosDir = plugin.resolveRnscreensIosDir(mobileRoot);
  const headerOrig = fs.readFileSync(path.join(rnscreensIosDir, 'RNSScreen.h'), 'utf8');
  const headerOnce = plugin.applyRnsScreenHeaderPatch(headerOrig);
  assert.match(headerOnce, /- \(void\)restoreViewFromSnapshotIfNeeded;/);
  assert.equal(plugin.applyRnsScreenHeaderPatch(headerOnce), headerOnce, 'RNSScreen.h patch must be idempotent');

  const implOrig = fs.readFileSync(path.join(rnscreensIosDir, 'RNSScreen.mm'), 'utf8');
  const implOnce = plugin.applyRnsScreenImplPatch(implOrig);
  assert.match(implOnce, /\[tidehand:rnscreens-touch-guard\]/);
  assert.match(implOnce, /if \(_touchHandler\.view != self\)/);
  assert.match(implOnce, /\[tidehand:rnscreens-restore-snapshot\]/);
  assert.match(implOnce, /- \(void\)restoreViewFromSnapshotIfNeeded/);
  assert.equal(plugin.applyRnsScreenImplPatch(implOnce), implOnce, 'RNSScreen.mm patch must be idempotent');

  const stackOrig = fs.readFileSync(path.join(rnscreensIosDir, 'RNSScreenStack.mm'), 'utf8');
  const stackOnce = plugin.applyRnsScreenStackPatch(stackOrig);
  assert.match(stackOnce, /NSMutableSet<NSNumber \*> \*_screensMovedInCurrentTransaction;/);
  assert.match(stackOnce, /\[tidehand:rnscreens-move-guard\]/);
  assert.match(stackOnce, /\[tidehand:rnscreens-recycle-guard\]/);
  assert.match(stackOnce, /restoreViewFromSnapshotIfNeeded/);
  assert.match(stackOnce, /if \(!isMovingWithinStack\)/);
  assert.equal(plugin.applyRnsScreenStackPatch(stackOnce), stackOnce, 'RNSScreenStack.mm patch must be idempotent');
});
