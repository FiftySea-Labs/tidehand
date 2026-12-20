const fs = require('node:fs');
const path = require('node:path');
const { withAppDelegate, withDangerousMod, withInfoPlist } = require('expo/config-plugins');

const SCENE_APP_DELEGATE_SWIFT = `import Expo
import React
import ReactAppDependencyProvider
import UIKit

@UIApplicationMain
public class AppDelegate: ExpoAppDelegate {
  var window: UIWindow?

  var reactNativeDelegate: ExpoReactNativeFactoryDelegate?
  var reactNativeFactory: RCTReactNativeFactory?
  var pendingLaunchOptions: [UIApplication.LaunchOptionsKey: Any]?

  public override func application(
    _ application: UIApplication,
    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
  ) -> Bool {
    let delegate = ReactNativeDelegate()
    let factory = ExpoReactNativeFactory(delegate: delegate)
    delegate.dependencyProvider = RCTAppDependencyProvider()

    reactNativeDelegate = delegate
    reactNativeFactory = factory
    pendingLaunchOptions = launchOptions
    bindReactNativeFactory(factory)

    return super.application(application, didFinishLaunchingWithOptions: launchOptions)
  }

#if os(iOS) || os(tvOS)
  public func application(
    _ application: UIApplication,
    configurationForConnecting connectingSceneSession: UISceneSession,
    options: UIScene.ConnectionOptions
  ) -> UISceneConfiguration {
    let config = UISceneConfiguration(name: "Default Configuration", sessionRole: connectingSceneSession.role)
    config.delegateClass = SceneDelegate.self
    return config
  }
#endif

  // Linking API
  public override func application(
    _ app: UIApplication,
    open url: URL,
    options: [UIApplication.OpenURLOptionsKey: Any] = [:]
  ) -> Bool {
    return super.application(app, open: url, options: options) || RCTLinkingManager.application(app, open: url, options: options)
  }

  // Universal Links
  public override func application(
    _ application: UIApplication,
    continue userActivity: NSUserActivity,
    restorationHandler: @escaping ([UIUserActivityRestoring]?) -> Void
  ) -> Bool {
    let result = RCTLinkingManager.application(application, continue: userActivity, restorationHandler: restorationHandler)
    return super.application(application, continue: userActivity, restorationHandler: restorationHandler) || result
  }
}

#if os(iOS) || os(tvOS)
public class SceneDelegate: UIResponder, UIWindowSceneDelegate {
  public var window: UIWindow?

  public func scene(
    _ scene: UIScene,
    willConnectTo session: UISceneSession,
    options connectionOptions: UIScene.ConnectionOptions
  ) {
    guard let windowScene = scene as? UIWindowScene else { return }
    guard let appDelegate = UIApplication.shared.delegate as? AppDelegate,
          let factory = appDelegate.reactNativeFactory else { return }

    var launchOptions = appDelegate.pendingLaunchOptions ?? [:]
    if let urlContext = connectionOptions.urlContexts.first {
      launchOptions[.url] = urlContext.url
    }

    let window = UIWindow(windowScene: windowScene)
    self.window = window
    appDelegate.window = window

    factory.startReactNative(
      withModuleName: "main",
      in: window,
      launchOptions: launchOptions.isEmpty ? nil : launchOptions
    )
    window.makeKeyAndVisible()
    appDelegate.pendingLaunchOptions = nil

    for userActivity in connectionOptions.userActivities {
      _ = appDelegate.application(
        UIApplication.shared,
        continue: userActivity,
        restorationHandler: { _ in }
      )
    }
  }

  public func scene(_ scene: UIScene, openURLContexts URLContexts: Set<UIOpenURLContext>) {
    guard let appDelegate = UIApplication.shared.delegate as? AppDelegate else { return }
    for context in URLContexts {
      var options: [UIApplication.OpenURLOptionsKey: Any] = [:]
      if let sourceApp = context.options.sourceApplication {
        options[.sourceApplication] = sourceApp
      }
      if let annotation = context.options.annotation {
        options[.annotation] = annotation
      }
      options[.openInPlace] = context.options.openInPlace
      _ = appDelegate.application(UIApplication.shared, open: context.url, options: options)
    }
  }

  public func scene(_ scene: UIScene, continue userActivity: NSUserActivity) {
    guard let appDelegate = UIApplication.shared.delegate as? AppDelegate else { return }
    _ = appDelegate.application(
      UIApplication.shared,
      continue: userActivity,
      restorationHandler: { _ in }
    )
  }

  public func sceneDidBecomeActive(_ scene: UIScene) {
    (UIApplication.shared.delegate as? AppDelegate)?.applicationDidBecomeActive(UIApplication.shared)
    if let activeWindow = self.window {
      activeWindow.setNeedsLayout()
      NotificationCenter.default.post(name: NSNotification.Name("RCTWindowFrameDidChangeNotification"), object: activeWindow)
    }
  }

  public func sceneWillResignActive(_ scene: UIScene) {
    (UIApplication.shared.delegate as? AppDelegate)?.applicationWillResignActive(UIApplication.shared)
  }

  public func sceneWillEnterForeground(_ scene: UIScene) {
    (UIApplication.shared.delegate as? AppDelegate)?.applicationWillEnterForeground(UIApplication.shared)
  }

  public func sceneDidEnterBackground(_ scene: UIScene) {
    (UIApplication.shared.delegate as? AppDelegate)?.applicationDidEnterBackground(UIApplication.shared)
  }
}
#endif

class ReactNativeDelegate: ExpoReactNativeFactoryDelegate {
  // Extension point for config-plugins

  override func sourceURL(for bridge: RCTBridge) -> URL? {
    // needed to return the correct URL for expo-dev-client.
    bridge.bundleURL ?? bundleURL()
  }

  override func bundleURL() -> URL? {
#if DEBUG
    return RCTBundleURLProvider.sharedSettings().jsBundleURL(forBundleRoot: ".expo/.virtual-metro-entry")
#else
    return Bundle.main.url(forResource: "main", withExtension: "jsbundle")
#endif
  }
}
`;

