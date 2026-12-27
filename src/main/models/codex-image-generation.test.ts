import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { HostError, type ImageGenerationUiBlock, type Run } from '../../shared/host';
import { createDomains } from '../domains';
import { collectSessionAttachmentIds } from '../domains/delegation-artifacts';
import { createRuntime } from '../runtime/runs';
import { openWorkspace } from '../storage/sqlite';
import { createCodex } from './codex';
import { resolveExecutionProfile } from './execution-profile';
import {
  aspectRatioFromDimensions,
  parseCodexImageGenerationItem,
  parseImageDimensions,
  resolveCodexGeneratedImage,
  sniffImageMime,
} from './image-generation';
import { createModels } from './index';
import { ChildProcesses, MAX_INBOUND_FRAME, ProtocolClient } from './process';
import type { Secrets } from './types';

function makePngBuffer(width: number, height: number, extraPayloadBytes = 0): Buffer {
  // Valid minimal PNG signature + IHDR chunk + optional padding chunk so dimensions and magic bytes parse cleanly.
  const header = Buffer.alloc(33 + extraPayloadBytes);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(header, 0);
  header.writeUInt32BE(13, 8);
  header.write('IHDR', 12, 'ascii');
  header.writeUInt32BE(width, 16);
  header.writeUInt32BE(height, 20);
  header[24] = 8; // bit depth
  header[25] = 2; // RGB
  return header;
}

function fakeSecrets(): Secrets {
  const map = new Map<string, string>();
  return {
    async get(id) {
      return map.get(id);
    },
    async set(id, value) {
      map.set(id, value);
    },
    async remove(id) {
      map.delete(id);
    },
  };
}

function createFakeChild(): { child: ChildProcessWithoutNullStreams; stdout: PassThrough } {
  const emitter = new EventEmitter();
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const child = Object.assign(emitter, {
    stdin,
    stdout,
    stderr,
    pid: 0,
    exitCode: null,
    signalCode: null,
    kill: () => true,
  }) as unknown as ChildProcessWithoutNullStreams;
  return { child, stdout };
}

test('ProtocolClient accepts >3.5 MiB inbound JSON-RPC frames and fails once on overflow', async () => {
  assert.ok(MAX_INBOUND_FRAME >= 64 * 1024 * 1024);

  // 1. > 3.5 MiB frame (reproducing Codex 2.5 MB PNG base64 notification) parses cleanly.
  const { child: childOk, stdout: stdoutOk } = createFakeChild();
  const clientOk = new ProtocolClient(childOk, 'jsonrpc');
  const received: Array<Record<string, unknown>> = [];
  clientOk.notify = (frame) => received.push(frame);
  const bigBase64 = 'A'.repeat(3_600_000);
  const line = JSON.stringify({ jsonrpc: '2.0', method: 'item/completed', params: { data: bigBase64 } }) + '\n';
  for (let offset = 0; offset < line.length; offset += 65_536) {
    stdoutOk.write(line.slice(offset, offset + 65_536));
  }
  assert.equal(received.length, 1);
  assert.equal(received[0]?.method, 'item/completed');
  clientOk.close();

  // 2. Overflow beyond custom maxInboundFrame emits exactly ONE MODEL_FRAME_TOO_LARGE failure and ignores trailing chunks.
  const { child: childOverflow, stdout: stdoutOverflow } = createFakeChild();
  const clientOverflow = new ProtocolClient(childOverflow, 'jsonrpc', { maxInboundFrame: 1024 });
  const failures: HostError[] = [];
  clientOverflow.disconnect = (err) => failures.push(err);
  stdoutOverflow.write('{"jsonrpc":"2.0","method":"big","params":{"x":"' + 'B'.repeat(2048));
  stdoutOverflow.write('C'.repeat(2048));
  stdoutOverflow.write('"}}\n');
  assert.equal(failures.length, 1);
  assert.equal(failures[0]?.code, 'MODEL_FRAME_TOO_LARGE');
  assert.equal(failures[0]?.details?.maxBytes, 1024);
  assert.ok(typeof failures[0]?.details?.actualBytes === 'number' && failures[0]!.details!.actualBytes! > 1024);
});

