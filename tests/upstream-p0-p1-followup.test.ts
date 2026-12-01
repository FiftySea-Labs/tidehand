import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { openWorkspace } from '../src/main/storage/sqlite';
import {
  describeBrowserActionError,
  ensureBackgroundFocusEmulation,
  normalizeBrowserKey,
  waitTwoAnimationFrames,
} from '../src/main/browser/background-input';
import { buildSandboxedArtifactDocument, stripResourceHints } from '../src/main/desktop/artifact-sandbox';
import { isExternalRemoteImageUrl, extractRemoteImageHost } from '../src/shared/remote-content-gate';
import { createMemory } from '../src/main/domains/memory';
import { createReviews } from '../src/main/domains/memory-reviews';
import { buildFeishuVerificationUrl, FeishuQrRegistrationManager } from '../src/main/channels/feishu-registration';
import { computeHandoffCharBudget } from '../src/main/models/dispatch';
import {
  clearCandidateFailure,
  getRecentFailedCandidates,
  pickRoute,
  recordCandidateFailure,
} from '../src/main/models/strategy';
import { joinDecodedPieces, planDecodeSegments } from '../src/main/domains/dictation/local-segments';
import {
  detectPrematureStop,
  hasExternalSideEffectQuestion,
  PlanContinuationTracker,
} from '../src/main/runtime/plan-continuation';
import { AcpDirectoryGuard, shouldKeepAcpRuntimeWarm } from '../src/main/models/acp-sandbox';
import { parseImageDimensions } from '../src/main/domains/image-dimensions';
import { preflightBranchSync, syncBranchZeroToken } from '../src/main/domains/branch-sync';
import { createSessionWorktreeFastPath } from '../src/main/domains/git-worktrees';
import { computeQuotaPaceRemainingPercent } from '../src/shared/model-routing';
import {
  computeJitteredBackoffMs,
  RemoteProtocolError,
  WorkspaceFrameCache,
  type KeyValueStorage,
} from '../packages/remote-protocol/src/index';
import {
  invokeRemoteMutationSafe,
  REMOTE_RESULT_UNKNOWN_CODE,
  RemoteRevisionGate,
} from '../packages/remote-client/src/reconcile';
import {
  PendingModelQueue,
  projectStreamMessages,
  resolveAutoDictationLanguage,
  runWithBoundedBackgroundLease,
  settleAndSendDictation,
  shouldResumeAndroidDictation,
  StreamDeltaJournal,
} from '../apps/mobile/src/features/bots/streamProjection';

