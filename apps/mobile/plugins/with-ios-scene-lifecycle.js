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
  private var isSceneActive = false
  private var isSceneInBackground = false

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
    if !isSceneActive {
      isSceneActive = true
      isSceneInBackground = false
      NotificationCenter.default.post(name: UIApplication.didBecomeActiveNotification, object: UIApplication.shared)
    }
    if let activeWindow = self.window {
      activeWindow.setNeedsLayout()
      NotificationCenter.default.post(name: NSNotification.Name("RCTWindowFrameDidChangeNotification"), object: activeWindow)
    }
  }

  public func sceneWillResignActive(_ scene: UIScene) {
    (UIApplication.shared.delegate as? AppDelegate)?.applicationWillResignActive(UIApplication.shared)
    if isSceneActive {
      isSceneActive = false
      NotificationCenter.default.post(name: UIApplication.willResignActiveNotification, object: UIApplication.shared)
    }
  }

  public func sceneWillEnterForeground(_ scene: UIScene) {
    (UIApplication.shared.delegate as? AppDelegate)?.applicationWillEnterForeground(UIApplication.shared)
    if isSceneInBackground {
      isSceneInBackground = false
      NotificationCenter.default.post(name: UIApplication.willEnterForegroundNotification, object: UIApplication.shared)
    }
  }

  public func sceneDidEnterBackground(_ scene: UIScene) {
    (UIApplication.shared.delegate as? AppDelegate)?.applicationDidEnterBackground(UIApplication.shared)
    if !isSceneInBackground {
      isSceneActive = false
      isSceneInBackground = true
      NotificationCenter.default.post(name: UIApplication.didEnterBackgroundNotification, object: UIApplication.shared)
    }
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
        patched = content.sub(
          '#if !defined(__cpp_lib_is_constant_evaluated)',
          "#if defined(FMT_USE_CONSTEVAL)\\n// Respect externally configured FMT_USE_CONSTEVAL.\\n#elif !defined(__cpp_lib_is_constant_evaluated)"
        )
        if patched != content
          File.chmod(0o644, fmt_base_h)
          File.write(fmt_base_h, patched)
        end
      end
    end
`;

const PODFILE_RN_UISCENE_PATCH_MARKER = '# [tidehand:rn-uiscene-lifecycle-patch]';
const PODFILE_RN_UISCENE_PATCH_SNIPPET = `
    ${PODFILE_RN_UISCENE_PATCH_MARKER}
    rn_pkg_json = File.expand_path('../node_modules/react-native/package.json', __dir__)
    rn_version = File.exist?(rn_pkg_json) ? (JSON.parse(File.read(rn_pkg_json))['version'] rescue '') : ''
    if rn_version.start_with?('0.79.')
      rn_root = File.dirname(rn_pkg_json)

      rct_utils_m = File.join(rn_root, 'React/Base/RCTUtils.m')
      if File.exist?(rct_utils_m)
        src = File.read(rct_utils_m)
        unless src.include?('[tidehand:uiscene-active-check]')
          anchor = "BOOL RCTIsAppActive(void)\\n{\\n  return [RCTSharedApplication() applicationState] == UIApplicationStateActive;\\n}"
          replacement = <<~OBJC.chomp
            BOOL RCTIsAppActive(void)
            {
              // [tidehand:uiscene-active-check] Treat foreground-active UIWindowScene as active under UIScene lifecycle.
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
            }
          OBJC
          patched = src.sub(anchor, replacement)
          if patched != src
            File.chmod(0o644, rct_utils_m)
            File.write(rct_utils_m, patched)
          end
        end
      end

      rct_app_state_mm = File.join(rn_root, 'React/CoreModules/RCTAppState.mm')
      if File.exist?(rct_app_state_mm)
        src = File.read(rct_app_state_mm)
        unless src.include?('[tidehand:uiscene-appstate]')
          patched = src.sub(
            "  return states[@(RCTSharedApplication().applicationState)] ?: @\\"unknown\\";",
            "  // [tidehand:uiscene-appstate] Prefer active UIScene state when UIApplicationSceneManifest is enabled.\\n  if (RCTIsAppActive()) {\\n    return @\\"active\\";\\n  }\\n  return states[@(RCTSharedApplication().applicationState)] ?: @\\"unknown\\";"
          ).sub(
            "         UIApplicationWillEnterForegroundNotification\\n       ]) {",
            "         UIApplicationWillEnterForegroundNotification,\\n         UISceneDidActivateNotification,\\n         UISceneWillDeactivateNotification,\\n         UISceneWillEnterForegroundNotification,\\n         UISceneDidEnterBackgroundNotification\\n       ]) {"
          ).sub(
            "  if ([notification.name isEqualToString:UIApplicationWillResignActiveNotification]) {\\n    newState = @\\"inactive\\";\\n  } else if ([notification.name isEqualToString:UIApplicationWillEnterForegroundNotification]) {\\n    newState = @\\"background\\";",
            "  if ([notification.name isEqualToString:UIApplicationWillResignActiveNotification] || [notification.name isEqualToString:UISceneWillDeactivateNotification]) {\\n    newState = @\\"inactive\\";\\n  } else if ([notification.name isEqualToString:UIApplicationWillEnterForegroundNotification] || [notification.name isEqualToString:UISceneWillEnterForegroundNotification]) {\\n    newState = @\\"background\\";\\n  } else if ([notification.name isEqualToString:UISceneDidActivateNotification]) {\\n    newState = @\\"active\\";\\n  } else if ([notification.name isEqualToString:UISceneDidEnterBackgroundNotification]) {\\n    newState = @\\"background\\";"
          )
          if patched != src
            File.chmod(0o644, rct_app_state_mm)
            File.write(rct_app_state_mm, patched)
          end
        end
      end

      rct_device_info_mm = File.join(rn_root, 'React/CoreModules/RCTDeviceInfo.mm')
      if File.exist?(rct_device_info_mm)
        src = File.read(rct_device_info_mm)
        unless src.include?('[tidehand:uiscene-deviceinfo]')
          patched = src.sub(
            "  [[NSNotificationCenter defaultCenter] addObserver:self\\n                                           selector:@selector(interfaceFrameDidChange)\\n                                               name:UIApplicationDidBecomeActiveNotification\\n                                             object:nil];",
            "  [[NSNotificationCenter defaultCenter] addObserver:self\\n                                           selector:@selector(interfaceFrameDidChange)\\n                                               name:UIApplicationDidBecomeActiveNotification\\n                                             object:nil];\\n  // [tidehand:uiscene-deviceinfo] Re-sync dimensions and keyWindow observation on UIScene activation.\\n  [[NSNotificationCenter defaultCenter] addObserver:self\\n                                           selector:@selector(interfaceOrientationDidChange)\\n                                               name:UISceneDidActivateNotification\\n                                             object:nil];\\n  [[NSNotificationCenter defaultCenter] addObserver:self\\n                                           selector:@selector(interfaceFrameDidChange)\\n                                               name:UISceneDidActivateNotification\\n                                             object:nil];"
          ).sub(
            "  [[NSNotificationCenter defaultCenter] removeObserver:self name:UIApplicationDidBecomeActiveNotification object:nil];",
            "  [[NSNotificationCenter defaultCenter] removeObserver:self name:UIApplicationDidBecomeActiveNotification object:nil];\\n  [[NSNotificationCenter defaultCenter] removeObserver:self name:UISceneDidActivateNotification object:nil];"
          )
          if patched != src
            File.chmod(0o644, rct_device_info_mm)
            File.write(rct_device_info_mm, patched)
          end
        end
      end

      rct_key_window_proxy_mm = File.join(rn_root, 'React/Base/UIKitProxies/RCTKeyWindowValuesProxy.mm')
      if File.exist?(rct_key_window_proxy_mm)
        src = File.read(rct_key_window_proxy_mm)
        unless src.include?('[tidehand:uiscene-keywindow-kvo]')
          patched = src.sub(
            "  BOOL _isObserving;",
            "  BOOL _isObserving;\\n  __weak UIWindow *_observedWindow;"
          ).sub(
            "  RCTUnsafeExecuteOnMainQueueSync(^{\n    [RCTKeyWindow() addObserver:self forKeyPath:kFrameKeyPath options:NSKeyValueObservingOptionNew context:nil];\n  });\n\n  [[NSNotificationCenter defaultCenter] addObserver:self\n                                           selector:@selector(_interfaceOrientationDidChange)\n                                               name:UIApplicationDidBecomeActiveNotification\n                                             object:nil];",
            "  // [tidehand:uiscene-keywindow-kvo] Attach frame KVO whenever keyWindow becomes available after scene activation.\\n  [self _reattachKeyWindowObserverIfNeeded];\\n  [[NSNotificationCenter defaultCenter] addObserver:self\\n                                           selector:@selector(_handleSceneOrAppActive)\\n                                               name:UIApplicationDidBecomeActiveNotification\\n                                             object:nil];\\n  [[NSNotificationCenter defaultCenter] addObserver:self\\n                                           selector:@selector(_handleSceneOrAppActive)\\n                                               name:UISceneDidActivateNotification\\n                                             object:nil];"
          ).sub(
            "- (void)_interfaceOrientationDidChange",
            "- (void)_reattachKeyWindowObserverIfNeeded\\n{\\n  RCTUnsafeExecuteOnMainQueueSync(^{\n    UIWindow *keyWindow = RCTKeyWindow();\n    if (keyWindow != nil && keyWindow != _observedWindow) {\n      if (_observedWindow != nil) {\n        @try { [_observedWindow removeObserver:self forKeyPath:kFrameKeyPath]; } @catch (NSException *ignored) {}\n      }\n      _observedWindow = keyWindow;\n      [keyWindow addObserver:self forKeyPath:kFrameKeyPath options:NSKeyValueObservingOptionNew context:nil];\n      {\n        std::lock_guard<std::mutex> lock(_mutex);\n        _currentWindowSize = keyWindow.bounds.size;\n        _currentInterfaceOrientation = keyWindow.windowScene.interfaceOrientation;\n      }\n      [[NSNotificationCenter defaultCenter] postNotificationName:RCTWindowFrameDidChangeNotification object:self];\n    }\n  });\\n}\\n\\n- (void)_handleSceneOrAppActive\\n{\\n  [self _reattachKeyWindowObserverIfNeeded];\\n  [self _interfaceOrientationDidChange];\\n}\\n\\n- (void)_interfaceOrientationDidChange"
          )
          if patched != src
            File.chmod(0o644, rct_key_window_proxy_mm)
            File.write(rct_key_window_proxy_mm, patched)
          end
        end
      end
    end
`;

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
      const podfilePath = path.join(mod.modRequest.platformProjectRoot, 'Podfile');
      if (fs.existsSync(podfilePath)) {
        let updated = fs.readFileSync(podfilePath, 'utf8');
        const anchor = 'installer.target_installation_results.pod_target_installation_results';
        let changed = false;
        if (updated.includes(anchor) && !updated.includes(PODFILE_XCODE_COMPAT_MARKER)) {
          updated = updated.replace(anchor, `${PODFILE_XCODE_COMPAT_SNIPPET.trimStart()}\n    ${anchor}`);
          changed = true;
        }
        if (updated.includes(anchor) && !updated.includes(PODFILE_RN_UISCENE_PATCH_MARKER)) {
          updated = updated.replace(anchor, `${PODFILE_RN_UISCENE_PATCH_SNIPPET.trimStart()}\n    ${anchor}`);
          changed = true;
        }
        if (changed) {
          fs.writeFileSync(podfilePath, updated, 'utf8');
        }
      }
      return mod;
    },
  ]);

  return config;
}

module.exports = withIosSceneLifecycle;
module.exports.SCENE_APP_DELEGATE_SWIFT = SCENE_APP_DELEGATE_SWIFT;
module.exports.PODFILE_RN_UISCENE_PATCH_SNIPPET = PODFILE_RN_UISCENE_PATCH_SNIPPET;
