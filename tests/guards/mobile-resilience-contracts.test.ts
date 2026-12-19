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
  assert.match(byRel.get('React/CoreModules/RCTDeviceInfo.mm') ?? '', /UISceneDidActivateNotification/);
  assert.match(
    byRel.get('React/Base/UIKitProxies/RCTKeyWindowValuesProxy.mm') ?? '',
    /\[tidehand:uiscene-keywindow-kvo\]/,
  );

  // Applying a second time is strictly idempotent, and missing anchors throw explicitly.
  assert.equal(
    plugin.applyRctAppStatePatch!(byRel.get('React/CoreModules/RCTAppState.mm')!),
    byRel.get('React/CoreModules/RCTAppState.mm')!,
  );
  assert.throws(() => plugin.applyRctUtilsPatch!('/* missing anchor */'), /Missing expected anchor/);
});

test('Expo native crash guards plugin dry-runs cleanly against real installed Swift anchors with full safety guards', () => {
  const pluginPath = join(MOBILE_ROOT, 'plugins', 'with-expo-native-guards.js');
  const plugin = require(pluginPath) as {
    PODFILE_EXPO_NATIVE_GUARDS_SNIPPET?: string;
    applySharingModulePatch?: (src: string) => string;
    applyNetworkModulePatch?: (src: string) => string;
    applyDocumentPickerPatch?: (src: string) => string;
    patchExpoNativeGuardsInProject?: (
      projectRoot: string,
      options?: { dryRun?: boolean },
    ) => Array<{ pkgName: string; relPath: string; changed: boolean; updated: string }>;
  };

  assert.doesNotMatch(plugin.PODFILE_EXPO_NATIVE_GUARDS_SNIPPET ?? '', /\.\.\/node_modules/);
  assert.equal(typeof plugin.patchExpoNativeGuardsInProject, 'function');

  const results = plugin.patchExpoNativeGuardsInProject!(MOBILE_ROOT, { dryRun: true });
  assert.equal(results.length, 3);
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

  // Missing anchors must throw loudly instead of silently writing half-patched files.
  assert.throws(() => plugin.applyDocumentPickerPatch!('/* missing anchor */'), /Missing expected anchor/);
  assert.throws(() => plugin.applyNetworkModulePatch!('/* missing anchor */'), /Missing expected anchor/);
  assert.throws(() => plugin.applySharingModulePatch!('/* missing anchor */'), /Missing expected anchor/);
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
