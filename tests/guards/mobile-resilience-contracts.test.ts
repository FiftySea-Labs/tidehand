import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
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

test('iOS UIScene lifecycle plugin dispatches UIApplication notifications and patches RN 0.79 AppState/DeviceInfo', () => {
  const pluginPath = join(MOBILE_ROOT, 'plugins', 'with-ios-scene-lifecycle.js');
  const plugin = require(pluginPath) as {
    SCENE_APP_DELEGATE_SWIFT?: string;
    PODFILE_RN_UISCENE_PATCH_SNIPPET?: string;
  };
  const swift = plugin.SCENE_APP_DELEGATE_SWIFT ?? '';

  // SceneDelegate must post UIApplication lifecycle notifications with double-post protection.
  assert.match(swift, /UIApplication\.didBecomeActiveNotification/);
  assert.match(swift, /UIApplication\.willEnterForegroundNotification/);
  assert.match(swift, /UIApplication\.willResignActiveNotification/);
  assert.match(swift, /UIApplication\.didEnterBackgroundNotification/);
  assert.match(swift, /NotificationCenter\.default\.post/);

  // CocoaPods post_install patch must cover RN 0.79 UIScene compatibility for RCTUtils, RCTAppState, RCTDeviceInfo, and RCTKeyWindowValuesProxy.
  const podPatch = plugin.PODFILE_RN_UISCENE_PATCH_SNIPPET ?? '';
  assert.ok(podPatch.length > 0, 'Expected PODFILE_RN_UISCENE_PATCH_SNIPPET export on with-ios-scene-lifecycle.js');
  assert.match(podPatch, /RCTUtils\.m/);
  assert.match(podPatch, /RCTAppState\.mm/);
  assert.match(podPatch, /RCTDeviceInfo\.mm/);
  assert.match(podPatch, /RCTKeyWindowValuesProxy\.mm/);
  assert.match(podPatch, /UISceneDidActivateNotification/);
  assert.match(podPatch, /UISceneDidEnterBackgroundNotification/);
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

test('all mobile WebView call sites use SandboxedWebView with render-process crash protection', () => {
  const srcFiles = walkTsFiles(join(MOBILE_ROOT, 'src'));
  const rawWebViewImporters: string[] = [];

  for (const absPath of srcFiles) {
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
  assert.match(wrapperSrc, /injectedJavaScriptBeforeContentLoaded/);
});

test('mobile file sharing uses safeSharing wrapper and registers Expo native crash guards plugin', () => {
  const srcFiles = walkTsFiles(join(MOBILE_ROOT, 'src'));
  const rawSharingImporters: string[] = [];

  for (const absPath of srcFiles) {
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
});
