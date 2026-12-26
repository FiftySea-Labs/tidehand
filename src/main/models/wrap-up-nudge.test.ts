import assert from 'node:assert/strict';
import test from 'node:test';
import { createAttemptGuards } from './attempt-guards';
import { resolvePiWrapUpWaveCalls } from './pi-proxy-helpers';
import {
  DEFAULT_FINAL_WRAP_UP_ELAPSED_MS,
  DEFAULT_FINAL_WRAP_UP_HARD_WAVES,
  DEFAULT_FINAL_WRAP_UP_MIN_ELAPSED_MS,
  DEFAULT_FINAL_WRAP_UP_WAVES,
  DEFAULT_SOFT_WRAP_UP_ELAPSED_MS,
  DEFAULT_SOFT_WRAP_UP_HARD_CALLS,
  DEFAULT_SOFT_WRAP_UP_HARD_WAVES,
  DEFAULT_SOFT_WRAP_UP_MIN_ELAPSED_MS,
  DEFAULT_SOFT_WRAP_UP_WAVES,
  isExemptWrapUpCall,
  WrapUpNudgeController,
  type WrapUpNudgeDecision,
  type WrapUpWaveCall,
} from './wrap-up-nudge';

test('AC-1: isExemptWrapUpCall exempts metadata discovery, pure waits, tab housekeeping, and failed calls while counting substantive/unknown calls', () => {
  // Exempt metadata discovery & skill/cache reads
  assert.equal(isExemptWrapUpCall({ callId: '1', toolName: 'tool_search' }), true);
  assert.equal(isExemptWrapUpCall({ callId: '2', toolName: 'tool_describe' }), true);
  assert.equal(isExemptWrapUpCall({ callId: '3', toolName: 'read_tool_result' }), true);
  assert.equal(isExemptWrapUpCall({ callId: '4', toolName: 'read_skill' }), true);
  assert.equal(isExemptWrapUpCall({ callId: '5', toolName: 'read_skill_file' }), true);
  assert.equal(isExemptWrapUpCall({ callId: '6', toolName: 'claude:ToolSearch' }), true);
  assert.equal(isExemptWrapUpCall({ callId: '7', toolName: 'mcp__tidehand__tool_search' }), true);

  // Exempt waits & tab housekeeping
  assert.equal(
    isExemptWrapUpCall({ callId: '8', toolName: 'browser_act', input: { action: 'wait', waitMs: 4000 } }),
    true,
  );
  assert.equal(isExemptWrapUpCall({ callId: '9', toolName: 'browser_tabs', input: { action: 'list' } }), true);
  assert.equal(isExemptWrapUpCall({ callId: '10', toolName: 'browser_tabs', input: {} }), true);
  assert.equal(
    isExemptWrapUpCall({ callId: '11', toolName: 'browser_tabs', input: { action: 'close', tabId: 't1' } }),
    true,
  );
  assert.equal(
    isExemptWrapUpCall({ callId: '12', toolName: 'browser_tabs', input: { action: 'select', tabId: 't1' } }),
    true,
  );
  assert.equal(isExemptWrapUpCall({ callId: '13', toolName: 'wait' }), true);

  // Exempt failed calls
  assert.equal(isExemptWrapUpCall({ callId: '14', toolName: 'browser_evaluate', isError: true }), true);

  // Substantive navigation/actions & unknown tool names fail safe (not exempt)
  assert.equal(
    isExemptWrapUpCall({ callId: '15', toolName: 'browser_tabs', input: { action: 'new', url: 'https://a.test' } }),
    false,
  );
  assert.equal(isExemptWrapUpCall({ callId: '16', toolName: 'browser_tabs', input: { action: 'reload' } }), false);
  assert.equal(
    isExemptWrapUpCall({ callId: '17', toolName: 'browser_act', input: { action: 'click', ref: 'r1:e1' } }),
    false,
  );
  assert.equal(
    isExemptWrapUpCall({ callId: '18', toolName: 'browser_evaluate', input: { expression: 'document.title' } }),
    false,
  );
  assert.equal(isExemptWrapUpCall({ callId: '19' }), false);
});