const PODFILE_ANCHOR = 'installer.target_installation_results.pod_target_installation_results';
const PODFILE_XCODE_COMPAT_MARKER = '# [tidehand:xcode-compat]';
const PODFILE_XCODE_COMPAT_SNIPPET = `
    ${PODFILE_XCODE_COMPAT_MARKER}
    min_ios_target = podfile_properties['ios.deploymentTarget'] || '15.1'
    installer.pods_project.targets.each do |target|
      target.build_configurations.each do |config|
        current = config.build_settings['IPHONEOS_DEPLOYMENT_TARGET']
        if current.nil? || Gem::Version.new(current.to_s) < Gem::Version.new(min_ios_target)
          config.build_settings['IPHONEOS_DEPLOYMENT_TARGET'] = min_ios_target
        end
        defs = config.build_settings['GCC_PREPROCESSOR_DEFINITIONS'] || ['$(inherited)']
        defs = [defs] if defs.is_a?(String)
        unless defs.any? { |d| d.to_s.include?('FMT_USE_CONSTEVAL') }
          config.build_settings['GCC_PREPROCESSOR_DEFINITIONS'] = defs + ['FMT_USE_CONSTEVAL=0']
        end
      end
    end

    fmt_base_h = File.join(installer.sandbox.pod_dir('fmt'), 'include/fmt/base.h')
    if File.exist?(fmt_base_h)
      content = File.read(fmt_base_h)
      unless content.include?('#if defined(FMT_USE_CONSTEVAL)')
        anchor = '#if !defined(__cpp_lib_is_constant_evaluated)'
        raise "Missing expected fmt/base.h anchor at #{fmt_base_h}" unless content.include?(anchor)
        patched = content.sub(
          anchor,
          "#if defined(FMT_USE_CONSTEVAL)\\n// Respect externally configured FMT_USE_CONSTEVAL.\\n#elif !defined(__cpp_lib_is_constant_evaluated)"
        )
        File.chmod(0o644, fmt_base_h)
        File.write(fmt_base_h, patched)
      end
    end
`;

const RCT_UTILS_MARKER = '[tidehand:uiscene-active-check]';
const RCT_UTILS_ANCHOR = `BOOL RCTIsAppActive(void)
{
  return [RCTSharedApplication() applicationState] == UIApplicationStateActive;
}`;
const RCT_UTILS_PATCHED = `BOOL RCTIsAppActive(void)
{
  // ${RCT_UTILS_MARKER} Treat foreground-active UIWindowScene as active under UIScene lifecycle.
  UIApplication *app = RCTSharedApplication();
  if ([app applicationState] == UIApplicationStateActive) {
    return YES;
  }
  for (UIScene *scene in app.connectedScenes) {
    if ([scene isKindOfClass:[UIWindowScene class]] && scene.activationState == UISceneActivationStateForegroundActive) {
      return YES;
    }
  }
  return NO;
}`;

const RCT_APP_STATE_MARKER = '[tidehand:uiscene-appstate]';
const RCT_APP_STATE_RETURN_ANCHOR = '  return states[@(RCTSharedApplication().applicationState)] ?: @"unknown";';
const RCT_APP_STATE_RETURN_PATCHED = `  // ${RCT_APP_STATE_MARKER} Prefer active UIScene state when UIApplicationSceneManifest is enabled.
  if (RCTIsAppActive()) {
    return @"active";
  }
  return states[@(RCTSharedApplication().applicationState)] ?: @"unknown";`;

const RCT_APP_STATE_NOTIFS_ANCHOR = `         UIApplicationWillEnterForegroundNotification
       ]) {`;
const RCT_APP_STATE_NOTIFS_PATCHED = `         UIApplicationWillEnterForegroundNotification,
         UISceneDidActivateNotification,
         UISceneWillDeactivateNotification,
         UISceneWillEnterForegroundNotification,
         UISceneDidEnterBackgroundNotification
       ]) {`;

const RCT_APP_STATE_HANDLER_ANCHOR = `  if ([notification.name isEqualToString:UIApplicationWillResignActiveNotification]) {
    newState = @"inactive";
  } else if ([notification.name isEqualToString:UIApplicationWillEnterForegroundNotification]) {
    newState = @"background";`;