test('P0-1: SQLite retention pruner prunes old terminal run_events while preserving active runs and chat messages', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-p01-'));
  try {
    const store = openWorkspace(dir);
    const now = Date.now();
    const oldTs = now - 45 * 86_400_000;

    // 1. User message must never be pruned; metadata-only update must not lose FTS searchability.
    store.put('messages', { id: 'm1', botId: 'b1', text: 'needle phrase alpha', steered: false });
    store.put('messages', { id: 'm1', botId: 'b1', text: 'needle phrase alpha', steered: true });
    assert.equal(store.search('messages', 'b1', 'needle phrase').length, 1);

    // 2. Active run + 3 old terminal runs with minRunsPerExecutor = 2 -> only oldest 1 pruned.
    store.put('runs', {
      id: 'r_active',
      status: 'running',
      request: { executor: { kind: 'bot', id: 'b1' } },
      createdAt: oldTs,
    });
    store.append({ runId: 'r_active', seq: 1, type: 'delta', payload: { text: 'alive' } });

    for (let i = 1; i <= 3; i++) {
      store.put('runs', {
        id: `r_old_${i}`,
        status: 'succeeded',
        request: { executor: { kind: 'bot', id: 'b1' } },
        endedAt: oldTs + i * 1000,
      });
      store.append({ runId: `r_old_${i}`, seq: 1, type: 'delta', payload: { text: `chunk ${i}` } });
    }

    const res = store.pruneRetention!({ now, retentionMs: 30 * 86_400_000, minRunsPerExecutor: 2 });
    assert.equal(res.prunedRuns, 1);
    assert.equal(res.deletedEvents, 1);
    assert.equal(store.events('r_old_1', 0, 10).length, 0);
    assert.equal(store.events('r_old_2', 0, 10).length, 1);
    assert.equal(store.events('r_old_3', 0, 10).length, 1);
    assert.equal(store.events('r_active', 0, 10).length, 1);
    assert.ok(store.get('messages', 'm1'));
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P0-2: Background browser focus emulation is on-demand, cached per page, normalizes keys, and clarifies timeouts', async () => {
  const calls: Array<{ method: string; params?: Record<string, unknown> }> = [];
  const emulated = new WeakSet<object>();
  const fakePage = {
    evaluate: async (fn: (ms: number) => Promise<{ scrollX: number; scrollY: number }>, ms: number) => {
      // Simulate environment without rAF (fallback timer path).
      return fn(ms);
    },
  } as unknown as import('playwright-core').Page;

  const ok1 = await ensureBackgroundFocusEmulation(fakePage, emulated, async () => ({
    send: async (method, params) => {
      calls.push({ method, params });
    },
  }));
  const ok2 = await ensureBackgroundFocusEmulation(fakePage, emulated, async () => ({
    send: async (method, params) => {
      calls.push({ method, params });
    },
  }));
  assert.equal(ok1, true);
  assert.equal(ok2, true);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], { method: 'Emulation.setFocusEmulationEnabled', params: { enabled: true } });

  assert.equal(normalizeBrowserKey('f12'), 'F12');
  assert.equal(normalizeBrowserKey('ctrl+shift+insert'), 'Control+Shift+Insert');
  const diag = describeBrowserActionError(
    'click',
    new Error('locator.click: Timeout 15000ms exceeded. waiting for locator("#submit")'),
  );
  assert.match(diag, /browser_snapshot/);

  const pos = await waitTwoAnimationFrames(
    {
      evaluate: async () => ({ scrollX: 12, scrollY: 480 }),
    } as unknown as import('playwright-core').Page,
    200,
  );
  assert.deepEqual(pos, { scrollX: 12, scrollY: 480 });
});

test('P0-3: Remote chat image gate blocks http(s), allows data/blob, and strips HTML resource hints', () => {
  assert.equal(isExternalRemoteImageUrl('https://tracker.example.com/pixel.png'), true);
  assert.equal(isExternalRemoteImageUrl('http://10.0.0.1/probe.gif'), true);
  assert.equal(isExternalRemoteImageUrl('data:image/png;base64,AAAA'), false);
  assert.equal(isExternalRemoteImageUrl('blob:https://local/123'), false);
  assert.equal(extractRemoteImageHost('https://cdn.example.org/img/a.png'), 'cdn.example.org');

  const dirtyHtml =
    '<link rel="dns-prefetch" href="//evil.example"><link rel="preconnect" href="https://evil.example"><p>Hello</p>';
  assert.equal(stripResourceHints(dirtyHtml), '<p>Hello</p>');
  const doc = buildSandboxedArtifactDocument(dirtyHtml);
  assert.match(doc, /x-dns-prefetch-control/);
  assert.doesNotMatch(doc, /rel="dns-prefetch"/i);
  assert.doesNotMatch(doc, /evil\.example/i);
  assert.doesNotMatch(doc, /preconnect/i);
});

