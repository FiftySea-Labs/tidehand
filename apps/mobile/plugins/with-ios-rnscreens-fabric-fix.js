const fs = require('node:fs');
const path = require('node:path');
const { withDangerousMod } = require('expo/config-plugins');

const PODFILE_MARKER = '# [tidehand:rnscreens-fabric-fix]';

const SCREEN_HEADER_ANCHOR = '- (void)setViewToSnapshot;';
const SCREEN_HEADER_PATCHED = `- (void)setViewToSnapshot;\n- (void)restoreViewFromSnapshotIfNeeded;`;

const TOUCH_GUARD_ANCHOR = `    [_touchHandler attachToView:self];
  } else {
    [_touchHandler detachFromView:self];
  }`;
const TOUCH_GUARD_PATCHED = `    // [tidehand:rnscreens-touch-guard] Preserve active touches across repeated window moves during resize/rotation.
    if (_touchHandler.view != self) {
      [_touchHandler attachToView:self];
    }
  } else if (_touchHandler.view != nil) {
    [_touchHandler detachFromView:self];
  }`;

const RESTORE_SNAPSHOT_ANCHOR = `- (void)setViewToSnapshot
{
  UIView *superView = self.view.superview;
  // if we dismissed the view natively, it will already be detached from view hierarchy
  if (self.view.window != nil) {
    UIView *snapshot = [self.view snapshotViewAfterScreenUpdates:NO];
    [self.view removeFromSuperview];
    self.view = snapshot;
    [superView addSubview:snapshot];
  }
}`;
const RESTORE_SNAPSHOT_PATCHED = `- (void)setViewToSnapshot
{
  UIView *superView = self.view.superview;
  // if we dismissed the view natively, it will already be detached from view hierarchy
  if (self.view.window != nil) {
    UIView *snapshot = [self.view snapshotViewAfterScreenUpdates:NO];
    [self.view removeFromSuperview];
    self.view = snapshot;
    [superView addSubview:snapshot];
  }
}

- (void)restoreViewFromSnapshotIfNeeded
{
  // [tidehand:rnscreens-restore-snapshot] Restore the live RNSScreenView if a Fabric move
  // or remount previously replaced controller.view with a static snapshot.
  if (_initialView != nil && self.view != _initialView) {
    UIView *snapshotView = self.view;
    UIView *superView = snapshotView.superview;
    CGRect frame = snapshotView.frame;
    [snapshotView removeFromSuperview];
    self.view = _initialView;
    if (!CGRectIsEmpty(frame)) {
      _initialView.frame = frame;
    }
    if (superView != nil && _initialView.superview != superView) {
      [superView addSubview:_initialView];
    }
    if (superView != nil) {
      [_initialView updateBounds];
    }
  }
}`;

const STACK_IVAR_ANCHOR = '  std::vector<__strong RNSScreenView *> _toBeDeletedScreens;';
const STACK_IVAR_PATCHED = `  std::vector<__strong RNSScreenView *> _toBeDeletedScreens;
  NSMutableSet<NSNumber *> *_screensMovedInCurrentTransaction;`;

const STACK_MOUNT_ANCHOR = `  [_reactSubviews insertObject:(RNSScreenView *)childComponentView atIndex:index];
  ((RNSScreenView *)childComponentView).reactSuperview = self;`;
const STACK_MOUNT_PATCHED = `  [_reactSubviews insertObject:(RNSScreenView *)childComponentView atIndex:index];
  ((RNSScreenView *)childComponentView).reactSuperview = self;
  // [tidehand:rnscreens-move-guard] Ensure any remounted screen reattaches its live RNSScreenView.
  [((RNSScreenView *)childComponentView).controller restoreViewFromSnapshotIfNeeded];`;

const STACK_UNMOUNT_HEAD_ANCHOR = `  RNSScreenView *screenChildComponent = (RNSScreenView *)childComponentView;
  [screenChildComponent.controller setViewToSnapshot];`;
const STACK_UNMOUNT_HEAD_PATCHED = `  RNSScreenView *screenChildComponent = (RNSScreenView *)childComponentView;
  // [tidehand:rnscreens-move-guard] Fabric represents same-stack child reorders as Remove + Insert.
  // Keep the live UIKit view attached for moved screens; snapshots belong only to departing screens.
  BOOL isDeletingScreen = NO;
  for (RNSScreenView *deletedScreen : _toBeDeletedScreens) {
    if (deletedScreen == screenChildComponent) {
      isDeletingScreen = YES;
      break;
    }
  }
  BOOL isMovingWithinStack =
      [_screensMovedInCurrentTransaction containsObject:@(screenChildComponent.tag)] && !isDeletingScreen;
  if (!isMovingWithinStack) {
    [screenChildComponent.controller setViewToSnapshot];
  }`;

const STACK_UNMOUNT_TAIL_ANCHOR = `  screenChildComponent.reactSuperview = nil;
  [_reactSubviews removeObject:screenChildComponent];
  [screenChildComponent removeFromSuperview];`;