const RCT_APP_STATE_HANDLER_PATCHED = `  if ([notification.name isEqualToString:UIApplicationWillResignActiveNotification] || [notification.name isEqualToString:UISceneWillDeactivateNotification]) {
    newState = @"inactive";
  } else if ([notification.name isEqualToString:UIApplicationWillEnterForegroundNotification] || [notification.name isEqualToString:UISceneWillEnterForegroundNotification]) {
    newState = @"background";
  } else if ([notification.name isEqualToString:UISceneDidActivateNotification]) {
    newState = @"active";
  } else if ([notification.name isEqualToString:UISceneDidEnterBackgroundNotification]) {
    newState = @"background";`;

const RCT_DEVICE_INFO_MARKER = '[tidehand:uiscene-deviceinfo]';
const RCT_DEVICE_INFO_ORIENTATION_GUARD_MARKER = '[tidehand:uiscene-deviceinfo-orientation-guard]';
const RCT_DEVICE_INFO_ZERO_GUARD_MARKER = '[tidehand:uiscene-deviceinfo-zero-guard]';
const RCT_DEVICE_INFO_ADD_ANCHOR = `  [[NSNotificationCenter defaultCenter] addObserver:self
                                           selector:@selector(interfaceFrameDidChange)
                                               name:UIApplicationDidBecomeActiveNotification
                                             object:nil];`;
const RCT_DEVICE_INFO_V1_ADD_TAIL = `  [[NSNotificationCenter defaultCenter] addObserver:self
                                           selector:@selector(interfaceFrameDidChange)
                                               name:UISceneDidActivateNotification
                                             object:nil];`;
const RCT_DEVICE_INFO_WINDOW_FRAME_ADD = `  [[NSNotificationCenter defaultCenter] addObserver:self
                                           selector:@selector(interfaceFrameDidChange)
                                               name:RCTWindowFrameDidChangeNotification
                                             object:nil];`;
const RCT_DEVICE_INFO_ADD_PATCHED = `${RCT_DEVICE_INFO_ADD_ANCHOR}
  // ${RCT_DEVICE_INFO_MARKER} Re-sync dimensions and keyWindow observation on UIScene activation and window frame changes.
  [[NSNotificationCenter defaultCenter] addObserver:self
                                           selector:@selector(interfaceOrientationDidChange)
                                               name:UISceneDidActivateNotification
                                             object:nil];
${RCT_DEVICE_INFO_V1_ADD_TAIL}
${RCT_DEVICE_INFO_WINDOW_FRAME_ADD}`;

const RCT_DEVICE_INFO_REMOVE_ANCHOR =
  '  [[NSNotificationCenter defaultCenter] removeObserver:self name:UIApplicationDidBecomeActiveNotification object:nil];';
const RCT_DEVICE_INFO_V1_REMOVE_TAIL =
  '  [[NSNotificationCenter defaultCenter] removeObserver:self name:UISceneDidActivateNotification object:nil];';
const RCT_DEVICE_INFO_WINDOW_FRAME_REMOVE =
  '  [[NSNotificationCenter defaultCenter] removeObserver:self name:RCTWindowFrameDidChangeNotification object:nil];';
const RCT_DEVICE_INFO_REMOVE_PATCHED = `${RCT_DEVICE_INFO_REMOVE_ANCHOR}
${RCT_DEVICE_INFO_V1_REMOVE_TAIL}
${RCT_DEVICE_INFO_WINDOW_FRAME_REMOVE}`;

const RCT_DEVICE_INFO_EXPORTED_ANCHOR = `  // We fallback to screen size if a key window is not found.
  CGSize windowSize = [RCTKeyWindowValuesProxy sharedInstance].windowSize;`;
const RCT_DEVICE_INFO_EXPORTED_PATCHED = `  // We fallback to screen size if a key window is not found.
  CGSize windowSize = [RCTKeyWindowValuesProxy sharedInstance].windowSize;
  if (windowSize.width <= 0 || windowSize.height <= 0) {
    windowSize = screenSize;
  }`;

const RCT_DEVICE_INFO_ORIENTATION_ANCHOR = `  UIWindow *keyWindow = RCTKeyWindow();
  UIInterfaceOrientation nextOrientation = keyWindow.windowScene.interfaceOrientation;

  BOOL isRunningInFullScreen = CGRectEqualToRect(keyWindow.frame, keyWindow.screen.bounds);
  // We are catching here two situations for multitasking view:
  // a) The app is in Split View and the container gets resized -> !isRunningInFullScreen
  // b) The app changes to/from fullscreen example: App runs in slide over mode and goes into fullscreen->
  // isRunningInFullScreen != _isFullscreen The above two cases a || b can be shortened to !isRunningInFullScreen ||
  // !_isFullscreen;
  BOOL isResizingOrChangingToFullscreen = !isRunningInFullScreen || !_isFullscreen;
  BOOL isOrientationChanging = (UIInterfaceOrientationIsPortrait(_currentInterfaceOrientation) &&
                                !UIInterfaceOrientationIsPortrait(nextOrientation)) ||
      (UIInterfaceOrientationIsLandscape(_currentInterfaceOrientation) &&
       !UIInterfaceOrientationIsLandscape(nextOrientation));

  // Update when we go from portrait to landscape, or landscape to portrait
  // Also update when the fullscreen state changes (multitasking) and only when the app is in active state.
  if ((isOrientationChanging || isResizingOrChangingToFullscreen) && RCTIsAppActive()) {
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
    [[_moduleRegistry moduleForName:"EventDispatcher"] sendDeviceEventWithName:@"didUpdateDimensions"
                                                                          body:[self _exportedDimensions]];`;