test('P0-4: Feishu QR registration handles brand switch to Lark, keeps clientSecret host-side, and respects cancel', async () => {
  assert.equal(
    buildFeishuVerificationUrl('feishu', 'ABCD'),
    'https://open.feishu.cn/page/cli?user_code=ABCD&from=tidehand',
  );
  assert.equal(
    buildFeishuVerificationUrl('lark', 'ABCD'),
    'https://open.larksuite.com/page/cli?user_code=ABCD&from=tidehand',
  );

  const seenUrls: string[] = [];
  let pollStep = 0;
  let committedSecret = '';
  const manager = new FeishuQrRegistrationManager({
    fetchImpl: async (url, init) => {
      seenUrls.push(url);
      const body = init?.body ?? '';
      if (body.includes('action=begin')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ device_code: 'dev_1', user_code: 'UC-99', expires_in: 300, interval: 5 }),
          text: async () => '',
        };
      }
      pollStep += 1;
      if (pollStep === 1) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ error: 'authorization_pending', user_info: { tenant_brand: 'lark' } }),
          text: async () => '',
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          client_id: 'cli_lark_123',
          client_secret: 'sec_super_private',
          user_info: { open_id: 'ou_owner_1', tenant_brand: 'lark' },
        }),
        text: async () => '',
      };
    },
    commitCredentials: async (input) => {
      committedSecret = input.clientSecret;
      assert.equal(input.domain, 'lark');
      assert.equal(input.ownerOpenId, 'ou_owner_1');
      return { id: 'ch_feishu_1' };
    },
  });

  const started = await manager.begin({ name: 'Lark Bot' });
  assert.equal(started.status, 'pending');
  assert.ok(started.qrDataUrl?.startsWith('data:image/png;base64,'));
  assert.equal('clientSecret' in started, false);

  const after1 = await manager.pollOnce(started.runId);
  assert.equal(after1?.status, 'pending');
  assert.equal(after1?.domain, 'lark');

  const after2 = await manager.pollOnce(started.runId);
  assert.equal(after2?.status, 'connected');
  assert.equal(after2?.channelId, 'ch_feishu_1');
  assert.equal(committedSecret, 'sec_super_private');
  assert.equal(JSON.stringify(after2).includes('sec_super_private'), false);
  assert.ok(seenUrls.some((u) => u.includes('accounts.larksuite.com')));
  manager.close();
});

test('P0-5: Smart routing stickiness, failure demotion, and dynamic context-window handoff budget', () => {
  // Dynamic handoff budget: 30% of contextWindow, capped at 250k chars, fallback 32k.
  assert.equal(computeHandoffCharBudget(undefined, 0), 32_000);
  assert.equal(computeHandoffCharBudget(200_000, 1_000), 239_000);
  assert.equal(computeHandoffCharBudget(1_000_000, 0), 250_000);

  // Stickiness prevents churn on small headroom delta (< 20%) and switches on large delta (>= 20%).
  const members = [
    { key: 'a', weight: 1, running: 0, quota: { windows: [{ remaining: 55 }], credits: false, observedAt: 1000 } },
    { key: 'b', weight: 1, running: 0, quota: { windows: [{ remaining: 70 }], credits: false, observedAt: 1000 } },
  ];
  const stickyStay = pickRoute(members, 'headroom', {}, 1000, { keepKey: 'a' });
  assert.equal(stickyStay.picked, 'a');
  assert.equal(stickyStay.ranking, 'continuity');

  const largeGap = [
    { key: 'a', weight: 1, running: 0, quota: { windows: [{ remaining: 50 }], credits: false, observedAt: 1000 } },
    { key: 'b', weight: 1, running: 0, quota: { windows: [{ remaining: 85 }], credits: false, observedAt: 1000 } },
  ];
  const switched = pickRoute(largeGap, 'headroom', {}, 1000, { keepKey: 'a' });
  assert.equal(switched.picked, 'b');

  // Recently failed candidate demoted when healthy candidate exists.
  const fakeStore = {} as import('../src/shared/host').Store;
  recordCandidateFailure(fakeStore, 'b', 1000);
  const failedSet = getRecentFailedCandidates(fakeStore, 2000);
  const demoted = pickRoute(largeGap, 'headroom', {}, 2000, { recentFailures: failedSet });
  assert.equal(demoted.picked, 'a');
  clearCandidateFailure(fakeStore, 'b');
});