const STACK_UNMOUNT_TAIL_PATCHED = `  screenChildComponent.reactSuperview = nil;
  [_reactSubviews removeObject:screenChildComponent];
  if (!isMovingWithinStack) {
    [screenChildComponent removeFromSuperview];
  }`;

const STACK_WILL_MOUNT_ANCHOR = `- (void)mountingTransactionWillMount:(const facebook::react::MountingTransaction &)transaction
                withSurfaceTelemetry:(const facebook::react::SurfaceTelemetry &)surfaceTelemetry
{
  for (const auto &mutation : transaction.getMutations()) {`;
const STACK_WILL_MOUNT_PATCHED = `- (void)mountingTransactionWillMount:(const facebook::react::MountingTransaction &)transaction
                withSurfaceTelemetry:(const facebook::react::SurfaceTelemetry &)surfaceTelemetry
{
  _screensMovedInCurrentTransaction = [NSMutableSet new];
  for (const auto &mutation : transaction.getMutations()) {
    if (MUTATION_PARENT_TAG(mutation) == self.tag &&
        mutation.type == react::ShadowViewMutation::Insert &&
        [self childScreenForTag:mutation.newChildShadowView.tag] != nil) {
      [_screensMovedInCurrentTransaction addObject:@(mutation.newChildShadowView.tag)];
    }`;

const STACK_DID_MOUNT_ANCHOR = `- (void)mountingTransactionDidMount:(const facebook::react::MountingTransaction &)transaction
               withSurfaceTelemetry:(const facebook::react::SurfaceTelemetry &)surfaceTelemetry
{
  for (const auto &mutation : transaction.getMutations()) {`;
const STACK_DID_MOUNT_PATCHED = `- (void)mountingTransactionDidMount:(const facebook::react::MountingTransaction &)transaction
               withSurfaceTelemetry:(const facebook::react::SurfaceTelemetry &)surfaceTelemetry
{
  _screensMovedInCurrentTransaction = nil;
  for (const auto &mutation : transaction.getMutations()) {`;

const STACK_RECYCLE_ANCHOR = `- (void)prepareForRecycle
{
  [super prepareForRecycle];
  _reactSubviews = [NSMutableArray new];`;
const STACK_RECYCLE_PATCHED = `- (void)prepareForRecycle
{
  [super prepareForRecycle];
  // [tidehand:rnscreens-recycle-guard] Clear transient transaction state on view recycle.
  _screensMovedInCurrentTransaction = nil;
  _reactSubviews = [NSMutableArray new];`;

function replaceOnceRequired(source, anchor, replacement, label) {
  const index = source.indexOf(anchor);
  if (index === -1) {
    throw new Error(
      `[with-ios-rnscreens-fabric-fix] Anchor not found (${label}). Verify react-native-screens version.`,
    );
  }
  return source.slice(0, index) + replacement + source.slice(index + anchor.length);
}

function applyRnsScreenHeaderPatch(source) {
  if (source.includes('restoreViewFromSnapshotIfNeeded')) {
    return source;
  }
  return replaceOnceRequired(source, SCREEN_HEADER_ANCHOR, SCREEN_HEADER_PATCHED, 'RNSScreen.h setViewToSnapshot');
}

function applyRnsScreenImplPatch(source) {
  let next = source;
  if (!next.includes('[tidehand:rnscreens-touch-guard]')) {
    next = replaceOnceRequired(next, TOUCH_GUARD_ANCHOR, TOUCH_GUARD_PATCHED, 'RNSScreen.mm touchHandler guard');
  }
  if (!next.includes('[tidehand:rnscreens-restore-snapshot]')) {
    next = replaceOnceRequired(
      next,
      RESTORE_SNAPSHOT_ANCHOR,
      RESTORE_SNAPSHOT_PATCHED,
      'RNSScreen.mm setViewToSnapshot',
    );
  }
  return next;
}

function applyRnsScreenStackPatch(source) {
  let next = source;
  if (!next.includes('[tidehand:rnscreens-move-guard]')) {
    next = replaceOnceRequired(next, STACK_IVAR_ANCHOR, STACK_IVAR_PATCHED, 'RNSScreenStack.mm ivar');
    next = replaceOnceRequired(next, STACK_MOUNT_ANCHOR, STACK_MOUNT_PATCHED, 'RNSScreenStack.mm mountChild');
    next = replaceOnceRequired(
      next,
      STACK_UNMOUNT_HEAD_ANCHOR,
      STACK_UNMOUNT_HEAD_PATCHED,
      'RNSScreenStack.mm unmountChild head',
    );
    next = replaceOnceRequired(
      next,
      STACK_UNMOUNT_TAIL_ANCHOR,
      STACK_UNMOUNT_TAIL_PATCHED,
      'RNSScreenStack.mm unmountChild tail',
    );
    next = replaceOnceRequired(
      next,
      STACK_WILL_MOUNT_ANCHOR,
      STACK_WILL_MOUNT_PATCHED,
      'RNSScreenStack.mm mountingTransactionWillMount',
    );
    next = replaceOnceRequired(
      next,
      STACK_DID_MOUNT_ANCHOR,
      STACK_DID_MOUNT_PATCHED,
      'RNSScreenStack.mm mountingTransactionDidMount',
    );
  }
  if (!next.includes('[tidehand:rnscreens-recycle-guard]')) {
    next = replaceOnceRequired(
      next,
      STACK_RECYCLE_ANCHOR,
      STACK_RECYCLE_PATCHED,
      'RNSScreenStack.mm prepareForRecycle',
    );
  }
  return next;
}