const RCT_DEVICE_INFO_ORIENTATION_PATCHED = `  // ${RCT_DEVICE_INFO_ORIENTATION_GUARD_MARKER} Ignore nil keyWindow / unknown orientation and never broadcast non-positive dimensions.
  UIWindow *keyWindow = RCTKeyWindow();
  UIInterfaceOrientation nextOrientation = keyWindow.windowScene.interfaceOrientation;
  if (keyWindow == nil || nextOrientation == UIInterfaceOrientationUnknown) {
    return;
  }

  BOOL isRunningInFullScreen = CGRectEqualToRect(keyWindow.frame, keyWindow.screen.bounds);
  // We are catching here two situations for multitasking view:
  // a) The app is in Split View and the container gets resized -> !isRunningInFullScreen
  // b) The app changes to/from fullscreen example: App runs in slide over mode and goes into fullscreen->
  // isRunningInFullScreen != _isFullscreen The above two cases a || b can be shortened to !isRunningInFullScreen ||
  // !_isFullscreen;
  BOOL isResizingOrChangingToFullscreen = !isRunningInFullScreen || !_isFullscreen;
  BOOL isOrientationChanging = (UIInterfaceOrientationIsPortrait(_currentInterfaceOrientation) &&
                                !UIInterfaceOrientationIsPortrait(nextOrientation)) ||
      (UIInterfaceOrientationIsLandscape(_currentInterfaceOrientation) &&
       !UIInterfaceOrientationIsLandscape(nextOrientation));

  // Update when we go from portrait to landscape, or landscape to portrait
  // Also update when the fullscreen state changes (multitasking) and only when the app is in active state.
  if ((isOrientationChanging || isResizingOrChangingToFullscreen) && RCTIsAppActive()) {
    NSDictionary *nextInterfaceDimensions = [self _exportedDimensions];
    NSDictionary *nextWindow = nextInterfaceDimensions[@"window"];
    if ([nextWindow[@"width"] doubleValue] <= 0 || [nextWindow[@"height"] doubleValue] <= 0) {
      return;
    }
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
    [[_moduleRegistry moduleForName:"EventDispatcher"] sendDeviceEventWithName:@"didUpdateDimensions"
                                                                          body:nextInterfaceDimensions];`;

const RCT_DEVICE_INFO_BROADCAST_ANCHOR = `  NSDictionary *nextInterfaceDimensions = [self _exportedDimensions];

  // update and publish the even only when the app is in active state
  if (!([nextInterfaceDimensions isEqual:_currentInterfaceDimensions]) && RCTIsAppActive()) {`;
const RCT_DEVICE_INFO_BROADCAST_PATCHED = `  // ${RCT_DEVICE_INFO_ZERO_GUARD_MARKER} Never emit zero or negative window dimensions to JS.
  NSDictionary *nextInterfaceDimensions = [self _exportedDimensions];
  NSDictionary *nextWindow = nextInterfaceDimensions[@"window"];
  if ([nextWindow[@"width"] doubleValue] <= 0 || [nextWindow[@"height"] doubleValue] <= 0) {
    return;
  }

  // update and publish the even only when the app is in active state
  if (!([nextInterfaceDimensions isEqual:_currentInterfaceDimensions]) && RCTIsAppActive()) {`;

const RCT_KEY_WINDOW_MARKER = '[tidehand:uiscene-keywindow-kvo]';
const RCT_KEY_WINDOW_SIZE_GUARD_MARKER = '[tidehand:uiscene-window-size-guard]';
const RCT_KEY_WINDOW_IVAR_ANCHOR = '  BOOL _isObserving;';
const RCT_KEY_WINDOW_IVAR_PATCHED = `  BOOL _isObserving;
  __weak UIWindow *_observedWindow;`;

const RCT_KEY_WINDOW_START_ANCHOR = `  RCTUnsafeExecuteOnMainQueueSync(^{
    [RCTKeyWindow() addObserver:self forKeyPath:kFrameKeyPath options:NSKeyValueObservingOptionNew context:nil];
  });

  [[NSNotificationCenter defaultCenter] addObserver:self
                                           selector:@selector(_interfaceOrientationDidChange)
                                               name:UIApplicationDidBecomeActiveNotification
                                             object:nil];`;
const RCT_KEY_WINDOW_START_PATCHED = `  // ${RCT_KEY_WINDOW_MARKER} Attach frame KVO whenever keyWindow becomes available after scene activation.
  [self _reattachKeyWindowObserverIfNeeded];
  [[NSNotificationCenter defaultCenter] addObserver:self
                                           selector:@selector(_handleSceneOrAppActive)
                                               name:UIApplicationDidBecomeActiveNotification
                                             object:nil];
  [[NSNotificationCenter defaultCenter] addObserver:self
                                           selector:@selector(_handleSceneOrAppActive)
                                               name:UISceneDidActivateNotification
                                             object:nil];`;

