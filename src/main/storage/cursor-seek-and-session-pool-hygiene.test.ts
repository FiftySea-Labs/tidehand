import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { Run } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import {
  EphemeralSessionPool,
  type EphemeralDownloadItemLike,
  type EphemeralSessionLike,
  type EphemeralWebContentsLike,
} from '../browser/ephemeral-session-pool';
import { BrowserLaneManager } from '../browser/lanes';
import {
  clearRunMemoryReads,
  consumeRunMemoryReads,
  recordRunMemoryReads,
} from '../domains/bots/memory-read-collector';
import { createElectronOffscreenRenderer } from '../domains/html-offscreen-renderer';
import { renderPdfPagesToPng } from '../domains/pdf-page-renderer';
import { queryFlowHistory } from './indexed-queries';
import { openWorkspace } from './sqlite';

class FakeSession extends EventEmitter implements EphemeralSessionLike {
  wipeCalls = 0;
  cookiesLeft: unknown[] = [];
  cookies = {
    get: async () => this.cookiesLeft,
    removeAllListeners: () => {},
  };
  async closeAllConnections() {}
  async clearData() {
    this.wipeCalls += 1;
  }
  async clearStorageData() {}
  async clearCache() {}
  async clearCodeCaches() {}
  async clearSharedDictionaryCache() {}
  async clearAuthCache() {}
  async clearHostResolverCache() {}
  setSSLConfig() {}
}

class FakeWebContents extends EventEmitter implements EphemeralWebContentsLike {
  destroyed = false;
  constructor(readonly session: unknown) {
    super();
  }
  isDestroyed() {
    return this.destroyed;
  }
  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.emit('destroyed');
  }
}

class FakeDownloadItem extends EventEmitter implements EphemeralDownloadItemLike {
  finish() {
    this.emit('done');
  }
}

test('EphemeralSessionPool wipes and reuses sessions, defers wipe during active downloads, and discards dirty sessions', async () => {
  const pool = new EphemeralSessionPool<FakeSession>({
    prefix: 'temp:test-pool',
    maxIdle: 2,
    pageCloseWaitMs: 500,
    wipeWaitMs: 1_000,
  });
  let createdCount = 0;
  const factory = {
    fromPartition: () => {
      createdCount += 1;
      return new FakeSession();
    },
  };

  // 1. Acquire, release cleanly, and verify second acquire reuses the exact same session.
  const first = pool.acquire(factory);
  assert.equal(createdCount, 1);
  const wc1 = new FakeWebContents(first.session);
  wc1.destroy();
  const released1 = await pool.release(first.session, {
    closingPages: [wc1],
    getAllWebContents: () => [wc1],
  });
  assert.equal(released1, true);
  assert.equal(first.session.wipeCalls, 1);
  assert.deepEqual(pool.stats(), { inUse: 0, idle: 1 });

  const second = pool.acquire(factory);
  assert.equal(createdCount, 1, 'Expected pool to reuse wiped ephemeral session');
  assert.equal(second.session, first.session);
  assert.equal(second.partition, first.partition);

  // 2. Active download must NOT be aborted on release; wipe runs once download emits `done`.
  const download = new FakeDownloadItem();
  second.session.emit('will-download', { defaultPrevented: false }, download);
  const releasedWhileDownloading = await pool.release(second.session, { getAllWebContents: () => [] });
  assert.equal(releasedWhileDownloading, false);
  assert.equal(second.session.wipeCalls, 1, 'Must defer full wipe until active download completes');
  assert.deepEqual(pool.stats(), { inUse: 1, idle: 0 });

  download.finish();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(second.session.wipeCalls, 2);
  assert.deepEqual(pool.stats(), { inUse: 0, idle: 1 });

  // 3. Session with stubborn remaining cookies is discarded instead of returned to idle pool.
  const third = pool.acquire(factory);
  third.session.cookiesLeft = [{ name: 'sid' }];
  const releasedDirty = await pool.release(third.session, { getAllWebContents: () => [] });
  assert.equal(releasedDirty, false);
  assert.deepEqual(pool.stats(), { inUse: 0, idle: 0 });
});

