import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { BrowserContext, Locator, Page } from 'playwright-core';
import { HostError } from '../../../shared/host';
import { BrowserLaneManager } from '../lanes';
import { ScriptedDocumentGuard, SecretTaintTracker } from '../safety';
import type { BrowserRunContext, ResolvedBrowserProfile } from '../types';
import { executeBrowserTabs, type BrowserPageToolsDeps } from './page-tools';
import {
  executeBrowserConsoleNetwork,
  executeBrowserDialog,
  executeBrowserHandoff,
  type BrowserSecureToolsDeps,
} from './secure-tools';
import type { ProfileRuntimeSession } from './session-types';

const TEST_PROFILE: ResolvedBrowserProfile = {
  key: 'default',
  name: 'Default',
  color: 'slate',
  partition: 'persist:tidehand-bp-default',
  persistent: true,
  allowedDomains: [],
};

function createStubSession(url = 'https://bank.example/account'): {
  sess: ProfileRuntimeSession;
  page: Page;
} {
  const page = {
    url: () => url,
    title: async () => 'Account',
    isClosed: () => false,
    goBack: async () => null,
    goForward: async () => null,
    reload: async () => null,
  } as unknown as Page;
  const sess: ProfileRuntimeSession = {
    profile: TEST_PROFILE,
    context: {} as BrowserContext,
    pagesById: new Map([['tab_1', page]]),
    idByPage: new WeakMap([[page, 'tab_1']]),
    activeTabId: 'tab_1',
    snapshotRevision: 1,
    consoleByTab: new Map([
      [
        'tab_1',
        [
          { ts: 1, type: 'log', text: 'hello' },
          { ts: 2, type: 'error', text: 'boom' },
        ],
      ],
    ]),
    networkByTab: new Map([
      [
        'tab_1',
        [
          { ts: 1, method: 'GET', url: 'https://bank.example/api/session?token=abc', status: 200, failed: false },
          { ts: 2, method: 'POST', url: 'https://bank.example/api/pay', status: 500, failed: true },
        ],
      ],
    ]),
    recentDialogs: [{ ts: 10, type: 'confirm', message: 'Proceed?', handled: 'accepted' }],
    recentDownloads: [],
    activeDownloads: 0,
    closed: false,
  };
  return { sess, page };
}

function createSecureDeps(
  sess: ProfileRuntimeSession,
  page: Page,
): {
  deps: BrowserSecureToolsDeps;
  taint: SecretTaintTracker;
} {
  const taint = new SecretTaintTracker();
  const scriptedGuard = new ScriptedDocumentGuard();
  const deps: BrowserSecureToolsDeps = {
    sessions: new Map([[TEST_PROFILE.key, sess]]),
    lanes: new BrowserLaneManager(),
    electronController: null,
    taint,
    scriptedGuard,
    effectiveAllowlist: () => [],
    currentNavGeneration: () => 1,
    bumpRevision: () => ++sess.snapshotRevision,
    advanceSessionRevision: (target) => ++target.snapshotRevision,
    trackPage: () => 'tab_1',
    resolvePage: async () => ({ tabId: 'tab_1', page }),
    resolveLocator: async () => ({ locator: {} as Locator, displayTarget: 'ref:r1:e1' }),
  };
  return { deps, taint };
}

describe('browser driver secure & navigation tools', () => {
  it('configures next dialog policy and reports recent dialog history', () => {
    const { sess } = createStubSession();

    const configured = executeBrowserDialog(sess, { action: 'configure', accept: true, promptText: 'confirm' });
    assert.deepEqual(configured, {
      configured: true,
      nextDialogPolicy: { accept: true, promptText: 'confirm' },
    });

    const status = executeBrowserDialog(sess, { action: 'status' });
    assert.equal(Array.isArray(status.recentDialogs), true);
    assert.equal((status.recentDialogs as unknown[]).length, 1);
  });

  it('redacts network URLs on tainted origins and supports failedOnly filtering', async () => {
    const { sess, page } = createStubSession();
    const { deps, taint } = createSecureDeps(sess, page);

    const untainted = await executeBrowserConsoleNetwork(deps, sess, { failedOnly: true });
    assert.equal(untainted.secretTaintActive, undefined);
    assert.equal((untainted.console as Array<{ type: string }>).length, 1);
    assert.equal((untainted.network as Array<{ url: string }>)[0]?.url, 'https://bank.example/api/pay');

    taint.mark('tab_1', 'https://bank.example/account');
    const tainted = await executeBrowserConsoleNetwork(deps, sess, { kind: 'network' });
    assert.equal(tainted.secretTaintActive, true);
    assert.equal(tainted.console, undefined);
    const urls = (tainted.network as Array<{ url: string }>).map((entry) => entry.url);
    assert.deepEqual(urls, ['[REDACTED_TAINTED_ORIGIN]', '[REDACTED_TAINTED_ORIGIN]']);
  });

  it('rejects browser_handoff in unattended execution contexts', async () => {
    const { sess, page } = createStubSession();
    const { deps } = createSecureDeps(sess, page);
    const ctx: BrowserRunContext = { profile: TEST_PROFILE, unattended: true };

    await assert.rejects(
      () => executeBrowserHandoff(deps, { reason: 'login' }, ctx),
      (err: unknown) => err instanceof HostError && err.code === 'BROWSER_HANDOFF_UNAVAILABLE_UNATTENDED',
    );
  });

  it('routes browser_tabs back/forward/reload through advanceSessionRevision', async () => {
    const { sess, page } = createStubSession();
    let driverRevision = 10;
    const pageDeps: BrowserPageToolsDeps = {
      profileRoot: '/tmp/test-browser',
      focusEmulatedPages: new WeakSet(),
      taint: new SecretTaintTracker(),
      effectiveAllowlist: () => [],
      trackPage: () => 'tab_1',
      resolvePage: async () => ({ tabId: 'tab_1', page }),
      resolveLocator: async () => ({ locator: {} as Locator, displayTarget: 'ref:r1:e1' }),
      advanceSessionRevision: (target) => {
        target.snapshotRevision++;
        driverRevision = Math.max(driverRevision + 1, target.snapshotRevision);
        return driverRevision;
      },
    };
    const ctx: BrowserRunContext = { profile: TEST_PROFILE };

    const backRes = await executeBrowserTabs(pageDeps, sess, { action: 'back' }, ctx);
    assert.equal(backRes.revision, 11);
    const forwardRes = await executeBrowserTabs(pageDeps, sess, { action: 'forward' }, ctx);
    assert.equal(forwardRes.revision, 12);
    const reloadRes = await executeBrowserTabs(pageDeps, sess, { action: 'reload' }, ctx);
    assert.equal(reloadRes.revision, 13);
    assert.equal(sess.snapshotRevision, 4);
  });
});