const RCT_KEY_WINDOW_OBSERVE_ANCHOR = `- (void)observeValueForKeyPath:(NSString *)keyPath
                      ofObject:(id)object
                        change:(NSDictionary *)change
                       context:(void *)context
{
  if ([keyPath isEqualToString:kFrameKeyPath]) {
    [[NSNotificationCenter defaultCenter] postNotificationName:RCTWindowFrameDidChangeNotification object:self];
    {
      std::lock_guard<std::mutex> lock(_mutex);
      _currentWindowSize = RCTKeyWindow().bounds.size;
    }
  }
}`;
const RCT_KEY_WINDOW_OBSERVE_PATCHED = `- (void)observeValueForKeyPath:(NSString *)keyPath
                      ofObject:(id)object
                        change:(NSDictionary *)change
                       context:(void *)context
{
  if ([keyPath isEqualToString:kFrameKeyPath]) {
    // ${RCT_KEY_WINDOW_SIZE_GUARD_MARKER} Prefer the observed UIWindow and never poison cached dimensions with {0, 0}.
    UIWindow *observedWindow = _observedWindow;
    UIWindow *observed = [object isKindOfClass:[UIWindow class]] ? (UIWindow *)object : nil;
    if (observed != nil && observedWindow != nil && observed != observedWindow) {
      return;
    }
    UIWindow *sourceWindow = observed ?: RCTKeyWindow();
    CGSize nextSize = sourceWindow ? sourceWindow.bounds.size : CGSizeZero;
    if (nextSize.width <= 0 || nextSize.height <= 0) {
      return;
    }
    {
      std::lock_guard<std::mutex> lock(_mutex);
      _currentWindowSize = nextSize;
    }
    [[NSNotificationCenter defaultCenter] postNotificationName:RCTWindowFrameDidChangeNotification object:self];
  }
}`;

const RCT_KEY_WINDOW_SIZE_ANCHOR = `- (CGSize)windowSize
{
  {
    std::lock_guard<std::mutex> lock(_mutex);
    if (_isObserving) {
      return _currentWindowSize;
    }
  }

  __block CGSize size;
  RCTUnsafeExecuteOnMainQueueSync(^{
    size = RCTKeyWindow().bounds.size;
  });
  return size;
}`;
const RCT_KEY_WINDOW_SIZE_PATCHED = `- (CGSize)windowSize
{
  {
    std::lock_guard<std::mutex> lock(_mutex);
    if (_isObserving && _currentWindowSize.width > 0 && _currentWindowSize.height > 0) {
      return _currentWindowSize;
    }
  }

  __block CGSize size = CGSizeZero;
  RCTUnsafeExecuteOnMainQueueSync(^{
    UIWindow *observedWindow = _observedWindow;
    UIWindow *win = RCTKeyWindow() ?: observedWindow;
    size = win ? win.bounds.size : CGSizeZero;
    if (size.width <= 0 || size.height <= 0) {
      size = UIScreen.mainScreen.bounds.size;
    }
  });
  if (size.width > 0 && size.height > 0) {
    std::lock_guard<std::mutex> lock(_mutex);
    _currentWindowSize = size;
  }
  return size;
}`;

