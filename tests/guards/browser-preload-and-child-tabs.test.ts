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

test('service-worker-preload exists, silences setAppBadge/clearAppBadge, and is bundled & registered in partitions', async () => {
  const swPreloadPath = join(REPO_ROOT, 'src/main/browser/service-worker-preload.ts');
  ok(existsSync(swPreloadPath), 'src/main/browser/service-worker-preload.ts must exist');

  const raw = readFileSync(swPreloadPath, 'utf8');
  const transpiled = ts.transpileModule(raw, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;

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
  const swSandbox: Record<string, unknown> = {
    Object,
    Promise,
    WorkerNavigator,
    navigator: new WorkerNavigator(),
    exports: {},
  };
  swSandbox.module = { exports: swSandbox.exports };
  swSandbox.globalThis = swSandbox;
  swSandbox.self = swSandbox;

  vm.runInContext(transpiled, vm.createContext(swSandbox));
  const swNav = swSandbox.navigator as { setAppBadge(): Promise<void>; clearAppBadge(): Promise<void> };
  await swNav.setAppBadge();
  await swNav.clearAppBadge();
  equal(setCalls, 0, 'Service worker setAppBadge must be silenced');
  equal(clearCalls, 0, 'Service worker clearAppBadge must be silenced');

  const buildScript = readFileSync(join(REPO_ROOT, 'scripts/build-desktop.mjs'), 'utf8');
  match(buildScript, /browser-sw-preload/, 'build-desktop.mjs must bundle browser-sw-preload.cjs');

  const viewsSrc = readFileSync(join(REPO_ROOT, 'src/main/browser/electron-views.ts'), 'utf8');
  match(viewsSrc, /registerBrowserServiceWorkerPreload/, 'electron-views.ts must register SW preload on partitions');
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
