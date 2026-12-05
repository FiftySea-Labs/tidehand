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

function replaceOnce(source, anchor, replacement) {
  const index = source.indexOf(anchor);
  if (index === -1) return source;
  return source.slice(0, index) + replacement + source.slice(index + anchor.length);
}

function applyRnsScreenHeaderPatch(source) {
  if (source.includes('restoreViewFromSnapshotIfNeeded')) {
    return source;
  }
  return replaceOnce(source, SCREEN_HEADER_ANCHOR, SCREEN_HEADER_PATCHED);
}

function applyRnsScreenImplPatch(source) {
  let next = source;
  if (!next.includes('[tidehand:rnscreens-touch-guard]')) {
    next = replaceOnce(next, TOUCH_GUARD_ANCHOR, TOUCH_GUARD_PATCHED);
  }
  if (!next.includes('[tidehand:rnscreens-restore-snapshot]')) {
    next = replaceOnce(next, RESTORE_SNAPSHOT_ANCHOR, RESTORE_SNAPSHOT_PATCHED);
  }
  return next;
}

function applyRnsScreenStackPatch(source) {
  if (source.includes('[tidehand:rnscreens-move-guard]')) {
    return source;
  }
  let next = source;
  next = replaceOnce(next, STACK_IVAR_ANCHOR, STACK_IVAR_PATCHED);
  next = replaceOnce(next, STACK_MOUNT_ANCHOR, STACK_MOUNT_PATCHED);
  next = replaceOnce(next, STACK_UNMOUNT_HEAD_ANCHOR, STACK_UNMOUNT_HEAD_PATCHED);
  next = replaceOnce(next, STACK_UNMOUNT_TAIL_ANCHOR, STACK_UNMOUNT_TAIL_PATCHED);
  next = replaceOnce(next, STACK_WILL_MOUNT_ANCHOR, STACK_WILL_MOUNT_PATCHED);
  next = replaceOnce(next, STACK_DID_MOUNT_ANCHOR, STACK_DID_MOUNT_PATCHED);
  return next;
}

function patchRnsScreensDirectory(rnscreensIosDir) {
  const targets = [
    { file: 'RNSScreen.h', apply: applyRnsScreenHeaderPatch },
    { file: 'RNSScreen.mm', apply: applyRnsScreenImplPatch },
    { file: 'RNSScreenStack.mm', apply: applyRnsScreenStackPatch },
  ];
  const results = [];
  for (const target of targets) {
    const fullPath = path.join(rnscreensIosDir, target.file);
    if (!fs.existsSync(fullPath)) continue;
    const original = fs.readFileSync(fullPath, 'utf8');
    const updated = target.apply(original);
    if (updated !== original) {
      fs.chmodSync(fullPath, 0o644);
      fs.writeFileSync(fullPath, updated, 'utf8');
      results.push({ file: target.file, changed: true });
    } else {
      results.push({ file: target.file, changed: false });
    }
  }
  return results;
}

const PODFILE_SNIPPET = `
    ${PODFILE_MARKER}
    rnscreens_plugin = File.expand_path('../plugins/with-ios-rnscreens-fabric-fix.js', __dir__)
    rnscreens_ios_dir = File.expand_path('../node_modules/react-native-screens/ios', __dir__)
    if File.exist?(rnscreens_plugin) && File.directory?(rnscreens_ios_dir)
      ok = system('node', rnscreens_plugin, '--apply', rnscreens_ios_dir)
      raise 'Failed to apply react-native-screens Fabric stability patch' unless ok
    end
`;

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
      const rnscreensIosDir = path.join(projectRoot, 'node_modules', 'react-native-screens', 'ios');
      if (fs.existsSync(rnscreensIosDir)) {
        patchRnsScreensDirectory(rnscreensIosDir);
      }

      const podfilePath = path.join(mod.modRequest.platformProjectRoot, 'Podfile');
      if (fs.existsSync(podfilePath)) {
        const original = fs.readFileSync(podfilePath, 'utf8');
        if (!original.includes(PODFILE_MARKER)) {
          const anchor = 'installer.target_installation_results.pod_target_installation_results';
          if (original.includes(anchor)) {
            const updated = original.replace(anchor, `${PODFILE_SNIPPET.trimStart()}\n    ${anchor}`);
            fs.writeFileSync(podfilePath, updated, 'utf8');
          }
        }
      }
      return mod;
    },
  ]);
}

if (require.main === module && process.argv[2] === '--apply' && process.argv[3]) {
  patchRnsScreensDirectory(process.argv[3]);
}

module.exports = withIosRnscreensFabricFix;
module.exports.PODFILE_MARKER = PODFILE_MARKER;
module.exports.applyRnsScreenHeaderPatch = applyRnsScreenHeaderPatch;
module.exports.applyRnsScreenImplPatch = applyRnsScreenImplPatch;
module.exports.applyRnsScreenStackPatch = applyRnsScreenStackPatch;
module.exports.patchRnsScreensDirectory = patchRnsScreensDirectory;