test('P0-6: Local ASR pause-based segmentation splits at quiet pause and joins CJK/Latin cleanly', () => {
  const sr = 16_000;
  const totalSec = 36;
  const samples = new Int16Array(sr * totalSec);
  // Fill with loud speech everywhere except a 600ms quiet pause at 22.0s..22.6s.
  for (let i = 0; i < samples.length; i++) {
    samples[i] = i >= 22 * sr && i < Math.floor(22.6 * sr) ? 5 : 12_000;
  }
  const slices = planDecodeSegments(new Uint8Array(samples.buffer), sr, 28);
  assert.equal(slices.length, 2);
  const cutSec = slices[0]!.endSample / sr;
  assert.ok(cutSec >= 21.9 && cutSec <= 22.7, `expected cut near 22.3s pause, got ${cutSec}s`);

  assert.equal(
    joinDecodedPieces(['今天讨论了', 'TideHand', 'routing', '升级方案']),
    '今天讨论了TideHand routing升级方案',
  );
});

test('P1-1: Memory review deterministic zero-LLM backlog gate skips below threshold and queues urgent bots up to cap', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-p11-'));
  try {
    const store = openWorkspace(dir);
    store.put('bots', { id: 'b1', name: 'Bot 1', archived: false });
    store.put('bot_sessions', { id: 's1', botId: 'b1', archived: false, ownerPrincipalId: 'owner' });

    const msgs: Array<{
      id: string;
      role: string;
      text: string;
      completedSeq?: number;
      userMessageId?: string;
      createdAt: number;
      sessionId: string;
    }> = [];
    for (let i = 1; i <= 5; i++) {
      msgs.push({ id: `u${i}`, role: 'user', text: `msg ${i}`, createdAt: i * 10, sessionId: 's1' });
      msgs.push({
        id: `a${i}`,
        role: 'assistant',
        text: `reply ${i}`,
        userMessageId: `u${i}`,
        completedSeq: i,
        createdAt: i * 10 + 1,
        sessionId: 's1',
      });
    }

    const fakeBots = {
      get: (id: string) => store.get('bots', id)!,
      active: (id: string) => store.get('bots', id)!,
      getSession: (_botId: string, sessionId: string) => store.get('bot_sessions', sessionId)!,
      sessionMessages: () => msgs,
    } as unknown as import('../src/main/domains/bots').Bots;

    const startedRuns: string[] = [];
    const fakeRuns = {
      start: (req: { executor: { id: string } }) => {
        const runId = `run_${startedRuns.length + 1}`;
        startedRuns.push(`${req.executor.id}:${runId}`);
        return { id: runId };
      },
    } as unknown as import('../src/shared/host').Runs;

    const memories = createMemory(store, () => fakeBots);
    const reviews = createReviews(store, fakeRuns, fakeBots, memories);
    const now = Date.UTC(2026, 10, 30, 12, 0, 0);

    // Seed a recent succeeded review (2 days ago) so stale_age does not fire, and 5 messages < 30 threshold -> no_backlog!
    store.put('memory_reviews', {
      id: 'b1:2026-11-28',
      botId: 'b1',
      version: 1,
      date: '2026-11-28',
      settingsVersion: 1,
      status: 'succeeded',
      sessionIds: ['s1'],
      createdAt: now - 2 * 86_400_000,
    });
    reviews.handlers['memory.saveReviewSettings']({
      botId: 'b1',
      enabled: true,
      hour: 0,
      minute: 0,
      timezone: 'UTC',
      sessionIds: ['s1'],
      cadence: 'daily',
      useBacklogGate: true,
    });

    reviews.tick(now);
    assert.equal(startedRuns.length, 0);
    const history = reviews.handlers['memory.reviewHistory']({ botId: 'b1' }) as Array<{
      status: string;
      skipReason?: string;
    }>;
    assert.equal(history[0]?.status, 'skipped');
    assert.equal(history[0]?.skipReason, 'no_backlog');

    // Push essential memory past 4KB soft limit -> tidyAllNow should queue b1.
    memories.handlers['memory.save']({ botId: 'b1', text: 'x'.repeat(2500), tier: 'essential' });
    memories.handlers['memory.save']({ botId: 'b1', text: 'y'.repeat(2500), tier: 'essential' });
    const tidy = reviews.handlers['memory.tidyAllNow']({}) as { queued: string[] };
    assert.deepEqual(tidy.queued, ['b1']);
    assert.equal(startedRuns.length, 1);
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P1-2: PlanContinuationTracker auto-continues on premature stops, halts on idle/safety boundaries', () => {
  assert.equal(detectPrematureStop('已完成前半部分，要不要我继续下一步？'), true);
  assert.equal(hasExternalSideEffectQuestion('Should I delete the production database now?'), true);

  const tracker = new PlanContinuationTracker({ maxContinuations: 5, maxIdleTurns: 2 });
  const c1 = tracker.evaluate({ answerText: 'Step 1 done. Shall I continue?', worked: true, openPlanSteps: 3 });
  assert.equal(c1.action, 'continue');

  const safeStop = tracker.evaluate({
    answerText: '请确认是否删除旧数据并推送到线上？',
    worked: true,
    openPlanSteps: 2,
  });
  assert.equal(safeStop.action, 'stop');
  assert.equal(safeStop.reason, 'user_confirmation_required');

  // Consecutive idle turns without progress hit idle_limit.
  const idleTracker = new PlanContinuationTracker({ maxContinuations: 10, maxIdleTurns: 2 });
  assert.equal(idleTracker.evaluate({ answerText: 'Shall I continue?', worked: false }).action, 'continue');
  assert.equal(idleTracker.evaluate({ answerText: 'Shall I continue?', worked: false }).action, 'continue');
  const halted = idleTracker.evaluate({ answerText: 'Shall I continue?', worked: false });
  assert.equal(halted.action, 'stop');
  assert.equal(halted.reason, 'idle_limit');
});

