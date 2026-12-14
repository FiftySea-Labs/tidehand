import { doesNotMatch, equal, match, ok, rejects } from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';

const REPO_ROOT = join(import.meta.dirname, '..', '..');

function runPreloadInSandbox(sourcePath: string, userAgent: string) {
  const raw = readFileSync(sourcePath, 'utf8');
  const transpiled = ts.transpileModule(raw, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
  }).outputText;

  let capturedMainWorldFunc: (() => void) | undefined;
  let badgeSetCalls = 0;
  let badgeClearCalls = 0;
  let credentialGetCalls = 0;

  const sandbox: Record<string, unknown> = {
    console,
    WeakMap,
    Set,
    Array,
    Object,
    Reflect,
    Proxy,
    Promise,
    TypeError,
    Error,
    DOMException,
    Math,
    Function,
    performance: {
      timeOrigin: 1_000,
      now: () => 10,
      getEntriesByType: () => [],
      getEntriesByName: () => [],
    },
    PerformanceNavigationTiming: class PerformanceNavigationTiming {},
    HTMLIFrameElement: class HTMLIFrameElement {
      get contentWindow() {
        return null;
      }
      get contentDocument() {
        return null;
      }
    },
    WebGLRenderingContext: class WebGLRenderingContext {
      getParameter() {
        return '';
      }
    },
    WebGL2RenderingContext: class WebGL2RenderingContext {
      getParameter() {
        return '';
      }
    },
    print: () => {},
    innerWidth: 1280,
    innerHeight: 800,
    outerWidth: 1280,
    outerHeight: 885,
    screenX: 0,
    screenY: 0,
    screenLeft: 0,
    screenTop: 0,
  };

  class FakeNavigator {
    userAgent = userAgent;
    setAppBadge(_count?: number) {
      badgeSetCalls += 1;
      return Promise.resolve();
    }
    clearAppBadge() {
      badgeClearCalls += 1;
      return Promise.resolve();
    }
  }
  class FakeCredentialsContainer {
    get(_options?: CredentialRequestOptions) {
      credentialGetCalls += 1;
      return Promise.resolve(null);
    }
  }

  sandbox.Navigator = FakeNavigator;
  sandbox.navigator = new FakeNavigator();
  sandbox.CredentialsContainer = FakeCredentialsContainer;
  sandbox.credentials = new FakeCredentialsContainer();
  sandbox.globalThis = sandbox;
  sandbox.window = sandbox;
  sandbox.parent = sandbox;
  sandbox.top = sandbox;
  sandbox.exports = {};
  sandbox.module = { exports: sandbox.exports };
  sandbox.require = (id: string) => {
    if (id === 'electron') {
      return {
        contextBridge: {
          executeInMainWorld({ func }: { func: () => void }) {
            capturedMainWorldFunc = func;
          },
        },
      };
    }
    throw new Error(`Unexpected require(${id})`);
  };

  const ctx = vm.createContext(sandbox);
  vm.runInContext(transpiled, ctx);
  ok(capturedMainWorldFunc, 'Expected contextBridge.executeInMainWorld to be called');
  capturedMainWorldFunc();

  return {
    sandbox,
    getBadgeSetCalls: () => badgeSetCalls,
    getBadgeClearCalls: () => badgeClearCalls,
    getCredentialGetCalls: () => credentialGetCalls,
  };
}

test('page-preload silences setAppBadge/clearAppBadge and refuses Passkey dialogs on Linux as well as macOS', async () => {
  const preloadPath = join(REPO_ROOT, 'src/main/browser/page-preload.ts');
  const linuxEnv = runPreloadInSandbox(
    preloadPath,
    'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36',
  );

  const nav = linuxEnv.sandbox.navigator as {
    setAppBadge(count?: number): Promise<void>;
    clearAppBadge(): Promise<void>;
  };
  await nav.setAppBadge(9);
  await nav.clearAppBadge();
  equal(linuxEnv.getBadgeSetCalls(), 0, 'setAppBadge must be silenced so embedded web apps cannot set dock badge');
  equal(
    linuxEnv.getBadgeClearCalls(),
    0,
    'clearAppBadge must be silenced so embedded web apps cannot clear dock badge',
  );
  equal(
    (linuxEnv.sandbox.Function as FunctionConstructor).prototype.toString.call(nav.setAppBadge),
    'function setAppBadge() { [native code] }',
  );

  const creds = linuxEnv.sandbox.credentials as { get(opts: CredentialRequestOptions): Promise<unknown> };
  await rejects(
    async () => {
      await creds.get({
        publicKey: {
          challenge: new Uint8Array([1, 2, 3]),
          allowCredentials: [],
        },
      });
    },
    (err: unknown) => err instanceof DOMException && err.name === 'NotAllowedError',
    'Linux Passkey requests must reject immediately with NotAllowedError',
  );
  equal(linuxEnv.getCredentialGetCalls(), 0);
});