const RCT_KEY_WINDOW_METHOD_ANCHOR = `- (void)_interfaceOrientationDidChange
{
  std::lock_guard<std::mutex> lock(_mutex);
  _currentInterfaceOrientation = RCTKeyWindow().windowScene.interfaceOrientation;
}`;
const RCT_KEY_WINDOW_V1_METHOD_ANCHOR = `- (void)_reattachKeyWindowObserverIfNeeded
{
  RCTUnsafeExecuteOnMainQueueSync(^{
    UIWindow *keyWindow = RCTKeyWindow();
    if (keyWindow != nil && keyWindow != _observedWindow) {
      if (_observedWindow != nil) {
        @try { [_observedWindow removeObserver:self forKeyPath:kFrameKeyPath]; } @catch (NSException *ignored) {}
      }
      _observedWindow = keyWindow;
      [keyWindow addObserver:self forKeyPath:kFrameKeyPath options:NSKeyValueObservingOptionNew context:nil];
      {
        std::lock_guard<std::mutex> lock(_mutex);
        _currentWindowSize = keyWindow.bounds.size;
        _currentInterfaceOrientation = keyWindow.windowScene.interfaceOrientation;
      }
      [[NSNotificationCenter defaultCenter] postNotificationName:RCTWindowFrameDidChangeNotification object:self];
    }
  });
}

- (void)_handleSceneOrAppActive
{
  [self _reattachKeyWindowObserverIfNeeded];
  [self _interfaceOrientationDidChange];
}

- (void)_interfaceOrientationDidChange
{
  std::lock_guard<std::mutex> lock(_mutex);
  _currentInterfaceOrientation = RCTKeyWindow().windowScene.interfaceOrientation;
}`;
const RCT_KEY_WINDOW_METHOD_PATCHED = `- (void)_reattachKeyWindowObserverIfNeeded
{
  RCTUnsafeExecuteOnMainQueueSync(^{
    UIWindow *keyWindow = RCTKeyWindow();
    if (keyWindow == nil) {
      return;
    }
    UIWindow *observedWindow = _observedWindow;
    BOOL didChangeWindow = (keyWindow != observedWindow);
    if (didChangeWindow) {
      if (observedWindow != nil) {
        @try { [observedWindow removeObserver:self forKeyPath:kFrameKeyPath]; } @catch (NSException *ignored) {}
      }
      _observedWindow = keyWindow;
      [keyWindow addObserver:self forKeyPath:kFrameKeyPath options:NSKeyValueObservingOptionNew context:nil];
    }
    CGSize nextSize = keyWindow.bounds.size;
    UIInterfaceOrientation nextOrientation = keyWindow.windowScene.interfaceOrientation;
    BOOL didUpdateSize = NO;
    {
      std::lock_guard<std::mutex> lock(_mutex);
      if (nextSize.width > 0 && nextSize.height > 0) {
        didUpdateSize = !CGSizeEqualToSize(_currentWindowSize, nextSize);
        _currentWindowSize = nextSize;
      }
      if (nextOrientation != UIInterfaceOrientationUnknown) {
        _currentInterfaceOrientation = nextOrientation;
      }
    }
    if (didChangeWindow || didUpdateSize) {
      [[NSNotificationCenter defaultCenter] postNotificationName:RCTWindowFrameDidChangeNotification object:self];
    }
  });
}

- (void)_handleSceneOrAppActive
{
  [self _reattachKeyWindowObserverIfNeeded];
  [self _interfaceOrientationDidChange];
}

- (void)_interfaceOrientationDidChange
{
  UIInterfaceOrientation nextOrientation = RCTKeyWindow().windowScene.interfaceOrientation;
  if (nextOrientation == UIInterfaceOrientationUnknown) {
    return;
  }
  std::lock_guard<std::mutex> lock(_mutex);
  _currentInterfaceOrientation = nextOrientation;
}`;

function replaceOnceRequired(source, anchor, replacement, label) {
  const firstIdx = source.indexOf(anchor);
  if (firstIdx < 0) {
    throw new Error(`[with-ios-scene-lifecycle] Missing expected anchor for ${label}`);
  }
  const secondIdx = source.indexOf(anchor, firstIdx + anchor.length);
  if (secondIdx >= 0) {
    throw new Error(`[with-ios-scene-lifecycle] Anchor matched multiple times for ${label}`);
  }
  return `${source.slice(0, firstIdx)}${replacement}${source.slice(firstIdx + anchor.length)}`;
}

function applyRctUtilsPatch(source) {
  if (source.includes(RCT_UTILS_MARKER)) return source;
  return replaceOnceRequired(source, RCT_UTILS_ANCHOR, RCT_UTILS_PATCHED, 'RCTUtils.m RCTIsAppActive');
}

function applyRctAppStatePatch(source) {
  if (source.includes(RCT_APP_STATE_MARKER)) return source;
  let next = replaceOnceRequired(
    source,
    RCT_APP_STATE_RETURN_ANCHOR,
    RCT_APP_STATE_RETURN_PATCHED,
    'RCTAppState.mm RCTCurrentAppState',
  );
  next = replaceOnceRequired(
    next,
    RCT_APP_STATE_NOTIFS_ANCHOR,
    RCT_APP_STATE_NOTIFS_PATCHED,
    'RCTAppState.mm startObserving notifications',
  );
  next = replaceOnceRequired(
    next,
    RCT_APP_STATE_HANDLER_ANCHOR,
    RCT_APP_STATE_HANDLER_PATCHED,
    'RCTAppState.mm handleAppStateDidChange',
  );
  return next;
}

