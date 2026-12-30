import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '../..');
const MOBILE_ROOT = join(REPO_ROOT, 'apps', 'mobile');
const require = createRequire(import.meta.url);

function walkTsFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir)) {
    if (entry === 'node_modules' || entry === '.expo' || entry === '__tests__') continue;
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      results.push(...walkTsFiles(full));
    } else if (/\.(ts|tsx)$/.test(entry) && !/\.(test|spec)\.(ts|tsx)$/.test(entry)) {
      results.push(full);
    }
  }
  return results;
}

function collectAllMobileTsFiles(): string[] {
  return [...walkTsFiles(join(MOBILE_ROOT, 'src')), ...walkTsFiles(join(MOBILE_ROOT, 'app'))];
}

test('iOS UIScene lifecycle plugin avoids duplicate UIApplication notifications and dry-runs cleanly against RN 0.79', () => {
  const pluginPath = join(MOBILE_ROOT, 'plugins', 'with-ios-scene-lifecycle.js');
  const plugin = require(pluginPath) as {
    SCENE_APP_DELEGATE_SWIFT?: string;
    PODFILE_RN_UISCENE_PATCH_SNIPPET?: string;
    applyRctUtilsPatch?: (src: string) => string;
    applyRctAppStatePatch?: (src: string) => string;
    applyRctDeviceInfoPatch?: (src: string) => string;
    applyRctKeyWindowProxyPatch?: (src: string) => string;
    patchReactNativeUisceneInProject?: (
      projectRoot: string,
      options?: { dryRun?: boolean },
    ) => { skipped: boolean; version: string; files: Array<{ relPath: string; changed: boolean; updated: string }> };
  };
  const swift = plugin.SCENE_APP_DELEGATE_SWIFT ?? '';

  // SceneDelegate must NOT manually re-post UIApplication lifecycle notifications (UIKit dispatches them already).
  assert.doesNotMatch(swift, /NotificationCenter\.default\.post\(\s*name:\s*UIApplication\./);
  assert.match(swift, /RCTWindowFrameDidChangeNotification/);

  // Podfile snippet must delegate to node require.resolve instead of hardcoded ../node_modules paths.
  const podPatch = plugin.PODFILE_RN_UISCENE_PATCH_SNIPPET ?? '';
  assert.ok(podPatch.length > 0);
  assert.doesNotMatch(podPatch, /\.\.\/node_modules/);

  // Dry-run against real installed RN 0.79 files validates every single anchor & idempotency.
  assert.equal(typeof plugin.patchReactNativeUisceneInProject, 'function');
  const dryRun = plugin.patchReactNativeUisceneInProject!(MOBILE_ROOT, { dryRun: true });
  assert.equal(dryRun.skipped, false, `Expected RN 0.79 dry-run to run, got version ${dryRun.version}`);
  assert.equal(dryRun.files.length, 4);

  const byRel = new Map(dryRun.files.map((f) => [f.relPath, f.updated]));
  assert.match(byRel.get('React/Base/RCTUtils.m') ?? '', /\[tidehand:uiscene-active-check\]/);
  assert.match(byRel.get('React/CoreModules/RCTAppState.mm') ?? '', /UISceneDidActivateNotification/);
  assert.match(byRel.get('React/CoreModules/RCTAppState.mm') ?? '', /UISceneDidEnterBackgroundNotification/);

  const deviceInfoPatched = byRel.get('React/CoreModules/RCTDeviceInfo.mm') ?? '';
  assert.match(deviceInfoPatched, /UISceneDidActivateNotification/);
  assert.match(deviceInfoPatched, /name:RCTWindowFrameDidChangeNotification/);
  assert.match(deviceInfoPatched, /\[tidehand:uiscene-deviceinfo-orientation-guard\]/);
  assert.match(deviceInfoPatched, /\[tidehand:uiscene-deviceinfo-zero-guard\]/);
  assert.match(deviceInfoPatched, /if \(windowSize\.width <= 0 \|\| windowSize\.height <= 0\)/);
  assert.match(deviceInfoPatched, /if \(keyWindow == nil \|\| nextOrientation == UIInterfaceOrientationUnknown\)/);

  const keyWindowPatched = byRel.get('React/Base/UIKitProxies/RCTKeyWindowValuesProxy.mm') ?? '';
  assert.match(keyWindowPatched, /\[tidehand:uiscene-keywindow-kvo\]/);
  assert.match(keyWindowPatched, /\[tidehand:uiscene-window-size-guard\]/);
  assert.match(keyWindowPatched, /UIWindow \*observedWindow = _observedWindow;/);
  assert.match(keyWindowPatched, /BOOL didChangeWindow = \(keyWindow != observedWindow\);/);
  assert.match(
    keyWindowPatched,
    /if \(_isObserving && _currentWindowSize\.width > 0 && _currentWindowSize\.height > 0\)/,
  );
  assert.match(keyWindowPatched, /UIWindow \*observed = \[object isKindOfClass:\[UIWindow class\]\]/);

  // Applying a second time is strictly idempotent, and missing anchors throw explicitly.
  assert.equal(
    plugin.applyRctAppStatePatch!(byRel.get('React/CoreModules/RCTAppState.mm')!),
    byRel.get('React/CoreModules/RCTAppState.mm')!,
  );
  assert.equal(plugin.applyRctDeviceInfoPatch!(deviceInfoPatched), deviceInfoPatched);
  assert.equal(plugin.applyRctKeyWindowProxyPatch!(keyWindowPatched), keyWindowPatched);

  // In-place upgrade from v1 patch (HEAD before v2 zero-guards) must succeed without duplicating ivars or observers.
  const rnRoot = dirname(require.resolve('react-native/package.json', { paths: [MOBILE_ROOT] }));
  const origDeviceInfo = readFileSync(join(rnRoot, 'React/CoreModules/RCTDeviceInfo.mm'), 'utf8');
  const v1DeviceInfo = origDeviceInfo
    .replace(
      `  [[NSNotificationCenter defaultCenter] addObserver:self
                                           selector:@selector(interfaceFrameDidChange)
                                               name:UIApplicationDidBecomeActiveNotification
                                             object:nil];`,
      `  [[NSNotificationCenter defaultCenter] addObserver:self
                                           selector:@selector(interfaceFrameDidChange)
                                               name:UIApplicationDidBecomeActiveNotification
                                             object:nil];
  // [tidehand:uiscene-deviceinfo] Re-sync dimensions and keyWindow observation on UIScene activation.
  [[NSNotificationCenter defaultCenter] addObserver:self
                                           selector:@selector(interfaceOrientationDidChange)
                                               name:UISceneDidActivateNotification
                                             object:nil];
  [[NSNotificationCenter defaultCenter] addObserver:self
                                           selector:@selector(interfaceFrameDidChange)
                                               name:UISceneDidActivateNotification
                                             object:nil];`,
    )
    .replace(
      '  [[NSNotificationCenter defaultCenter] removeObserver:self name:UIApplicationDidBecomeActiveNotification object:nil];',
      `  [[NSNotificationCenter defaultCenter] removeObserver:self name:UIApplicationDidBecomeActiveNotification object:nil];
  [[NSNotificationCenter defaultCenter] removeObserver:self name:UISceneDidActivateNotification object:nil];`,
    );
  const upgradedDeviceInfo = plugin.applyRctDeviceInfoPatch!(v1DeviceInfo);
  assert.equal(
    (upgradedDeviceInfo.match(/name:UISceneDidActivateNotification/g) ?? []).length,
    3,
    'v1->v2 upgrade must keep exactly 2 addObserver + 1 removeObserver for UISceneDidActivateNotification',
  );
  assert.equal(
    (upgradedDeviceInfo.match(/name:RCTWindowFrameDidChangeNotification/g) ?? []).length,
    2,
    'v1->v2 upgrade must add exactly 1 addObserver + 1 removeObserver for RCTWindowFrameDidChangeNotification',
  );
  assert.equal(plugin.applyRctDeviceInfoPatch!(upgradedDeviceInfo), upgradedDeviceInfo);

  const origKeyWindow = readFileSync(join(rnRoot, 'React/Base/UIKitProxies/RCTKeyWindowValuesProxy.mm'), 'utf8');
  const v1KeyWindow = origKeyWindow
    .replace('  BOOL _isObserving;', '  BOOL _isObserving;\n  __weak UIWindow *_observedWindow;')
    .replace(
      `  RCTUnsafeExecuteOnMainQueueSync(^{
    [RCTKeyWindow() addObserver:self forKeyPath:kFrameKeyPath options:NSKeyValueObservingOptionNew context:nil];
  });

  [[NSNotificationCenter defaultCenter] addObserver:self
                                           selector:@selector(_interfaceOrientationDidChange)
                                               name:UIApplicationDidBecomeActiveNotification
                                             object:nil];`,
      `  // [tidehand:uiscene-keywindow-kvo] Attach frame KVO whenever keyWindow becomes available after scene activation.
  [self _reattachKeyWindowObserverIfNeeded];
  [[NSNotificationCenter defaultCenter] addObserver:self
                                           selector:@selector(_handleSceneOrAppActive)
                                               name:UIApplicationDidBecomeActiveNotification
                                             object:nil];
  [[NSNotificationCenter defaultCenter] addObserver:self
                                           selector:@selector(_handleSceneOrAppActive)
                                               name:UISceneDidActivateNotification
                                             object:nil];`,
    )
    .replace(
      '- (void)_interfaceOrientationDidChange',
      `- (void)_reattachKeyWindowObserverIfNeeded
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

- (void)_interfaceOrientationDidChange`,
    );
  const upgradedKeyWindow = plugin.applyRctKeyWindowProxyPatch!(v1KeyWindow);
  assert.equal(
    (upgradedKeyWindow.match(/__weak UIWindow \*_observedWindow;/g) ?? []).length,
    1,
    'v1->v2 upgrade must not duplicate _observedWindow ivar',
  );
  assert.match(upgradedKeyWindow, /\[tidehand:uiscene-window-size-guard\]/);
  assert.match(upgradedKeyWindow, /BOOL didChangeWindow = \(keyWindow != observedWindow\);/);
  assert.equal(plugin.applyRctKeyWindowProxyPatch!(upgradedKeyWindow), upgradedKeyWindow);

  assert.throws(() => plugin.applyRctUtilsPatch!('/* missing anchor */'), /Missing expected anchor/);
  assert.throws(() => plugin.applyRctDeviceInfoPatch!('/* missing anchor */'), /Missing expected anchor/);
  assert.throws(() => plugin.applyRctKeyWindowProxyPatch!('/* missing anchor */'), /Missing expected anchor/);
});

test('Expo native crash guards plugin dry-runs cleanly against real installed Swift anchors with full safety guards', () => {
  const pluginPath = join(MOBILE_ROOT, 'plugins', 'with-expo-native-guards.js');
  const plugin = require(pluginPath) as {
    PODFILE_EXPO_NATIVE_GUARDS_SNIPPET?: string;
    applySharingModulePatch?: (src: string) => string;
    applyNetworkModulePatch?: (src: string) => string;
    applyDocumentPickerPatch?: (src: string) => string;
    applyClipboardModulePatch?: (src: string) => string;
    applyNotificationPermissionsPatch?: (src: string) => string;
    patchExpoNativeGuardsInProject?: (
      projectRoot: string,
      options?: { dryRun?: boolean },
    ) => Array<{ pkgName: string; relPath: string; changed: boolean; updated: string }>;
  };

  assert.doesNotMatch(plugin.PODFILE_EXPO_NATIVE_GUARDS_SNIPPET ?? '', /\.\.\/node_modules/);
  assert.equal(typeof plugin.patchExpoNativeGuardsInProject, 'function');

  const results = plugin.patchExpoNativeGuardsInProject!(MOBILE_ROOT, { dryRun: true });
  assert.equal(results.length, 5);
  const byPkg = new Map(results.map((r) => [r.pkgName, r.updated]));

  // 1. expo-sharing: single-settle completion handler.
  const sharingPatched = byPkg.get('expo-sharing') ?? '';
  assert.match(sharingPatched, /\[tidehand:sharing-completion-guard\]/);
  assert.match(sharingPatched, /guard !didResolveShare else \{ return \}/);
  assert.equal(plugin.applySharingModulePatch!(sharingPatched), sharingPatched);

  // 2. expo-network: unwrapped `addr` used consistently in `getnameinfo` (no leftover `temp.ifa_addr` deref).
  const networkPatched = byPkg.get('expo-network') ?? '';
  assert.match(networkPatched, /\[tidehand:network-nil-addr-guard\]/);
  assert.match(networkPatched, /guard let addr = temp\.ifa_addr else \{ continue \}/);
  assert.match(networkPatched, /socklen_t\(addr\.pointee\.sa_len\)/);
  assert.doesNotMatch(networkPatched, /temp\.ifa_addr\.pointee/);
  assert.equal(plugin.applyNetworkModulePatch!(networkPatched), networkPatched);

  // 3. expo-document-picker: empty `urls` branch MUST settle promise with `canceled: true`.
  const docPickerPatched = byPkg.get('expo-document-picker') ?? '';
  assert.match(docPickerPatched, /\[tidehand:docpicker-empty-urls-guard\]/);
  assert.match(docPickerPatched, /else if let firstUrl = urls\.first/);
  assert.match(docPickerPatched, /\} else \{\s*promise\.resolve\(DocumentPickerResponse\(canceled: true\)\)/);
  assert.equal(plugin.applyDocumentPickerPatch!(docPickerPatched), docPickerPatched);

  // 4. expo-clipboard: route all UIPasteboard.general AsyncFunctions onto the main queue.
  const clipboardPatched = byPkg.get('expo-clipboard') ?? '';
  assert.match(clipboardPatched, /\[tidehand:clipboard-main-queue-guard\]/);
  assert.equal((clipboardPatched.match(/\}\.runOnQueue\(\.main\)/g) ?? []).length, 9);
  assert.equal(plugin.applyClipboardModulePatch!(clipboardPatched), clipboardPatched);

  // 5. A stalled permission read must not block the file system or ActivityKit.
  const permissions = byPkg.get('expo-notifications') ?? '';
  assert.match(permissions, /private let notificationPermissionQueue = DispatchQueue/);
  assert.equal((permissions.match(/\}\.runOnQueue\(notificationPermissionQueue\)/g) ?? []).length, 2);
  assert.match(permissions, /\.getPermissionUsingRequesterClass\(/);
  assert.match(permissions, /\.askForPermission\(/);
  assert.equal(plugin.applyNotificationPermissionsPatch!(permissions), permissions);
  assert.throws(
    () =>
      plugin.applyNotificationPermissionsPatch!(permissions.replace('.runOnQueue(notificationPermissionQueue)', '')),
    /Incomplete notification permission queue patch/,
  );
  assert.throws(() => plugin.applyNotificationPermissionsPatch!('/* missing anchor */'), /Missing expected anchor/);

  // Missing anchors must throw loudly instead of silently writing half-patched files.
  assert.throws(() => plugin.applyDocumentPickerPatch!('/* missing anchor */'), /Missing expected anchor/);
  assert.throws(() => plugin.applyNetworkModulePatch!('/* missing anchor */'), /Missing expected anchor/);
  assert.throws(() => plugin.applySharingModulePatch!('/* missing anchor */'), /Missing expected anchor/);
  assert.throws(() => plugin.applyClipboardModulePatch!('/* missing anchor */'), /Missing expected anchor/);
});

test('mobile AppState consumers route through appForegroundState reconciliation facade', () => {
  const osLifecycle = readFileSync(
    join(MOBILE_ROOT, 'src', 'context', 'remote-app', 'useOsAndPushLifecycle.ts'),
    'utf8',
  );
  const appIsActive = readFileSync(join(MOBILE_ROOT, 'src', 'features', 'inbox', 'useAppIsActive.ts'), 'utf8');

  assert.match(osLifecycle, /appForegroundState/);
  assert.doesNotMatch(osLifecycle, /\bAppState\.addEventListener\b/);
  assert.match(appIsActive, /appForegroundState/);
  assert.doesNotMatch(appIsActive, /\bAppState\.addEventListener\b/);
});

test('mobile viewport consumers route through RootViewportProvider / useReliableWindowDimensions instead of raw useWindowDimensions', () => {
  const rootLayout = readFileSync(join(MOBILE_ROOT, 'app', '_layout.tsx'), 'utf8');
  assert.match(rootLayout, /<RootViewportProvider>/);
  assert.match(rootLayout, /useReliableWindowDimensions/);

  const shellSrc = readFileSync(join(MOBILE_ROOT, 'src', 'components', 'AdaptiveTabletShell.tsx'), 'utf8');
  assert.match(shellSrc, /useReliableWindowDimensions/);
  assert.match(shellSrc, /useHasRootViewportProvider/);
  assert.match(shellSrc, /onLayout=\{handleShellLayout\}/);

  const responsiveSrc = readFileSync(join(MOBILE_ROOT, 'src', 'components', 'ResponsiveLayout.tsx'), 'utf8');
  assert.match(responsiveSrc, /export function RootViewportProvider/);
  assert.match(responsiveSrc, /export function useReliableWindowDimensions/);
  assert.match(responsiveSrc, /Platform\.OS === 'ios'/);
  assert.match(responsiveSrc, /resolveReliableViewportSize/);

  const sheetFrameSrc = readFileSync(join(MOBILE_ROOT, 'src', 'components', 'AdaptiveSheetFrame.tsx'), 'utf8');
  assert.match(sheetFrameSrc, /useMeasuredViewport/);
  assert.match(sheetFrameSrc, /onLayout=\{handleTabletRootLayout\}/);

  const allowRawUseWindowDimensions = new Set([
    'src/components/ResponsiveLayout.tsx',
    // Reads fontScale only (never width/height).
    'src/features/onboarding/voyage/Voyage.tsx',
  ]);
  const rawCallers: string[] = [];
  for (const absPath of collectAllMobileTsFiles()) {
    const rel = relative(MOBILE_ROOT, absPath).replaceAll('\\', '/');
    if (allowRawUseWindowDimensions.has(rel)) continue;
    const stripped = readFileSync(absPath, 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/\/\/[^\n]*/g, '');
    if (/\buseWindowDimensions\s*\(/.test(stripped)) {
      rawCallers.push(rel);
    }
  }
  assert.deepEqual(
    rawCallers,
    [],
    `Found raw useWindowDimensions() outside ResponsiveLayout.tsx: ${rawCallers.join(', ')}`,
  );
});

test('all mobile WebView call sites across src and app use SandboxedWebView without render-phase slot acquisition', () => {
  const mobileFiles = collectAllMobileTsFiles();
  const rawWebViewImporters: string[] = [];

  for (const absPath of mobileFiles) {
    const rel = relative(MOBILE_ROOT, absPath).replaceAll('\\', '/');
    if (rel === 'src/components/rich-content/SandboxedWebView.tsx') continue;
    const content = readFileSync(absPath, 'utf8');
    if (/from\s+['"]react-native-webview['"]/.test(content)) {
      rawWebViewImporters.push(rel);
    }
  }

  assert.deepEqual(
    rawWebViewImporters,
    [],
    `Found raw react-native-webview imports outside SandboxedWebView.tsx: ${rawWebViewImporters.join(', ')}`,
  );

  const wrapperPath = join(MOBILE_ROOT, 'src', 'components', 'rich-content', 'SandboxedWebView.tsx');
  assert.equal(existsSync(wrapperPath), true, 'Expected SandboxedWebView.tsx to exist');
  const wrapperSrc = readFileSync(wrapperPath, 'utf8');
  assert.match(wrapperSrc, /onRenderProcessGone/);
  assert.match(wrapperSrc, /onContentProcessDidTerminate/);
  assert.match(wrapperSrc, /onLoadEnd/);
  assert.match(wrapperSrc, /injectedJavaScriptBeforeContentLoaded/);
  assert.match(wrapperSrc, /pool\.register\(/);
  assert.doesNotMatch(wrapperSrc, /useState\(\(\)\s*=>[^\n]*pool\.acquire/);
});

test('mobile file sharing across src and app uses safeSharing, handles busy silently, and Group Chat voice passes onError', () => {
  const mobileFiles = collectAllMobileTsFiles();
  const rawSharingImporters: string[] = [];

  for (const absPath of mobileFiles) {
    const rel = relative(MOBILE_ROOT, absPath).replaceAll('\\', '/');
    if (rel === 'src/features/media/safeSharing.ts') continue;
    const content = readFileSync(absPath, 'utf8');
    if (/from\s+['"]expo-sharing['"]/.test(content)) {
      rawSharingImporters.push(rel);
    }
  }

  assert.deepEqual(
    rawSharingImporters,
    [],
    `Found raw expo-sharing imports outside safeSharing.ts: ${rawSharingImporters.join(', ')}`,
  );

  const nativeGuardsPath = join(MOBILE_ROOT, 'plugins', 'with-expo-native-guards.js');
  assert.equal(existsSync(nativeGuardsPath), true, 'Expected plugins/with-expo-native-guards.js to exist');
  const appConfig = readFileSync(join(MOBILE_ROOT, 'app.config.ts'), 'utf8');
  assert.match(appConfig, /\.\/plugins\/with-expo-native-guards/);

  // Conversation share must silently ignore busy single-flight share results.
  const convShareSrc = readFileSync(
    join(MOBILE_ROOT, 'src', 'features', 'bots', 'useMobileConversationShare.ts'),
    'utf8',
  );
  assert.match(convShareSrc, /shareRes\.reason\s*===\s*['"]busy['"]/);

  // Group Chat voice dictation must use the generation-fenced controller, wire onError so
  // failures surface an error Toast cleanly, and wire postSendGuard into its floating composer.
  const groupScreenSrc = readFileSync(
    join(MOBILE_ROOT, 'src', 'features', 'groups', 'EmbeddedGroupChatView.tsx'),
    'utf8',
  );
  assert.match(groupScreenSrc, /createVoiceDictationController\(/);
  assert.match(groupScreenSrc, /ctrl\.toggle\(\{[\s\S]*?onError:/);
  assert.match(groupScreenSrc, /postSendGuard=\{postSendGuardRef\.current\}/);

  const voiceInputSrc = readFileSync(join(MOBILE_ROOT, 'src', 'features', 'media', 'voiceInput.ts'), 'utf8');
  assert.match(voiceInputSrc, /startDictation\(\{[\s\S]*?onError:/);

  const groupComposerSrc = readFileSync(
    join(MOBILE_ROOT, 'src', 'components', 'group-chat', 'GroupChatFloatingComposer.tsx'),
    'utf8',
  );
  assert.match(groupComposerSrc, /postSendGuard\?\.shouldSuppressChange\(/);

  // BotChatFloatingComposerBody must arm postSendClearGuard from explicit sendCommitSeq, never prevDraft -> "".
  const composerBodySrc = readFileSync(
    join(MOBILE_ROOT, 'src', 'features', 'bots', 'BotChatFloatingComposerBody.tsx'),
    'utf8',
  );
  assert.match(composerBodySrc, /sendCommitSeq/);
  assert.doesNotMatch(composerBodySrc, /prevDraftRef/);
});

test('iOS Fabric codegen guard enforces explicit ios.componentProvider on all third-party component packages and verifies RNCWebView registration', () => {
  const mobilePkg = JSON.parse(readFileSync(join(MOBILE_ROOT, 'package.json'), 'utf8')) as {
    dependencies?: Record<string, string>;
  };
  assert.equal(mobilePkg.dependencies?.['react-native-webview'], '13.16.1');

  const webViewPkg = JSON.parse(
    readFileSync(join(MOBILE_ROOT, 'node_modules', 'react-native-webview', 'package.json'), 'utf8'),
  ) as {
    version?: string;
    dependencies?: Record<string, string>;
    codegenConfig?: {
      ios?: {
        componentProvider?: Record<string, string>;
        modulesProvider?: Record<string, string>;
      };
    };
  };
  assert.equal(webViewPkg.version, '13.16.1');
  assert.equal(webViewPkg.codegenConfig?.ios?.componentProvider?.RNCWebView, 'RNCWebView');
  assert.equal(webViewPkg.codegenConfig?.ios?.modulesProvider?.RNCWebViewModule, 'RNCWebViewModule');
  assert.equal(webViewPkg.dependencies?.['@typescript/native-preview'], undefined);

  const pluginPath = join(MOBILE_ROOT, 'plugins', 'with-expo-native-guards.js');
  const pluginSrc = readFileSync(pluginPath, 'utf8');
  assert.match(pluginSrc, /--require-generated-providers/);
  assert.match(pluginSrc, /validateGeneratedProviders:\s*false/);
  const plugin = require(pluginPath) as {
    validateIosFabricCodegenConfigs: (projectRoot: string) => Array<{ name: string; components: string[] }>;
    validateGeneratedIosFabricProviders: (
      platformRoot: string,
      options?: { requireFiles?: boolean },
    ) => {
      checkedComponentsFile: boolean;
      checkedModulesFile: boolean;
    };
  };

  const checked = plugin.validateIosFabricCodegenConfigs(MOBILE_ROOT);
  assert.ok(checked.some((entry) => entry.name === 'react-native-webview' && entry.components.includes('RNCWebView')));

  // Synthetic projects covering missing ios.componentProvider, Node `exports` hiding `./package.json`,
  // empty class strings, missing RNCWebViewModule, missing generated files under `requireFiles: true`,
  // and commented-out / empty Objective-C class entries.
  const sandbox = mkdtempSync(join(tmpdir(), 'tidehand-fabric-codegen-guard-'));
  try {
    mkdirSync(join(sandbox, 'node_modules', 'react-native-webview'), { recursive: true });
    writeFileSync(join(sandbox, 'node_modules', 'react-native-webview', 'react-native-webview.podspec'), '', 'utf8');
    writeFileSync(
      join(sandbox, 'package.json'),
      JSON.stringify({ dependencies: { 'react-native-webview': '13.13.5' } }),
      'utf8',
    );
    writeFileSync(
      join(sandbox, 'node_modules', 'react-native-webview', 'package.json'),
      JSON.stringify({
        name: 'react-native-webview',
        version: '13.13.5',
        exports: { '.': './index.js' },
        codegenConfig: { name: 'RNCWebViewSpec', type: 'all', jsSrcsDir: './src' },
      }),
      'utf8',
    );
    assert.throws(
      () => plugin.validateIosFabricCodegenConfigs(sandbox),
      /missing valid codegenConfig\.ios\.componentProvider.*react-native-webview@13\.13\.5/,
    );

    // Empty class string value must be rejected.
    writeFileSync(
      join(sandbox, 'node_modules', 'react-native-webview', 'package.json'),
      JSON.stringify({
        name: 'react-native-webview',
        version: '13.16.1',
        exports: { '.': './index.js' },
        codegenConfig: {
          name: 'RNCWebViewSpec',
          type: 'all',
          jsSrcsDir: './src',
          ios: {
            componentProvider: { RNCWebView: '' },
            modulesProvider: { RNCWebViewModule: 'RNCWebViewModule' },
          },
        },
      }),
      'utf8',
    );
    assert.throws(
      () => plugin.validateIosFabricCodegenConfigs(sandbox),
      /missing valid codegenConfig\.ios\.componentProvider/,
    );

    // Missing required RNCWebViewModule must be rejected even when componentProvider is valid.
    writeFileSync(
      join(sandbox, 'node_modules', 'react-native-webview', 'package.json'),
      JSON.stringify({
        name: 'react-native-webview',
        version: '13.16.1',
        exports: { '.': './index.js' },
        codegenConfig: {
          name: 'RNCWebViewSpec',
          type: 'all',
          jsSrcsDir: './src',
          ios: {
            componentProvider: { RNCWebView: 'RNCWebView' },
          },
        },
      }),
      'utf8',
    );
    assert.throws(
      () => plugin.validateIosFabricCodegenConfigs(sandbox),
      /Required iOS Fabric TurboModule "RNCWebViewModule"/,
    );

    // CocoaPods post_install (`requireFiles: true`) must fail loudly when generated files are absent.
    assert.throws(
      () => plugin.validateGeneratedIosFabricProviders(join(sandbox, 'ios'), { requireFiles: true }),
      /Missing generated RCTThirdPartyComponentsProvider\.mm/,
    );

    const iosGenerated = join(sandbox, 'ios', 'build', 'generated', 'ios');
    mkdirSync(iosGenerated, { recursive: true });
    writeFileSync(
      join(iosGenerated, 'RCTThirdPartyComponentsProvider.mm'),
      [
        'thirdPartyComponents = @{',
        '  // @"RNCWebView": NSClassFromString(@"RNCWebView"),',
        '  /* @"RNCWebView": NSClassFromString(@"RNCWebView"), */',
        '  @"RNCWebView": NSClassFromString(@""),',
        '  @"RNSScreen": NSClassFromString(@"RNSScreenView"),',
        '};',
      ].join('\n'),
      'utf8',
    );
    assert.throws(
      () => plugin.validateGeneratedIosFabricProviders(join(sandbox, 'ios'), { requireFiles: true }),
      /RCTThirdPartyComponentsProvider\.mm is missing required Fabric component "RNCWebView"/,
    );

    writeFileSync(
      join(iosGenerated, 'RCTThirdPartyComponentsProvider.mm'),
      'thirdPartyComponents = @{ @"RNCWebView": NSClassFromString(@"RNCWebView") };\n',
      'utf8',
    );
    assert.throws(
      () => plugin.validateGeneratedIosFabricProviders(join(sandbox, 'ios'), { requireFiles: true }),
      /Missing generated RCTModuleProviders\.mm/,
    );

    writeFileSync(
      join(iosGenerated, 'RCTModuleProviders.mm'),
      'moduleMapping = @{ /* @"RNCWebViewModule": @"RNCWebViewModule" */ };\n',
      'utf8',
    );
    assert.throws(
      () => plugin.validateGeneratedIosFabricProviders(join(sandbox, 'ios'), { requireFiles: true }),
      /RCTModuleProviders\.mm is missing required TurboModule "RNCWebViewModule"/,
    );

    writeFileSync(
      join(iosGenerated, 'RCTModuleProviders.mm'),
      'moduleMapping = @{ @"RNCWebViewModule": @"RNCWebViewModule" };\n',
      'utf8',
    );
    const okResult = plugin.validateGeneratedIosFabricProviders(join(sandbox, 'ios'), { requireFiles: true });
    assert.deepEqual(okResult, { checkedComponentsFile: true, checkedModulesFile: true });
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
});

test('mobile runtime code never uses dynamic import("react-native") which triggers Metro metroImportAll PushNotificationIOS crash', () => {
  const offenders: string[] = [];
  for (const absPath of collectAllMobileTsFiles()) {
    const rel = relative(MOBILE_ROOT, absPath).replaceAll('\\', '/');
    if (rel.endsWith('.test.ts') || rel.endsWith('.test.tsx')) continue;
    const stripped = readFileSync(absPath, 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/\/\/[^\n]*/g, '');
    if (/(?<!typeof\s)\bimport\(\s*['"]react-native['"]\s*\)/.test(stripped)) {
      offenders.push(rel);
    }
  }
  assert.deepEqual(
    offenders,
    [],
    `Dynamic import('react-native') causes fatal SIGABRT via metroImportAll/PushNotificationIOS on iOS New Architecture: ${offenders.join(', ')}`,
  );
});