test('SQLite queryFlowHistory uses row-value cursor seek on idx_records_runs_executor_created_id with zero TEMP B-TREE', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-p01-sqlite-seek-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = openWorkspace(dir);
  t.after(() => store.close());

  assert.equal(
    (store.db!.prepare('PRAGMA user_version').get() as { user_version: number }).user_version,
    24,
    'expected Migration 24 schema version for idx_records_runs_executor_created_id',
  );

  const makeFlowRun = (id: string, createdAt: number, flowId = 'flow-1'): Run => ({
    id,
    status: 'succeeded',
    lastSeq: 1,
    createdAt,
    text: `run ${id}`,
    request: {
      requestId: id,
      trigger: 'flow_manual',
      executor: { kind: 'flow', id: flowId },
      target: { flowId },
      input: {},
    },
  });

  // Include same-millisecond timestamp ties to verify exact `(createdAt, id)` ordering & paging.
  const seeded = [
    makeFlowRun('run-a', 1000),
    makeFlowRun('run-b', 2000),
    makeFlowRun('run-c', 2000),
    makeFlowRun('run-d', 2000),
    makeFlowRun('run-e', 3000),
    makeFlowRun('run-other', 2500, 'flow-2'),
  ];
  for (const run of seeded) {
    store.put(STORE_TABLES.runs, run);
  }

  const page1 = queryFlowHistory(store, 'flow-1', undefined, 2);
  assert.deepEqual(
    page1.map((r) => r.id),
    ['run-e', 'run-d'],
  );
  const page2 = queryFlowHistory(store, 'flow-1', page1[page1.length - 1], 2);
  assert.deepEqual(
    page2.map((r) => r.id),
    ['run-c', 'run-b'],
  );
  const page3 = queryFlowHistory(store, 'flow-1', page2[page2.length - 1], 2);
  assert.deepEqual(
    page3.map((r) => r.id),
    ['run-a'],
  );
  const page4 = queryFlowHistory(store, 'flow-1', page3[page3.length - 1], 2);
  assert.deepEqual(page4, []);

  // Verify EXPLAIN QUERY PLAN uses the composite index with range seek and no TEMP B-TREE / MULTI-INDEX OR.
  const planRows = store
    .db!.prepare(
      `EXPLAIN QUERY PLAN
       SELECT body FROM records
       WHERE scope = 'runs'
         AND json_extract(body, '$.request.executor.kind') = 'flow'
         AND json_extract(body, '$.request.executor.id') = ?
         AND COALESCE(json_extract(body, '$.request.trigger'), '') != ?
         AND COALESCE(json_extract(body, '$.request.trigger'), '') != ?
         AND json_extract(body, '$.createdAt') <= ?
         AND (json_extract(body, '$.createdAt'), id) < (?, ?)
       ORDER BY json_extract(body, '$.createdAt') DESC, id DESC
       LIMIT ?`,
    )
    .all('flow-1', 'flow_retrospective', 'flow_builder', 2000, 2000, 'run-d', 2) as Array<{ detail: string }>;
  const details = planRows.map((row) => row.detail).join('\n');
  assert.match(details, /idx_records_runs_executor_created_id/);
  assert.doesNotMatch(details, /TEMP B-TREE/i);
  assert.doesNotMatch(details, /MULTI-INDEX OR/i);
});

test('memory-read-collector bounds tracked run entries to prevent leaks from unsettled runs', () => {
  const prefix = `p01-cap-run-${Date.now()}`;
  for (let i = 0; i < 530; i += 1) {
    recordRunMemoryReads(`${prefix}-${i}`, [
      { memoryId: `m-${i}`, preview: `Memory ${i}`, tier: 'essential', source: 'search' },
    ]);
  }
  // Oldest entries beyond 512 cap were evicted cleanly; newest remain intact.
  assert.deepEqual(consumeRunMemoryReads(`${prefix}-0`), []);
  const latest = consumeRunMemoryReads(`${prefix}-529`);
  assert.equal(latest.length, 1);
  assert.equal(latest[0]?.memoryId, 'm-529');
  for (let i = 0; i < 530; i += 1) clearRunMemoryReads(`${prefix}-${i}`);
});