function applyRctDeviceInfoPatch(source) {
  let next = source;
  if (!next.includes(RCT_DEVICE_INFO_MARKER)) {
    next = replaceOnceRequired(
      next,
      RCT_DEVICE_INFO_ADD_ANCHOR,
      RCT_DEVICE_INFO_ADD_PATCHED,
      'RCTDeviceInfo.mm addObserver',
    );
  } else if (!next.includes('name:RCTWindowFrameDidChangeNotification')) {
    next = replaceOnceRequired(
      next,
      RCT_DEVICE_INFO_V1_ADD_TAIL,
      `${RCT_DEVICE_INFO_V1_ADD_TAIL}\n${RCT_DEVICE_INFO_WINDOW_FRAME_ADD}`,
      'RCTDeviceInfo.mm v1 upgrade addObserver',
    );
  }

  if (!next.includes(RCT_DEVICE_INFO_V1_REMOVE_TAIL)) {
    next = replaceOnceRequired(
      next,
      RCT_DEVICE_INFO_REMOVE_ANCHOR,
      RCT_DEVICE_INFO_REMOVE_PATCHED,
      'RCTDeviceInfo.mm removeObserver',
    );
  } else if (!next.includes(RCT_DEVICE_INFO_WINDOW_FRAME_REMOVE)) {
    next = replaceOnceRequired(
      next,
      RCT_DEVICE_INFO_V1_REMOVE_TAIL,
      `${RCT_DEVICE_INFO_V1_REMOVE_TAIL}\n${RCT_DEVICE_INFO_WINDOW_FRAME_REMOVE}`,
      'RCTDeviceInfo.mm v1 upgrade removeObserver',
    );
  }

  if (!next.includes('if (windowSize.width <= 0 || windowSize.height <= 0)')) {
    next = replaceOnceRequired(
      next,
      RCT_DEVICE_INFO_EXPORTED_ANCHOR,
      RCT_DEVICE_INFO_EXPORTED_PATCHED,
      'RCTDeviceInfo.mm RCTExportedDimensions',
    );
  }

  if (!next.includes(RCT_DEVICE_INFO_ORIENTATION_GUARD_MARKER)) {
    next = replaceOnceRequired(
      next,
      RCT_DEVICE_INFO_ORIENTATION_ANCHOR,
      RCT_DEVICE_INFO_ORIENTATION_PATCHED,
      'RCTDeviceInfo.mm interfaceOrientationDidChange',
    );
  }

  if (!next.includes(RCT_DEVICE_INFO_ZERO_GUARD_MARKER)) {
    next = replaceOnceRequired(
      next,
      RCT_DEVICE_INFO_BROADCAST_ANCHOR,
      RCT_DEVICE_INFO_BROADCAST_PATCHED,
      'RCTDeviceInfo.mm _interfaceFrameDidChange',
    );
  }
  return next;
}

function applyRctKeyWindowProxyPatch(source) {
  let next = source;
  if (!next.includes('__weak UIWindow *_observedWindow;')) {
    next = replaceOnceRequired(
      next,
      RCT_KEY_WINDOW_IVAR_ANCHOR,
      RCT_KEY_WINDOW_IVAR_PATCHED,
      'RCTKeyWindowValuesProxy.mm ivar',
    );
  }
  if (!next.includes(RCT_KEY_WINDOW_MARKER)) {
    next = replaceOnceRequired(
      next,
      RCT_KEY_WINDOW_START_ANCHOR,
      RCT_KEY_WINDOW_START_PATCHED,
      'RCTKeyWindowValuesProxy.mm startObservingWindowSizeIfNecessary',
    );
  }
  if (!next.includes(RCT_KEY_WINDOW_SIZE_GUARD_MARKER)) {
    next = replaceOnceRequired(
      next,
      RCT_KEY_WINDOW_OBSERVE_ANCHOR,
      RCT_KEY_WINDOW_OBSERVE_PATCHED,
      'RCTKeyWindowValuesProxy.mm observeValueForKeyPath',
    );
  }
  if (!next.includes('if (_isObserving && _currentWindowSize.width > 0 && _currentWindowSize.height > 0)')) {
    next = replaceOnceRequired(
      next,
      RCT_KEY_WINDOW_SIZE_ANCHOR,
      RCT_KEY_WINDOW_SIZE_PATCHED,
      'RCTKeyWindowValuesProxy.mm windowSize',
    );
  }
  if (!next.includes('BOOL didChangeWindow = (keyWindow != observedWindow);')) {
    if (next.includes(RCT_KEY_WINDOW_V1_METHOD_ANCHOR)) {
      next = replaceOnceRequired(
        next,
        RCT_KEY_WINDOW_V1_METHOD_ANCHOR,
        RCT_KEY_WINDOW_METHOD_PATCHED,
        'RCTKeyWindowValuesProxy.mm v1 upgrade _reattachKeyWindowObserverIfNeeded',
      );
    } else {
      next = replaceOnceRequired(
        next,
        RCT_KEY_WINDOW_METHOD_ANCHOR,
        RCT_KEY_WINDOW_METHOD_PATCHED,
        'RCTKeyWindowValuesProxy.mm _interfaceOrientationDidChange',
      );
    }
  }
  return next;
}

function resolveReactNativeRoot(projectRoot) {
  const rnPkgJson = require.resolve('react-native/package.json', { paths: [projectRoot] });
  const version = JSON.parse(fs.readFileSync(rnPkgJson, 'utf8')).version || '';
  return { rnRoot: path.dirname(rnPkgJson), version };
}

function patchReactNativeUisceneInProject(projectRoot, options = {}) {
  const dryRun = options.dryRun === true;
  const { rnRoot, version } = resolveReactNativeRoot(projectRoot);
  if (!String(version).startsWith('0.79.')) {
    return { skipped: true, version, files: [] };
  }

  const targets = [
    { relPath: 'React/Base/RCTUtils.m', apply: applyRctUtilsPatch },
    { relPath: 'React/CoreModules/RCTAppState.mm', apply: applyRctAppStatePatch },
    { relPath: 'React/CoreModules/RCTDeviceInfo.mm', apply: applyRctDeviceInfoPatch },
    { relPath: 'React/Base/UIKitProxies/RCTKeyWindowValuesProxy.mm', apply: applyRctKeyWindowProxyPatch },
  ];

  // Compute and validate every patch in memory before modifying disk.
  const planned = targets.map((target) => {
    const fullPath = path.join(rnRoot, target.relPath);
    if (!fs.existsSync(fullPath)) {
      throw new Error(`[with-ios-scene-lifecycle] Missing expected React Native file: ${fullPath}`);
    }
    const original = fs.readFileSync(fullPath, 'utf8');
    const updated = target.apply(original);
    return {
      relPath: target.relPath,
      fullPath,
      changed: updated !== original,
      updated,
    };
  });

  if (!dryRun) {
    for (const item of planned) {
      if (item.changed) {
        fs.chmodSync(item.fullPath, 0o644);
        fs.writeFileSync(item.fullPath, item.updated, 'utf8');
      }
    }
  }

  return { skipped: false, version, files: planned };
}

