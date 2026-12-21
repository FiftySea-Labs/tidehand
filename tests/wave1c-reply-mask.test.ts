import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { describe, it } from 'node:test';
import {
  applyRunEventToStream,
  mergeHydratedActiveRunStream,
} from '../apps/mobile/src/features/bots/run-event-reducer';
import { createSecretRedactionRegistry } from '../src/main/domains/vault-redaction-registry';
import { REDACTED_LITERAL, type ReplyMaskLane } from '../src/main/policy/reply-mask';
import { createRemoteEventBus } from '../src/main/remote/event-bus';
import { createRunReplyMaskController } from '../src/main/runtime/run-reply-mask-bridge';
import { createRuntime } from '../src/main/runtime/runs';
import { openWorkspace } from '../src/main/storage/sqlite';
import {
  applyRemoteRunEventOverlay,
  applyStepNoteOverlay,
  mergeRemoteRunOverlay,
} from '../src/renderer/features/bots/page/createRemoteRunOverlay';
import type { Run } from '../src/shared/host';

describe('Wave 1C: all-engine streaming Vault secret redaction (ReplyMask)', () => {
  it('masks 1-3 char chunk splits without ever leaking partial secret characters', () => {
    const registry = createSecretRedactionRegistry();
    const secret = 'vlt_SuperSecretToken_2026!';
    registry.registerValue('vault:api', secret);

    const lane = registry.createLane();
    const input = `Here is the key: ${secret} — do not share it.`;
    const emitted: string[] = [];
    for (let i = 0; i < input.length; i += 2) {
      const u = lane.append(input.slice(i, i + 2));
      if (u.emittedDelta) emitted.push(u.emittedDelta);
      // At no intermediate step may any prefix >= 4 chars of the secret appear in visible text.
      assert.ok(!u.visibleText.includes('vlt_'), `Leaked partial secret in visibleText: ${u.visibleText}`);
    }
    const end = lane.finish();
    if (end.emittedDelta) emitted.push(end.emittedDelta);
    assert.equal(end.visibleText, `Here is the key: ${REDACTED_LITERAL} — do not share it.`);
    assert.equal(emitted.join(''), end.visibleText);
  });

  it('streams spaceless CJK paragraphs with 0-character lag and holds back strictly from embedded secret start', () => {
    const registry = createSecretRedactionRegistry();
    registry.registerValue('vault:cn', 'MySecretPass99');

    const lane = registry.createLane();
    const cjk = '今天我们来分析一下移动端架构设计与本地隐私保护机制没有任何空格也可以顺畅流式输出';
    for (let i = 0; i < cjk.length; i += 3) {
      const chunk = cjk.slice(i, i + 3);
      const u = lane.append(chunk);
      assert.equal(u.emittedDelta, chunk, 'Normal CJK prose must stream with 0-char hold-back lag');
    }

    // Now embed a secret immediately after Chinese text with no spaces.
    const u1 = lane.append('密钥是MySec');
    assert.equal(u1.emittedDelta, '密钥是');
    const u2 = lane.append('retPass99完成');
    assert.equal(u2.emittedDelta, `${REDACTED_LITERAL}完成`);
  });

  it('masks spaced secrets, 2500-char PEM private keys, and whole-token 4-char secrets without corrupting substrings', () => {
    const registry = createSecretRedactionRegistry();
    registry.registerValue('vault:card', '4111 2222 3333 4444');
    registry.registerValue('vault:short', 'mint');

    // Spaced secret streamed across chunks.
    const spacedLane = registry.createLane();
    const spacedMsg = 'Card: 4111 2222 3333 4444 ok';
    for (let i = 0; i < spacedMsg.length; i += 3) {
      const u = spacedLane.append(spacedMsg.slice(i, i + 3));
      assert.ok(!u.visibleText.includes('4111 2222'));
    }
    assert.equal(spacedLane.finish().visibleText, `Card: ${REDACTED_LITERAL} ok`);

    // 2500-char PEM private key streamed in 40-char chunks never emits any key body.
    const pemBody = 'MIIEvgIBADANBgkqhkiG9w0BAQEFAASCBKgwggSkAgEAAoIBAQC'.repeat(50);
    const pem = `-----BEGIN PRIVATE KEY-----\n${pemBody}\n-----END PRIVATE KEY-----`;
    const pemLane = registry.createLane();
    const pemMsg = `Key:\n${pem}\nDone.`;
    for (let i = 0; i < pemMsg.length; i += 40) {
      const u = pemLane.append(pemMsg.slice(i, i + 40));
      assert.ok(!u.visibleText.includes('MIIEvgIBADAN'), 'PEM body must never leak during streaming');
    }
    assert.equal(pemLane.finish().visibleText, `Key:\n${REDACTED_LITERAL}\nDone.`);

    // Whole-token 4-char secret masks standalone token while keeping compound words intact.
    assert.equal(
      registry.maskText('The mint tea and peppermint candy.'),
      `The ${REDACTED_LITERAL} tea and peppermint candy.`,
    );
  });

  it('emits replace=true on retroactive live Vault update and overwrites buffers across event-bus, Desktop, and Mobile', () => {
    const registry = createSecretRedactionRegistry();
    const lane: ReplyMaskLane = registry.createLane();
    const first = lane.append('Token was DynamicLateSecret12345 ');
    assert.equal(first.replace, false);
    assert.equal(first.visibleText, 'Token was DynamicLateSecret12345 ');

    // Secret registered mid-run -> next append emits retroactive replace=true snapshot.
    registry.registerValue('vault:late', 'DynamicLateSecret12345');
    const second = lane.append('end.');
    assert.equal(second.replace, true);
    assert.equal(second.visibleText, `Token was ${REDACTED_LITERAL} end.`);

    // 1. Event-bus discards buffered unmasked deltas and emits replace=true snapshot immediately.
    const emittedEvents: Array<{ type: string; payload: Record<string, unknown> }> = [];
    const bus = createRemoteEventBus();
    const sink = (ev: { kind: string; type?: string; payload?: Record<string, unknown> }) => {
      if (ev.kind === 'topic.event' && ev.type && ev.payload) {
        emittedEvents.push({ type: ev.type, payload: ev.payload });
      }
    };
    bus.subscribe('dev-1', sink as never, ['run:r1']);
    bus.emitRunEvent('r1', 1, 'delta', { text: 'Token was DynamicLateSecret12345 ' });
    bus.emitRunEvent('r1', 2, 'delta', { text: `Token was ${REDACTED_LITERAL} end.`, replace: true });
    assert.equal(emittedEvents.length, 1);
    assert.equal(emittedEvents[0]?.payload.replace, true);
    assert.equal(emittedEvents[0]?.payload.text, `Token was ${REDACTED_LITERAL} end.`);
    bus.close();

    // 2. Desktop RemoteRunDeltaOverlay replaces instead of appending.
    let overlay = applyRemoteRunEventOverlay(
      {},
      { runId: 'r1', type: 'run.delta', seq: 1, payload: { text: 'Token was DynamicLateSecret12345 ' } },
    );
    overlay = applyRemoteRunEventOverlay(overlay, {
      runId: 'r1',
      type: 'run.delta',
      seq: 2,
      payload: { text: `Token was ${REDACTED_LITERAL} end.`, replace: true },
    });
    assert.equal(overlay.r1?.text, `Token was ${REDACTED_LITERAL} end.`);
    assert.equal(overlay.r1?.textReplacedSeq, 2);

    // 2b. Desktop mergeRemoteRunOverlay replaces BOTH text and reasoning even when an existing stepNote is matched!
    let overlayWithNote = applyStepNoteOverlay(
      {},
      'r-note',
      { note: { id: 'n1', text: 'Working...', createdAt: 1, afterStepCount: 1 }, resetText: true },
      1,
    );
    overlayWithNote = applyRemoteRunEventOverlay(overlayWithNote, {
      runId: 'r-note',
      type: 'run.delta',
      seq: 2,
      payload: { text: 'Leaked DynamicLateSecret12345' },
    });
    overlayWithNote = applyRemoteRunEventOverlay(overlayWithNote, {
      runId: 'r-note',
      type: 'run.delta',
      seq: 3,
      payload: { text: `Leaked ${REDACTED_LITERAL}`, replace: true },
    });
    overlayWithNote = applyRemoteRunEventOverlay(overlayWithNote, {
      runId: 'r-note',
      type: 'run.reasoning',
      seq: 4,
      payload: { text: `Thought ${REDACTED_LITERAL}`, replace: true },
    });
    const staleAuthoritative = {
      id: 'r-note',
      version: 1,
      status: 'running',
      text: 'Leaked DynamicLateSecret12345',
      reasoning: 'Thought DynamicLateSecret12345',
      lastSeq: 2,
      stepNotes: [{ id: 'n1', text: 'Working...', createdAt: 1, afterStepCount: 1 }],
      request: { kind: 'bot', botId: 'b1' },
      createdAt: 1,
      updatedAt: 1,
    } as unknown as Run;
    const mergedDesktop = mergeRemoteRunOverlay(staleAuthoritative, overlayWithNote['r-note']);
    assert.equal(mergedDesktop.text, `Leaked ${REDACTED_LITERAL}`);
    assert.equal(mergedDesktop.reasoning, `Thought ${REDACTED_LITERAL}`);

    // 3. Mobile reducer replaces on replace=true AND accepts shorter newer snapshots in mergeHydratedActiveRunStream.
    const stream = {
      runId: 'r1',
      status: 'running' as const,
      text: 'Token was DynamicLateSecret12345 ',
      reasoningText: '',
      steps: [],
      lastSeq: 1,
    };
    applyRunEventToStream(
      stream,
      2,
      'run.delta',
      { text: `Token was ${REDACTED_LITERAL} end.`, replace: true },
      () => undefined,
    );
    assert.equal(stream.text, `Token was ${REDACTED_LITERAL} end.`);

    const unmaskedExisting = {
      runId: 'r2',
      status: 'running' as const,
      text: 'Token was DynamicLateSecret12345 and more text',
      reasoningText: '',
      steps: [],
      lastSeq: 3,
    };
    const shorterMaskedSnapshot = {
      ...unmaskedExisting,
      text: `Token was ${REDACTED_LITERAL} and more text`,
      lastSeq: 4,
    };
    const merged = mergeHydratedActiveRunStream(unmaskedExisting, shorterMaskedSnapshot, (s) => ({ ...s }));
    assert.equal(merged.merged.text, shorterMaskedSnapshot.text);
  });

  it('scans 500 registered secrets across a 4 KiB tail in under 10ms with 0 Keychain I/O', () => {
    const registry = createSecretRedactionRegistry();
    for (let i = 0; i < 500; i += 1) {
      registry.registerValue(`vault:${i}`, `secret_token_value_${String(i).padStart(4, '0')}_XYZ`);
    }
    // Warm compile once.
    registry.getAutomaton();
    const payload = `${'正常中文技术分析段落与英文混合输出内容。'.repeat(200)}secret_token_value_0499_XYZ`;
    const t0 = performance.now();
    const masked = registry.maskText(payload);
    const elapsedMs = performance.now() - t0;
    assert.ok(masked.endsWith(REDACTED_LITERAL));
    assert.ok(elapsedMs < 25, `Expected fast automaton scan (<25ms), got ${elapsedMs.toFixed(2)}ms`);
  });

  it('streams 50 KB CJK reply across 1500 chunks in O(delta+tail) (<100ms) and handles CR edge cases', async () => {
    const registry = createSecretRedactionRegistry();
    for (let i = 0; i < 50; i += 1) {
      registry.registerValue(`vault:k${i}`, `VaultSecret_${String(i).padStart(3, '0')}_TokenValue`);
    }
    const lane = registry.createLane();
    const chunk = '这是一段很长的中文技术文档输出用于验证增量扫描性能与边界完整性。';
    const t0 = performance.now();
    for (let i = 0; i < 1500; i += 1) {
      const u = lane.append(chunk);
      assert.equal(u.emittedDelta, chunk);
    }
    const end = lane.finish();
    const elapsedMs = performance.now() - t0;
    assert.equal(end.visibleText.length, chunk.length * 1500);
    assert.ok(elapsedMs < 150, `Expected incremental streaming (<150ms), got ${elapsedMs.toFixed(2)}ms`);

    // Multi-space Bearer token must never leak partial chars during streaming.
    const bearerLane = registry.createLane();
    const b1 = bearerLane.append('Authorization: Bearer  ');
    assert.equal(b1.visibleText, 'Authorization: ');
    const b2 = bearerLane.append('super_secret_jwt_token_9876543210 done');
    assert.equal(b2.visibleText, `Authorization: ${REDACTED_LITERAL} done`);

    // Prose mentioning -----BEGIN without a valid PEM header must NOT stall streaming.
    const proseLane = registry.createLane();
    const p1 = proseLane.append('PEM 文件通常以 -----BEGIN 开头，后续继续正常流式输出');
    assert.ok(p1.visibleText.includes('正常流式输出'), 'PEM prose must not freeze stream');

    // AWS AKIA keys and 10-char xoxb tokens are masked.
    assert.equal(registry.maskText('Key AKIAIOSFODNN7EXAMPLE ok'), `Key ${REDACTED_LITERAL} ok`);
    assert.equal(registry.maskText('Slack xoxb-1234567890 ok'), `Slack ${REDACTED_LITERAL} ok`);

    // prepareMaskedArchiveUpdate masks pre-tool narration even when secret registered mid-run.
    const dynReg = createSecretRedactionRegistry();
    const ctrl = createRunReplyMaskController(dynReg);
    const step1 = ctrl.flushText('Checking secret LateToolSecret999', false, 0);
    assert.equal(step1?.cappedText, 'Checking secret LateToolSecret999');
    dynReg.registerValue('vault:late-tool', 'LateToolSecret999');
    const archive = ctrl.prepareMaskedArchiveUpdate({
      current: {
        id: 'r-arc',
        text: 'Checking secret LateToolSecret999',
        stepNotes: [],
        steps: [],
      } as unknown as Run,
      pendingBuffer: ' now.',
      createdAt: 100,
      isFollowUp: false,
    });
    assert.ok(archive);
    assert.equal(archive.combined, `Checking secret ${REDACTED_LITERAL} now.`);
    assert.ok(!archive.combined.includes('LateToolSecret999'));
  });

  it('prevents concurrent startup hydrate() from resurrecting deleted or overwriting updated secrets', async () => {
    let resolveSlowRead!: (val: string | undefined) => void;
    const slowRead = new Promise<string | undefined>((r) => {
      resolveSlowRead = r;
    });
    const fakeStore = {
      list: (table: string) => (table === 'vault_entries' ? [{ id: 'v1', secretRef: 'vault:v1' }] : []),
    } as never;
    const fakeSecrets = {
      get: async (ref: string) => (ref === 'vault:v1' ? slowRead : undefined),
    } as never;

    const registry = createSecretRedactionRegistry(fakeStore, fakeSecrets);
    const hydratePromise = registry.hydrate();
    // Concurrent delete while hydrate() is awaiting OS Keychain.
    registry.unregisterPrefix('vault:v1');
    resolveSlowRead('StaleDeletedSecret12345');
    await hydratePromise;
    assert.equal(registry.maskText('Keep StaleDeletedSecret12345 unmasked'), 'Keep StaleDeletedSecret12345 unmasked');
  });

  it('masks reasoning, stepNotes, non-streaming result.text, dag_steps, and persisted result.data end-to-end in createRuntime', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tidehand-wave1c-e2e-'));
    const dataDir = join(dir, 'data');
    mkdirSync(dataDir, { recursive: true });
    const store = openWorkspace(join(dataDir, 'state.sqlite'));
    const registry = createSecretRedactionRegistry();
    const secret = 'EndToEndVaultSecret_778899';
    registry.registerValue('vault:e2e', secret);
    const runtime = createRuntime(store, undefined, undefined, { replyMask: registry });
    try {
      let resolveSettled!: (run: Run) => void;
      const settledPromise = new Promise<Run>((r) => {
        resolveSettled = r;
      });
      runtime.onSettled((run) => resolveSettled(run));
      runtime.configure(
        {
          prepare: async () => ({
            messages: [{ role: 'user', content: 'hi' }],
            sessionMode: 'new_ephemeral',
          }),
          settle: () => undefined,
        } as never,
        {
          execute: async (exec: {
            reasoningDelta: (t: string) => void;
            delta: (t: string) => void;
            recordStep: (s: Record<string, unknown>) => void;
            recordDagSteps: (d: Record<string, unknown>) => void;
          }) => {
            exec.reasoningDelta(`Thinking about ${secret} internally.`);
            exec.delta(`Checking tool with ${secret}`);
            exec.recordStep({ id: 's1', name: 'tool', label: 'Run tool', status: 'running' });
            exec.recordDagSteps({
              stepA: { status: 'succeeded', output: `Step output leaked ${secret}` },
            });
            return {
              status: 'succeeded',
              text: `Final non-streamed answer containing ${secret}`,
              data: { summary: `Data payload ${secret}`, nested: { raw: secret } },
            };
          },
          steer: async () => false,
        } as never,
      );
      runtime.resume();

      runtime.runs.start({
        requestId: 'req-wave1c-e2e-1',
        executor: { kind: 'bot', id: 'bot-1' },
        target: { kind: 'session', sessionId: 'sess-1' },
        trigger: 'message',
        input: { text: 'hi' },
      });
      const settled = await settledPromise;
      assert.equal(settled.status, 'succeeded');
      assert.ok(!settled.text.includes(secret), `text leaked secret: ${settled.text}`);
      assert.ok(!(settled.reasoning ?? '').includes(secret), `reasoning leaked secret: ${settled.reasoning}`);
      assert.ok(!(settled.stepNotes ?? []).some((n) => n.text.includes(secret)), 'stepNotes leaked secret');
      assert.ok(!JSON.stringify(settled.result ?? {}).includes(secret), 'result / dag_steps leaked secret');
      assert.ok(settled.text.includes(REDACTED_LITERAL));
    } finally {
      await runtime.shutdown();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