test('P1-1: EphemeralSessionPool guards duplicate release, auto-retries when open pages destroy, cleans timeout listeners, and BrowserLaneManager.clearProfile cleans idle state', async () => {
  const pool = new EphemeralSessionPool<FakeSession>({
    prefix: 'temp:p1-1-test',
    maxIdle: 2,
    pageCloseWaitMs: 25,
    wipeWaitMs: 1_000,
  });
  let created = 0;
  const factory = {
    fromPartition: () => {
      created += 1;
      return new FakeSession();
    },
  };

  // 1. Timeout waiting on a stubborn closingPage must detach the 'destroyed' listener (no listener leak),
  //    and attaching the one-shot watcher on remaining openPages must auto-return the slot once destroyed.
  const lease1 = pool.acquire(factory);
  assert.equal(created, 1);
  const lingeringPage = new FakeWebContents(lease1.session);

  // Concurrent duplicate release calls share one in-flight release.
  const [r1, r2] = await Promise.all([
    pool.release(lease1.session, {
      closingPages: [lingeringPage],
      getAllWebContents: () => [lingeringPage],
    }),
    pool.release(lease1.session, {
      closingPages: [lingeringPage],
      getAllWebContents: () => [lingeringPage],
    }),
  ]);
  assert.equal(r1, false);
  assert.equal(r2, false);
  assert.deepEqual(pool.stats(), { inUse: 1, idle: 0 });
  // Exactly 1 watcher listener attached for auto-retry (not 2+ from timeout leak or duplicate release).
  assert.equal(lingeringPage.listenerCount('destroyed'), 1);

  // Once the open page destroys, the pool automatically retries wipe and returns the slot to idle.
  lingeringPage.destroy();
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(lingeringPage.listenerCount('destroyed'), 0);
  assert.equal(lease1.session.wipeCalls, 1);
  assert.deepEqual(pool.stats(), { inUse: 0, idle: 1 });

  // Second acquire reuses the auto-returned session; duplicate release after already idle is a safe no-op.
  const lease2 = pool.acquire(factory);
  assert.equal(created, 1);
  assert.equal(lease2.session, lease1.session);
  const releasedAgain = await pool.release(lease2.session, { getAllWebContents: () => [] });
  assert.equal(releasedAgain, true);
  assert.equal(await pool.release(lease2.session, { getAllWebContents: () => [] }), false);

  // BrowserLaneManager.clearProfile removes per-profile takeover state cleanly.
  const lanes = new BrowserLaneManager();
  lanes.setTakeover('ephemeral:run-1', true, { by: 'user' });
  assert.equal(lanes.getTakeover('ephemeral:run-1').active, true);
  lanes.clearProfile('ephemeral:run-1');
  assert.equal(lanes.getTakeover('ephemeral:run-1').active, false);
});