function resolveRnscreensIosDir(projectRoot) {
  const pkgJsonPath = require.resolve('react-native-screens/package.json', { paths: [projectRoot] });
  const iosDir = path.join(path.dirname(pkgJsonPath), 'ios');
  if (!fs.existsSync(iosDir)) {
    throw new Error(`[with-ios-rnscreens-fabric-fix] react-native-screens ios directory missing at ${iosDir}`);
  }
  return iosDir;
}

function patchRnsScreensDirectory(rnscreensIosDir) {
  const targets = [
    { file: 'RNSScreen.h', apply: applyRnsScreenHeaderPatch },
    { file: 'RNSScreen.mm', apply: applyRnsScreenImplPatch },
    { file: 'RNSScreenStack.mm', apply: applyRnsScreenStackPatch },
  ];

  // Validate and compute every patched buffer in memory first so a version mismatch
  // never leaves a half-patched file on disk.
  const planned = targets.map((target) => {
    const fullPath = path.join(rnscreensIosDir, target.file);
    if (!fs.existsSync(fullPath)) {
      throw new Error(`[with-ios-rnscreens-fabric-fix] Missing expected RNScreens source file: ${fullPath}`);
    }
    const original = fs.readFileSync(fullPath, 'utf8');
    const updated = target.apply(original);
    return { file: target.file, fullPath, changed: updated !== original, updated };
  });

  const results = [];
  for (const item of planned) {
    if (item.changed) {
      fs.chmodSync(item.fullPath, 0o644);
      fs.writeFileSync(item.fullPath, item.updated, 'utf8');
    }
    results.push({ file: item.file, changed: item.changed });
  }
  return results;
}

const PODFILE_ANCHOR = 'installer.target_installation_results.pod_target_installation_results';
const PODFILE_SNIPPET = `
    ${PODFILE_MARKER}
    rnscreens_plugin = File.expand_path('../plugins/with-ios-rnscreens-fabric-fix.js', __dir__)
    raise "Missing rnscreens Fabric fix plugin at #{rnscreens_plugin}" unless File.exist?(rnscreens_plugin)
    ok = system('node', rnscreens_plugin, '--apply-project', File.expand_path('..', __dir__))
    raise 'Failed to apply react-native-screens Fabric stability patch' unless ok
`;

function applyPodfilePatch(source) {
  if (source.includes(PODFILE_MARKER)) {
    return source;
  }
  return replaceOnceRequired(
    source,
    PODFILE_ANCHOR,
    `${PODFILE_SNIPPET.trimStart()}\n    ${PODFILE_ANCHOR}`,
    'Podfile post_install hook',
  );
}

/**
 * Hardens react-native-screens on iOS Fabric against permanent `_UIReplicantView`
 * snapshot lock-in during same-stack child moves/reorders and guards touch-handler
 * ownership across repeated window moves during iPad window resizing and rotation.
 */
function withIosRnscreensFabricFix(config) {
  return withDangerousMod(config, [
    'ios',
    (mod) => {
      const projectRoot = mod.modRequest.projectRoot;
      const rnscreensIosDir = resolveRnscreensIosDir(projectRoot);
      patchRnsScreensDirectory(rnscreensIosDir);

      const podfilePath = path.join(mod.modRequest.platformProjectRoot, 'Podfile');
      if (!fs.existsSync(podfilePath)) {
        throw new Error(`[with-ios-rnscreens-fabric-fix] Missing Podfile at ${podfilePath}`);
      }
      const original = fs.readFileSync(podfilePath, 'utf8');
      const updated = applyPodfilePatch(original);
      if (updated !== original) {
        fs.writeFileSync(podfilePath, updated, 'utf8');
      }
      return mod;
    },
  ]);
}

if (require.main === module) {
  if (process.argv[2] === '--apply' && process.argv[3]) {
    patchRnsScreensDirectory(process.argv[3]);
  } else if (process.argv[2] === '--apply-project' && process.argv[3]) {
    patchRnsScreensDirectory(resolveRnscreensIosDir(process.argv[3]));
  }
}

module.exports = withIosRnscreensFabricFix;
module.exports.PODFILE_MARKER = PODFILE_MARKER;
module.exports.applyPodfilePatch = applyPodfilePatch;
module.exports.applyRnsScreenHeaderPatch = applyRnsScreenHeaderPatch;
module.exports.applyRnsScreenImplPatch = applyRnsScreenImplPatch;
module.exports.applyRnsScreenStackPatch = applyRnsScreenStackPatch;
module.exports.patchRnsScreensDirectory = patchRnsScreensDirectory;
module.exports.resolveRnscreensIosDir = resolveRnscreensIosDir;