test('AC-1 & AC-2: 2.5-minute 44-wave browser research session with exempt waves does not prematurely trigger Soft or Final', () => {
  let clockMs = 0;
  const decisions: WrapUpNudgeDecision[] = [];
  const ctrl = new WrapUpNudgeController({
    now: () => clockMs,
    onNudge: (d) => decisions.push(d),
  });

  // Simulate 12 exempt waves (tool_search, tool_describe, browser_tabs list, wait x4, failed evaluate x3, close x2)
  const exemptWaves: WrapUpWaveCall[][] = [
    [{ callId: 'e1', toolName: 'tool_search' }],
    [{ callId: 'e2', toolName: 'tool_describe' }],
    [{ callId: 'e3', toolName: 'read_tool_result' }],
    [{ callId: 'e4', toolName: 'tool_search' }],
    [{ callId: 'e5', toolName: 'browser_tabs', input: { action: 'list' } }],
    [{ callId: 'e6', toolName: 'browser_evaluate', isError: true }],
    [{ callId: 'e7', toolName: 'browser_evaluate', isError: true }],
    [{ callId: 'e8', toolName: 'browser_evaluate', isError: true }],
    [{ callId: 'e9', toolName: 'browser_act', input: { action: 'wait', waitMs: 4000 } }],
    [{ callId: 'e10', toolName: 'browser_act', input: { action: 'wait', waitMs: 5000 } }],
    [{ callId: 'e11', toolName: 'browser_act', input: { action: 'wait', waitMs: 8000 } }],
    [{ callId: 'e12', toolName: 'browser_act', input: { action: 'wait', waitMs: 4000 } }],
  ];
  for (const w of exemptWaves) {
    clockMs += 3_000;
    assert.equal(ctrl.observeWave(w), null);
  }
  assert.equal(ctrl.getStats().rawWaves, 12);
  assert.equal(ctrl.getStats().effectiveWaves, 0);

  // Simulate 32 substantive browser/MCP waves over ~2m50s total
  for (let i = 1; i <= 32; i += 1) {
    clockMs += 4_000;
    const tier = ctrl.observeWave([
      { callId: `s-${i}`, toolName: i % 2 === 0 ? 'browser_evaluate' : 'browser_tabs', input: { action: 'new' } },
    ]);
    assert.equal(tier, null);
  }
  const stats = ctrl.getStats();
  assert.equal(stats.rawWaves, 44);
  assert.equal(stats.effectiveWaves, 32);
  assert.equal(decisions.length, 0);
});