const PODFILE_RN_UISCENE_PATCH_MARKER = '# [tidehand:rn-uiscene-lifecycle-patch]';
const PODFILE_RN_UISCENE_PATCH_SNIPPET = `
    ${PODFILE_RN_UISCENE_PATCH_MARKER}
    uiscene_plugin = File.expand_path('../plugins/with-ios-scene-lifecycle.js', __dir__)
    raise "Missing iOS UIScene lifecycle plugin at #{uiscene_plugin}" unless File.exist?(uiscene_plugin)
    ok = system('node', uiscene_plugin, '--apply-rn-uiscene', File.expand_path('..', __dir__))
    raise 'Failed to apply React Native 0.79 UIScene lifecycle patch' unless ok
`;

function applyPodfilePatches(source) {
  let updated = source;
  if (!updated.includes(PODFILE_XCODE_COMPAT_MARKER)) {
    updated = replaceOnceRequired(
      updated,
      PODFILE_ANCHOR,
      `${PODFILE_XCODE_COMPAT_SNIPPET.trimStart()}\n    ${PODFILE_ANCHOR}`,
      'Podfile xcode-compat hook',
    );
  }
  if (!updated.includes(PODFILE_RN_UISCENE_PATCH_MARKER)) {
    updated = replaceOnceRequired(
      updated,
      PODFILE_ANCHOR,
      `${PODFILE_RN_UISCENE_PATCH_SNIPPET.trimStart()}\n    ${PODFILE_ANCHOR}`,
      'Podfile rn-uiscene-lifecycle hook',
    );
  }
  return updated;
}

/**
 * Adopts UIKit UIScene lifecycle (`UIApplicationSceneManifest` + `SceneDelegate`)
 * required by iOS 27+ SDK, applies React Native 0.79 UIScene AppState/DeviceInfo
 * compatibility patches, and applies Xcode 26/27+ CocoaPods compatibility fixes
 * (minimum deployment target >= 15.1 and `FMT_USE_CONSTEVAL=0`).
 */
function withIosSceneLifecycle(config) {
  config = withInfoPlist(config, (mod) => {
    mod.modResults.UIApplicationSceneManifest = {
      UIApplicationSupportsMultipleScenes: false,
      UISceneConfigurations: {
        UIWindowSceneSessionRoleApplication: [
          {
            UISceneConfigurationName: 'Default Configuration',
            UISceneDelegateClassName: '$(PRODUCT_MODULE_NAME).SceneDelegate',
          },
        ],
      },
    };
    return mod;
  });

  config = withAppDelegate(config, (mod) => {
    if (mod.modResults.language === 'swift') {
      mod.modResults.contents = SCENE_APP_DELEGATE_SWIFT;
    }
    return mod;
  });

  config = withDangerousMod(config, [
    'ios',
    (mod) => {
      patchReactNativeUisceneInProject(mod.modRequest.projectRoot);
      const podfilePath = path.join(mod.modRequest.platformProjectRoot, 'Podfile');
      if (!fs.existsSync(podfilePath)) {
        throw new Error(`[with-ios-scene-lifecycle] Missing Podfile at ${podfilePath}`);
      }
      const original = fs.readFileSync(podfilePath, 'utf8');
      const updated = applyPodfilePatches(original);
      if (updated !== original) {
        fs.writeFileSync(podfilePath, updated, 'utf8');
      }
      return mod;
    },
  ]);

  return config;
}

if (require.main === module) {
  if (process.argv[2] === '--apply-rn-uiscene' && process.argv[3]) {
    patchReactNativeUisceneInProject(process.argv[3]);
  }
}

module.exports = withIosSceneLifecycle;
module.exports.SCENE_APP_DELEGATE_SWIFT = SCENE_APP_DELEGATE_SWIFT;
module.exports.PODFILE_RN_UISCENE_PATCH_MARKER = PODFILE_RN_UISCENE_PATCH_MARKER;
module.exports.PODFILE_RN_UISCENE_PATCH_SNIPPET = PODFILE_RN_UISCENE_PATCH_SNIPPET;
module.exports.applyPodfilePatches = applyPodfilePatches;
module.exports.applyRctUtilsPatch = applyRctUtilsPatch;
module.exports.applyRctAppStatePatch = applyRctAppStatePatch;
module.exports.applyRctDeviceInfoPatch = applyRctDeviceInfoPatch;
module.exports.applyRctKeyWindowProxyPatch = applyRctKeyWindowProxyPatch;
module.exports.patchReactNativeUisceneInProject = patchReactNativeUisceneInProject;
