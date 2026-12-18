import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import WebSocket from 'ws';
import {
  createClientHandshake,
  DualLaneScheduler,
  encodeBase64Url,
  formatRemoteScheduleHuman,
  RemoteProtocolError,
  RemoteRpcClient,
  WorkspaceFrameCache,
  type WirePacket,
} from '@tidehand/remote-protocol';
import { nobleCryptoProvider } from '@tidehand/remote-protocol/noble';
import { openWorkspace } from '../storage/sqlite';
import { createAttachments } from '../domains/attachments';
import { createAttention } from '../runtime/attention';
import type { Data, HostResponse, Run } from '../../shared/host';
import { createHostIdentityService } from './identity';
import { createRemoteDeviceStore } from './devices';
import { createRemoteEventBus } from './event-bus';
import { createRemoteGateway } from './gateway';
import { startHostLanServer, wrapWsAsTransportLink } from './lan-server';
import { createBotChatController, parseRichBlocks } from '../../../apps/mobile/src/features/bots/botChatStore';
import {
  buildSandboxedArtifactHtml,
  createAttentionController,
  isArtifactNavigationAllowed,
} from '../../../apps/mobile/src/features/attention/attentionStore';
import { createFlowController, validateFlowInputs } from '../../../apps/mobile/src/features/flows/flowStore';
import { uploadAttachmentChunked } from '../../../apps/mobile/src/features/media/transferClient';
import { createMobileHostManager } from '../../../apps/mobile/src/features/security/hostManager';

function createMemoryVault() {
  const map = new Map<string, string>();
  return {
    get: async (id: string) => map.get(id),
    set: async (id: string, value: string) => {
      map.set(id, value);
    },
  };
}

async function openAuthenticatedRpcClient(params: {
  wsUrl: string;
  hostId: string;
  hostPubKey: Uint8Array;
  deviceId: string;
  deviceSeed: Uint8Array;
  cert: Awaited<
    ReturnType<Awaited<ReturnType<ReturnType<typeof createHostIdentityService>['ensure']>>['signCertificate']>
  >;
}): Promise<RemoteRpcClient> {
  const ws = new WebSocket(params.wsUrl);
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });
  const link = wrapWsAsTransportLink(ws, 'lan');
  const hs = createClientHandshake({
    crypto: nobleCryptoProvider,
    hostId: params.hostId,
    hostPubKey: params.hostPubKey,
    deviceId: params.deviceId,
    deviceSeed: params.deviceSeed,
    cert: params.cert,
  });

  const session = await new Promise<ReturnType<typeof hs.complete>['session']>((resolve, reject) => {
    const scheduler = new DualLaneScheduler();
    scheduler.attachLink(link);
    const offFrame = link.onFrame((raw) => {
      const packet = JSON.parse(raw) as WirePacket;
      if (packet.kind === 'handshake' && packet.message.kind === 'e2ee.host.accept') {
        try {
          const done = hs.complete(packet.message);
          scheduler.enqueue({
            id: 'hs:confirm',
            lane: 'control',
            data: JSON.stringify({ kind: 'handshake', message: done.confirmMessage } satisfies WirePacket),
          });
          offFrame();
          scheduler.detachLink(false);
          resolve(done.session);
        } catch (err) {
          offFrame();
          reject(err);
        }
      }
    });
    scheduler.enqueue({
      id: 'hs:init',
      lane: 'control',
      data: JSON.stringify({ kind: 'handshake', message: hs.initMessage } satisfies WirePacket),
    });
  });

  await new Promise((r) => setTimeout(r, 25));
  const rpc = new RemoteRpcClient({ session, link });
  const ready = await rpc.hello();
  assert.equal(ready.hostId, params.hostId);
  return rpc;
}

