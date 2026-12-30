import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  normalizeMobileFailedRunSummary,
  type MobileActiveRunStream,
  type MobileChatMessage,
} from './features/bots/botChatStore';
import {
  getRichContentCacheStats,
  parseInlineSpansCached,
  parseRichBlocksCached,
  resetRichContentCacheStats,
  tokenizeCodeLineCached,
} from './features/bots/richContentCache';
import { projectGroupMessages, projectStreamMessages } from './features/bots/streamProjection';
import {
  createStreamBatcher,
  deriveRunIndexes,
  resetAllRemoteStores,
  shouldApplyRunSnapshot,
  useAttentionStore,
  useChatStore,
  useFlowStore,
  useHostSessionStore,
  useRosterStore,
  useRunStreamStore,
  type RemoteRunTarget,
} from './stores/remoteStores';

const __dirname = dirname(fileURLToPath(import.meta.url));
const mobileRoot = join(__dirname, '..');

test('Perf-1: projectStreamMessages keeps 499/500 row identities intact and stays under 5ms p95 across 100 streaming chunks', () => {
  const base: MobileChatMessage[] = Array.from({ length: 500 }, (_, i) => ({
    id: `msg-${i}`,
    role: i % 2 === 0 ? 'user' : 'assistant',
    text: `Message body #${i} with markdown **bold** and \`code()\`.`,
    createdAt: 1_700_000_000_000 + i * 1_000,
  }));

  let current = base;
  const durationsMs: number[] = [];

  for (let chunk = 0; chunk < 100; chunk++) {
    const incoming: MobileChatMessage[] = base.map((m, i) =>
      i === 499 ? { ...m, text: `${m.text} delta-${chunk}` } : { ...m },
    );
    const t0 = performance.now();
    const next = projectStreamMessages(current, incoming);
    const dt = performance.now() - t0;
    durationsMs.push(dt);

    let changedCount = 0;
    for (let i = 0; i < next.length; i++) {
      if (next[i] !== current[i]) changedCount += 1;
    }
    assert.equal(changedCount, 1, `expected only tail row identity to change on chunk ${chunk}`);
    current = next;
  }

  durationsMs.sort((a, b) => a - b);
  const p95 = durationsMs[Math.floor(durationsMs.length * 0.95)] ?? 0;
  assert.ok(p95 < 5, `expected p95 projection duration < 5ms, got ${p95.toFixed(3)}ms`);
});

test('Perf-2: createStreamBatcher coalesces high-frequency deltas and flushes immediately on terminal events', async () => {
  const flushes: Array<Array<[string, number]>> = [];
  const batcher = createStreamBatcher<number>((batch) => {
    flushes.push([...batch.entries()]);
  }, 25);

  // Burst 10 updates for the same run within one frame -> must coalesce to 1 flush with latest value.
  for (let i = 1; i <= 10; i++) {
    batcher.enqueue('run-1', i, false);
  }
  assert.equal(flushes.length, 0);

  await new Promise((r) => setTimeout(r, 45));
  assert.equal(flushes.length, 1);
  assert.deepEqual(flushes[0], [['run-1', 10]]);

  // Terminal event flushes synchronously without waiting for the timer.
  batcher.enqueue('run-1', 99, true);
  assert.equal(flushes.length, 2);
  assert.deepEqual(flushes[1], [['run-1', 99]]);
  batcher.clear();
});

test('Perf-3: deriveRunIndexes preserves untouched slice references during active streaming', () => {
  const streamA1: MobileActiveRunStream = {
    runId: 'run-a',
    status: 'running',
    text: 'hello',
    reasoningText: '',
    steps: [],
    lastSeq: 1,
  };
  const streamB: MobileActiveRunStream = {
    runId: 'run-b',
    status: 'running',
    text: 'flow output',
    reasoningText: '',
    steps: [],
    lastSeq: 1,
  };
  const targets: Record<string, RemoteRunTarget> = {
    'run-a': { kind: 'bot', botId: 'bot-1', sessionId: 'sess-1' },
    'run-b': { kind: 'flow', flowId: 'flow-1' },
  };

  const first = deriveRunIndexes({ 'run-a': streamA1, 'run-b': streamB }, targets);
  const streamA2: MobileActiveRunStream = { ...streamA1, text: 'hello world' };
  const second = deriveRunIndexes({ 'run-a': streamA2, 'run-b': streamB }, targets, first);

  assert.notEqual(second.activeRunsBySession, first.activeRunsBySession);
  assert.equal(second.activeRunByFlow, first.activeRunByFlow, 'untouched flow map must keep identity');
  assert.equal(
    second.activeRunsByGroupSession,
    first.activeRunsByGroupSession,
    'untouched group map must keep identity',
  );
  assert.equal(second.activeBotIds, first.activeBotIds, 'unchanged activeBotIds set must keep identity');
});

