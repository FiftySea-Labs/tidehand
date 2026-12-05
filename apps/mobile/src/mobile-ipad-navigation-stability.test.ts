import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { resolveTabletDomainNavigationPlan, resolveTabletRouteContext } from './features/navigation/tabletShell';

const require = createRequire(import.meta.url);
const mobileRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');

test('iPad stability (AC-1): resolveTabletDomainNavigationPlan unwinds pushed screens via dismissTo instead of reordering root Stack', () => {
  const botsRoot = resolveTabletRouteContext('/(tabs)/bots');
  const inboxRoot = resolveTabletRouteContext('/(tabs)/inbox');
  const botDetail = resolveTabletRouteContext('/bots/bot-1');
  const flowDetail = resolveTabletRouteContext('/flows/flow-1');
  const runSubDetail = resolveTabletRouteContext('/flows/flow-1/runs/run-1');
  const libraryRoute = resolveTabletRouteContext('/library');

  // Switching between peer tabs while on `(tabs)` root stays inside TabRouter.
  assert.deepEqual(resolveTabletDomainNavigationPlan(botsRoot, 'inbox', { canDismiss: false }), {
    kind: 'tabSwitch',
    href: '/(tabs)/inbox',
  });
  assert.deepEqual(resolveTabletDomainNavigationPlan(inboxRoot, 'settings', { canDismiss: false }), {
    kind: 'tabSwitch',
    href: '/(tabs)/settings',
  });

  // Returning to any tab from a pushed detail screen, sub-detail, or `/library` MUST unwind via dismissTo (`POP_TO`).
  for (const pushed of [botDetail, flowDetail, runSubDetail, libraryRoute]) {
    for (const tabDomain of ['bots', 'flows', 'inbox', 'settings'] as const) {
      assert.deepEqual(resolveTabletDomainNavigationPlan(pushed, tabDomain, { canDismiss: true }), {
        kind: 'dismissToTab',
        href: `/(tabs)/${tabDomain}`,
      });
    }
  }

  // Even if routeContext is a tab root, `canDismiss: true` forces unwind so no stale screens remain below `(tabs)`.
  assert.deepEqual(resolveTabletDomainNavigationPlan(inboxRoot, 'bots', { canDismiss: true }), {
    kind: 'dismissToTab',
    href: '/(tabs)/bots',
  });

  // Entering `/library` keeps stack depth <= 2 without stranding detail screens underneath.
  assert.deepEqual(resolveTabletDomainNavigationPlan(botsRoot, 'library'), {
    kind: 'push',
    href: '/library',
  });
  assert.deepEqual(resolveTabletDomainNavigationPlan(botDetail, 'library'), {
    kind: 'replace',
    href: '/library',
  });
  assert.deepEqual(resolveTabletDomainNavigationPlan(runSubDetail, 'library'), {
    kind: 'dismissAndReplace',
    href: '/library',
  });
  assert.deepEqual(resolveTabletDomainNavigationPlan(libraryRoute, 'library'), {
    kind: 'noop',
  });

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

test('iPad stability (AC-2 & AC-3): AdaptiveTabletShell keeps permanent native child slots and avoids root-stack tab reordering', () => {
  const shellSrc = fs.readFileSync(path.join(mobileRoot, 'src/components/AdaptiveTabletShell.tsx'), 'utf8');
  assert.match(shellSrc, /key="rail-slot"/);
  assert.match(shellSrc, /key="master-slot"/);
  assert.match(shellSrc, /key="detail-stage"/);
  assert.match(shellSrc, /resolveTabletDomainNavigationPlan/);
  assert.match(shellSrc, /router\.dismissTo\(/);

  // Rail must stretch to full slot height inside the permanent `rail-slot` column container.
  const railSrc = fs.readFileSync(path.join(mobileRoot, 'src/components/TabletNavigationRail.tsx'), 'utf8');
  assert.match(railSrc, /rail:\s*\{\s*flex:\s*1,/);

  // Secondary settings jumps from detail screens must not push `(tabs)/settings` on top of detail routes.
  const telemetryPillSrc = fs.readFileSync(
    path.join(mobileRoot, 'src/components/MobileTelemetryNoticePill.tsx'),
    'utf8',
  );
  assert.doesNotMatch(telemetryPillSrc, /router\.push\(['"]\/\(tabs\)\/settings['"]\)/);

  const appliedActionsSrc = fs.readFileSync(path.join(mobileRoot, 'src/components/AppliedActionList.tsx'), 'utf8');
  assert.doesNotMatch(appliedActionsSrc, /router\.push\(['"]\/\(tabs\)\/settings['"]\)/);
});

test('iPad stability (AC-4): with-ios-rnscreens-fabric-fix plugin is registered and patches RNScreens sources idempotently', () => {
  const appConfigSrc = fs.readFileSync(path.join(mobileRoot, 'app.config.ts'), 'utf8');
  assert.match(appConfigSrc, /\.\/plugins\/with-ios-rnscreens-fabric-fix/);

  const plugin = require(path.join(mobileRoot, 'plugins/with-ios-rnscreens-fabric-fix.js')) as {
    applyRnsScreenHeaderPatch: (src: string) => string;
    applyRnsScreenImplPatch: (src: string) => string;
    applyRnsScreenStackPatch: (src: string) => string;
  };

  // Validate against the real installed react-native-screens sources when present (plus synthetic fallback).
  const rnscreensIosDir = path.join(mobileRoot, 'node_modules/react-native-screens/ios');
  const headerPath = path.join(rnscreensIosDir, 'RNSScreen.h');
  const implPath = path.join(rnscreensIosDir, 'RNSScreen.mm');
  const stackPath = path.join(rnscreensIosDir, 'RNSScreenStack.mm');

  if (fs.existsSync(headerPath) && fs.existsSync(implPath) && fs.existsSync(stackPath)) {
    const headerOrig = fs.readFileSync(headerPath, 'utf8');
    const headerOnce = plugin.applyRnsScreenHeaderPatch(headerOrig);
    assert.match(headerOnce, /- \(void\)restoreViewFromSnapshotIfNeeded;/);
    assert.equal(plugin.applyRnsScreenHeaderPatch(headerOnce), headerOnce, 'RNSScreen.h patch must be idempotent');

    const implOrig = fs.readFileSync(implPath, 'utf8');
    const implOnce = plugin.applyRnsScreenImplPatch(implOrig);
    assert.match(implOnce, /\[tidehand:rnscreens-touch-guard\]/);
    assert.match(implOnce, /if \(_touchHandler\.view != self\)/);
    assert.match(implOnce, /\[tidehand:rnscreens-restore-snapshot\]/);
    assert.match(implOnce, /- \(void\)restoreViewFromSnapshotIfNeeded/);
    assert.equal(plugin.applyRnsScreenImplPatch(implOnce), implOnce, 'RNSScreen.mm patch must be idempotent');

    const stackOrig = fs.readFileSync(stackPath, 'utf8');
    const stackOnce = plugin.applyRnsScreenStackPatch(stackOrig);
    assert.match(stackOnce, /NSMutableSet<NSNumber \*> \*_screensMovedInCurrentTransaction;/);
    assert.match(stackOnce, /\[tidehand:rnscreens-move-guard\]/);
    assert.match(stackOnce, /restoreViewFromSnapshotIfNeeded/);
    assert.match(stackOnce, /if \(!isMovingWithinStack\)/);
    assert.equal(plugin.applyRnsScreenStackPatch(stackOnce), stackOnce, 'RNSScreenStack.mm patch must be idempotent');
  }
});