test('AC-2: compound gating requires minimum elapsed floor for standard volume thresholds while honoring elapsed and hard caps', () => {
  // 1. Standard wave threshold gated by minElapsedMs
  let nowMs = 0;
  const decisions: WrapUpNudgeDecision[] = [];
  const ctrl = new WrapUpNudgeController({
    now: () => nowMs,
    onNudge: (d) => decisions.push(d),
  });

  // 60 effective waves at 2 minutes (< 5m softMinElapsedMs) -> no nudge yet
  nowMs = 2 * 60_000;
  for (let i = 1; i <= DEFAULT_SOFT_WRAP_UP_WAVES; i += 1) {
    assert.equal(ctrl.observeWave([{ callId: `w-${i}`, toolName: 'browser_read' }]), null);
  }
  assert.equal(decisions.length, 0);

  // Advance clock past 5 minutes -> next substantive wave crosses Soft via effective_waves_and_elapsed
  nowMs = DEFAULT_SOFT_WRAP_UP_MIN_ELAPSED_MS;
  assert.equal(ctrl.observeWave([{ callId: 'w-soft', toolName: 'browser_read' }]), 'soft');
  assert.equal(decisions.at(-1)?.reason, 'effective_waves_and_elapsed');

  // Reach 90 effective waves at 7 minutes (< 10m finalMinElapsedMs) -> still no Final
  nowMs = 7 * 60_000;
  for (let i = DEFAULT_SOFT_WRAP_UP_WAVES + 2; i <= DEFAULT_FINAL_WRAP_UP_WAVES; i += 1) {
    assert.equal(ctrl.observeWave([{ callId: `w-${i}`, toolName: 'browser_read' }]), null);
  }
  assert.equal(decisions.length, 1);

  // Advance clock past 10 minutes -> crosses Final
  nowMs = DEFAULT_FINAL_WRAP_UP_MIN_ELAPSED_MS;
  assert.equal(ctrl.observeWave([{ callId: 'w-final', toolName: 'browser_read' }]), 'final');
  assert.equal(decisions.at(-1)?.reason, 'effective_waves_and_elapsed');

  // 2. Pure elapsed threshold still fires even on exempt wait waves
  let waitClock = 0;
  const waitDecisions: WrapUpNudgeDecision[] = [];
  const waitCtrl = new WrapUpNudgeController({
    now: () => waitClock,
    onNudge: (d) => waitDecisions.push(d),
  });
  waitClock = DEFAULT_SOFT_WRAP_UP_ELAPSED_MS;
  assert.equal(waitCtrl.observeWave([{ callId: 'wt-1', toolName: 'browser_act', input: { action: 'wait' } }]), 'soft');
  assert.equal(waitDecisions[0]?.reason, 'elapsed');
  assert.equal(waitCtrl.getStats().effectiveWaves, 0);

  waitClock = DEFAULT_FINAL_WRAP_UP_ELAPSED_MS;
  assert.equal(waitCtrl.observeWave([{ callId: 'wt-2', toolName: 'browser_act', input: { action: 'wait' } }]), 'final');
  assert.equal(waitDecisions[1]?.reason, 'elapsed');

  // 3. Hard high-volume caps trigger regardless of short elapsed time
  const fastDecisions: WrapUpNudgeDecision[] = [];
  const fastCtrl = new WrapUpNudgeController({
    now: () => 60_000, // 1 minute
    onNudge: (d) => fastDecisions.push(d),
  });
  for (let i = 1; i < DEFAULT_SOFT_WRAP_UP_HARD_WAVES; i += 1) {
    assert.equal(fastCtrl.observeWave([{ callId: `fw-${i}`, toolName: 'web_search' }]), null);
  }
  assert.equal(fastCtrl.observeWave([{ callId: 'fw-soft', toolName: 'web_search' }]), 'soft');
  assert.equal(fastDecisions[0]?.reason, 'hard_wave_cap');

  for (let i = DEFAULT_SOFT_WRAP_UP_HARD_WAVES + 1; i < DEFAULT_FINAL_WRAP_UP_HARD_WAVES; i += 1) {
    assert.equal(fastCtrl.observeWave([{ callId: `fw-${i}`, toolName: 'web_search' }]), null);
  }
  assert.equal(fastCtrl.observeWave([{ callId: 'fw-final', toolName: 'web_search' }]), 'final');
  assert.equal(fastDecisions[1]?.reason, 'hard_wave_cap');

  // 4. High-parallel call hard cap triggers even with few waves
  const callDecisions: WrapUpNudgeDecision[] = [];
  const callCtrl = new WrapUpNudgeController({
    now: () => 30_000,
    onNudge: (d) => callDecisions.push(d),
  });
  const bigBatch: WrapUpWaveCall[] = Array.from({ length: DEFAULT_SOFT_WRAP_UP_HARD_CALLS }, (_, idx) => ({
    callId: `bc-${idx}`,
    toolName: 'web_fetch',
  }));
  assert.equal(callCtrl.observeWave(bigBatch), 'soft');
  assert.equal(callDecisions[0]?.reason, 'hard_call_cap');
});