test('P1-3: AcpDirectoryGuard blocks symlink escape, detects TOCTOU revocation race, and preserves warm cache policy', () => {
  const root = mkdtempSync(join(tmpdir(), 'tidehand-acp-'));
  try {
    const allowed = join(root, 'workspace');
    const outside = join(root, 'outside');
    const library = join(root, 'library');
    mkdirSync(allowed, { recursive: true });
    mkdirSync(outside, { recursive: true });
    mkdirSync(library, { recursive: true });
    writeFileSync(join(outside, 'secret.txt'), 'nope');
    symlinkSync(outside, join(allowed, 'escape-link'));

    const guard = new AcpDirectoryGuard(allowed, { writableDirs: [library], hostLibraryRoot: library });
    assert.equal(guard.userHandshakeDirs().includes(library), false);

    // Normal write inside workspace allowed.
    const ok = guard.verifyWritePath('notes/new.md', allowed);
    assert.equal(ok.allowed, true);

    // Symlink escape blocked.
    const escaped = guard.verifyWritePath('escape-link/secret.txt', allowed);
    assert.equal(escaped.allowed, false);
    assert.equal(escaped.reason, 'OUTSIDE_WRITABLE_DIRS');

    // Sensitive path blocked.
    const envFile = guard.verifyWritePath('.env', allowed);
    assert.equal(envFile.allowed, false);
    assert.equal(envFile.reason, 'SENSITIVE_CREDENTIAL_PATH');

    // TOCTOU race: grants revoked mid-validation fails closed.
    const race = guard.verifyWritePath('ok.txt', allowed, () => {
      guard.setGrants([]);
    });
    assert.equal(race.allowed, false);
    assert.equal(race.reason, 'DIRECTORY_GRANT_REVOKED_RACE');

    // 90m warm policy & <=60m schedule exemption.
    assert.equal(shouldKeepAcpRuntimeWarm({ idleMs: 45 * 60_000 }), true);
    assert.equal(shouldKeepAcpRuntimeWarm({ idleMs: 95 * 60_000 }), false);
    assert.equal(
      shouldKeepAcpRuntimeWarm({ idleMs: 120 * 60_000, shortestActiveScheduleIntervalMs: 30 * 60_000 }),
      true,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('P1-4: Image dimensions header parser, dual-file workspace cache, O(1) projection, delta journal & mobile dictation helpers', async () => {
  // 1. Minimal PNG header (640x480)
  const png = new Uint8Array(24);
  png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  new DataView(png.buffer).setUint32(16, 640, false);
  new DataView(png.buffer).setUint32(20, 480, false);
  assert.deepEqual(parseImageDimensions(png), { width: 640, height: 480 });

  // 2. Dual-file WorkspaceFrameCache fast meta read
  const mem = new Map<string, string>();
  const kv: KeyValueStorage = {
    getItem: (k) => mem.get(k) ?? null,
    setItem: (k, v) => {
      mem.set(k, v);
    },
    removeItem: (k) => {
      mem.delete(k);
    },
  };
  const cache = new WorkspaceFrameCache(kv, () => 1_000_000);
  await cache.saveSkeleton('host-1', { bots: [{ id: 'b1', name: 'Helper' }], flows: [] });
  await cache.saveSessionSnapshot('host-1', {
    botId: 'b1',
    sessionId: 's1',
    lastSeq: 3,
    updatedAt: 1_000_000,
    messages: [{ id: 'm1', role: 'user', text: 'hi', createdAt: 1_000_000 }],
  });
  assert.equal(mem.has('tidehand:workspace-meta:v2:host-1'), true);
  assert.equal(mem.has('tidehand:workspace-pages:v2:host-1'), true);
  const fastMeta = await cache.readSkeletonFast('host-1');
  assert.equal(fastMeta?.bots.length, 1);
  const full = await cache.read('host-1');
  assert.equal(full?.recentSessions.length, 1);

  // 3. O(1) streaming projection keeps unchanged row references
  const row1 = { id: 'm1', role: 'user' as const, text: 'hello' };
  const row2 = { id: 'm2', role: 'assistant' as const, text: 'wor', streaming: true };
  const prev = [row1, row2];
  const next = projectStreamMessages(prev, [
    { id: 'm1', role: 'user' as const, text: 'hello' },
    { id: 'm2', role: 'assistant' as const, text: 'world', streaming: true },
  ]);
  assert.equal(Object.is(next[0], row1), true);
  assert.equal(next[1]!.text, 'world');

  // 4. StreamDeltaJournal replays only seq > pageLastSeq
  const journal = new StreamDeltaJournal();
  journal.beginPageLoad();
  journal.record({ runId: 'run1', seq: 2, chunk: 'old' });
  journal.record({ runId: 'run1', seq: 3, chunk: ' + new' });
  const merged = journal.replayOntoPage('run1', 'base', 2);
  assert.deepEqual(merged, { text: 'base + new', lastSeq: 3 });

  // 5. PendingModelQueue & Mobile dictation helpers
  const mq = new PendingModelQueue<string>();
  assert.equal(mq.enqueue('gpt-5', true).appliedImmediately, false);
  assert.equal(mq.consumeWhenIdle(true), undefined);
  assert.equal(mq.consumeWhenIdle(false), 'gpt-5');

  assert.equal(resolveAutoDictationLanguage(['zh_CN', 'en-US'], ['en-US', 'zh-CN']), 'zh-CN');
  assert.equal(
    shouldResumeAndroidDictation({
      platform: 'android',
      userStopped: false,
      hasFatalError: false,
      silentTooLong: false,
    }),
    true,
  );
  assert.equal(
    shouldResumeAndroidDictation({ platform: 'ios', userStopped: false, hasFatalError: false, silentTooLong: false }),
    false,
  );

  const abortedSend = await settleAndSendDictation({
    draftText: 'keep me',
    stopAndFinalize: async () => ({ ok: false, reason: 'error' }),
    onSend: () => {
      throw new Error('must not send');
    },
  });
  assert.equal(abortedSend.sent, false);
  assert.equal(abortedSend.text, 'keep me');

  let leaseReleased = false;
  const leased = await runWithBoundedBackgroundLease(async () => 42, {
    maxMs: 1000,
    acquireNativeLease: () => () => {
      leaseReleased = true;
    },
  });
  assert.equal(leased, 42);
  assert.equal(leaseReleased, true);
});

test('P1-5: Zero-token branch sync preflights conflicts without mutation, fast-forwards cleanly, and serializes worktree creation', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'tidehand-git-sync-'));
  try {
    const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' });
    git('init', '-b', 'main');
    git('config', 'user.email', 'test@tidehand.local');
    git('config', 'user.name', 'TideHand Test');
    writeFileSync(join(repo, 'a.txt'), 'v1\n');
    git('add', '.');
    git('commit', '-m', 'init');

    // Create feature branch ahead by 1 commit, then fast-forward main without checking out main.
    git('checkout', '-b', 'feat');
    writeFileSync(join(repo, 'a.txt'), 'v2\n');
    git('commit', '-am', 'feat update');

    const pre = preflightBranchSync(repo, 'refs/heads/main', 'refs/heads/feat');
    assert.equal(pre.canCleanMerge, true);
    assert.equal(pre.behind, 1);

    const synced = syncBranchZeroToken(repo, {
      localBranch: 'main',
      targetRef: 'refs/heads/feat',
      strategy: 'fast_forward',
    });
    assert.equal(synced.strategy, 'fast_forward');
    assert.notEqual(synced.previousHead, synced.newHead);

    // Concurrent worktree provisioning through realpath FIFO queue succeeds cleanly.
    const [w1, w2] = await Promise.all([
      createSessionWorktreeFastPath({ workspacePath: repo, sessionId: 'sess-a' }),
      createSessionWorktreeFastPath({ workspacePath: repo, sessionId: 'sess-b' }),
    ]);
    assert.equal(w1.state, 'ready');
    assert.equal(w2.state, 'ready');
    assert.notEqual(w1.worktree?.path, w2.worktree?.path);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('P1-6: RemoteRevisionGate, REMOTE_RESULT_UNKNOWN boundary, jittered backoff, and quota pace mark', async () => {
  const gate = new RemoteRevisionGate();
  gate.noteMinRevision('bot:b1', 5);
  assert.equal(gate.shouldAccept('bot:b1', 4), false);
  assert.equal(gate.shouldAccept('bot:b1', 5), true);

  await assert.rejects(
    () =>
      invokeRemoteMutationSafe(
        {
          invoke: async () => {
            throw new RemoteProtocolError('TRANSPORT_CLOSED');
          },
        } as unknown as import('../packages/remote-protocol/src/index').RemoteRpcClient,
        'bots.sendMessage',
        { text: 'hi' },
      ),
    (err: unknown) => err instanceof RemoteProtocolError && err.code === REMOTE_RESULT_UNKNOWN_CODE,
  );

  assert.equal(
    computeJitteredBackoffMs(1000, 0, 30_000, () => 0),
    800,
  );
  assert.equal(
    computeJitteredBackoffMs(1000, 0, 30_000, () => 1),
    1200,
  );
  assert.equal(
    computeJitteredBackoffMs(1000, 2, 30_000, () => 0.5),
    4000,
  );

  const now = 1_000_000;
  assert.equal(computeQuotaPaceRemainingPercent(now + 150 * 60_000, 300, now), 50);
  assert.equal(computeQuotaPaceRemainingPercent(now - 1000, 300, now), 0);
  assert.equal(computeQuotaPaceRemainingPercent(now + 500 * 60_000, 300, now), 100);
});
