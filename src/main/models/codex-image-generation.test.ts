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
import { createRuntime } from '../runtime/runs';
import { openWorkspace } from '../storage/sqlite';
import { createCodex } from './codex';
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