test('Wave 4 E2E (M09 + M10 + M11 + M13 + M16): full mobile closure over real E2EE WebSocket', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-wave4-e2e-'));
  const store = openWorkspace(dir, () => {});
  const vault = createMemoryVault();
  const identitySvc = createHostIdentityService(store, vault);
  const identity = await identitySvc.ensure();
  const devices = createRemoteDeviceStore(store);
  devices.updateSettings({ enabled: true });

  // Seed a BOT, Task, and Schedule in SQLite.
  store.put('bots', { id: 'bot-1', version: 1, name: 'Harbor', role: 'Planner', workspacePath: '/Users/secret/work' });
  store.put('flows', {
    id: 'task-1',
    version: 1,
    name: 'Weekly Brief',
    goal: 'Summarize notes',
    inputFields: [
      { key: 'topic', label: 'Topic', type: 'text', required: true },
      { key: 'days', label: 'Days', type: 'number', required: true },
      { key: 'format', label: 'Format', type: 'select', required: true, options: ['md', 'txt'] },
    ],
  });
  store.put('schedules', {
    id: 'sched-1',
    version: 1,
    name: 'Morning Brief',
    frequency: 'weekdays',
    time: '09:00',
    enabled: true,
  });

  const attachments = createAttachments(store, dir);
  const runsMap = new Map<string, Run>();
  const attention = createAttention(store, (id) => runsMap.get(id), Date.now);
  const eventBus = createRemoteEventBus();
  attention.subscribe({
    onCreated: (rec) => eventBus.emitAttention('attention.created', rec as unknown as Data),
    onSettled: (rec) => eventBus.emitAttention('attention.settled', rec as unknown as Data),
  });

  // Track host-side mock business records to assert idempotency, steer, task origin, and A2UI.
  const sentRequestIds = new Map<string, { runId: string; messageId: string }>();
  let messageSendCount = 0;
  let steerSupported = true;
  let queuedLockState: { runId?: string; locked?: boolean } = {};
  let recordedA2ui: Data | undefined;
  let startedTaskOrigin: Data | undefined;
  let scheduleTrialCount = 0;
  let handoffRecorded: Data | undefined;

  const invokeHostAction = async (action: string, input: Data = {}): Promise<HostResponse> => {
    if (action === 'attachments.stageFromData') {
      return { ok: true, value: attachments.handlers['attachments.stageFromData'](input) };
    }
    if (action === 'attention.list') {
      return { ok: true, value: attention.handlers['attention.list'](input) };
    }
    if (action === 'attention.respond') {
      try {
        return { ok: true, value: attention.handlers['attention.respond'](input) };
      } catch (err) {
        const he = err as { code?: string; details?: Data };
        return { ok: false, error: { code: he.code ?? 'APPLICATION_ERROR', details: he.details } };
      }
    }
    if (action === 'conversations.send') {
      const reqId = String(input.requestId);
      const existing = sentRequestIds.get(reqId);
      if (existing) return { ok: true, value: existing };
      messageSendCount++;
      const created = { runId: `run-${messageSendCount}`, messageId: `msg-${messageSendCount}` };
      sentRequestIds.set(reqId, created);
      return { ok: true, value: created };
    }
    if (action === 'runs.cancel') {
      eventBus.emitRunEvent(String(input.runId), 99, 'settled', { status: 'cancelled' });
      return { ok: true, value: { cancelled: true } };
    }
    if (action === 'runs.lockQueuedEdit') {
      queuedLockState = { runId: String(input.runId), locked: Boolean(input.locked) };
      return { ok: true, value: { runId: String(input.runId), locked: Boolean(input.locked) } };
    }
    if (action === 'runs.steerCapability') {
      return { ok: true, value: { supported: steerSupported } };
    }
    if (action === 'runs.steerActive') {
      return { ok: true, value: { delivery: 'steered', runId: 'run-1' } };
    }
    if (action === 'mcpApps.recordA2uiAction') {
      recordedA2ui = input;
      return { ok: true, value: { recorded: true, summary: input.summary ?? 'Submitted' } };
    }
    if (action === 'flows.list') {
      return { ok: true, value: store.list('flows') };
    }
    if (action === 'schedules.list') {
      return { ok: true, value: store.list('schedules') };
    }
    if (action === 'flows.start') {
      startedTaskOrigin = input.origin as Data;
      return { ok: true, value: { runId: 'task-run-1' } };
    }
    if (action === 'flows.handoffToBot') {
      handoffRecorded = input;
      return { ok: true, value: { sessionId: 'handoff-sess-1', runId: 'handoff-run-1' } };
    }
    if (action === 'schedules.setEnabled') {
      const rule = store.get<{ id: string; version: number; enabled: boolean }>('schedules', String(input.id))!;
      const updated = store.put('schedules', { ...rule, enabled: Boolean(input.enabled), version: rule.version + 1 });
      return { ok: true, value: updated };
    }
    if (action === 'schedules.runNow') {
      scheduleTrialCount++;
      return { ok: true, value: { runId: `trial-${scheduleTrialCount}`, trigger: 'schedule_trial' } };
    }
    return { ok: false, error: { code: 'ACTION_UNSUPPORTED' } };
  };

  const gateway = createRemoteGateway({
    store,
    hostVersion: '0.1.0',
    stagingRoot: dir,
    getHostIdentity: async () => ({ hostId: identity.hostId, hostName: identity.hostName }),
    isEnabled: () => devices.getSettings().enabled,
    invokeHostAction,
    eventBus,
  });

  const lanServer = await startHostLanServer({
    host: '127.0.0.1',
    port: 0,
    advertiseMdns: false,
    getIdentity: () => identitySvc.ensure(),
    devices,
    gateway,
    onLanPairSubmitted: async () => {},
  });

  const phoneSeed = nobleCryptoProvider.randomBytes(32);
  const phonePub = encodeBase64Url(nobleCryptoProvider.ed25519PublicKey(phoneSeed));
  const rec = devices.admitDevice({
    deviceId: 'iphone-w4',
    name: 'iPhone 16 Pro',
    platform: 'ios',
    publicKey: phonePub,
  });
  const cert = await identity.signCertificate(rec.id, rec.publicKey, rec.authEpoch);

  const rpc = await openAuthenticatedRpcClient({
    wsUrl: lanServer.wsUrl,
    hostId: identity.hostId,
    hostPubKey: identity.hostPubKey,
    deviceId: 'iphone-w4',
    deviceSeed: phoneSeed,
    cert,
  });

  try {
    // ── M09: Idempotent send, real-time stream, cancel, Steer, queue edit lock, rich blocks ──
    const chat = createBotChatController(rpc);
    const s1 = await chat.sendMessage({ botId: 'bot-1', sessionId: 'sess-1', text: 'Hello Mac', draftKey: 'draft-1' });
    assert.equal(s1.runId, 'run-1');
    // Simulate weak-network retry reusing identical requestId -> still 1 message created!
    const directRetry = await rpc.invoke<{ runId: string }>('conversations.send', {
      botId: 'bot-1',
      sessionId: 'sess-1',
      text: 'Hello Mac',
      requestId: s1.requestId,
    });
    assert.equal(directRetry.runId, 'run-1');
    assert.equal(messageSendCount, 1, 'AC-M09-4: retry must not duplicate message');

    // Stream deltas + steps + cancel synchronization.
    eventBus.emitRunEvent('run-1', 1, 'delta', { text: 'Streaming ' });
    eventBus.emitRunEvent('run-1', 2, 'delta', { text: 'reply!' });
    eventBus.emitRunEvent('run-1', 3, 'step', { id: 'st1', title: 'Read files', status: 'confirmed' });
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(chat.getActiveRun('run-1')?.text, 'Streaming reply!');
    assert.equal(chat.getActiveRun('run-1')?.steps.length, 1);

    await chat.cancelRun('run-1');
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(chat.getActiveRun('run-1')?.status, 'cancelled');

    // Queue edit lock + Steer supported vs unsupported fallback.
    await chat.lockQueuedEdit('run-q1', true);
    assert.deepEqual(queuedLockState, { runId: 'run-q1', locked: true });
    const steered = await chat.steerOrQueue({ botId: 'bot-1', sessionId: 'sess-1', text: 'Focus on perf' });
    assert.equal(steered.delivery, 'steered');
    steerSupported = false;
    const queued = await chat.steerOrQueue({ botId: 'bot-1', sessionId: 'sess-1', text: 'Next item' });
    assert.equal(queued.delivery, 'queued');

    // Rich block parser handles 3000+ chars, fenced code, and Markdown tables cleanly.
    const longMd = `${'Summary paragraph. '.repeat(180)}\n\n\`\`\`ts\nconst x = 1;\n\`\`\`\n\n| ColA | ColB |\n| --- | --- |\n| 1 | 2 |`;
    const blocks = parseRichBlocks(longMd);
    assert.equal(blocks.map((b) => b.kind).join(','), 'paragraph,code,table');
    chat.dispose();

    // ── M10 + M16: F10 approval, high-risk confirmation, race conflict, A2UI, redaction, sandbox ──
    const att = createAttentionController(rpc);
    await att.sync();

    // Create a high-risk approval whose summary accidentally contains secrets (AC-M16-2 & AC-M16-3).
    const fakeRun: Run = {
      id: 'run-att-1',
      version: 1,
      status: 'waiting_approval',
      request: {
        id: 'req-run-1',
        executor: { kind: 'bot', id: 'bot-1' },
        trigger: 'user',
        target: { sessionId: 'sess-1' },
        origin: { kind: 'desktop' },
      },
      createdAt: Date.now(),
    } as unknown as Run;
    runsMap.set(fakeRun.id, fakeRun);

    const ac = new AbortController();
    const askPromise = attention.ask(
      fakeRun,
      'approval',
      {
        toolName: 'shell_exec',
        risk: 'high',
        summary:
          'Delete /Users/alice/tmp with key sk-test1234567890abcdef and Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.sig',
      },
      ac.signal,
    );
    await new Promise((r) => setTimeout(r, 40));

    assert.equal(att.pendingCount(), 1, 'AC-M10-1: mobile pending badge increments in real time');
    const pendingItem = att.listPending()[0]!;
    const summaryText = String(pendingItem.details.summary);
    // AC-M16-3: secrets & absolute paths are redacted before leaving Mac!
    assert.equal(summaryText.includes('sk-test1234567890abcdef'), false);
    assert.equal(summaryText.includes('/Users/alice/tmp'), false);
    assert.equal(summaryText.includes('eyJhbGciOiJIUzI1NiJ9'), false);

    // AC-M16-2: host rejects high-risk approval if confirmedHighRisk !== true (even bypassing mobile client!).
    await assert.rejects(
      () =>
        rpc.invoke('attention.respond', {
          attentionId: pendingItem.id,
          expectedVersion: pendingItem.version,
          requestId: 'bypass-1',
          decision: 'allow',
        }),
      (err: unknown) => err instanceof RemoteProtocolError && err.code === 'HIGH_RISK_CONFIRMATION_REQUIRED',
    );

    // With explicit second confirmation, approval succeeds cleanly.
    const approved = await att.respond({
      attentionId: pendingItem.id,
      decision: 'allow',
      confirmedHighRisk: true,
    });
    assert.equal(approved.status, 'submitted');
    const resolvedDecision = await askPromise;
    assert.equal(resolvedDecision.decision, 'allow');

    // AC-M10-2: Concurrent desktop vs mobile race -> loser silently settles via ATTENTION_INACTIVE/VERSION_CONFLICT.
    const askPromise2 = attention.ask(fakeRun, 'approval', { toolName: 'read_note', risk: 'low' }, ac.signal);
    await new Promise((r) => setTimeout(r, 40));
    const item2 = att.listPending()[0]!;
    // Mac desktop wins the race first:
    attention.handlers['attention.respond']({
      attentionId: item2.id,
      expectedVersion: item2.version,
      requestId: 'mac-win-1',
      decision: 'allow',
    });
    await askPromise2;
    // Mobile submits stale version: gracefully returns already_settled without throwing!
    const mobileRaceResult = await att.respond({ attentionId: item2.id, decision: 'deny' });
    assert.equal(mobileRaceResult.status, 'already_settled');

    // AC-M10-3: A2UI card action submission.
    await att.submitA2uiAction({ surfaceId: 'surf-1', actionId: 'approve_plan', summary: 'Plan confirmed' });
    assert.equal(recordedA2ui?.surfaceId, 'surf-1');

    // AC-M10-4: HTML Artifact sandbox enforces zero-egress CSP and blocks navigation.
    const sandboxed = buildSandboxedArtifactHtml(
      '<script>fetch("https://evil.test"); window.open("https://evil.test");</script>',
    );
    assert.ok(sandboxed.includes("connect-src 'none'"));
    assert.ok(sandboxed.includes('SANDBOX_EGRESS_BLOCKED'));
    assert.equal(isArtifactNavigationAllowed('https://evil.test'), false);
    assert.equal(isArtifactNavigationAllowed('about:blank'), true);

    // AC-M16-1: L0 privilege escalations and Tier D actions 100% blocked.
    await assert.rejects(
      () => rpc.invoke('conversations.send', { botId: 'bot-1', permissionPolicy: 'trusted' }),
      (err: unknown) => err instanceof RemoteProtocolError && err.code === 'REMOTE_PRIVILEGE_REQUIRED',
    );
    await assert.rejects(
      () => rpc.invoke('models.saveConnection', { name: 'evil' }),
      (err: unknown) => err instanceof RemoteProtocolError && err.code === 'REMOTE_ACTION_NOT_ALLOWED',
    );
    await assert.rejects(
      () => rpc.invoke('grants.save', { tool: '*' }),
      (err: unknown) => err instanceof RemoteProtocolError && err.code === 'REMOTE_ACTION_NOT_ALLOWED',
    );
    att.dispose();

    // ── M11: Task validation, parameterized start, schedule toggle/trial, BOT handoff ──
    const tasksCtrl = createFlowController(rpc);
    const overview = await tasksCtrl.listOverview();
    assert.equal(overview.flows.length, 1);
    assert.equal(overview.schedules.length, 1);
    assert.equal(
      formatRemoteScheduleHuman({ frequency: 'weekdays', time: '09:00' }, 'zh-CN'),
      '工作日（周一至周五）09:00',
    );
    assert.equal(formatRemoteScheduleHuman({ frequency: 'weekdays', time: '09:00' }, 'en'), 'Weekdays at 09:00');

    // Missing required field rejected client-side before sending RPC.
    const fieldErrors = validateFlowInputs(overview.flows[0]!.inputFields!, { topic: '', days: 'bad', format: 'pdf' });
    assert.deepEqual(fieldErrors, { topic: 'REQUIRED', days: 'INVALID_NUMBER', format: 'INVALID_OPTION' });

    const startedTask = await tasksCtrl.startFlow({
      flowId: 'task-1',
      fields: overview.flows[0]!.inputFields,
      input: { topic: 'Q4', days: 7, format: 'md' },
    });
    assert.equal(startedTask.runId, 'task-run-1');
    assert.equal(startedTaskOrigin?.kind, 'remote_mobile');
    assert.equal(startedTaskOrigin?.deviceId, 'iphone-w4');

    await tasksCtrl.setScheduleEnabled('sched-1', false, 1);
    assert.equal(store.get<{ id: string; enabled: boolean }>('schedules', 'sched-1')?.enabled, false);
    const trial = await tasksCtrl.runScheduleNow('sched-1');
    assert.equal(trial.runId, 'trial-1');

    const handoff = await tasksCtrl.handoffToBot('task-run-1', 'bot-1');
    assert.equal(handoff.sessionId, 'handoff-sess-1');
    assert.equal(handoffRecorded?.botId, 'bot-1');

    // ── M13: Encrypted chunked upload, resume-from-index, cancel cleanup, size & checksum guards ──
    // Multi-chunk upload (700 KiB across 3 chunks @ 256 KiB) with dangerous extension `.sh` tagged safely.
    const payloadBytes = Buffer.alloc(700 * 1024, 0x61);
    payloadBytes.write('#!/bin/sh\necho ok\n', 0, 'utf8');
    const progressMarks: number[] = [];
    const uploaded = await uploadAttachmentChunked(rpc, {
      owner: { kind: 'bot', id: 'bot-1' },
      name: 'deploy.sh',
      mimeType: 'text/plain',
      bytes: payloadBytes,
      onProgress: (p) => progressMarks.push(p.percent),
    });
    assert.equal(uploaded.name, 'deploy.sh');
    assert.equal(uploaded.bytes, payloadBytes.byteLength);
    assert.equal(uploaded.dangerous, true);
    assert.equal(progressMarks.at(-1), 100);
    assert.equal(gateway.transfers.activeTransferCount(), 0);

    // Resume-from-index test: upload 1st chunk manually, inquire resume -> resumes at index 1!
    const resumeBytes = Buffer.alloc(600 * 1024, 0x42);
    const resumeSha = createHash('sha256').update(resumeBytes).digest('hex');
    const initResume = await rpc.invoke<{ transferId: string; chunkSize: number; totalChunks: number }>(
      'remote.transferInit',
      {
        direction: 'upload',
        owner: { kind: 'bot', id: 'bot-1' },
        name: 'report.pdf',
        mimeType: 'application/pdf',
        bytes: resumeBytes.byteLength,
        sha256: resumeSha,
        chunkSize: 256 * 1024,
      },
    );
    await new Promise<void>((resolve) => {
      rpc.sendBulkChunk(
        {
          kind: 'bulk.chunk',
          transferId: initResume.transferId,
          index: 0,
          total: initResume.totalChunks,
          dataB64: resumeBytes.subarray(0, 256 * 1024).toString('base64'),
        },
        (ack) => {
          assert.equal(ack.ok, true);
          resolve();
        },
      );
    });
    const resumedMeta = await uploadAttachmentChunked(rpc, {
      owner: { kind: 'bot', id: 'bot-1' },
      name: 'report.pdf',
      mimeType: 'application/pdf',
      bytes: resumeBytes,
      resumeTransferId: initResume.transferId,
    });
    assert.equal(resumedMeta.sha256, resumeSha);

    // Cancel immediately clears staging files on host (`AC-M13-2`).
    const cancelCtrl = new AbortController();
    cancelCtrl.abort();
    await assert.rejects(
      () =>
        uploadAttachmentChunked(rpc, {
          owner: { kind: 'bot', id: 'bot-1' },
          name: 'abort.txt',
          mimeType: 'text/plain',
          bytes: Buffer.from('cancel-me'),
          signal: cancelCtrl.signal,
        }),
      (err: unknown) => err instanceof RemoteProtocolError && err.code === 'TRANSFER_CANCELLED',
    );
    assert.equal(gateway.transfers.activeTransferCount(), 0);

    // AC-M13-4 (aligned to 50 MiB): 25 MiB init succeeds; > 50 MiB rejected with ATTACHMENT_TOO_LARGE; tampered final hash rejected with CHECKSUM_MISMATCH.
    const mediumInit = await rpc.invoke<{ transferId: string; totalChunks: number }>('remote.transferInit', {
      direction: 'upload',
      owner: { kind: 'bot', id: 'bot-1' },
      name: 'clip.mp4',
      mimeType: 'video/mp4',
      bytes: 25 * 1024 * 1024,
      sha256: '1'.repeat(64),
    });
    assert.ok(mediumInit.transferId);
    await rpc.invoke('remote.transferCancel', { transferId: mediumInit.transferId });

    await assert.rejects(
      () =>
        rpc.invoke('remote.transferInit', {
          direction: 'upload',
          owner: { kind: 'bot', id: 'bot-1' },
          name: 'huge.bin',
          mimeType: 'application/octet-stream',
          bytes: 51 * 1024 * 1024,
          sha256: '0'.repeat(64),
        }),
      (err: unknown) =>
        err instanceof RemoteProtocolError &&
        err.code === 'ATTACHMENT_TOO_LARGE' &&
        err.details?.maxBytes === 50 * 1024 * 1024,
    );

    const tamperInit = await rpc.invoke<{ transferId: string }>('remote.transferInit', {
      direction: 'upload',
      owner: { kind: 'bot', id: 'bot-1' },
      name: 'tamper.txt',
      mimeType: 'text/plain',
      bytes: 5,
      sha256: 'f'.repeat(64),
    });
    await new Promise<void>((resolve) => {
      rpc.sendBulkChunk(
        {
          kind: 'bulk.chunk',
          transferId: tamperInit.transferId,
          index: 0,
          total: 1,
          dataB64: Buffer.from('hello').toString('base64'),
        },
        () => resolve(),
      );
    });
    await assert.rejects(
      () => rpc.invoke('remote.transferCommit', { transferId: tamperInit.transferId }),
      (err: unknown) => err instanceof RemoteProtocolError && err.code === 'CHECKSUM_MISMATCH',
    );
    assert.equal(gateway.transfers.activeTransferCount(), 0);

    // ── AC-M16-4: Atomic wipe on revocation leaves 0 credentials, 0 cache, 0 media residue ──
    const secretMap = new Map<string, string>();
    const cacheMap = new Map<string, string>();
    let mediaWipedHost = '';
    const workspaceCache = new WorkspaceFrameCache({
      getItem: (k) => cacheMap.get(k) ?? null,
      setItem: (k, v) => {
        cacheMap.set(k, v);
      },
      removeItem: (k) => {
        cacheMap.delete(k);
      },
    });
    const hostMgr = createMobileHostManager({
      secrets: {
        getItemAsync: async (k) => secretMap.get(k) ?? null,
        setItemAsync: async (k, v) => {
          secretMap.set(k, v);
        },
        deleteItemAsync: async (k) => {
          secretMap.delete(k);
        },
      },
      workspaceCache,
      mediaCache: {
        wipeHostMedia: async (h) => {
          mediaWipedHost = h;
        },
      },
    });
    await hostMgr.registerPairedHost({
      hostId: identity.hostId,
      hostName: identity.hostName,
      hostPubKey: identity.hostPubKeyB64u,
      relayUrl: 'https://relay.tidehand.app',
      deviceId: 'iphone-w4',
      deviceSeedB64u: encodeBase64Url(phoneSeed),
      cert,
      pairedAt: Date.now(),
    });
    await workspaceCache.saveSkeleton(identity.hostId, { bots: [{ id: 'bot-1', name: 'Harbor' }] });
    assert.ok(await hostMgr.getActiveHost());

    await hostMgr.wipeRevokedHost(identity.hostId);
    assert.equal(await hostMgr.getActiveHost(), null);
    assert.equal(secretMap.size, 0);
    assert.equal(cacheMap.size, 0);
    assert.equal(mediaWipedHost, identity.hostId);
  } finally {
    rpc.close();
    await lanServer.close();
    gateway.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
