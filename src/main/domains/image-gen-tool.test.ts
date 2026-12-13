import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { deflateSync } from 'node:zlib';
import { HostError, type AttachmentMeta, type Data, type Execution, type Run, type Store } from '../../shared/host';
import type { Connection } from '../models/types';
import type { PrincipalAclPolicy } from '../remote/acl';
import { openWorkspace } from '../storage/sqlite';
import { consumeRunDeliverableAttachments } from './attach-file-tool';
import {
  executeGenerateImage,
  GENERATE_IMAGE_SPEC,
  resolveImageProviderCredentials,
  type GenerateImageDeps,
} from './image-gen-tool';
import type { DomainSecrets } from './mcp';

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function memorySecrets(): DomainSecrets {
  const map = new Map<string, string>();
  return {
    async get(id: string) {
      return map.get(id);
    },
    async set(id: string, value: string) {
      map.set(id, value);
    },
    async remove(id: string) {
      map.delete(id);
    },
  };
}

// IEEE 802.3 CRC32 used to synthesize structurally valid PNG fixtures for tests.
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = CRC32_TABLE[(crc ^ buf[i]!) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeAndData = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(typeAndData), 0);
  return Buffer.concat([len, typeAndData, crcBuf]);
}

function makeValidPng(width = 4, height = 3): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const rowBytes = 1 + width * 3;
  const raw = Buffer.alloc(height * rowBytes, 0x40);
  for (let y = 0; y < height; y++) {
    raw[y * rowBytes] = 0; // filter byte = None
  }
  const idat = deflateSync(raw);

  return Buffer.concat([sig, pngChunk('IHDR', ihdr), pngChunk('IDAT', idat), pngChunk('IEND', Buffer.alloc(0))]);
}

const publicLookup = async () => [{ address: '93.184.216.34', family: 4 }];

function makeConnection(overrides: Partial<Connection> & { id: string }): Connection {
  return {
    version: 1,
    name: overrides.id,
    kind: 'pi',
    enabled: true,
    identityEpoch: 1,
    configStatus: 'passed',
    catalogStatus: 'passed',
    authStatus: 'passed',
    ...overrides,
  };
}