test('P0-1: html-offscreen-renderer and pdf-page-renderer survive BrowserWindow.webContents throwing after destroy without leaking session or tempDir', async (t) => {
  const createdPartitions: string[] = [];
  const sessionsByPartition = new Map<string, FakeSession & { webRequest: unknown }>();
  const allWebContents: FakeWebContents[] = [];
  const observedTempDirs: string[] = [];

  class ThrowingAfterDestroyBrowserWindow {
    private destroyed = false;
    private readonly wc: FakeWebContents & {
      setWindowOpenHandler: (fn: unknown) => void;
      setWebRTCIPHandlingPolicy: (p: string) => void;
      executeJavaScriptInIsolatedWorld: (worldId: number, scripts: unknown[]) => Promise<unknown>;
      executeJavaScript: (code: string) => Promise<unknown>;
      printToPDF: () => Promise<Buffer>;
      debugger: { isAttached: () => boolean; detach: () => void };
    };

    constructor(opts: { webPreferences?: { partition?: string } }) {
      const ses = sessionsByPartition.get(opts.webPreferences?.partition ?? '');
      const wc = Object.assign(new FakeWebContents(ses), {
        setWindowOpenHandler: () => {},
        setWebRTCIPHandlingPolicy: () => {},
        executeJavaScriptInIsolatedWorld: async () => true,
        executeJavaScript: async (code: string) => {
          if (code.includes('__pdfRendererReady')) return true;
          // Minimal valid 1x1 PNG data URL.
          const oneByOnePng =
            'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
          return [{ page: 1, width: 1, height: 1, dataUrl: `data:image/png;base64,${oneByOnePng}` }];
        },
        printToPDF: async () => Buffer.from('%PDF-1.4\n%%EOF\n'),
        debugger: { isAttached: () => false, detach: () => {} },
      });
      this.wc = wc;
      allWebContents.push(wc);
    }

    get webContents() {
      if (this.destroyed) {
        throw new TypeError('Object has been destroyed');
      }
      return this.wc;
    }

    isDestroyed() {
      return this.destroyed;
    }

    async loadURL(url: string) {
      const m = /^file:\/\/(.+)\/(?:index|render)\.html$/u.exec(url);
      if (m?.[1]) observedTempDirs.push(m[1]);
    }

    destroy() {
      if (this.destroyed) return;
      this.destroyed = true;
      this.wc.destroy();
    }
  }

  const fakeElectron = {
    BrowserWindow: ThrowingAfterDestroyBrowserWindow,
    session: {
      fromPartition: (partition: string) => {
        createdPartitions.push(partition);
        let ses = sessionsByPartition.get(partition);
        if (!ses) {
          ses = Object.assign(new FakeSession(), {
            setPermissionRequestHandler: () => {},
            setPermissionCheckHandler: () => {},
            webRequest: {
              onBeforeRequest: () => {},
              onHeadersReceived: () => {},
            },
          });
          sessionsByPartition.set(partition, ses);
        }
        return ses;
      },
    },
    webContents: {
      getAllWebContents: () => allWebContents,
    },
  } as unknown as typeof import('electron');

  // 1. HTML offscreen renderer: run twice and verify no crash, tempDir cleaned, and session reused!
  const renderer = createElectronOffscreenRenderer(() => fakeElectron);
  const pdf1 = await renderer.renderHtmlToPdf({ html: '<html><body><h1>One</h1></body></html>' });
  assert.ok(pdf1.toString('latin1').startsWith('%PDF-'));
  await new Promise((r) => setTimeout(r, 20));
  const pdf2 = await renderer.renderHtmlToPdf({ html: '<html><body><h1>Two</h1></body></html>' });
  assert.ok(pdf2.toString('latin1').startsWith('%PDF-'));
  await new Promise((r) => setTimeout(r, 20));

  const htmlPartitions = createdPartitions.filter((p) => p.startsWith('temp:th-offscreen'));
  assert.equal(htmlPartitions.length, 1, 'HTML offscreen renderer must release & reuse its pooled session');
  for (const dir of observedTempDirs) {
    assert.equal(existsSync(dir), false, `Expected tempDir ${dir} to be cleaned up`);
  }

  // 2. PDF page renderer: run twice with a dummy PDF file and verify no crash, tempDir cleaned, and session reused!
  const pdfFixtureDir = mkdtempSync(join(tmpdir(), 'tidehand-p01-pdf-fixture-'));
  t.after(() => rmSync(pdfFixtureDir, { recursive: true, force: true }));
  const pdfFixturePath = join(pdfFixtureDir, 'sample.pdf');
  writeFileSync(pdfFixturePath, Buffer.from('%PDF-1.4\n%%EOF\n'));

  observedTempDirs.length = 0;
  const res1 = await renderPdfPagesToPng(pdfFixturePath, [1], {
    disablePdftoppm: true,
    loadElectronRuntime: () => fakeElectron,
  });
  assert.equal(res1.pages.length, 1);
  assert.equal(res1.pages[0]?.engine, 'electron-pdfjs');
  await new Promise((r) => setTimeout(r, 20));

  const res2 = await renderPdfPagesToPng(pdfFixturePath, [1], {
    disablePdftoppm: true,
    loadElectronRuntime: () => fakeElectron,
  });
  assert.equal(res2.pages.length, 1);
  await new Promise((r) => setTimeout(r, 20));

  const pdfPartitions = createdPartitions.filter((p) => p.startsWith('temp:th-pdf-render'));
  assert.equal(pdfPartitions.length, 1, 'PDF page renderer must release & reuse its pooled session');
  for (const dir of observedTempDirs) {
    assert.equal(existsSync(dir), false, `Expected PDF tempDir ${dir} to be cleaned up`);
  }
  assert.ok(readdirSync(pdfFixtureDir).includes('sample.pdf'));
});