test('Perf-4: Zustand domain stores isolate run streaming updates from unrelated tabs', () => {
  resetAllRemoteStores();

  let rosterCalls = 0;
  let flowCalls = 0;
  let attentionCalls = 0;
  let hostCalls = 0;
  let streamCalls = 0;

  const unsubs = [
    useRosterStore.subscribe(() => {
      rosterCalls += 1;
    }),
    useFlowStore.subscribe(() => {
      flowCalls += 1;
    }),
    useAttentionStore.subscribe(() => {
      attentionCalls += 1;
    }),
    useHostSessionStore.subscribe(() => {
      hostCalls += 1;
    }),
    useRunStreamStore.subscribe(() => {
      streamCalls += 1;
    }),
  ];

  try {
    const targets: Record<string, RemoteRunTarget> = {
      'r-1': { kind: 'bot', botId: 'b-1', sessionId: 's-1' },
    };
    for (let i = 0; i < 30; i++) {
      useRunStreamStore.getState().syncRuns(
        {
          'r-1': {
            runId: 'r-1',
            status: 'running',
            text: `chunk ${i}`,
            reasoningText: '',
            steps: [],
            lastSeq: i,
          },
        },
        targets,
      );
    }

    assert.equal(streamCalls, 30);
    assert.equal(rosterCalls, 0, 'Bots tab roster store must receive 0 notifications from run streaming');
    assert.equal(flowCalls, 0, 'Flows tab store must receive 0 notifications from run streaming');
    assert.equal(attentionCalls, 0, 'Inbox store must receive 0 notifications from run streaming');
    assert.equal(hostCalls, 0, 'Settings/Host store must receive 0 notifications from run streaming');

    // Verify useChatStore.setSessionMessages also preserves structural sharing.
    const msg: MobileChatMessage = { id: 'm-1', role: 'user', text: 'hi', createdAt: 1000 };
    useChatStore.getState().setSessionMessages('s-1', [msg]);
    const ref1 = useChatStore.getState().messagesBySession['s-1'];
    useChatStore.getState().setSessionMessages('s-1', [{ ...msg }]);
    const ref2 = useChatStore.getState().messagesBySession['s-1'];
    assert.equal(ref1, ref2, 'identical message payload must keep array identity');
  } finally {
    for (const unsub of unsubs) unsub();
    resetAllRemoteStores();
  }
});

test('Perf-5: Markdown & syntax highlight LRU caches avoid redundant parsing across re-renders', () => {
  resetRichContentCacheStats();
  const sample = 'Here is **bold** and `inline`:\n\n```ts\nconst answer = 42;\n```\n';

  const first = parseRichBlocksCached(sample);
  const second = parseRichBlocksCached(sample);
  assert.equal(first, second, 'second parse must return exact cached AST array');

  const stats = getRichContentCacheStats();
  assert.equal(stats.misses, 1);
  assert.equal(stats.hits, 1);

  const spans1 = parseInlineSpansCached('Hello **world** `code`');
  const spans2 = parseInlineSpansCached('Hello **world** `code`');
  assert.equal(spans1, spans2);

  const tokens1 = tokenizeCodeLineCached('const answer = 42;', 'ts');
  const tokens2 = tokenizeCodeLineCached('const answer = 42;', 'ts');
  assert.equal(tokens1, tokens2);
});