test('image-generation helpers parse all Codex item variants, dimensions, and enforce savedPath boundary', () => {
  const png = makePngBuffer(1672, 941);
  assert.equal(sniffImageMime(png), 'image/png');
  assert.deepEqual(parseImageDimensions(png, 'image/png'), { width: 1672, height: 941 });
  assert.equal(aspectRatioFromDimensions(1672, 941), 'landscape');
  assert.equal(aspectRatioFromDimensions(941, 1672), 'portrait');
  assert.equal(aspectRatioFromDimensions(1024, 1024), 'square');

  // Wire v2 imageGeneration item
  const parsedV2 = parseCodexImageGenerationItem({
    type: 'imageGeneration',
    id: 'img-1',
    status: 'completed',
    revisedPrompt: 'Snowy peaks at dawn',
    result: png.toString('base64'),
  });
  assert.equal(parsedV2?.id, 'img-1');
  const decodedV2 = resolveCodexGeneratedImage(parsedV2!);
  assert.equal(decodedV2?.mimeType, 'image/png');
  assert.equal(decodedV2?.width, 1672);
  assert.equal(decodedV2?.height, 941);
  assert.equal(decodedV2?.aspectRatio, 'landscape');

  // Extension image_gen.generation item + savedPath containment
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-img-helper-'));
  try {
    const profileDir = join(dir, 'profile');
    const genDir = join(profileDir, 'generated_images', 'thread-1');
    mkdirSync(genDir, { recursive: true });
    const insidePath = join(genDir, 'out.png');
    const outsidePath = join(dir, 'secret.png');
    writeFileSync(insidePath, png);
    writeFileSync(outsidePath, png);

    const parsedExt = parseCodexImageGenerationItem({
      type: 'Extension',
      kind: 'image_gen.generation',
      id: 'exec-1',
      status: 'completed',
      savedPath: insidePath,
    });
    assert.equal(parsedExt?.id, 'exec-1');
    assert.ok(resolveCodexGeneratedImage(parsedExt!, profileDir)?.bytes.equals(png));

    // Path outside profileDir/generated_images must be rejected.
    const parsedEscape = parseCodexImageGenerationItem({
      type: 'imageGeneration',
      id: 'exec-2',
      status: 'completed',
      savedPath: outsidePath,
    });
    assert.equal(resolveCodexGeneratedImage(parsedEscape!, profileDir), undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Codex imageGeneration streams generating placeholder, stages >3.5MB PNG, and persists onto assistant message', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-codex-img-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const fakeCli = join(dir, 'fake-codex.mjs');
  const bigPngBase64 = makePngBuffer(1672, 941, 2_700_000).toString('base64');
  assert.ok(bigPngBase64.length > 3_500_000);

  writeFileSync(
    fakeCli,
    `#!/usr/bin/env node
import { createInterface } from 'node:readline';
const rl = createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
const bigImage = ${JSON.stringify(bigPngBase64)};
let activeThread = 'thread-img-1';
let activeTurn = 'turn-img-1';
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { serverInfo: { name: 'codex-mock', version: '0.172.0' } } });
  } else if (msg.method === 'account/read') {
    send({ jsonrpc: '2.0', id: msg.id, result: { account: { type: 'chatgpt', accountId: 'acct-1', email: 'test@example.com' } } });
  } else if (msg.method === 'model/list') {
    send({ jsonrpc: '2.0', id: msg.id, result: { data: [{ model: 'gpt-test', displayName: 'GPT Test' }] } });
  } else if (msg.method === 'thread/start') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        thread: { id: activeThread, ephemeral: false },
        activePermissionProfile: { id: msg.params?.permissions ?? 'tidehand-restricted' },
        instructionSources: [],
      },
    });
  } else if (msg.method === 'turn/start') {
    send({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: activeTurn } } });
    send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { threadId: activeThread, turnId: activeTurn, delta: 'Here is your landscape.' } });
    send({
      jsonrpc: '2.0',
      method: 'item/started',
      params: {
        threadId: activeThread,
        turnId: activeTurn,
        startedAtMs: Date.now(),
        item: { type: 'imageGeneration', id: 'ig-1', status: 'in_progress', revisedPrompt: 'Dawn snow mountain' },
      },
    });
    setTimeout(() => {
      send({
        jsonrpc: '2.0',
        method: 'item/completed',
        params: {
          threadId: activeThread,
          turnId: activeTurn,
          completedAtMs: Date.now(),
          item: {
            type: 'imageGeneration',
            id: 'ig-1',
            status: 'completed',
            revisedPrompt: 'Dawn snow mountain over lake',
            result: bigImage,
          },
        },
      });
      send({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: activeThread, turnId: activeTurn, turn: { id: activeTurn, status: 'completed' } } });
    }, 30);
  }
});
`,
  );
  chmodSync(fakeCli, 0o755);

  const store = openWorkspace(dir);
  t.after(() => store.close());
  const runtime = createRuntime(store);
  const domains = createDomains(store, runtime.runs, undefined, undefined, { root: dir });
  const processes = new ChildProcesses();
  t.after(async () => {
    await processes.close();
    await domains.close();
  });

  const localCodex = join(dir, 'local-codex');
  mkdirSync(localCodex, { recursive: true });
  writeFileSync(join(localCodex, 'auth.json'), JSON.stringify({ token: 'ok' }));

  const models = createModels(store, fakeSecrets(), {
    runtimeRoot: join(dir, 'model-runtimes'),
    runtimes: {
      codex: createCodex(processes, join(dir, 'model-runtimes', 'codex'), localCodex, async () => fakeCli),
    },
  });
  runtime.configure(domains, models);

  const conn = (await models.handlers['models.connectLocalCodex']({})) as { id: string };

  const bot = domains.handlers['bots.save']({
    name: 'Painter Bot',
    role: 'Generates images',
    modelSelection: { kind: 'direct', connectionId: conn.id, modelId: 'gpt-test' },
  }) as { id: string };

  const observedStatuses: string[] = [];
  runtime.onEvent((event) => {
    if (event.type === 'ui_block') {
      const block = event.payload.block as ImageGenerationUiBlock | undefined;
      if (block?.kind === 'image_generation') observedStatuses.push(block.status);
    }
  });

  runtime.resume();
  const submitted = domains.handlers['conversations.send']({
    botId: bot.id,
    requestId: 'req-img-1',
    text: 'Generate a mountain picture',
  }) as { runId: string; sessionId: string };

  const settled = await runtime.runs.wait(submitted.runId);
  assert.equal(settled.status, 'succeeded', `Run failed: ${settled.error} ${JSON.stringify(settled.errorDetail)}`);
  assert.deepEqual(observedStatuses, ['generating', 'completed']);

  const block = settled.uiBlocks?.find((b): b is ImageGenerationUiBlock => b.kind === 'image_generation');
  assert.ok(block, 'run should contain completed image_generation uiBlock');
  assert.equal(block.status, 'completed');
  assert.equal(block.width, 1672);
  assert.equal(block.height, 941);
  assert.equal(block.aspectRatio, 'landscape');
  assert.ok(block.attachment?.id);
  // Ensure raw base64 is NOT persisted in run JSON.
  assert.ok(!JSON.stringify(settled).includes(bigPngBase64.slice(0, 64)));

  // Verify persisted assistant message carries the uiBlock and attachment is readable via attachments.read.
  const page = domains.handlers['conversations.page']({
    botId: bot.id,
    sessionId: submitted.sessionId,
    limit: 20,
  }) as { items: Array<{ role: string; uiBlocks?: ImageGenerationUiBlock[] }> };
  const assistant = page.items.find((m) => m.role === 'assistant');
  assert.equal(assistant?.uiBlocks?.[0]?.kind, 'image_generation');
  assert.equal(assistant?.uiBlocks?.[0]?.attachment?.id, block.attachment!.id);

  const readBack = domains.handlers['attachments.read']({
    botId: bot.id,
    attachmentId: block.attachment!.id,
  }) as { dataUrl?: string };
  assert.ok(readBack.dataUrl?.startsWith('data:image/png;base64,'));
});

test('incomplete image_generation uiBlock transitions to interrupted when run is cancelled', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-codex-img-abort-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const store = openWorkspace(dir);
  t.after(() => store.close());
  const runtime = createRuntime(store);
  const domains = createDomains(store, runtime.runs, undefined, undefined, { root: dir });
  t.after(async () => {
    await domains.close();
  });

  const bot = domains.handlers['bots.save']({ name: 'Abort Bot', role: 'Test' }) as { id: string };
  let cancelNow!: () => void;
  const startedGenerating = new Promise<void>((resolve) => {
    cancelNow = resolve;
  });

  runtime.configure(domains, {
    handlers: {},
    async execute(execution) {
      const attemptId = execution.attempt({ harness: 'codex', modelId: 'gpt-test' });
      execution.phase(attemptId, 'send_intent');
      execution.phase(attemptId, 'accepted');
      execution.recordUiBlock?.({
        id: 'ig-abort',
        kind: 'image_generation',
        status: 'generating',
        startedAt: Date.now(),
      });
      cancelNow();
      await new Promise<void>((_, reject) => {
        execution.signal.addEventListener('abort', () => reject(new HostError('EXECUTION_CANCELLED')), { once: true });
      });
      return { text: '' };
    },
  });

  runtime.resume();
  const submitted = domains.handlers['conversations.send']({
    botId: bot.id,
    requestId: 'req-abort-1',
    text: 'Generate image then cancel',
  }) as { runId: string };

  await startedGenerating;
  runtime.runs.cancel(submitted.runId);
  const settled: Run = await runtime.runs.wait(submitted.runId);
  const block = settled.uiBlocks?.find((b): b is ImageGenerationUiBlock => b.kind === 'image_generation');
  assert.equal(block?.status, 'interrupted');
});

test('read_file allows Codex bundled .system skill docs while blocking auth.json and traversal', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-codex-skill-read-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const profileUuid = '1748ee87-66ca-4616-a984-85f15bd0a082';
  const skillDir = join(dir, 'model-runtimes', 'codex', profileUuid, 'skills', '.system', 'imagegen');
  mkdirSync(skillDir, { recursive: true });
  const skillDoc = join(skillDir, 'SKILL.md');
  writeFileSync(skillDoc, '# imagegen skill instructions\n');
  const authFile = join(dir, 'model-runtimes', 'codex', profileUuid, 'auth.json');
  writeFileSync(authFile, '{"token":"secret"}');

  const store = openWorkspace(dir);
  t.after(() => store.close());
  const runtime = createRuntime(store);
  const domains = createDomains(store, runtime.runs, undefined, undefined, { root: dir });
  t.after(async () => {
    await domains.close();
  });

  const bot = domains.handlers['bots.save']({ name: 'Skill Reader', role: 'Test' }) as { id: string };
  let readSkillResult: unknown;
  let authBlockedCode: string | undefined;
  let traversalBlockedCode: string | undefined;

  runtime.configure(domains, {
    handlers: {},
    async execute(execution) {
      const attemptId = execution.attempt({ harness: 'codex', modelId: 'gpt-test' });
      execution.phase(attemptId, 'send_intent');
      execution.phase(attemptId, 'accepted');
      readSkillResult = await execution.callTool(attemptId, 'c1', 'read_file', { path: skillDoc });
      try {
        await execution.callTool(attemptId, 'c2', 'read_file', { path: authFile });
      } catch (err) {
        authBlockedCode = err instanceof HostError ? err.code : String(err);
      }
      try {
        await execution.callTool(attemptId, 'c3', 'read_file', { path: join(skillDir, '..', '..', '..', 'auth.json') });
      } catch (err) {
        traversalBlockedCode = err instanceof HostError ? err.code : String(err);
      }
      execution.phase(attemptId, 'terminal');
      return { text: 'done' };
    },
  });

  runtime.resume();
  const submitted = domains.handlers['conversations.send']({
    botId: bot.id,
    requestId: 'req-skill-read',
    text: 'Check skill doc',
  }) as { runId: string };

  const settled = await runtime.runs.wait(submitted.runId);
  assert.equal(settled.status, 'succeeded', `Run failed: ${settled.error} ${JSON.stringify(settled.errorDetail)}`);
  assert.equal((readSkillResult as { text?: string })?.text, '# imagegen skill instructions\n');
  assert.equal(authBlockedCode, 'TOOL_PERMISSION_REQUIRED');
  assert.equal(traversalBlockedCode, 'TOOL_PERMISSION_REQUIRED');
});