test('AC-3 & AC-4: pacing copy avoids coercive budget phrasing and AttemptGuards matches Pi wave accounting + diagnostics', () => {
  const ctrl = new WrapUpNudgeController();
  const softText = ctrl.noteForTier('soft');
  const finalText = ctrl.noteForTier('final');
  assert.doesNotMatch(softText, /budget/i);
  assert.doesNotMatch(finalText, /budget/i);
  assert.match(softText, /Runtime pacing advisory:/);
  assert.match(finalText, /Runtime pacing advisory \(wrap-up\):/);
  assert.match(finalText, /highest-priority items needed to fulfill the core deliverable/i);

  // AttemptGuards (non-Pi) applies identical exemption for deferred tool_call + errored calls and exposes wrapUpNudges()
  let nowMs = 0;
  const guards = createAttemptGuards({
    baseSignal: new AbortController().signal,
    sessionId: 'sess-parity',
    modelId: 'codex-test',
    harnessKind: 'codex',
    tools: [
      { name: 'tool_call', description: 'Deferred wrapper', inputSchema: { type: 'object', properties: {} } },
      { name: 'browser_read', description: 'Read page', inputSchema: { type: 'object', properties: {} } },
    ],
    wrapUpOptions: {
      softWaves: 2,
      softCalls: 99,
      softMinElapsedMs: 5 * 60_000,
      softElapsedMs: 18 * 60_000,
      finalWaves: 10,
      finalCalls: 99,
      finalMinElapsedMs: 10 * 60_000,
      finalElapsedMs: 28 * 60_000,
      now: () => nowMs,
    },
  });
  nowMs = 6 * 60_000;

  // Exempt deferred calls: browser_tabs(list), browser_act(wait), and failed browser_read
  guards.onToolStart('c1', 'tool_call', { name: 'browser_tabs', arguments: { action: 'list' } }, 'readonly');
  assert.equal(guards.onToolFinish('c1', 'tabs', false), 'tabs');

  guards.onToolStart(
    'c2',
    'tool_call',
    { name: 'browser_act', arguments: { action: 'wait', waitMs: 3000 } },
    'ephemeral_ui',
  );
  assert.equal(guards.onToolFinish('c2', 'waited', false), 'waited');

  guards.onToolStart('c3', 'browser_read', { url: 'https://a.test' }, 'readonly');
  assert.equal(guards.onToolFinish('c3', 'error', true), 'error');
  assert.equal(guards.wrapUpNudges().length, 0);

  // Substantive wave 1 -> no nudge yet
  guards.onToolStart('c4', 'browser_read', { url: 'https://a.test' }, 'readonly');
  assert.equal(guards.onToolFinish('c4', 'page-1', false), 'page-1');
  assert.equal(guards.wrapUpNudges().length, 0);

  // Substantive wave 2 (elapsed = 6m >= 5m) -> triggers Soft and records diagnostic decision
  guards.onToolStart('c5', 'browser_read', { url: 'https://b.test' }, 'readonly');
  const out = String(guards.onToolFinish('c5', 'page-2', false));
  assert.match(out, /Runtime pacing advisory:/);
  assert.equal(guards.wrapUpNudges().length, 1);
  assert.equal(guards.wrapUpNudges()[0]?.tier, 'soft');
  assert.equal(guards.wrapUpNudges()[0]?.effectiveWaves, 2);
  assert.equal(guards.wrapUpNudges()[0]?.rawWaves, 5);
  guards.dispose();

  // Pi-emitted wrap_up_nudge RuntimeObservationEvent is also recorded on AttemptGuards.wrapUpNudges()
  const piGuards = createAttemptGuards({
    baseSignal: new AbortController().signal,
    sessionId: 'sess-pi-diag',
    modelId: 'deepseek-flash',
    harnessKind: 'pi',
    tools: [],
  });
  piGuards.onRuntimeEvent({
    kind: 'wrap_up_nudge',
    decision: {
      tier: 'soft',
      reason: 'effective_waves_and_elapsed',
      effectiveWaves: 60,
      rawWaves: 72,
      effectiveCalls: 85,
      rawCalls: 102,
      elapsedMs: 310_000,
    },
  });
  assert.equal(piGuards.wrapUpNudges().length, 1);
  assert.equal(piGuards.wrapUpNudges()[0]?.rawWaves, 72);
  piGuards.dispose();
});

