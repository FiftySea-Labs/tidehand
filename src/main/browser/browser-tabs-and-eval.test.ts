import assert from 'node:assert/strict';
import test from 'node:test';
import type { Page } from 'playwright-core';
import { HostError } from '../../shared/host';
import { browserTabsSchema } from './browser-tools';
import { executeBrowserTabs, type BrowserPageToolsDeps } from './driver/page-tools';
import { executeBrowserEvaluate, type BrowserSecureToolsDeps } from './driver/secure-tools';
import type { ProfileRuntimeSession } from './driver/session-types';
import { ScriptedDocumentGuard, SecretTaintTracker } from './safety';
import type { BrowserRunContext } from './types';

function makeFakePage(initialUrl = 'https://example.com'): { page: Page; isClosed: () => boolean } {
  let closed = false;
  const fake = {
    url: () => initialUrl,
    title: async () => 'Example',
    isClosed: () => closed,
    close: async () => {
      closed = true;
    },
    bringToFront: async () => {},
    evaluate: async () => {
      throw new Error("SyntaxError: Unexpected token ';'");
    },
  };
  return { page: fake as unknown as Page, isClosed: () => closed };
}

test('AC-6: browser_tabs supports batch tabIds close, deduplicates with tabId, and preserves single-tabId close', async () => {
  // Schema validation accepts batch tabIds and single tabId
  assert.equal(browserTabsSchema.safeParse({ action: 'close', tabIds: ['t1', 't2'] }).success, true);
  assert.equal(browserTabsSchema.safeParse({ action: 'close', tabId: 't1' }).success, true);
  assert.equal(browserTabsSchema.safeParse({ action: 'close', tabIds: [] }).success, false);

  const p1 = makeFakePage('https://a.test');
  const p2 = makeFakePage('https://b.test');
  const p3 = makeFakePage('https://c.test');
  const p4 = makeFakePage('https://d.test');
  const pagesById = new Map<string, Page>([
    ['t1', p1.page],
    ['t2', p2.page],
    ['t3', p3.page],
    ['t4', p4.page],
  ]);
  const sess = {
    pagesById,
    activeTabId: 't1',
  } as unknown as ProfileRuntimeSession;
  const deps = {
    resolvePage: async (_s: ProfileRuntimeSession, requested?: string) => {
      const tid = requested ?? 't4';
      const page = pagesById.get(tid);
      if (!page) throw new HostError('BROWSER_TAB_NOT_FOUND', { tabId: tid });
      return { tabId: tid, page };
    },
  } as unknown as BrowserPageToolsDeps;
  const ctx = {} as BrowserRunContext;

  // Batch close closes t1, t2, t3 in one call and reports missing t_missing + remainingCount=1
  const batchRes = await executeBrowserTabs(
    deps,
    sess,
    { action: 'close', tabId: 't3', tabIds: ['t1', 't2', 't1', 't_missing'] },
    ctx,
  );
  assert.equal(batchRes.closed, true);
  assert.equal(batchRes.action, 'close');
  assert.deepEqual(batchRes.closedTabIds, ['t1', 't2', 't3']);
  assert.deepEqual(batchRes.notFoundTabIds, ['t_missing']);
  assert.equal(batchRes.remainingCount, 1);
  assert.equal(p1.isClosed(), true);
  assert.equal(p2.isClosed(), true);
  assert.equal(p3.isClosed(), true);
  assert.equal(p4.isClosed(), false);

  // Single-tab close retains backward-compatible return shape `{ closed: true, tabId }`
  const singleRes = await executeBrowserTabs(deps, sess, { action: 'close', tabId: 't4' }, ctx);
  assert.deepEqual(singleRes, { closed: true, tabId: 't4' });
  assert.equal(p4.isClosed(), true);
});

test('AC-6: browser_evaluate surfaces structured, actionable BROWSER_ACTION_FAILED on JS syntax/runtime errors', async () => {
  const p1 = makeFakePage('https://example.com');
  const sess = {
    pagesById: new Map<string, Page>([['t1', p1.page]]),
    activeTabId: 't1',
  } as unknown as ProfileRuntimeSession;
  const deps = {
    taint: new SecretTaintTracker(),
    scriptedGuard: new ScriptedDocumentGuard(),
    currentNavGeneration: () => 1,
    resolvePage: async () => ({ tabId: 't1', page: p1.page }),
  } as unknown as BrowserSecureToolsDeps;

  await assert.rejects(
    () => executeBrowserEvaluate(deps, sess, { tabId: 't1', expression: 'window.__x = 1; fetch("/api")' }),
    (err: unknown) => {
      assert.ok(err instanceof HostError);
      assert.equal(err.code, 'BROWSER_ACTION_FAILED');
      assert.equal(err.details?.action, 'evaluate');
      assert.match(String(err.details?.reason ?? ''), /SyntaxError/);
      assert.match(String(err.details?.hint ?? ''), /IIFE/);
      return true;
    },
  );

  // Non-syntax runtime error omits IIFE hint (CR P2-1)
  const runtimeErrPage = {
    url: () => 'https://example.com',
    title: async () => 'Example',
    isClosed: () => false,
    close: async () => {},
    bringToFront: async () => {},
    evaluate: async () => {
      throw new Error('TypeError: Failed to fetch');
    },
  } as unknown as Page;
  const runtimeErrSess = {
    pagesById: new Map<string, Page>([['t2', runtimeErrPage]]),
    activeTabId: 't2',
  } as unknown as ProfileRuntimeSession;
  const runtimeErrDeps = {
    taint: new SecretTaintTracker(),
    scriptedGuard: new ScriptedDocumentGuard(),
    currentNavGeneration: () => 1,
    resolvePage: async () => ({ tabId: 't2', page: runtimeErrPage }),
  } as unknown as BrowserSecureToolsDeps;

  await assert.rejects(
    () => executeBrowserEvaluate(runtimeErrDeps, runtimeErrSess, { tabId: 't2', expression: 'fetch("/api")' }),
    (err: unknown) => {
      assert.ok(err instanceof HostError);
      assert.equal(err.code, 'BROWSER_ACTION_FAILED');
      assert.match(String(err.details?.reason ?? ''), /TypeError/);
      assert.equal(err.details?.hint, undefined);
      return true;
    },
  );
});
