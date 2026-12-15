import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildMermaidCacheKey,
  createMermaidDiagramStore,
  MERMAID_BOOT_TIMEOUT_MS,
  MERMAID_LRU_CACHE_LIMIT,
  type MermaidStoreClock,
} from './mermaidDiagramStore';
import { MERMAID_IDLE_UNMOUNT_MS, MERMAID_JOB_TIMEOUT_MS, MERMAID_MAX_SOURCE_BYTES } from './mermaidWebViewHtml';

const VALID_PNG =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

function createFakeClock() {
  let now = 0;
  let nextId = 1;
  const timers = new Map<number, { due: number; fn: () => void }>();

  const clock: MermaidStoreClock = {
    setTimeout(fn, ms) {
      const id = nextId++;
      timers.set(id, { due: now + ms, fn });
      return id as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimeout(id) {
      timers.delete(id as unknown as number);
    },
  };

  return {
    clock,
    advance(ms: number) {
      const target = now + ms;
      while (true) {
        let earliestId: number | null = null;
        let earliestDue = Infinity;
        for (const [id, entry] of timers) {
          if (entry.due <= target && entry.due < earliestDue) {
            earliestDue = entry.due;
            earliestId = id;
          }
        }
        if (earliestId === null) break;
        const entry = timers.get(earliestId)!;
        timers.delete(earliestId);
        now = entry.due;
        entry.fn();
      }
      now = target;
    },
    pendingTimers() {
      return timers.size;
    },
  };
}

describe('mermaidDiagramStore (offscreen serial queue, LRU, crash retry, 60s idle unmount)', () => {
  it('mounts lazily only when queue is non-empty, runs FIFO serially, deduplicates keys, and unmounts after 60s idle', async () => {
    const fake = createFakeClock();
    const store = createMermaidDiagramStore({ clock: fake.clock });

    // Initially unmounted.
    assert.equal(store.getHostSnapshot().hostMounted, false);
    assert.equal(store.getHostSnapshot().activeJob, null);

    // Enqueue two distinct diagrams plus a duplicate of the first.
    const p1a = store.requestRender('erDiagram\nUSER ||--o{ ORDER : places', 'light', '#F5F3F0');
    const p1b = store.requestRender('erDiagram\nUSER ||--o{ ORDER : places', 'light', '#F5F3F0');
    const p2 = store.requestRender('classDiagram\nAnimal <|-- Duck', 'light', '#F5F3F0');

    // Host mounts lazily, awaiting mermaid-ready before dispatching activeJob.
    assert.equal(store.getHostSnapshot().hostMounted, true);
    assert.equal(store.getHostSnapshot().hostReady, false);
    assert.equal(store.getHostSnapshot().activeJob, null);
    assert.equal(store.getHostSnapshot().pendingCount, 2);

    // Host signals ready -> first job becomes active.
    store.handleHostMessage({ type: 'mermaid-ready' });
    const job1 = store.getHostSnapshot().activeJob;
    assert.ok(job1);
    assert.ok(job1.source.startsWith('erDiagram'));

    // Complete job1 -> both p1a and p1b resolve, and job2 immediately becomes active.
    store.handleHostMessage({
      type: 'mermaid-result',
      jobId: job1.jobId,
      ok: true,
      dataUrl: VALID_PNG,
      width: 600,
      height: 400,
      usedRepair: false,
    });
    const [r1a, r1b] = await Promise.all([p1a, p1b]);
    assert.equal(r1a.status, 'ready');
    assert.equal(r1b.status, 'ready');

    const job2 = store.getHostSnapshot().activeJob;
    assert.ok(job2);
    assert.ok(job2.source.startsWith('classDiagram'));

    // Complete job2 -> queue empty, host stays warm until 60s idle.
    store.handleHostMessage({
      type: 'mermaid-result',
      jobId: job2.jobId,
      ok: true,
      dataUrl: VALID_PNG,
      width: 500,
      height: 300,
      usedRepair: false,
    });
    const r2 = await p2;
    assert.equal(r2.status, 'ready');
    assert.equal(store.getHostSnapshot().activeJob, null);
    assert.equal(store.getHostSnapshot().hostMounted, true);

    // At 59.9s still mounted; at 60s automatically unmounts!
    fake.advance(MERMAID_IDLE_UNMOUNT_MS - 100);
    assert.equal(store.getHostSnapshot().hostMounted, true);
    fake.advance(100);
    assert.equal(store.getHostSnapshot().hostMounted, false);

    // Cache hit resolves synchronously without remounting the offscreen WebView!
    const cachedHit = await store.requestRender('erDiagram\nUSER ||--o{ ORDER : places', 'light', '#F5F3F0');
    assert.equal(cachedHit.status, 'ready');
    assert.equal(store.getHostSnapshot().hostMounted, false);
  });

  it('precomputes repairMermaidSource in job payload and separates light/dark cache keys', async () => {
    const fake = createFakeClock();
    const store = createMermaidDiagramStore({ clock: fake.clock });

    const pLight = store.requestRender('flowchart TD\nA → B', 'light', '#F5F3F0');
    store.handleHostMessage({ type: 'mermaid-ready' });
    const lightJob = store.getHostSnapshot().activeJob;
    assert.ok(lightJob);
    assert.equal(lightJob.repairedSource, 'flowchart TD\nA --> B');

    store.handleHostMessage({
      type: 'mermaid-result',
      jobId: lightJob.jobId,
      ok: true,
      dataUrl: VALID_PNG,
      width: 300,
      height: 200,
      usedRepair: true,
    });
    const resLight = await pLight;
    assert.equal(resLight.status, 'ready');
    if (resLight.status === 'ready') {
      assert.equal(resLight.result.usedRepair, true);
    }

    // Dark theme uses a distinct cache key and triggers a separate render.
    assert.notEqual(
      buildMermaidCacheKey('flowchart TD\nA → B', 'light', '#F5F3F0'),
      buildMermaidCacheKey('flowchart TD\nA → B', 'dark', '#1E1D1C'),
    );
    const pDark = store.requestRender('flowchart TD\nA → B', 'dark', '#1E1D1C');
    const darkJob = store.getHostSnapshot().activeJob;
    assert.ok(darkJob);
    assert.equal(darkJob.themeMode, 'dark');
    store.handleHostMessage({
      type: 'mermaid-result',
      jobId: darkJob.jobId,
      ok: true,
      dataUrl: VALID_PNG,
      width: 300,
      height: 200,
      usedRepair: true,
    });
    assert.equal((await pDark).status, 'ready');
  });

  it('rejects diagrams exceeding 32 KiB without mounting the WebView', async () => {
    const fake = createFakeClock();
    const store = createMermaidDiagramStore({ clock: fake.clock });
    const huge = `flowchart TD\n${'A --> B\n'.repeat(Math.ceil(MERMAID_MAX_SOURCE_BYTES / 6))}`;
    const result = await store.requestRender(huge, 'light');
    assert.deepEqual(result, { status: 'failed', error: 'SOURCE_TOO_LARGE' });
    assert.equal(store.getHostSnapshot().hostMounted, false);
  });

  it('recovers from one WebView crash by remounting and retrying the active job once, then fails gracefully on a second crash', async () => {
    const fake = createFakeClock();
    const store = createMermaidDiagramStore({ clock: fake.clock });

    const p1 = store.requestRender('erDiagram\nA ||--|| B : rel', 'light');
    const p2 = store.requestRender('gantt\ntitle T\nsection S\nA : 2026-01-01, 2d', 'light');
    store.handleHostMessage({ type: 'mermaid-ready' });
    const initialNonce = store.getHostSnapshot().hostMountNonce;
    const firstJobId = store.getHostSnapshot().activeJob?.jobId;
    assert.ok(firstJobId);

    // Crash #1: remounts (nonce + 1) and retries the same job with a fresh jobId once host is ready again.
    store.handleHostCrash();
    assert.equal(store.getHostSnapshot().hostMountNonce, initialNonce + 1);
    assert.equal(store.getHostSnapshot().hostReady, false);
    assert.ok(store.getHostSnapshot().activeJob);
    assert.notEqual(store.getHostSnapshot().activeJob?.jobId, firstJobId);

    store.handleHostMessage({ type: 'mermaid-ready' });
    assert.equal(store.getHostSnapshot().hostReady, true);

    // Crash #2 on the same job: settles p1 as failed and remounts to process p2.
    store.handleHostCrash();
    const r1 = await p1;
    assert.deepEqual(r1, { status: 'failed', error: 'WEBVIEW_RENDER_PROCESS_GONE' });

    store.handleHostMessage({ type: 'mermaid-ready' });
    const job2 = store.getHostSnapshot().activeJob;
    assert.ok(job2);
    assert.ok(job2.source.startsWith('gantt'));
    store.handleHostMessage({
      type: 'mermaid-result',
      jobId: job2.jobId,
      ok: true,
      dataUrl: VALID_PNG,
      width: 760,
      height: 300,
      usedRepair: false,
    });
    assert.equal((await p2).status, 'ready');
  });

  it('enforces 6000ms per-job timeout and advances to subsequent queued diagrams', async () => {
    const fake = createFakeClock();
    const store = createMermaidDiagramStore({ clock: fake.clock });

    const pSlow = store.requestRender('mindmap\n  root((Hang))', 'light');
    const pNext = store.requestRender('classDiagram\nA <|-- B', 'light');
    store.handleHostMessage({ type: 'mermaid-ready' });
    const nonceBefore = store.getHostSnapshot().hostMountNonce;

    fake.advance(MERMAID_JOB_TIMEOUT_MS);
    const slowRes = await pSlow;
    assert.deepEqual(slowRes, { status: 'failed', error: 'MERMAID_RENDER_TIMEOUT' });
    assert.equal(store.getHostSnapshot().hostMountNonce, nonceBefore + 1);

    // After host remounts ready, pNext runs and succeeds.
    store.handleHostMessage({ type: 'mermaid-ready' });
    const nextJob = store.getHostSnapshot().activeJob;
    assert.ok(nextJob);
    store.handleHostMessage({
      type: 'mermaid-result',
      jobId: nextJob.jobId,
      ok: true,
      dataUrl: VALID_PNG,
      width: 400,
      height: 250,
      usedRepair: false,
    });
    assert.equal((await pNext).status, 'ready');
  });

  it('caps the LRU cache at 32 entries and evicts the least-recently-used entry', async () => {
    const fake = createFakeClock();
    const store = createMermaidDiagramStore({ clock: fake.clock });

    const firstSource = 'erDiagram\nE0 ||--|| E1 : r0';
    for (let i = 0; i < MERMAID_LRU_CACHE_LIMIT + 3; i += 1) {
      const src = i === 0 ? firstSource : `erDiagram\nE${i} ||--|| E${i + 1} : r${i}`;
      const p = store.requestRender(src, 'light', '#F5F3F0');
      if (!store.getHostSnapshot().hostReady) {
        store.handleHostMessage({ type: 'mermaid-ready' });
      }
      const active = store.getHostSnapshot().activeJob!;
      store.handleHostMessage({
        type: 'mermaid-result',
        jobId: active.jobId,
        ok: true,
        dataUrl: VALID_PNG,
        width: 300,
        height: 200,
        usedRepair: false,
      });
      await p;
    }

    assert.equal(store.getCacheSizeForTest(), MERMAID_LRU_CACHE_LIMIT);
    const firstKey = buildMermaidCacheKey(firstSource, 'light', '#F5F3F0');
    assert.equal(store.getCacheEntry(firstKey), undefined);
  });

  it('unmounts crashed host when queue drains after retry exhaustion so subsequent requests mount fresh without deadlocking', async () => {
    const fake = createFakeClock();
    const store = createMermaidDiagramStore({ clock: fake.clock });

    const p1 = store.requestRender('erDiagram\nDEADLOCK ||--|| TEST : crash', 'light');
    store.handleHostMessage({ type: 'mermaid-ready' });
    const nonceBefore = store.getHostSnapshot().hostMountNonce;

    // Crash #1 retries once.
    store.handleHostCrash();
    store.handleHostMessage({ type: 'mermaid-ready' });

    // Crash #2 exhausts retries while queue is empty -> MUST unmount and bump nonce!
    store.handleHostCrash();
    assert.deepEqual(await p1, { status: 'failed', error: 'WEBVIEW_RENDER_PROCESS_GONE' });
    const afterCrash = store.getHostSnapshot();
    assert.equal(afterCrash.hostMounted, false);
    assert.equal(afterCrash.hostReady, false);
    assert.ok(afterCrash.hostMountNonce > nonceBefore);

    // Subsequent request immediately mounts a fresh WebView and succeeds.
    const p2 = store.requestRender('classDiagram\nFresh <|-- Recovery', 'light');
    assert.equal(store.getHostSnapshot().hostMounted, true);
    assert.equal(store.getHostSnapshot().hostReady, false);
    store.handleHostMessage({ type: 'mermaid-ready' });
    const job2 = store.getHostSnapshot().activeJob;
    assert.ok(job2);
    store.handleHostMessage({
      type: 'mermaid-result',
      jobId: job2.jobId,
      ok: true,
      dataUrl: VALID_PNG,
      width: 400,
      height: 240,
      usedRepair: false,
    });
    assert.equal((await p2).status, 'ready');
  });

  it('caps boot crash loops (max 1 retry) and enforces 8000ms boot timeout when mermaid-ready never arrives', async () => {
    const fake = createFakeClock();
    const store = createMermaidDiagramStore({ clock: fake.clock });

    // 1. Boot crash loop cap: first boot crash remounts once; second boot crash fails cleanly.
    const pCrashLoop = store.requestRender('erDiagram\nBOOT ||--|| CRASH : loop', 'light');
    const initialNonce = store.getHostSnapshot().hostMountNonce;
    store.handleHostCrash();
    assert.equal(store.getHostSnapshot().hostMounted, true);
    assert.equal(store.getHostSnapshot().hostMountNonce, initialNonce + 1);

    store.handleHostCrash();
    assert.deepEqual(await pCrashLoop, { status: 'failed', error: 'WEBVIEW_BOOT_CRASH_LOOP' });
    assert.equal(store.getHostSnapshot().hostMounted, false);

    // 2. Boot timeout: hung WebView that never emits mermaid-ready fails after MERMAID_BOOT_TIMEOUT_MS.
    const pBootTimeout = store.requestRender('erDiagram\nBOOT ||--|| HANG : timeout', 'light');
    assert.equal(store.getHostSnapshot().hostMounted, true);
    fake.advance(MERMAID_BOOT_TIMEOUT_MS - 10);
    assert.equal(store.getHostSnapshot().hostMounted, true);
    fake.advance(10);
    assert.deepEqual(await pBootTimeout, { status: 'failed', error: 'MERMAID_HOST_BOOT_TIMEOUT' });
    assert.equal(store.getHostSnapshot().hostMounted, false);
  });

  it('recovers cleanly after handleHostDetached (Android background slot release) without firing into an uninitialized WebView', async () => {
    const fake = createFakeClock();
    const store = createMermaidDiagramStore({ clock: fake.clock });

    const p1 = store.requestRender('erDiagram\nBG ||--|| FG : slot', 'light');
    store.handleHostMessage({ type: 'mermaid-ready' });
    const jobBeforeDetach = store.getHostSnapshot().activeJob;
    assert.ok(jobBeforeDetach);

    // Android backgrounds app -> SandboxedWebView releases slot -> handleHostDetached().
    store.handleHostDetached();
    const detachedSnap = store.getHostSnapshot();
    assert.equal(detachedSnap.hostReady, false);
    assert.equal(detachedSnap.activeJob, null);
    assert.equal(detachedSnap.pendingCount, 1);

    // Returning to foreground remounts inner WebView and emits mermaid-ready -> job re-dispatches and succeeds.
    store.handleHostMessage({ type: 'mermaid-ready' });
    const jobAfterResume = store.getHostSnapshot().activeJob;
    assert.ok(jobAfterResume);
    assert.notEqual(jobAfterResume.jobId, jobBeforeDetach.jobId);
    store.handleHostMessage({
      type: 'mermaid-result',
      jobId: jobAfterResume.jobId,
      ok: true,
      dataUrl: VALID_PNG,
      width: 500,
      height: 300,
      usedRepair: false,
    });
    assert.equal((await p1).status, 'ready');

    // Detaching while idle unmounts the host cleanly.
    store.handleHostDetached();
    assert.equal(store.getHostSnapshot().hostMounted, false);
    assert.equal(store.getHostSnapshot().hostReady, false);
  });

  it('does not arm bootTimer while WebView slots are unavailable and treats MERMAID_HOST_BOOT_TIMEOUT as transient', async () => {
    const fake = createFakeClock();
    const store = createMermaidDiagramStore({ clock: fake.clock });

    // 1. Slot unavailable (e.g. Android backgrounded or 3 modals active): bootTimer must not fire!
    store.handleHostSlotAvailability(false);
    const src1 = 'erDiagram\nSLOT ||--|| WAIT : paused';
    const pWait = store.requestRender(src1, 'light', '#F5F3F0');
    assert.equal(store.getHostSnapshot().hostMounted, true);
    assert.equal(store.getHostSnapshot().pendingCount, 1);

    fake.advance(MERMAID_BOOT_TIMEOUT_MS * 3);
    assert.equal(store.getHostSnapshot().hostMounted, true);
    assert.equal(store.getEntryState(src1, 'light', '#F5F3F0').status, 'pending');

    // Slot becomes available again -> boot timer arms, mermaid-ready arrives, render succeeds.
    store.handleHostSlotAvailability(true);
    store.handleHostMessage({ type: 'mermaid-ready' });
    const job1 = store.getHostSnapshot().activeJob;
    assert.ok(job1);
    store.handleHostMessage({
      type: 'mermaid-result',
      jobId: job1.jobId,
      ok: true,
      dataUrl: VALID_PNG,
      width: 480,
      height: 260,
      usedRepair: false,
    });
    assert.equal((await pWait).status, 'ready');

    // Unmount idle host, then trigger a real MERMAID_HOST_BOOT_TIMEOUT on a new diagram.
    fake.advance(MERMAID_IDLE_UNMOUNT_MS);
    assert.equal(store.getHostSnapshot().hostMounted, false);

    const src2 = 'erDiagram\nTRANSIENT ||--|| RETRY : boot';
    const pTimeout = store.requestRender(src2, 'light', '#F5F3F0');
    fake.advance(MERMAID_BOOT_TIMEOUT_MS);
    assert.deepEqual(await pTimeout, { status: 'failed', error: 'MERMAID_HOST_BOOT_TIMEOUT' });

    // Must NOT be poisoned in failedCache: getEntryState returns idle and retrying succeeds cleanly!
    assert.deepEqual(store.getEntryState(src2, 'light', '#F5F3F0'), { status: 'idle' });

    const pRetry = store.requestRender(src2, 'light', '#F5F3F0');
    assert.equal(store.getHostSnapshot().hostMounted, true);
    store.handleHostMessage({ type: 'mermaid-ready' });
    const job2 = store.getHostSnapshot().activeJob;
    assert.ok(job2);
    store.handleHostMessage({
      type: 'mermaid-result',
      jobId: job2.jobId,
      ok: true,
      dataUrl: VALID_PNG,
      width: 520,
      height: 280,
      usedRepair: false,
    });
    assert.equal((await pRetry).status, 'ready');
  });
});