test('Perf-6: Structural optimization contracts stay wired across RN navigation, lists, image cache, and iOS native glass', () => {
  const pkg = JSON.parse(readFileSync(join(mobileRoot, 'package.json'), 'utf8')) as {
    dependencies: Record<string, string>;
  };
  assert.match(pkg.dependencies['@legendapp/list'] ?? '', /^\^?2\./, 'expected @legendapp/list v2.x');
  assert.ok(pkg.dependencies['expo-image'], 'expected expo-image installed');

  const rootLayout = readFileSync(join(mobileRoot, 'app/_layout.tsx'), 'utf8');
  assert.match(rootLayout, /enableFreeze\(false\)/);
  assert.match(rootLayout, /freezeOnBlur:\s*false/);
  assert.doesNotMatch(rootLayout, /enableFreeze\(true\)/);
  assert.doesNotMatch(rootLayout, /useRemoteApp\(/);

  const tabsLayout = readFileSync(join(mobileRoot, 'app/(tabs)/_layout.tsx'), 'utf8');
  assert.match(tabsLayout, /freezeOnBlur:\s*false/);
  assert.doesNotMatch(tabsLayout, /freezeOnBlur:\s*true/);
  assert.doesNotMatch(tabsLayout, /useRemoteApp\(/);

  const botsTab = readFileSync(join(mobileRoot, 'app/(tabs)/bots.tsx'), 'utf8');
  assert.match(botsTab, /<FlatList/);
  assert.doesNotMatch(botsTab, /useRemoteApp\(/);

  const flowsTab = readFileSync(join(mobileRoot, 'app/(tabs)/flows.tsx'), 'utf8');
  assert.match(flowsTab, /<FlatList/);
  assert.doesNotMatch(flowsTab, /LiquidGlassSurface/);
  assert.doesNotMatch(flowsTab, /useRemoteApp\(/);

  const inboxScreen = readFileSync(join(mobileRoot, 'app/inbox/index.tsx'), 'utf8');
  assert.match(inboxScreen, /<FlatList/);
  assert.doesNotMatch(inboxScreen, /useRemoteApp\(/);

  const botDetail = readFileSync(join(mobileRoot, 'src/features/bots/EmbeddedBotChatView.tsx'), 'utf8');
  assert.match(botDetail, /<BotChatMessageList/);
  assert.doesNotMatch(botDetail, /<LinearGradient/);
  assert.doesNotMatch(botDetail, /useRemoteApp\(/);

  const gallery = readFileSync(join(mobileRoot, 'src/components/ChatAttachmentGallery.tsx'), 'utf8');
  assert.match(gallery, /from 'expo-image'/);
  assert.match(gallery, /cachePolicy="memory-disk"/);

  const swiftGlass = readFileSync(join(mobileRoot, 'modules/tidehand-glass/ios/TideHandGlassModule.swift'), 'utf8');
  assert.match(swiftGlass, /updateShadowPathIfNeeded/);
  assert.match(swiftGlass, /shadowPath/);
  assert.match(swiftGlass, /CAGradientLayer/);
  assert.match(swiftGlass, /reduceTransparencyStatusDidChangeNotification/);
  assert.match(swiftGlass, /Prop\("backgroundColor"\)/);

  // Every production file across app/ and src/ must use granular Zustand stores + useRemoteActions(),
  // never monolithic useRemoteApp().
  const walkTsFiles = (dir: string): string[] => {
    const out: string[] = [];
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        out.push(...walkTsFiles(full));
      } else if ((entry.name.endsWith('.ts') || entry.name.endsWith('.tsx')) && !entry.name.endsWith('.test.ts')) {
        out.push(full);
      }
    }
    return out;
  };
  for (const filePath of [...walkTsFiles(join(mobileRoot, 'app')), ...walkTsFiles(join(mobileRoot, 'src'))]) {
    const src = readFileSync(filePath, 'utf8');
    assert.doesNotMatch(src, /useRemoteApp\(/, `${filePath} must use granular stores instead of useRemoteApp()`);
  }

  // Bot & Group conversation loaders must NOT depend on conversation/session state maps (prevents infinite RPC loop),
  // and hot-path activeRuns/runTargets streaming must write directly to useRunStreamStore without React useState mirroring.
  const remoteCtx = readFileSync(join(mobileRoot, 'src/context/RemoteAppContext.tsx'), 'utf8');
  assert.doesNotMatch(remoteCtx, /\[getActiveRpc,\s*groupSessionsByChat\]/);
  assert.doesNotMatch(remoteCtx, /loadBotConversation[\s\S]{0,2200}\[conversationsByBot\]/);
  assert.doesNotMatch(remoteCtx, /useState<Record<string,\s*MobileActiveRunStream>>/);
  assert.doesNotMatch(remoteCtx, /useState<Record<string,\s*RunTarget>>/);
  assert.doesNotMatch(remoteCtx, /RemoteAppContext\.Provider/);
});

test('Perf-7: RichContentCache LRU eviction drops oldest unreferenced keys while keeping hot keys cached', () => {
  resetRichContentCacheStats();
  // Seed 260 unique keys (exceeding BLOCK_CACHE_MAX = 256)
  const hotKey = 'hot-message-0 **bold**';
  const coldKey = 'cold-message-1 **bold**';
  const hotFirst = parseRichBlocksCached(hotKey);
  const coldFirst = parseRichBlocksCached(coldKey);
  // Touch hotKey again so coldKey becomes the oldest entry
  assert.equal(parseRichBlocksCached(hotKey), hotFirst);

  for (let i = 2; i < 262; i++) {
    parseRichBlocksCached(`filler-message-${i} text`);
    // Keep touching hotKey periodically so it stays in the active LRU window
    if (i % 100 === 0) {
      assert.equal(parseRichBlocksCached(hotKey), hotFirst);
    }
  }

  // hotKey must still be a cache hit; coldKey must have been evicted (miss -> fresh array)
  assert.equal(parseRichBlocksCached(hotKey), hotFirst, 'recently touched hot key must survive LRU eviction');
  const coldSecond = parseRichBlocksCached(coldKey);
  assert.notEqual(coldSecond, coldFirst, 'oldest untouched key must be evicted past capacity');
});

test('Perf-8: projectGroupMessages preserves unchanged row identities and returns same array on identical reload', () => {
  const rows = Array.from({ length: 120 }, (_, i) => ({
    id: `gm-${i}`,
    seq: i + 1,
    text: `Group message ${i}`,
    sender: {
      kind: i % 2 === 0 ? 'user' : 'bot',
      displayName: i % 2 === 0 ? 'Me' : 'BotA',
    },
  }));

  const identicalClone = rows.map((r) => ({ ...r }));
  assert.equal(projectGroupMessages(rows, identicalClone), rows, 'identical group page must keep array reference');

  const withTailEdit = rows.map((r, i) => (i === 119 ? { ...r, text: 'Group message 119 updated' } : { ...r }));
  const projected = projectGroupMessages(rows, withTailEdit);
  assert.notEqual(projected, rows);
  let kept = 0;
  for (let i = 0; i < 120; i++) {
    if (projected[i] === rows[i]) kept += 1;
  }
  assert.equal(kept, 119, 'all 119 untouched group message rows must preserve object identity');
});

test('Perf-9: shouldApplyRunSnapshot enforces monotonic lastSeq and createStreamBatcher.delete cancels stale pending items', async () => {
  const newer: MobileActiveRunStream = {
    runId: 'r-1',
    status: 'running',
    text: 'hello world',
    reasoningText: '',
    steps: [],
    lastSeq: 12,
  };
  const stale: MobileActiveRunStream = {
    runId: 'r-1',
    status: 'running',
    text: 'hello',
    reasoningText: '',
    steps: [],
    lastSeq: 8,
  };
  const settled: MobileActiveRunStream = {
    runId: 'r-1',
    status: 'succeeded',
    text: 'hello world!',
    reasoningText: '',
    steps: [],
    lastSeq: 13,
  };
  const staleRunningAtSameSeq: MobileActiveRunStream = {
    runId: 'r-1',
    status: 'running',
    text: 'hello world!',
    reasoningText: '',
    steps: [],
    lastSeq: 13,
  };

  assert.equal(shouldApplyRunSnapshot(undefined, newer), true);
  assert.equal(shouldApplyRunSnapshot(newer, stale), false, 'older lastSeq must not overwrite newer snapshot');
  assert.equal(shouldApplyRunSnapshot(newer, settled), true, 'higher lastSeq terminal snapshot must apply');
  assert.equal(
    shouldApplyRunSnapshot(settled, staleRunningAtSameSeq),
    false,
    'non-terminal snapshot at same/lower seq must not regress settled run',
  );

  const flushed: Array<Record<string, number>> = [];
  const batcher = createStreamBatcher<number>((batch) => {
    flushed.push(Object.fromEntries(batch.entries()));
  }, 15);
  batcher.enqueue('r-1', 1);
  batcher.enqueue('r-2', 2);
  batcher.delete('r-1');
  await new Promise((r) => setTimeout(r, 35));
  assert.deepEqual(flushed, [{ 'r-2': 2 }], 'deleted key must not flush');
});

test('Failed run summary normalizes host payloads and respects session dismiss lifecycle', () => {
  resetAllRemoteStores();
  const normalized = normalizeMobileFailedRunSummary({
    id: 'run-fail-1',
    status: 'failed',
    error: 'MODEL_DUPLICATE_DISPATCH',
    errorDetail: { errRef: 'runtime/MODEL_DUPLICATE_DISPATCH', protocolMessage: 'Tool tool_describe not found' },
    endedAt: 1796257622467,
    timing: { durationMs: 1572 },
    actualModel: { connectionName: 'DeepSeek', modelId: 'deepseek-flash' },
    reasoning: 'Thinking before calling tool',
    request: { input: { messageId: 'msg-15' } },
  });
  assert.ok(normalized);
  assert.equal(normalized.runId, 'run-fail-1');
  assert.equal(normalized.error, 'MODEL_DUPLICATE_DISPATCH');
  assert.equal(normalized.modelLabel, 'DeepSeek · deepseek-flash');
  assert.equal(normalized.durationMs, 1572);
  assert.equal(normalized.userMessageId, 'msg-15');
  assert.equal(normalized.reasoningText, 'Thinking before calling tool');

  useRunStreamStore.getState().setSessionFailedRun('sess-1', normalized);
  assert.equal(useRunStreamStore.getState().failedRunBySession['sess-1']?.runId, 'run-fail-1');

  useRunStreamStore.getState().dismissSessionFailedRun('sess-1', 'run-fail-1');
  assert.equal(useRunStreamStore.getState().failedRunBySession['sess-1']?.errorDismissed, true);

  // Re-hydrating the same dismissed runId must stay hidden, while a newer failure shows immediately.
  useRunStreamStore.getState().setSessionFailedRun('sess-1', { ...normalized, errorDismissed: true });
  assert.equal(useRunStreamStore.getState().failedRunBySession['sess-1']?.errorDismissed, true);

  useRunStreamStore.getState().setSessionFailedRun('sess-1', { ...normalized, runId: 'run-fail-2' });
  assert.equal(useRunStreamStore.getState().failedRunBySession['sess-1']?.runId, 'run-fail-2');
  assert.equal(useRunStreamStore.getState().failedRunBySession['sess-1']?.errorDismissed, false);

  // Same runId hydration after sparse live settled event must enrich modelLabel/durationMs/userMessageId without losing live source.
  useRunStreamStore.getState().setSessionFailedRun('sess-2', {
    runId: 'run-enrich-1',
    status: 'failed',
    error: 'MODEL_ENDPOINT_FAILED',
    source: 'live',
  });
  useRunStreamStore.getState().setSessionFailedRun('sess-2', {
    runId: 'run-enrich-1',
    status: 'failed',
    error: 'MODEL_ENDPOINT_FAILED',
    modelLabel: 'DeepSeek · deepseek-flash',
    durationMs: 1572,
    userMessageId: 'msg-99',
    retryable: true,
    source: 'hydrated',
  });
  const enriched = useRunStreamStore.getState().failedRunBySession['sess-2'];
  assert.equal(enriched?.modelLabel, 'DeepSeek · deepseek-flash');
  assert.equal(enriched?.durationMs, 1572);
  assert.equal(enriched?.userMessageId, 'msg-99');
  assert.equal(enriched?.source, 'live');

  // Non-bot_message triggers (e.g. proactive schedule/event) mark retryable=false.
  const proactiveFailed = normalizeMobileFailedRunSummary({
    id: 'run-proactive-1',
    status: 'failed',
    error: 'MODEL_RATE_LIMITED',
    request: { trigger: 'schedule' },
  });
  assert.equal(proactiveFailed?.retryable, false);
  assert.equal(proactiveFailed?.source, 'hydrated');

  resetAllRemoteStores();
});