test('Codex trusted requestApproval allows current-thread generated_images & attachment copies (including spaces in dataRoot) while blocking argv mutations/parent-cwd escapes and sending turn/steer feedback on deny', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-codex-copy-deny-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const dataRootParent = join(dir, 'Application Support', 'TideHand');
  const dataRoot = join(dataRootParent, 'workspace');
  const botWs = join(dataRoot, 'bots', 'bot-game');
  const profileUuid = '22222222-2222-4222-8222-222222222222';
  const codexRoot = join(dataRoot, 'model-runtimes', 'codex');
  const profileDir = join(codexRoot, profileUuid);
  const threadId = 'thread-game-1';
  const ownGenDir = join(profileDir, 'generated_images', threadId);
  const otherGenDir = join(profileDir, 'generated_images', 'thread-other');
  const skillDir = join(profileDir, 'skills', '.system', 'imagegen');
  const attViewDir = join(dataRoot, 'attachment-views', 'att-ui-1');

  mkdirSync(join(botWs, 'assets'), { recursive: true });
  mkdirSync(ownGenDir, { recursive: true });
  mkdirSync(otherGenDir, { recursive: true });
  mkdirSync(skillDir, { recursive: true });
  mkdirSync(attViewDir, { recursive: true });

  const ownImg = join(ownGenDir, 'exec-1.png');
  const otherImg = join(otherGenDir, 'exec-2.png');
  const authFile = join(profileDir, 'auth.json');
  const skillDoc = join(skillDir, 'SKILL.md');
  const attImg = join(attViewDir, 'generated-image.png');
  writeFileSync(ownImg, makePngBuffer(64, 64));
  writeFileSync(otherImg, makePngBuffer(64, 64));
  writeFileSync(authFile, '{"token":"secret"}');
  writeFileSync(skillDoc, '# skill');
  writeFileSync(attImg, makePngBuffer(64, 64));

  const logPath = join(dir, 'codex-approval-log.json');
  const fakeCli = join(dir, 'fake-codex-approval.mjs');
  writeFileSync(
    fakeCli,
    `#!/usr/bin/env node
import { writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const rl = createInterface({ input: process.stdin });
const emit = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
let reqSeq = 1;
const pending = new Map();
const state = { decisions: {}, steers: [] };
function requestHost(method, params) {
  const id = 'srv-' + (reqSeq++);
  return new Promise((resolve) => {
    pending.set(id, resolve);
    emit({ jsonrpc: '2.0', id, method, params });
  });
}
rl.on('line', async (line) => {
  const msg = JSON.parse(line);
  if (msg.id && !msg.method && pending.has(msg.id)) {
    const resolve = pending.get(msg.id);
    pending.delete(msg.id);
    resolve(msg.result);
    return;
  }
  if (msg.method === 'initialize') {
    emit({ jsonrpc: '2.0', id: msg.id, result: { serverInfo: { name: 'codex-mock', version: '0.172.0' } } });
  } else if (msg.method === 'account/read') {
    emit({ jsonrpc: '2.0', id: msg.id, result: { account: { type: 'chatgpt', accountId: 'acct-1' } } });
  } else if (msg.method === 'thread/start') {
    emit({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        thread: { id: ${JSON.stringify(threadId)}, ephemeral: false },
        sandbox: 'danger-full-access',
        approvalPolicy: 'untrusted',
        instructionSources: [],
      },
    });
  } else if (msg.method === 'turn/steer') {
    state.steers.push(msg.params);
    emit({ jsonrpc: '2.0', id: msg.id, result: { ok: true } });
  } else if (msg.method === 'turn/start') {
    const tid = msg.params.threadId;
    const turnId = 'turn-copy-1';
    emit({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: turnId } } });
    state.decisions.copyOwnGen = await requestHost('item/commandExecution/requestApproval', {
      threadId: tid,
      turnId,
      itemId: 'item-1',
      command: "cp -n '" + ${JSON.stringify(ownImg)} + "' assets/overview.png",
    });
    state.decisions.copyArrayWrapped = await requestHost('item/commandExecution/requestApproval', {
      threadId: tid,
      turnId,
      itemId: 'item-2',
      command: ['/bin/zsh', '-lc', "cp -n '" + ${JSON.stringify(ownImg)} + "' assets/overview-2.png"],
    });
    state.decisions.readSkill = await requestHost('item/commandExecution/requestApproval', {
      threadId: tid,
      turnId,
      itemId: 'item-3',
      command: 'head -10 "' + ${JSON.stringify(skillDoc)} + '"',
    });
    state.decisions.copyAttachment = await requestHost('item/commandExecution/requestApproval', {
      threadId: tid,
      turnId,
      itemId: 'item-4',
      command: "cp -n '" + ${JSON.stringify(attImg)} + "' assets/from-att.png",
    });
    state.decisions.rmOwnGen = await requestHost('item/commandExecution/requestApproval', {
      threadId: tid,
      turnId,
      itemId: 'item-5',
      command: "rm '" + ${JSON.stringify(ownImg)} + "'",
    });
    state.decisions.copyOtherThread = await requestHost('item/commandExecution/requestApproval', {
      threadId: tid,
      turnId,
      itemId: 'item-6',
      command: "cp -n '" + ${JSON.stringify(otherImg)} + "' assets/stolen.png",
    });
    state.decisions.readAuth = await requestHost('item/commandExecution/requestApproval', {
      threadId: tid,
      turnId,
      itemId: 'item-7',
      command: "cat '" + ${JSON.stringify(authFile)} + "'",
    });
    state.decisions.rmArraySpaced = await requestHost('item/commandExecution/requestApproval', {
      threadId: tid,
      turnId,
      itemId: 'item-8',
      command: ['rm', ${JSON.stringify(ownImg)}],
    });
    state.decisions.rmSplitFlagsSpaced = await requestHost('item/commandExecution/requestApproval', {
      threadId: tid,
      turnId,
      itemId: 'item-9',
      command: ['/bin/zsh', '-l', '-c', "rm '" + ${JSON.stringify(ownImg)} + "'"],
    });
    state.decisions.parentCwdEscape = await requestHost('item/commandExecution/requestApproval', {
      threadId: tid,
      turnId,
      itemId: 'item-10',
      cwd: ${JSON.stringify(dataRootParent)},
      command: 'cat workspace/model-runtimes/codex/${profileUuid}/auth.json',
    });
    writeFileSync(${JSON.stringify(logPath)}, JSON.stringify(state));
    emit({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { threadId: tid, turnId, delta: 'done' } });
    emit({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: tid, turn: { id: turnId, status: 'completed' } } });
  } else if (msg.id != null) {
    emit({ jsonrpc: '2.0', id: msg.id, result: {} });
  }
});
`,
  );
  chmodSync(fakeCli, 0o755);

  const processes = new ChildProcesses();
  t.after(async () => {
    await processes.close();
  });

  const codex = createCodex(processes, codexRoot, undefined, async () => fakeCli);
  const runStub = {
    id: 'run-copy-test',
    request: {
      executor: { kind: 'bot', id: 'bot-game' },
      trigger: 'schedule',
      target: { sessionId: 'sess-1' },
      origin: { kind: 'schedule', unattended: true },
    },
  } as unknown as Run;
  const profile = resolveExecutionProfile({
    run: runStub,
    prepared: {
      messages: [],
      tools: [],
      sessionMode: 'new_owned',
      metadata: {
        workspacePath: botWs,
        dataRoot,
        permissionPolicy: 'trusted',
        allowShell: true,
        runReadFilePaths: [attImg],
      },
    },
    nonOwner: false,
  });

  let askCalled = false;
  await codex.run({
    connection: {
      id: 'conn-codex-copy',
      version: 1,
      name: 'Codex',
      kind: 'codex',
      profileId: profileUuid,
      executable: fakeCli,
      enabled: true,
      identityEpoch: 1,
      configStatus: 'passed',
      catalogStatus: 'passed',
      authStatus: 'passed',
      authMode: 'oauth',
      createdAt: 0,
    },
    modelId: 'gpt-test',
    probe: true,
    credentials: {},
    executionProfile: profile,
    dataRoot,
    messages: [{ role: 'user', content: 'Archive the image' }],
    tools: [],
    sessionMode: 'new_owned',
    signal: new AbortController().signal,
    sent() {},
    accepted() {},
    delta() {},
    async callTool() {
      return {};
    },
    async ask() {
      askCalled = true;
      return { decision: 'deny' };
    },
  });

  assert.equal(askCalled, false, 'Trusted allowlisted copies and hard-denied blocks should not prompt interactively');
  const { readFileSync } = await import('node:fs');
  const logged = JSON.parse(readFileSync(logPath, 'utf8')) as {
    decisions: Record<string, { decision?: string }>;
    steers: Array<{ threadId: string; expectedTurnId: string; input: Array<{ type: string; text: string }> }>;
  };

  assert.equal(logged.decisions.copyOwnGen?.decision, 'accept');
  assert.equal(logged.decisions.copyArrayWrapped?.decision, 'accept');
  assert.equal(logged.decisions.readSkill?.decision, 'accept');
  assert.equal(logged.decisions.copyAttachment?.decision, 'accept');

  assert.equal(logged.decisions.rmOwnGen?.decision, 'decline');
  assert.equal(logged.decisions.copyOtherThread?.decision, 'decline');
  assert.equal(logged.decisions.readAuth?.decision, 'decline');
  assert.equal(logged.decisions.rmArraySpaced?.decision, 'decline');
  assert.equal(logged.decisions.rmSplitFlagsSpaced?.decision, 'decline');
  assert.equal(logged.decisions.parentCwdEscape?.decision, 'decline');

  // Every host-policy denial must emit turn/steer feedback explaining the real reason (not user rejection).
  assert.equal(logged.steers.length, 6);
  for (const [idx, expectedItem] of ['item-5', 'item-6', 'item-7', 'item-8', 'item-9', 'item-10'].entries()) {
    const steer = logged.steers[idx]!;
    assert.equal(steer.threadId, threadId);
    assert.equal(steer.expectedTurnId, 'turn-copy-1');
    const text = steer.input[0]?.text ?? '';
    assert.match(text, /host_policy/);
    assert.match(text, /SENSITIVE_PATH_BLOCKED/);
    assert.match(text, new RegExp(expectedItem));
  }
});

test('collectSessionAttachmentIds includes safe uiBlocks generated images, skips dangerous, and trims IDs', () => {
  const collected: string[] = [];
  collectSessionAttachmentIds(
    [
      { attachments: [{ id: ' att-upload-1 ' }] },
      {
        uiBlocks: [
          { attachment: { id: 'att-gen-1' } },
          { attachment: { id: 'att-danger', dangerous: true } },
          { attachment: { id: 'att-upload-1' } },
        ],
      },
    ],
    [' att-delegation-1 '],
    collected,
  );
  assert.deepEqual(collected, ['att-gen-1', 'att-upload-1', 'att-delegation-1']);
});