test('AC-2: environment variable overrides configure or disable wrap-up thresholds cleanly', () => {
  const prevSoft = process.env.TIDEHAND_WRAP_UP_SOFT_WAVES;
  const prevElapsed = process.env.TIDEHAND_WRAP_UP_SOFT_ELAPSED_MS;
  try {
    process.env.TIDEHAND_WRAP_UP_SOFT_WAVES = '3';
    process.env.TIDEHAND_WRAP_UP_SOFT_ELAPSED_MS = '0'; // disable pure-elapsed soft trigger
    let clockMs = 0;
    const ctrl = new WrapUpNudgeController({
      softMinElapsedMs: 0,
      now: () => clockMs,
    });
    // Even after 20 minutes, pure elapsed soft trigger is disabled (0 -> Infinity)
    clockMs = 20 * 60_000;
    assert.equal(ctrl.observeWave([{ callId: 'e1', toolName: 'tool_search' }]), null);
    assert.equal(ctrl.observeWave([{ callId: 's1', toolName: 'browser_read' }]), null);
    assert.equal(ctrl.observeWave([{ callId: 's2', toolName: 'browser_read' }]), null);
    assert.equal(ctrl.observeWave([{ callId: 's3', toolName: 'browser_read' }]), 'soft');
  } finally {
    if (prevSoft === undefined) delete process.env.TIDEHAND_WRAP_UP_SOFT_WAVES;
    else process.env.TIDEHAND_WRAP_UP_SOFT_WAVES = prevSoft;
    if (prevElapsed === undefined) delete process.env.TIDEHAND_WRAP_UP_SOFT_ELAPSED_MS;
    else process.env.TIDEHAND_WRAP_UP_SOFT_ELAPSED_MS = prevElapsed;
  }
});

test('CR P1-1: env overrides link hard wave caps and reject fractional numbers safely', () => {
  const prevSoft = process.env.TIDEHAND_WRAP_UP_SOFT_WAVES;
  const prevFinal = process.env.TIDEHAND_WRAP_UP_FINAL_WAVES;
  const prevElapsed = process.env.TIDEHAND_WRAP_UP_SOFT_ELAPSED_MS;
  try {
    // 1. Fractional values fall back to default (never truncated to 0)
    process.env.TIDEHAND_WRAP_UP_SOFT_ELAPSED_MS = '0.5';
    process.env.TIDEHAND_WRAP_UP_SOFT_WAVES = '0.5';
    const fracCtrl = new WrapUpNudgeController({ now: () => 0 });
    assert.equal(fracCtrl.observeWave([{ callId: 'f1', toolName: 'tool_search' }]), null);
    assert.equal(fracCtrl.observeWave([{ callId: 'f2', toolName: 'browser_read' }]), null);

    // 2. SOFT_WAVES=0 disables both softWaves and softHardWaves (still honors elapsedMs / calls)
    process.env.TIDEHAND_WRAP_UP_SOFT_WAVES = '0';
    process.env.TIDEHAND_WRAP_UP_FINAL_WAVES = '0';
    delete process.env.TIDEHAND_WRAP_UP_SOFT_ELAPSED_MS;
    const disabledCtrl = new WrapUpNudgeController({
      softCalls: 9999,
      softHardCalls: 9999,
      finalCalls: 9999,
      finalHardCalls: 9999,
      now: () => 60_000,
    });
    for (let i = 1; i <= 150; i += 1) {
      assert.equal(disabledCtrl.observeWave([{ callId: `d-${i}`, toolName: 'browser_read' }]), null);
    }

    // 3. SOFT_WAVES=120 raises softHardWaves to >= 120 instead of tripping at 90
    process.env.TIDEHAND_WRAP_UP_SOFT_WAVES = '120';
    process.env.TIDEHAND_WRAP_UP_FINAL_WAVES = '150';
    const raisedCtrl = new WrapUpNudgeController({ now: () => 60_000 });
    for (let i = 1; i <= 119; i += 1) {
      assert.equal(raisedCtrl.observeWave([{ callId: `r-${i}`, toolName: 'browser_read' }]), null);
    }
    assert.equal(raisedCtrl.observeWave([{ callId: 'r-120', toolName: 'browser_read' }]), 'soft');
  } finally {
    if (prevSoft === undefined) delete process.env.TIDEHAND_WRAP_UP_SOFT_WAVES;
    else process.env.TIDEHAND_WRAP_UP_SOFT_WAVES = prevSoft;
    if (prevFinal === undefined) delete process.env.TIDEHAND_WRAP_UP_FINAL_WAVES;
    else process.env.TIDEHAND_WRAP_UP_FINAL_WAVES = prevFinal;
    if (prevElapsed === undefined) delete process.env.TIDEHAND_WRAP_UP_SOFT_ELAPSED_MS;
    else process.env.TIDEHAND_WRAP_UP_SOFT_ELAPSED_MS = prevElapsed;
  }
});

