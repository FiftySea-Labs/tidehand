import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { BrowserContext, Locator, Page } from 'playwright-core';
import { HostError } from '../../../shared/host';
import { ScriptedDocumentGuard, SecretTaintTracker } from '../safety';
import type { BrowserRunContext, ResolvedBrowserProfile } from '../types';
import { inspectBrowserToolSensitivity, type BrowserSensitivityDeps } from './sensitivity';
import type { ProfileRuntimeSession } from './session-types';

const TEST_PROFILE: ResolvedBrowserProfile = {
  key: 'default',
  name: 'Default',
  color: 'slate',
  partition: 'persist:tidehand-bp-default',
  persistent: true,
  allowedDomains: [],
};

function createStubSession(
  url = 'https://example.com/login',
  snapshotRevision = 3,
): {
  sess: ProfileRuntimeSession;
  page: Page;
} {
  const page = {
    url: () => url,
    isClosed: () => false,
    evaluate: async () => ({ hasVisiblePasswordInput: false, hasVisiblePaymentInput: false }),
  } as unknown as Page;
  const sess: ProfileRuntimeSession = {
    profile: TEST_PROFILE,
    context: {} as BrowserContext,
    pagesById: new Map([['tab_1', page]]),
    idByPage: new WeakMap([[page, 'tab_1']]),
    activeTabId: 'tab_1',
    snapshotRevision,
    consoleByTab: new Map(),
    networkByTab: new Map(),
    recentDialogs: [],
    recentDownloads: [],
    activeDownloads: 0,
    closed: false,
  };
  return { sess, page };
}

function createDeps(overrides?: Partial<BrowserSensitivityDeps>): {
  deps: BrowserSensitivityDeps;
  sess: ProfileRuntimeSession;
  taint: SecretTaintTracker;
  scriptedGuard: ScriptedDocumentGuard;
  ctx: BrowserRunContext;
} {
  const { sess, page } = createStubSession();
  const taint = new SecretTaintTracker();
  const scriptedGuard = new ScriptedDocumentGuard();
  const sessions = new Map<string, ProfileRuntimeSession>([[TEST_PROFILE.key, sess]]);
  const deps: BrowserSensitivityDeps = {
    sessions,
    taint,
    scriptedGuard,
    getSettings: () => ({ enabled: true, headless: true, allowLocalhost: false, allowedDomains: [] }),
    effectiveAllowlist: () => [],
    currentNavGeneration: () => 1,
    ensureSession: async () => sess,
    resolvePage: async () => ({ tabId: 'tab_1', page }),
    resolveLocator: async () => ({ locator: {} as Locator, displayTarget: 'ref:r3:e1' }),
    ...overrides,
  };
  return { deps, sess, taint, scriptedGuard, ctx: { profile: TEST_PROFILE } };
}

describe('inspectBrowserToolSensitivity', () => {
  it('hard-blocks browser_fill_secret when ScriptedDocumentGuard is active on the current navigation generation', async () => {
    const { deps, scriptedGuard, ctx } = createDeps();
    scriptedGuard.mark('tab_1', 1);

    const verdict = await inspectBrowserToolSensitivity(deps, 'browser_fill_secret', { vaultName: 'prod_pw' }, ctx);
    assert.equal(verdict.sensitive, true);
    assert.equal(verdict.requiresApproval, false);
    assert.equal(verdict.hardBlockCode, 'BROWSER_SCRIPTED_PAGE_SECRET_BLOCKED');
    assert.equal(verdict.pageUrl, 'https://example.com/login');
  });

  it('requires approval for browser_fill_secret on a clean document generation', async () => {
    const { deps, ctx } = createDeps();

    const verdict = await inspectBrowserToolSensitivity(deps, 'browser_fill_secret', { vaultName: 'prod_pw' }, ctx);
    assert.equal(verdict.sensitive, true);
    assert.equal(verdict.requiresApproval, true);
    assert.equal(verdict.reason, 'VAULT_SECRET_FILL');
    assert.equal(verdict.hardBlockCode, undefined);
    assert.match(verdict.targetDescription ?? '', /prod_pw/);
  });

  it('hard-blocks browser_run_script when SecretTaintTracker marks the tab origin tainted', async () => {
    const { deps, taint, ctx } = createDeps();
    taint.mark('tab_1', 'https://example.com/login');

    const verdict = await inspectBrowserToolSensitivity(deps, 'browser_run_script', { script: 'return 1;' }, ctx);
    assert.equal(verdict.sensitive, true);
    assert.equal(verdict.requiresApproval, false);
    assert.equal(verdict.hardBlockCode, 'BROWSER_SECRET_TAINT_BLOCKED');
    assert.equal(verdict.pageUrl, 'https://example.com/login');
  });

  it('fails fast with BROWSER_STALE_REF and BROWSER_REF_INVALID before probing browser elements', async () => {
    let ensureCalled = false;
    const { deps, ctx } = createDeps({
      ensureSession: async () => {
        ensureCalled = true;
        throw new Error('should not be called');
      },
    });

    await assert.rejects(
      () => inspectBrowserToolSensitivity(deps, 'browser_click', { ref: 'r2:e5' }, ctx),
      (err: unknown) => err instanceof HostError && err.code === 'BROWSER_STALE_REF',
    );
    await assert.rejects(
      () => inspectBrowserToolSensitivity(deps, 'browser_click', { ref: 'invalid' }, ctx),
      (err: unknown) => err instanceof HostError && err.code === 'BROWSER_REF_INVALID',
    );
    assert.equal(ensureCalled, false);
  });

  it('summarizes uploaded basenames for browser_upload approval without leaking full paths', async () => {
    const { deps, ctx } = createDeps();

    const verdict = await inspectBrowserToolSensitivity(
      deps,
      'browser_upload',
      { paths: ['/tmp/private/report.pdf', '/var/data/invoice.csv'] },
      ctx,
    );
    assert.equal(verdict.requiresApproval, true);
    assert.equal(verdict.reason, 'BROWSER_FILE_UPLOAD');
    assert.equal(verdict.targetDescription, 'Upload report.pdf, invoice.csv');
    assert.equal(verdict.pageUrl, 'https://example.com/login');
  });
});