function makeExecution(botId: string, runId = 'run-img-1', origin?: Data): Execution {
  const controller = new AbortController();
  const run: Run = {
    id: runId,
    version: 1,
    status: 'running',
    lastSeq: 0,
    text: '',
    request: {
      requestId: `req-${runId}`,
      trigger: 'bot_message',
      executor: { kind: 'bot', id: botId },
      target: { sessionId: 'sess-1' },
      ...(origin ? { origin } : {}),
    },
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  return {
    run,
    prepared: {
      sessionMode: 'host',
      messages: [],
      tools: [],
      metadata: {},
    },
    signal: controller.signal,
  } as unknown as Execution;
}

function makeStageAttachment(
  staged: Array<{ params: Data; meta: AttachmentMeta }>,
): NonNullable<GenerateImageDeps['stageRunAttachment']> {
  return (run, params) => {
    const meta: AttachmentMeta = {
      id: `att-${staged.length + 1}`,
      botId: run.request.executor.id,
      runId: run.id,
      name: params.name,
      mimeType: params.mimeType ?? 'image/png',
      bytes: params.bytes.byteLength,
      kind: 'image',
      origin: params.origin,
      ...(params.caption ? { caption: params.caption } : {}),
      sha256: createHash('sha256').update(params.bytes).digest('hex'),
      createdAt: Date.now(),
    };
    staged.push({ params: params as unknown as Data, meta });
    return meta;
  };
}

function setupBotWorkspace(
  store: Store,
  botId: string,
  workspacePath: string,
  permissionPolicy: 'ask' | 'workspace_auto' = 'workspace_auto',
): void {
  store.put('bots', {
    id: botId,
    version: 1,
    name: 'Design Bot',
    workspacePath,
    permissionPolicy,
  });
}

describe('generate_image tool spec & credential resolution', () => {
  it('exposes deferred presentation tool spec with expected defaults', () => {
    assert.equal(GENERATE_IMAGE_SPEC.name, 'generate_image');
    assert.equal(GENERATE_IMAGE_SPEC.domain, 'presentation');
    assert.equal(GENERATE_IMAGE_SPEC.approvalTier, 'L0_auto');
    assert.equal(GENERATE_IMAGE_SPEC.exposure, 'deferred');
    assert.equal(GENERATE_IMAGE_SPEC.annotations.readOnlyHint, false);
  });

  it('selects highest-priority enabled API-key provider and skips OAuth/disabled connections', async () => {
    const dir = makeTempDir('tidehand-img-creds-');
    const store = openWorkspace(dir);
    const secrets = memorySecrets();
    try {
      await secrets.set('sec-oauth', JSON.stringify({ apiKey: 'oauth-token' }));
      await secrets.set('sec-disabled', JSON.stringify({ apiKey: 'sk-disabled' }));
      await secrets.set('sec-gemini', 'AIza-raw-gemini-key');
      await secrets.set('sec-openai', JSON.stringify({ apiKey: 'sk-openai-key' }));
      await secrets.set('sec-xai', JSON.stringify({ apiKey: 'xai-secret-key' }));

      store.put(
        'model_connections',
        makeConnection({
          id: 'conn-oauth',
          presetId: 'chatgpt-siwc',
          authMode: 'oauth',
          secretId: 'sec-oauth',
          sortOrder: 0,
        }),
      );
      store.put(
        'model_connections',
        makeConnection({
          id: 'conn-disabled',
          presetId: 'openai-api',
          enabled: false,
          secretId: 'sec-disabled',
          sortOrder: 1,
        }),
      );
      store.put(
        'model_connections',
        makeConnection({
          id: 'conn-gemini',
          presetId: 'google-gemini-api',
          protocol: 'google-generative-ai',
          secretId: 'sec-gemini',
          sortOrder: 2,
          createdAt: 200,
        }),
      );
      store.put(
        'model_connections',
        makeConnection({
          id: 'conn-openai',
          presetId: 'openai-api',
          secretId: 'sec-openai',
          sortOrder: 5,
          createdAt: 100,
        }),
      );
      store.put(
        'model_connections',
        makeConnection({
          id: 'conn-xai',
          presetId: 'xai-api',
          secretId: 'sec-xai',
          createdAt: 50,
        }),
      );

      // Auto picks lowest sortOrder (Gemini = 2) over OpenAI = 5 and xAI = undefined (Infinity).
      const autoCreds = await resolveImageProviderCredentials(store, secrets, 'auto');
      assert.equal(autoCreds?.provider, 'gemini');
      assert.equal(autoCreds?.apiKey, 'AIza-raw-gemini-key');
      assert.equal(autoCreds?.defaultModel, 'gemini-2.5-flash-image');
      assert.equal(autoCreds?.baseUrl, 'https://generativelanguage.googleapis.com/v1beta');

      // Explicit preference selects matching provider.
      const openaiCreds = await resolveImageProviderCredentials(store, secrets, 'openai');
      assert.equal(openaiCreds?.provider, 'openai');
      assert.equal(openaiCreds?.apiKey, 'sk-openai-key');
      assert.equal(openaiCreds?.defaultModel, 'gpt-image-1');

      const xaiCreds = await resolveImageProviderCredentials(store, secrets, 'xai');
      assert.equal(xaiCreds?.provider, 'xai');
      assert.equal(xaiCreds?.apiKey, 'xai-secret-key');
      assert.equal(xaiCreds?.defaultModel, 'grok-imagine-image');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('throws MODEL_NOT_CONFIGURED with settings action when no supported API key exists', async () => {
    const dir = makeTempDir('tidehand-img-missing-');
    const store = openWorkspace(dir);
    const secrets = memorySecrets();
    const staged: Array<{ params: Data; meta: AttachmentMeta }> = [];
    try {
      await assert.rejects(
        () =>
          executeGenerateImage(
            {
              store,
              secrets,
              stageRunAttachment: makeStageAttachment(staged),
            },
            makeExecution('bot-1'),
            { prompt: 'A serene coastal lighthouse at sunset' },
          ),
        (err: unknown) => {
          assert.ok(err instanceof HostError);
          assert.equal(err.code, 'MODEL_NOT_CONFIGURED');
          assert.deepEqual(err.details?.action, { scope: 'settings', section: 'models' });
          assert.match(String(err.details?.message ?? ''), /Settings -> Models/);
          return true;
        },
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('generate_image provider execution', () => {
  it('supports OpenAI text-to-image generation, URL download with SSRF guard, and FormData edits', async () => {
    const dir = makeTempDir('tidehand-img-openai-');
    const wsDir = join(dir, 'workspace');
    mkdirSync(wsDir, { recursive: true });
    const store = openWorkspace(dir);
    const secrets = memorySecrets();
    const pngBytes = makeValidPng(8, 6);
    const refPath = join(wsDir, 'source.png');
    writeFileSync(refPath, makeValidPng(4, 4));
    setupBotWorkspace(store, 'bot-openai', wsDir);

    try {
      await secrets.set('sec-openai', JSON.stringify({ apiKey: 'sk-test-openai' }));
      store.put(
        'model_connections',
        makeConnection({ id: 'conn-openai', presetId: 'openai-api', secretId: 'sec-openai' }),
      );

      // 1. Standard JSON generation (16:9 -> 1536x1024, b64_json)
      const genCalls: Array<{ url: string; init?: RequestInit }> = [];
      const stagedGen: Array<{ params: Data; meta: AttachmentMeta }> = [];
      const genResult = await executeGenerateImage(
        {
          store,
          secrets,
          stageRunAttachment: makeStageAttachment(stagedGen),
          fetchImpl: async (url, init) => {
            genCalls.push({ url: String(url), init });
            return new Response(JSON.stringify({ data: [{ b64_json: pngBytes.toString('base64') }] }), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            });
          },
        },
        makeExecution('bot-openai', 'run-openai-gen'),
        { prompt: 'Minimalist mountain sunrise', aspectRatio: '16:9', quality: 'high', caption: 'Sunrise cover' },
      );

      assert.equal(genResult.ok, true);
      assert.equal(genResult.provider, 'openai');
      assert.equal(genResult.model, 'gpt-image-1');
      assert.equal(genResult.mimeType, 'image/png');
      assert.equal(genResult.width, 8);
      assert.equal(genResult.height, 6);
      assert.equal(genResult.bytes, pngBytes.byteLength);
      assert.equal(genCalls.length, 1);
      assert.equal(genCalls[0]!.url, 'https://api.openai.com/v1/images/generations');
      const sentBody = JSON.parse(String(genCalls[0]!.init?.body));
      assert.equal(sentBody.size, '1536x1024');
      assert.equal(sentBody.quality, 'high');
      assert.equal(stagedGen.length, 1);
      assert.equal(stagedGen[0]!.params.origin, 'generated');
      assert.equal(stagedGen[0]!.params.caption, 'Sunrise cover');

      const delivered = consumeRunDeliverableAttachments(store, 'run-openai-gen');
      assert.equal(delivered.length, 1);
      assert.equal(delivered[0]!.id, genResult.attachmentId);

      // 2. Edit path using multipart FormData with `image[]`
      const editCalls: Array<{ url: string; init?: RequestInit }> = [];
      const stagedEdit: Array<{ params: Data; meta: AttachmentMeta }> = [];
      const editResult = await executeGenerateImage(
        {
          store,
          secrets,
          stageRunAttachment: makeStageAttachment(stagedEdit),
          fetchImpl: async (url, init) => {
            editCalls.push({ url: String(url), init });
            return new Response(JSON.stringify({ data: [{ b64_json: pngBytes.toString('base64') }] }), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            });
          },
        },
        makeExecution('bot-openai', 'run-openai-edit'),
        { prompt: 'Make it watercolor', aspectRatio: '9:16', referenceImagePaths: ['source.png'] },
      );

      assert.equal(editResult.ok, true);
      assert.equal(editCalls.length, 1);
      assert.equal(editCalls[0]!.url, 'https://api.openai.com/v1/images/edits');
      assert.ok(editCalls[0]!.init?.body instanceof FormData);
      const form = editCalls[0]!.init!.body as FormData;
      assert.equal(form.get('size'), '1024x1536');
      assert.equal(form.get('prompt'), 'Make it watercolor');
      const imageEntries = form.getAll('image[]');
      assert.equal(imageEntries.length, 1);
      assert.ok(imageEntries[0] instanceof Blob);

      // 3. Remote URL download succeeds on public HTTPS URL and rejects private metadata URL
      const urlCalls: string[] = [];
      const stagedUrl: Array<{ params: Data; meta: AttachmentMeta }> = [];
      const urlResult = await executeGenerateImage(
        {
          store,
          secrets,
          stageRunAttachment: makeStageAttachment(stagedUrl),
          lookupImpl: publicLookup,
          fetchImpl: async (url) => {
            const href = String(url);
            urlCalls.push(href);
            if (href.endsWith('/images/generations')) {
              return new Response(JSON.stringify({ data: [{ url: 'https://cdn.example.com/result.png' }] }), {
                status: 200,
                headers: { 'content-type': 'application/json' },
              });
            }
            return new Response(new Uint8Array(pngBytes), {
              status: 200,
              headers: { 'content-type': 'image/png' },
            });
          },
        },
        makeExecution('bot-openai', 'run-openai-url'),
        { prompt: 'Ocean wave' },
      );
      assert.equal(urlResult.ok, true);
      assert.deepEqual(urlCalls, [
        'https://api.openai.com/v1/images/generations',
        'https://cdn.example.com/result.png',
      ]);

      await assert.rejects(
        () =>
          executeGenerateImage(
            {
              store,
              secrets,
              stageRunAttachment: makeStageAttachment([]),
              lookupImpl: publicLookup,
              fetchImpl: async () =>
                new Response(JSON.stringify({ data: [{ url: 'https://169.254.169.254/latest/meta-data/' }] }), {
                  status: 200,
                  headers: { 'content-type': 'application/json' },
                }),
            },
            makeExecution('bot-openai', 'run-openai-ssrf'),
            { prompt: 'SSRF test' },
          ),
        { code: 'WEB_SSRF_BLOCKED' },
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('supports Google Gemini generate, inlineData edit, and promptFeedback.blockReason handling', async () => {
    const dir = makeTempDir('tidehand-img-gemini-');
    const wsDir = join(dir, 'workspace');
    mkdirSync(wsDir, { recursive: true });
    const store = openWorkspace(dir);
    const secrets = memorySecrets();
    const outPng = makeValidPng(10, 5);
    const refPng = makeValidPng(3, 3);
    writeFileSync(join(wsDir, 'ref.png'), refPng);
    setupBotWorkspace(store, 'bot-gemini', wsDir);

    try {
      await secrets.set('sec-gemini', JSON.stringify({ apiKey: 'AIza-gemini-test' }));
      store.put(
        'model_connections',
        makeConnection({
          id: 'conn-gemini',
          presetId: 'google-gemini-api',
          protocol: 'google-generative-ai',
          secretId: 'sec-gemini',
        }),
      );

      // 1. Generate
      const calls: Array<{ url: string; init?: RequestInit }> = [];
      const staged: Array<{ params: Data; meta: AttachmentMeta }> = [];
      const genRes = await executeGenerateImage(
        {
          store,
          secrets,
          stageRunAttachment: makeStageAttachment(staged),
          fetchImpl: async (url, init) => {
            calls.push({ url: String(url), init });
            return new Response(
              JSON.stringify({
                candidates: [
                  {
                    content: {
                      parts: [
                        { text: 'Here is the image.' },
                        { inlineData: { mimeType: 'image/png', data: outPng.toString('base64') } },
                      ],
                    },
                  },
                ],
              }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            );
          },
        },
        makeExecution('bot-gemini', 'run-gemini-gen'),
        { prompt: 'Botanical line art', provider: 'gemini', aspectRatio: '4:3' },
      );

      assert.equal(genRes.ok, true);
      assert.equal(genRes.provider, 'gemini');
      assert.equal(genRes.model, 'gemini-2.5-flash-image');
      assert.equal(genRes.width, 10);
      assert.equal(genRes.height, 5);
      assert.equal(
        calls[0]!.url,
        'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash-image:generateContent',
      );
      const headers = calls[0]!.init?.headers as Record<string, string>;
      assert.equal(headers['x-goog-api-key'], 'AIza-gemini-test');
      const genBody = JSON.parse(String(calls[0]!.init?.body));
      assert.deepEqual(genBody.generationConfig.responseModalities, ['TEXT', 'IMAGE']);
      assert.equal(genBody.generationConfig.imageConfig.aspectRatio, '4:3');

      // 2. Edit with inlineData reference image
      const editRes = await executeGenerateImage(
        {
          store,
          secrets,
          stageRunAttachment: makeStageAttachment(staged),
          fetchImpl: async (url, init) => {
            calls.push({ url: String(url), init });
            return new Response(
              JSON.stringify({
                candidates: [
                  {
                    content: {
                      parts: [{ inlineData: { mimeType: 'image/png', data: outPng.toString('base64') } }],
                    },
                  },
                ],
              }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            );
          },
        },
        makeExecution('bot-gemini', 'run-gemini-edit'),
        { prompt: 'Add autumn leaves', provider: 'gemini', referenceImagePaths: ['ref.png'] },
      );

      assert.equal(editRes.ok, true);
      const editBody = JSON.parse(String(calls[1]!.init?.body));
      assert.equal(editBody.contents[0].parts.length, 2);
      assert.equal(editBody.contents[0].parts[1].inlineData.mimeType, 'image/png');
      assert.equal(editBody.contents[0].parts[1].inlineData.data, refPng.toString('base64'));

      // 3. Safety blockReason rejected cleanly
      await assert.rejects(
        () =>
          executeGenerateImage(
            {
              store,
              secrets,
              stageRunAttachment: makeStageAttachment([]),
              fetchImpl: async () =>
                new Response(JSON.stringify({ promptFeedback: { blockReason: 'SAFETY' } }), {
                  status: 200,
                  headers: { 'content-type': 'application/json' },
                }),
            },
            makeExecution('bot-gemini', 'run-gemini-blocked'),
            { prompt: 'Blocked test', provider: 'gemini' },
          ),
        (err: unknown) => err instanceof HostError && err.code === 'IMAGE_GENERATION_BLOCKED',
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('supports xAI generate and single/multi-reference image edits', async () => {
    const dir = makeTempDir('tidehand-img-xai-');
    const wsDir = join(dir, 'workspace');
    mkdirSync(wsDir, { recursive: true });
    const store = openWorkspace(dir);
    const secrets = memorySecrets();
    const outPng = makeValidPng(6, 6);
    writeFileSync(join(wsDir, 'a.png'), makeValidPng(2, 2));
    writeFileSync(join(wsDir, 'b.png'), makeValidPng(3, 3));
    setupBotWorkspace(store, 'bot-xai', wsDir);

    try {
      await secrets.set('sec-xai', JSON.stringify({ apiKey: 'xai-test-key' }));
      store.put('model_connections', makeConnection({ id: 'conn-xai', presetId: 'xai-api', secretId: 'sec-xai' }));

      const calls: Array<{ url: string; body: Data }> = [];
      const mockFetch: typeof fetch = async (url, init) => {
        calls.push({ url: String(url), body: JSON.parse(String(init?.body)) });
        return new Response(JSON.stringify({ data: [{ b64_json: outPng.toString('base64') }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      };

      // Generate
      const res1 = await executeGenerateImage(
        { store, secrets, stageRunAttachment: makeStageAttachment([]), fetchImpl: mockFetch },
        makeExecution('bot-xai', 'run-xai-1'),
        { prompt: 'Geometric poster', provider: 'xai', aspectRatio: '3:4' },
      );
      assert.equal(res1.ok, true);
      assert.equal(res1.provider, 'xai');
      assert.equal(res1.model, 'grok-imagine-image');
      assert.equal(calls[0]!.url, 'https://api.x.ai/v1/images/generations');
      assert.equal(calls[0]!.body.response_format, 'b64_json');
      assert.equal(calls[0]!.body.aspect_ratio, '3:4');

      // Single-reference edit (`image` field)
      await executeGenerateImage(
        { store, secrets, stageRunAttachment: makeStageAttachment([]), fetchImpl: mockFetch },
        makeExecution('bot-xai', 'run-xai-2'),
        { prompt: 'Stylize in neon', provider: 'xai', referenceImagePaths: ['a.png'] },
      );
      assert.equal(calls[1]!.url, 'https://api.x.ai/v1/images/edits');
      assert.equal((calls[1]!.body.image as Data).type, 'image_url');
      assert.match(String((calls[1]!.body.image as Data).url), /^data:image\/png;base64,/);

      // Multi-reference edit (`images` array)
      await executeGenerateImage(
        { store, secrets, stageRunAttachment: makeStageAttachment([]), fetchImpl: mockFetch },
        makeExecution('bot-xai', 'run-xai-3'),
        { prompt: 'Blend both sketches', provider: 'xai', referenceImagePaths: ['a.png', 'b.png'] },
      );
      assert.equal(calls[2]!.url, 'https://api.x.ai/v1/images/edits');
      assert.ok(Array.isArray(calls[2]!.body.images));
      assert.equal((calls[2]!.body.images as Data[]).length, 2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('generate_image validation, access control, and safe workspace saving', () => {
  it('rejects corrupt or non-image provider bytes via validateImageBuffer', async () => {
    const dir = makeTempDir('tidehand-img-corrupt-');
    const store = openWorkspace(dir);
    const secrets = memorySecrets();
    try {
      await secrets.set('sec-openai', JSON.stringify({ apiKey: 'sk-test' }));
      store.put(
        'model_connections',
        makeConnection({ id: 'conn-openai', presetId: 'openai-api', secretId: 'sec-openai' }),
      );

      // Truncated PNG header with invalid/missing chunks
      const corruptPng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01, 0x02]);
      await assert.rejects(
        () =>
          executeGenerateImage(
            {
              store,
              secrets,
              stageRunAttachment: makeStageAttachment([]),
              fetchImpl: async () =>
                new Response(JSON.stringify({ data: [{ b64_json: corruptPng.toString('base64') }] }), {
                  status: 200,
                  headers: { 'content-type': 'application/json' },
                }),
            },
            makeExecution('bot-corrupt'),
            { prompt: 'Corrupt output test' },
          ),
        { code: 'CORRUPT_IMAGE_DATA' },
      );

      // Plain text pretending to be an image
      await assert.rejects(
        () =>
          executeGenerateImage(
            {
              store,
              secrets,
              stageRunAttachment: makeStageAttachment([]),
              fetchImpl: async () =>
                new Response(JSON.stringify({ data: [{ b64_json: Buffer.from('not an image').toString('base64') }] }), {
                  status: 200,
                  headers: { 'content-type': 'application/json' },
                }),
            },
            makeExecution('bot-corrupt'),
            { prompt: 'Invalid format test' },
          ),
        { code: 'UNSUPPORTED_IMAGE_FORMAT' },
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('blocks reference image path traversal and out-of-workspace files', async () => {
    const dir = makeTempDir('tidehand-img-ref-scope-');
    const wsDir = join(dir, 'workspace');
    const outsideDir = join(dir, 'outside');
    mkdirSync(wsDir, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    const outsidePng = join(outsideDir, 'secret.png');
    writeFileSync(outsidePng, makeValidPng(2, 2));

    const store = openWorkspace(dir);
    const secrets = memorySecrets();
    setupBotWorkspace(store, 'bot-scope', wsDir);

    try {
      await secrets.set('sec-openai', JSON.stringify({ apiKey: 'sk-test' }));
      store.put(
        'model_connections',
        makeConnection({ id: 'conn-openai', presetId: 'openai-api', secretId: 'sec-openai' }),
      );

      let fetchCalled = false;
      const neverFetch: typeof fetch = async () => {
        fetchCalled = true;
        throw new Error('fetch should not be called');
      };

      // Relative path traversal
      await assert.rejects(
        () =>
          executeGenerateImage(
            { store, secrets, stageRunAttachment: makeStageAttachment([]), fetchImpl: neverFetch },
            makeExecution('bot-scope', 'run-trav-1'),
            { prompt: 'Edit outside image', referenceImagePaths: ['../outside/secret.png'] },
          ),
        { code: 'RESOURCE_OUT_OF_SCOPE' },
      );

      // Out-of-workspace absolute path
      await assert.rejects(
        () =>
          executeGenerateImage(
            { store, secrets, stageRunAttachment: makeStageAttachment([]), fetchImpl: neverFetch },
            makeExecution('bot-scope', 'run-trav-2'),
            { prompt: 'Edit outside absolute image', referenceImagePaths: [outsidePng] },
          ),
        { code: 'TOOL_PERMISSION_REQUIRED' },
      );

      assert.equal(fetchCalled, false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects non-owner without attachment permissions, external groups, and missing stageRunAttachment', async () => {
    const dir = makeTempDir('tidehand-img-authz-');
    const store = openWorkspace(dir);
    const secrets = memorySecrets();
    try {
      // Missing stageRunAttachment
      await assert.rejects(() => executeGenerateImage({ store, secrets }, makeExecution('bot-1'), { prompt: 'Test' }), {
        code: 'TOOL_NOT_AVAILABLE',
      });

      // External group channel
      await assert.rejects(
        () =>
          executeGenerateImage(
            { store, secrets, stageRunAttachment: makeStageAttachment([]) },
            makeExecution('bot-1', 'run-group', { kind: 'channel', chatType: 'group', isOwner: false }),
            { prompt: 'Test' },
          ),
        { code: 'TOOL_PERMISSION_REQUIRED' },
      );

      // Non-owner remote principal without attachment capabilities
      const viewerPolicy: PrincipalAclPolicy = {
        id: 'principal-viewer',
        version: 1,
        displayName: 'Viewer',
        preset: 'viewer',
        bots: { defaultMode: 'chat_isolated', grants: {}, canCreateDedicatedBot: false },
        flows: { defaultMode: 'none', grants: {}, canToggleSchedules: false },
        capabilities: {
          approvalAuthority: 'none',
          workspaceBrowseAndDiff: false,
          workspaceApplyUndo: false,
          artifactDownload: false,
          attachmentUpload: false,
          canSelectBotModel: false,
          memoryAccess: 'none',
          allowHostMcpAndCua: false,
        },
        notifications: { receiveOwnRunResults: true, receiveAuthorizedFlowResults: false, receiveApprovals: false },
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };
      await assert.rejects(
        () =>
          executeGenerateImage(
            { store, secrets, principalPolicy: viewerPolicy, stageRunAttachment: makeStageAttachment([]) },
            makeExecution('bot-1', 'run-viewer'),
            { prompt: 'Test' },
          ),
        { code: 'TOOL_PERMISSION_REQUIRED' },
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('safely writes saveToPath inside workspace with approval callback and blocks traversal/symlinks', async () => {
    const dir = makeTempDir('tidehand-img-save-');
    const wsDir = join(dir, 'workspace');
    const outsideDir = join(dir, 'outside');
    mkdirSync(wsDir, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    symlinkSync(outsideDir, join(wsDir, 'escape-link'));

    const store = openWorkspace(dir);
    const secrets = memorySecrets();
    const outPng = makeValidPng(5, 5);
    setupBotWorkspace(store, 'bot-save', wsDir, 'ask');

    try {
      await secrets.set('sec-openai', JSON.stringify({ apiKey: 'sk-save' }));
      store.put(
        'model_connections',
        makeConnection({ id: 'conn-openai', presetId: 'openai-api', secretId: 'sec-openai' }),
      );

      let fetchCount = 0;
      const mockFetch: typeof fetch = async () => {
        fetchCount++;
        return new Response(JSON.stringify({ data: [{ b64_json: outPng.toString('base64') }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      };

      // Traversal blocked before making any API call
      await assert.rejects(
        () =>
          executeGenerateImage(
            { store, secrets, stageRunAttachment: makeStageAttachment([]), fetchImpl: mockFetch },
            makeExecution('bot-save', 'run-save-trav'),
            { prompt: 'Save outside', saveToPath: '../outside/evil.png' },
          ),
        { code: 'RESOURCE_OUT_OF_SCOPE' },
      );
      assert.equal(fetchCount, 0);

      // Symlink escape blocked before making any API call
      await assert.rejects(
        () =>
          executeGenerateImage(
            { store, secrets, stageRunAttachment: makeStageAttachment([]), fetchImpl: mockFetch },
            makeExecution('bot-save', 'run-save-sym'),
            { prompt: 'Save via symlink', saveToPath: 'escape-link/evil.png' },
          ),
        { code: 'RESOURCE_OUT_OF_SCOPE' },
      );
      assert.equal(fetchCount, 0);

      // Valid workspace path calls approveWrite (policy: 'ask'), writes PNG, and stages deliverable
      const approvedPaths: string[] = [];
      const staged: Array<{ params: Data; meta: AttachmentMeta }> = [];
      const result = await executeGenerateImage(
        {
          store,
          secrets,
          stageRunAttachment: makeStageAttachment(staged),
          approveWrite: async (relPath) => {
            approvedPaths.push(relPath);
          },
          fetchImpl: mockFetch,
        },
        makeExecution('bot-save', 'run-save-ok'),
        { prompt: 'Clean architecture diagram', saveToPath: 'assets/hero.png' },
      );

      assert.equal(result.ok, true);
      assert.equal(result.savedPath, 'assets/hero.png');
      assert.deepEqual(approvedPaths, ['assets/hero.png']);
      const writtenPath = join(wsDir, 'assets', 'hero.png');
      assert.equal(existsSync(writtenPath), true);
      assert.deepEqual(readFileSync(writtenPath), outPng);
      assert.equal(staged.length, 1);
      assert.equal(staged[0]!.meta.name, 'hero.png');

      const deliverables = consumeRunDeliverableAttachments(store, 'run-save-ok');
      assert.equal(deliverables.length, 1);
      assert.equal(deliverables[0]!.id, result.attachmentId);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects dangling symlinks outside workspace, symlinks to .env or .git/hooks, and gates skill config writes', async () => {
    const dir = makeTempDir('tidehand-img-symlink-');
    const wsDir = join(dir, 'workspace');
    const outsideDir = join(dir, 'outside');
    mkdirSync(join(wsDir, '.git', 'hooks'), { recursive: true });
    mkdirSync(join(wsDir, '.agents', 'skills', 'demo'), { recursive: true });
    mkdirSync(outsideDir, { recursive: true });

    const outsideTarget = join(outsideDir, 'dangling-escape.png');
    symlinkSync(outsideTarget, join(wsDir, 'dangling-escape.png'));

    const envFile = join(wsDir, '.env');
    writeFileSync(envFile, 'SECRET=do-not-overwrite\n', 'utf8');
    symlinkSync(envFile, join(wsDir, 'cover-env.png'));

    const hookTarget = join(wsDir, '.git', 'hooks', 'pre-commit');
    symlinkSync(hookTarget, join(wsDir, 'cover-hook.png'));

    const store = openWorkspace(dir);
    const secrets = memorySecrets();
    const outPng = makeValidPng(4, 4);
    setupBotWorkspace(store, 'bot-symlink', wsDir, 'workspace_auto');

    try {
      await secrets.set('sec-openai', JSON.stringify({ apiKey: 'sk-symlink-test' }));
      store.put(
        'model_connections',
        makeConnection({ id: 'conn-openai', presetId: 'openai-api', secretId: 'sec-openai' }),
      );

      let fetchCount = 0;
      const mockFetch: typeof fetch = async () => {
        fetchCount++;
        return new Response(JSON.stringify({ data: [{ b64_json: outPng.toString('base64') }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      };

      // (a) Dangling symlink pointing outside workspace must be rejected; outside file must NOT be created.
      await assert.rejects(
        () =>
          executeGenerateImage(
            { store, secrets, stageRunAttachment: makeStageAttachment([]), fetchImpl: mockFetch },
            makeExecution('bot-symlink', 'run-dangling'),
            { prompt: 'Dangling symlink test', saveToPath: 'dangling-escape.png' },
          ),
        { code: 'RESOURCE_OUT_OF_SCOPE' },
      );
      assert.equal(existsSync(outsideTarget), false);
      assert.equal(fetchCount, 0);

      // (b) Symlink pointing to .env inside workspace must be blocked; .env remains untouched.
      await assert.rejects(
        () =>
          executeGenerateImage(
            { store, secrets, stageRunAttachment: makeStageAttachment([]), fetchImpl: mockFetch },
            makeExecution('bot-symlink', 'run-env-sym'),
            { prompt: 'Overwrite .env via symlink', saveToPath: 'cover-env.png' },
          ),
        { code: 'SENSITIVE_PATH_BLOCKED' },
      );
      assert.equal(readFileSync(envFile, 'utf8'), 'SECRET=do-not-overwrite\n');
      assert.equal(fetchCount, 0);

      // (b2) Dangling symlink pointing to .git/hooks/pre-commit must be blocked; hook must NOT be created.
      await assert.rejects(
        () =>
          executeGenerateImage(
            { store, secrets, stageRunAttachment: makeStageAttachment([]), fetchImpl: mockFetch },
            makeExecution('bot-symlink', 'run-hook-sym'),
            { prompt: 'Create git hook via symlink', saveToPath: 'cover-hook.png' },
          ),
        { code: 'SENSITIVE_PATH_BLOCKED' },
      );
      assert.equal(existsSync(hookTarget), false);
      assert.equal(fetchCount, 0);

      // Skill config path under workspace_auto requires approval (blocked if approveWrite absent).
      await assert.rejects(
        () =>
          executeGenerateImage(
            { store, secrets, stageRunAttachment: makeStageAttachment([]), fetchImpl: mockFetch },
            makeExecution('bot-symlink', 'run-skill-no-approve'),
            { prompt: 'Skill asset', saveToPath: '.agents/skills/demo/icon.png' },
          ),
        { code: 'SENSITIVE_PATH_BLOCKED' },
      );
      assert.equal(fetchCount, 0);

      const skillApprovals: string[] = [];
      const skillRes = await executeGenerateImage(
        {
          store,
          secrets,
          stageRunAttachment: makeStageAttachment([]),
          approveWrite: async (relPath) => {
            skillApprovals.push(relPath);
          },
          fetchImpl: mockFetch,
        },
        makeExecution('bot-symlink', 'run-skill-approved'),
        { prompt: 'Skill asset', saveToPath: '.agents/skills/demo/icon.png' },
      );
      assert.equal(skillRes.ok, true);
      assert.deepEqual(skillApprovals, ['.agents/skills/demo/icon.png']);
      assert.equal(fetchCount, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('strips trailing /openai from legacy google-gemini-api baseUrl for native :generateContent requests', async () => {
    const dir = makeTempDir('tidehand-img-gemini-legacy-');
    const store = openWorkspace(dir);
    const secrets = memorySecrets();
    const outPng = makeValidPng(6, 4);

    try {
      await secrets.set('sec-gemini-legacy', 'AIza-legacy-gemini-key');
      store.put(
        'model_connections',
        makeConnection({
          id: 'conn-gemini-legacy',
          presetId: 'google-gemini-api',
          protocol: 'openai-chat',
          baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
          secretId: 'sec-gemini-legacy',
        }),
      );

      const resolved = await resolveImageProviderCredentials(store, secrets, 'gemini');
      assert.equal(resolved?.baseUrl, 'https://generativelanguage.googleapis.com/v1beta');

      const requestedUrls: string[] = [];
      const res = await executeGenerateImage(
        {
          store,
          secrets,
          stageRunAttachment: makeStageAttachment([]),
          fetchImpl: async (url) => {
            requestedUrls.push(String(url));
            return new Response(
              JSON.stringify({
                candidates: [
                  { content: { parts: [{ inlineData: { mimeType: 'image/png', data: outPng.toString('base64') } }] } },
                ],
              }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            );
          },
        },
        makeExecution('bot-gemini-legacy', 'run-gemini-legacy'),
        { prompt: 'Minimalist landscape', provider: 'gemini' },
      );

      assert.equal(res.ok, true);
      assert.deepEqual(requestedUrls, [
        'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash-image:generateContent',
      ]);

      // Also verify direct resolveCredentials override containing /v1beta/openai/ is stripped inside generateWithGemini.
      const overrideUrls: string[] = [];
      await executeGenerateImage(
        {
          store,
          stageRunAttachment: makeStageAttachment([]),
          resolveCredentials: async () => ({
            provider: 'gemini',
            apiKey: 'AIza-override-key',
            baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai/',
            defaultModel: 'gemini-2.5-flash-image',
            connectionId: 'conn-override',
          }),
          fetchImpl: async (url) => {
            overrideUrls.push(String(url));
            return new Response(
              JSON.stringify({
                candidates: [
                  { content: { parts: [{ inlineData: { mimeType: 'image/png', data: outPng.toString('base64') } }] } },
                ],
              }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            );
          },
        },
        makeExecution('bot-gemini-legacy', 'run-gemini-legacy-override'),
        { prompt: 'Override baseUrl test', provider: 'gemini' },
      );
      assert.deepEqual(overrideUrls, [
        'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash-image:generateContent',
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('requests write approval before onIntent and provider fetch, and redacts API keys from upstream errors', async () => {
    const dir = makeTempDir('tidehand-img-order-redact-');
    const wsDir = join(dir, 'workspace');
    mkdirSync(wsDir, { recursive: true });
    const store = openWorkspace(dir);
    const secrets = memorySecrets();
    const outPng = makeValidPng(4, 4);
    setupBotWorkspace(store, 'bot-order', wsDir, 'ask');

    try {
      const secretApiKey = 'custom-provider-api-secret-99887766';
      await secrets.set('sec-openai', JSON.stringify({ apiKey: secretApiKey }));
      store.put(
        'model_connections',
        makeConnection({ id: 'conn-openai', presetId: 'openai-api', secretId: 'sec-openai' }),
      );

      // 1. Declining approval aborts BEFORE onIntent() and BEFORE any billable fetch.
      let intentCount = 0;
      let fetchCount = 0;
      await assert.rejects(
        () =>
          executeGenerateImage(
            {
              store,
              secrets,
              stageRunAttachment: makeStageAttachment([]),
              onIntent: () => {
                intentCount++;
              },
              approveWrite: async () => {
                throw new HostError('APPROVAL_DENIED');
              },
              fetchImpl: async () => {
                fetchCount++;
                throw new Error('must not call provider');
              },
            },
            makeExecution('bot-order', 'run-denied'),
            { prompt: 'Should not charge', saveToPath: 'out/denied.png' },
          ),
        { code: 'APPROVAL_DENIED' },
      );
      assert.equal(intentCount, 0);
      assert.equal(fetchCount, 0);

      // 2. Approved flow strictly executes approveWrite -> onIntent -> fetch.
      const order: string[] = [];
      await executeGenerateImage(
        {
          store,
          secrets,
          stageRunAttachment: makeStageAttachment([]),
          approveWrite: async () => {
            order.push('approveWrite');
          },
          onIntent: () => {
            order.push('onIntent');
          },
          fetchImpl: async () => {
            order.push('fetch');
            return new Response(JSON.stringify({ data: [{ b64_json: outPng.toString('base64') }] }), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            });
          },
        },
        makeExecution('bot-order', 'run-approved-order'),
        { prompt: 'Ordered execution', saveToPath: 'out/ordered.png' },
      );
      assert.deepEqual(order, ['approveWrite', 'onIntent', 'fetch']);

      // 3. Upstream HTTP errors echoing the API key must have the key redacted.
      await assert.rejects(
        () =>
          executeGenerateImage(
            {
              store,
              secrets,
              stageRunAttachment: makeStageAttachment([]),
              fetchImpl: async () =>
                new Response(JSON.stringify({ error: { message: `Invalid authentication key: ${secretApiKey}` } }), {
                  status: 401,
                  headers: { 'content-type': 'application/json' },
                }),
            },
            makeExecution('bot-order', 'run-redact-http'),
            { prompt: 'Auth error test' },
          ),
        (err: unknown) => {
          assert.ok(err instanceof HostError);
          assert.equal(err.code, 'IMAGE_GENERATION_AUTH_FAILED');
          const msg = String(err.details?.message ?? '');
          assert.ok(!msg.includes(secretApiKey), `API key leaked in error message: ${msg}`);
          assert.ok(msg.includes('[REDACTED]'));
          return true;
        },
      );

      // 4. Network error echoing the API key must also have the key redacted.
      await assert.rejects(
        () =>
          executeGenerateImage(
            {
              store,
              secrets,
              stageRunAttachment: makeStageAttachment([]),
              fetchImpl: async () => {
                throw new Error(`Socket failed with key ${secretApiKey}`);
              },
            },
            makeExecution('bot-order', 'run-redact-net'),
            { prompt: 'Net error test' },
          ),
        (err: unknown) => {
          assert.ok(err instanceof HostError);
          assert.equal(err.code, 'IMAGE_GENERATION_NETWORK_ERROR');
          const msg = String(err.details?.message ?? '');
          assert.ok(!msg.includes(secretApiKey), `API key leaked in network error: ${msg}`);
          return true;
        },
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