test('CR P1-2: browser_tabs without input fails safe and resolvePiWrapUpWaveCalls maps recorded metadata & fallbacks', () => {
  // Missing input must NOT be exempted (fail-safe)
  assert.equal(isExemptWrapUpCall({ callId: 'bt-missing', toolName: 'browser_tabs' }), false);
  // Explicit empty object input defaults to action="list" (exempt)
  assert.equal(isExemptWrapUpCall({ callId: 'bt-empty', toolName: 'browser_tabs', input: {} }), true);

  const recorded = new Map<string, WrapUpWaveCall>([
    ['call_1', { callId: 'call_1', toolName: 'browser_tabs', input: { action: 'close', tabIds: ['t1', 't2'] } }],
    [
      'gemini:browser_tabs:1',
      { callId: 'call_2', toolName: 'browser_tabs', input: { action: 'new', url: 'https://a.test' } },
    ],
  ]);
  const fallbackNames = new Map<string, string>([['gemini:browser_tabs:2', 'browser_tabs']]);
  const resolved = resolvePiWrapUpWaveCalls(
    ['call_1', 'gemini:browser_tabs:1', 'gemini:browser_tabs:2'],
    recorded,
    fallbackNames,
    (id) => id,
  );
  assert.equal(isExemptWrapUpCall(resolved[0]!), true);
  assert.equal(isExemptWrapUpCall(resolved[1]!), false);
  assert.equal(isExemptWrapUpCall(resolved[2]!), false);
});

test('CR P1-3: markTierDelivered is idempotent under concurrent async steer + bridged wave race', async () => {
  let resolveSteer!: (accepted: boolean) => void;
  const steerPromise = new Promise<boolean>((resolve) => {
    resolveSteer = resolve;
  });
  let nudgeCallbackCount = 0;
  const guards = createAttemptGuards({
    baseSignal: new AbortController().signal,
    sessionId: 'sess-race',
    modelId: 'codex-test',
    harnessKind: 'codex',
    tools: [{ name: 'browser_read', description: 'Read', inputSchema: { type: 'object', properties: {} } }],
    wrapUpOptions: {
      softWaves: 1,
      softCalls: 99,
      softMinElapsedMs: 0,
      softElapsedMs: 999_999,
      finalWaves: 10,
      finalCalls: 99,
      finalMinElapsedMs: 0,
      finalElapsedMs: 999_999,
      now: () => 0,
      onNudge: () => {
        nudgeCallbackCount += 1;
      },
    },
    canWrapUpSteer: () => true,
    onWrapUpSteer: () => steerPromise,
  });

  // Wave 1 (pure native): starts async steer
  guards.onRuntimeEvent({
    kind: 'native_tool_start',
    callId: 'n1',
    toolName: 'codex:webSearch',
    input: { query: 'q' },
    effectClass: 'readonly',
  });
  guards.onRuntimeEvent({ kind: 'native_tool_end', callId: 'n1', output: 'ok', isError: false });

  // Before steerPromise resolves, Wave 2 (bridged) finishes and embeds Soft notice
  guards.onToolStart('b1', 'browser_read', { url: 'https://a.test' }, 'readonly');
  assert.match(String(guards.onToolFinish('b1', 'res', false)), /Runtime pacing advisory:/);

  // Now async steer resolves true -> must NOT duplicate Soft nudge or double-invoke onNudge
  resolveSteer(true);
  await steerPromise;
  await new Promise((r) => setTimeout(r, 10));

  assert.equal(nudgeCallbackCount, 1);
  assert.equal(guards.wrapUpNudges().length, 1);
  assert.equal(guards.wrapUpNudges()[0]?.tier, 'soft');
  guards.dispose();
});