test('page-preload ignores non-configurable Navigator.prototype.setAppBadge without breaking preload install', async () => {
  const preloadPath = join(REPO_ROOT, 'src/main/browser/page-preload.ts');
  const raw = readFileSync(preloadPath, 'utf8');
  const transpiled = ts.transpileModule(raw, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;

  let capturedMainWorldFunc: (() => void) | undefined;
  let clearCalls = 0;

  class RestrictedNavigator {}
  Object.defineProperty(RestrictedNavigator.prototype, 'setAppBadge', {
    value: () => Promise.resolve(),
    writable: false,
    configurable: false,
    enumerable: true,
  });
  Object.defineProperty(RestrictedNavigator.prototype, 'clearAppBadge', {
    value: () => {
      clearCalls += 1;
      return Promise.resolve();
    },
    writable: true,
    configurable: true,
    enumerable: true,
  });
  Object.defineProperty(RestrictedNavigator.prototype, 'userAgent', {
    value: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/136.0.0.0',
    configurable: true,
  });

  const sandbox: Record<string, unknown> = {
    console,
    WeakMap,
    Set,
    Array,
    Object,
    Reflect,
    Proxy,
    Promise,
    TypeError,
    Error,
    DOMException,
    Math,
    Function,
    performance: {
      timeOrigin: 1_000,
      now: () => 10,
      getEntriesByType: () => [],
      getEntriesByName: () => [],
    },
    PerformanceNavigationTiming: class PerformanceNavigationTiming {},
    HTMLIFrameElement: class HTMLIFrameElement {
      get contentWindow() {
        return null;
      }
      get contentDocument() {
        return null;
      }
    },
    WebGLRenderingContext: class WebGLRenderingContext {
      getParameter() {
        return '';
      }
    },
    WebGL2RenderingContext: class WebGL2RenderingContext {
      getParameter() {
        return '';
      }
    },
    print: () => {},
    innerWidth: 1280,
    innerHeight: 800,
    outerWidth: 1280,
    outerHeight: 885,
    screenX: 0,
    screenY: 0,
    screenLeft: 0,
    screenTop: 0,
    Navigator: RestrictedNavigator,
    navigator: new RestrictedNavigator(),
    exports: {},
  };
  sandbox.globalThis = sandbox;
  sandbox.window = sandbox;
  sandbox.parent = sandbox;
  sandbox.top = sandbox;
  sandbox.module = { exports: sandbox.exports };
  sandbox.require = (id: string) => {
    if (id === 'electron') {
      return {
        contextBridge: {
          executeInMainWorld({ func }: { func: () => void }) {
            capturedMainWorldFunc = func;
          },
        },
      };
    }
    throw new Error(`Unexpected require(${id})`);
  };

  vm.runInContext(transpiled, vm.createContext(sandbox));
  ok(capturedMainWorldFunc);
  capturedMainWorldFunc();

  const nav = sandbox.navigator as { clearAppBadge(): Promise<void> };
  await nav.clearAppBadge();
  equal(clearCalls, 0, 'Configurable clearAppBadge must still be silenced even when setAppBadge is non-configurable');
  ok(typeof (sandbox as { chrome?: { loadTimes?: unknown } }).chrome?.loadTimes === 'function');
});

test('service-worker-preload bridges isolated PreloadRealm into ServiceWorkerGlobalScope via contextBridge.executeInMainWorld and degrades cleanly without contextBridge', async () => {
  const swPreloadPath = join(REPO_ROOT, 'src/main/browser/service-worker-preload.ts');
  ok(existsSync(swPreloadPath), 'src/main/browser/service-worker-preload.ts must exist');

  const raw = readFileSync(swPreloadPath, 'utf8');
  const transpiled = ts.transpileModule(raw, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;

  // 1. Simulate Electron 45 isolated PreloadRealmGlobalScope: no navigator / WorkerNavigator,
  //    only `require('electron').contextBridge.executeInMainWorld`.
  let capturedFuncSource: string | undefined;
  const preloadRealm: Record<string, unknown> = {
    Object,
    Promise,
    Boolean,
    exports: {},
  };
  preloadRealm.module = { exports: preloadRealm.exports };
  preloadRealm.globalThis = preloadRealm;
  preloadRealm.require = (id: string) => {
    if (id === 'electron') {
      return {
        contextBridge: {
          executeInMainWorld({ func }: { func: () => void }) {
            // Capture serialized source to prove zero outer closure dependencies.
            capturedFuncSource = func.toString();
          },
        },
      };
    }
    throw new Error(`Unexpected require(${id})`);
  };

  vm.runInContext(transpiled, vm.createContext(preloadRealm));
  ok(capturedFuncSource, 'Expected service-worker-preload to invoke contextBridge.executeInMainWorld');

  // Execute the serialized function inside a completely separate ServiceWorkerGlobalScope realm.
  let setCalls = 0;
  let clearCalls = 0;
  class WorkerNavigator {
    setAppBadge() {
      setCalls += 1;
      return Promise.resolve();
    }
    clearAppBadge() {
      clearCalls += 1;
      return Promise.resolve();
    }
  }
  const swMainWorld: Record<string, unknown> = {
    Object,
    Promise,
    Boolean,
    WorkerNavigator,
    navigator: new WorkerNavigator(),
  };
  swMainWorld.globalThis = swMainWorld;
  swMainWorld.self = swMainWorld;

  vm.runInContext(`(${capturedFuncSource})()`, vm.createContext(swMainWorld));

  const swNav = swMainWorld.navigator as { setAppBadge(): Promise<void>; clearAppBadge(): Promise<void> };
  await swNav.setAppBadge();
  await swNav.clearAppBadge();
  equal(setCalls, 0, 'ServiceWorkerGlobalScope WorkerNavigator.prototype.setAppBadge must be silenced');
  equal(clearCalls, 0, 'ServiceWorkerGlobalScope WorkerNavigator.prototype.clearAppBadge must be silenced');

  // 2. Verify graceful fallback when contextBridge is absent.
  let fallbackSetCalls = 0;
  let fallbackClearCalls = 0;
  class FallbackWorkerNavigator {
    setAppBadge() {
      fallbackSetCalls += 1;
      return Promise.resolve();
    }
    clearAppBadge() {
      fallbackClearCalls += 1;
      return Promise.resolve();
    }
  }
  const fallbackRealm: Record<string, unknown> = {
    Object,
    Promise,
    Boolean,
    WorkerNavigator: FallbackWorkerNavigator,
    navigator: new FallbackWorkerNavigator(),
    exports: {},
  };
  fallbackRealm.module = { exports: fallbackRealm.exports };
  fallbackRealm.globalThis = fallbackRealm;
  fallbackRealm.self = fallbackRealm;
  fallbackRealm.require = (id: string) => {
    if (id === 'electron') return {};
    throw new Error(`Unexpected require(${id})`);
  };
  vm.runInContext(transpiled, vm.createContext(fallbackRealm));
  const fallbackNav = fallbackRealm.navigator as { setAppBadge(): Promise<void>; clearAppBadge(): Promise<void> };
  await fallbackNav.setAppBadge();
  await fallbackNav.clearAppBadge();
  equal(fallbackSetCalls, 0, 'Fallback direct mode must silence setAppBadge when contextBridge is absent');
  equal(fallbackClearCalls, 0, 'Fallback direct mode must silence clearAppBadge when contextBridge is absent');

  const exported = preloadRealm.exports as {
    silenceServiceWorkerAppBadge?: unknown;
    installServiceWorkerBadgeGuard?: unknown;
  };
  equal(typeof exported.silenceServiceWorkerAppBadge, 'function');
  equal(typeof exported.installServiceWorkerBadgeGuard, 'function');

  const buildScript = readFileSync(join(REPO_ROOT, 'scripts/build-desktop.mjs'), 'utf8');
  match(buildScript, /browser-sw-preload/, 'build-desktop.mjs must bundle browser-sw-preload.cjs');
  match(buildScript, /'electron'/, 'build-desktop.mjs must externalize electron for preload bundles');

  const viewsSrc = readFileSync(join(REPO_ROOT, 'src/main/browser/electron-views.ts'), 'utf8');
  match(viewsSrc, /registerBrowserServiceWorkerPreload/, 'electron-views.ts must register SW preload on partitions');
});

test('main process activate handler guards against destroyed mainWindow before reuse', () => {
  const indexSrc = readFileSync(join(REPO_ROOT, 'src/main/index.ts'), 'utf8');
  match(
    indexSrc,
    /app\.on\('activate',\s*\(\)\s*=>\s*\{\s*if\s*\(!mainWindow\s*\|\|\s*mainWindow\.isDestroyed\(\)\)\s*createWindow\(\);\s*\}\);/,
    'activate handler must check mainWindow.isDestroyed() before assuming window is alive',
  );
});

test('electron-views detaches openerTabId on parent close/evict instead of cascading closeTab to child tabs', () => {
  const viewsSrc = readFileSync(join(REPO_ROOT, 'src/main/browser/electron-views.ts'), 'utf8');
  doesNotMatch(
    viewsSrc,
    /if\s*\(\s*child\.openerTabId\s*===\s*tabId\s*\)\s*\{\s*closeTab\s*\(\s*child\.tabId\s*\)/,
    'closeTab must not cascade-close child tabs when parent closes or is evicted',
  );
  match(
    viewsSrc,
    /child\.openerTabId\s*=\s*undefined/,
    'closeTab must clear child.openerTabId so surviving child tabs outlive their opener',
  );
});
