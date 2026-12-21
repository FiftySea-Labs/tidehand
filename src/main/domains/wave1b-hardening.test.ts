import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { HostError, type Item, type PreparedRun, type PromptMessage, type Store } from '../../shared/host';
import { executeBrowserScreenshot, TARGET_BROWSER_SCREENSHOT_BYTES } from '../browser/driver/page-tools';
import {
  buildVoiceDictationTurnContextSection,
  isNativeSlashCommandText,
  VOICE_DICTATION_TURN_CONTEXT_LINE,
} from '../context/turn-context';
import { assertSteerVisionCapability, assertVisionCapabilityBeforeSend } from '../models/dispatch-handoff';
import { resolveModelMetadata } from '../models/metadata-catalog';
import {
  modelExplicitlyRejectsImages,
  resolve as resolveModelRoute,
  resolveEffectiveModelVisionSupport,
  TABLE as MODEL_TABLE,
} from '../models/routes';
import type { Connection, Model } from '../models/types';

function createMemoryStore(): Store {
  const tables = new Map<string, Map<string, Item>>();
  const table = (name: string) => {
    let map = tables.get(name);
    if (!map) {
      map = new Map<string, Item>();
      tables.set(name, map);
    }
    return map;
  };
  return {
    list: <T extends Item>(name: string) => [...table(name).values()] as T[],
    get: <T extends Item>(name: string, id: string) => table(name).get(id) as T | undefined,
    put: <T extends Item>(name: string, item: T) => {
      table(name).set(item.id, item);
      return item;
    },
    remove: (name: string, id: string) => {
      table(name).delete(id);
    },
    transaction: <T>(fn: () => T) => fn(),
  } as Store;
}
import { registerImageEncoder } from '../platform/image-encoder';
import { assessShellCommand } from '../policy/shell-guard';
import { parseSherpaResult } from './dictation/local-worker';
import { detectWhisperRepeatLoop } from './dictation/whisper-repeat-filter';

describe('Wave 1B: vision pre-send guard', () => {
  const deepseekConn: Connection = {
    id: 'conn-ds',
    version: 1,
    kind: 'pi',
    presetId: 'deepseek',
    name: 'DeepSeek',
    baseUrl: 'https://api.deepseek.com',
    authMode: 'api-key',
    configStatus: 'passed',
    catalogStatus: 'passed',
    authStatus: 'passed',
    enabled: true,
    identityEpoch: 1,
    createdAt: 1,
    updatedAt: 1,
  };

  it('emits explicit images=false for bundled text-only models (no i:1) and fails open for unknown custom gateways', () => {
    const dsMeta = resolveModelMetadata({
      presetId: deepseekConn.presetId,
      baseUrl: deepseekConn.baseUrl,
      modelId: 'deepseek-v4-pro',
    });
    assert.equal(dsMeta?.images, false);

    const dsVisionMeta = resolveModelMetadata({
      presetId: deepseekConn.presetId,
      baseUrl: deepseekConn.baseUrl,
      modelId: 'deepseek-flash',
    });
    assert.equal(dsVisionMeta?.images, true);

    const customConn: Connection = {
      ...deepseekConn,
      id: 'conn-custom',
      presetId: undefined,
      baseUrl: 'https://my-private-gateway.example/v1',
    };
    const unknownMeta = resolveModelMetadata({
      presetId: customConn.presetId,
      baseUrl: customConn.baseUrl,
      modelId: 'totally-unknown-custom-model-xyz',
    });
    assert.equal(unknownMeta?.images, undefined);
  });

  it('resolves vision support from override -> stored model -> catalog fallback and guards send + steer without false blocking text follow-ups', () => {
    const persistedTextOnly: Model = {
      id: 'm-ds',
      version: 1,
      connectionId: deepseekConn.id,
      identityEpoch: 1,
      modelId: 'deepseek-v4-pro',
      modelKey: 'deepseek/deepseek-v4-pro',
      name: 'DeepSeek V4 Pro',
      source: 'catalog',
      available: true,
      verified: true,
      tools: true,
      efforts: [],
      createdAt: 1,
      updatedAt: 1,
    };

    assert.equal(resolveEffectiveModelVisionSupport(persistedTextOnly, deepseekConn), false);
    assert.equal(modelExplicitlyRejectsImages(persistedTextOnly, deepseekConn), true);

    const overriddenVision: Model = { ...persistedTextOnly, overrides: { images: true } };
    assert.equal(resolveEffectiveModelVisionSupport(overriddenVision, deepseekConn), true);
    assert.equal(modelExplicitlyRejectsImages(overriddenVision, deepseekConn), false);

    const basePrepared: PreparedRun = {
      messages: [],
      sessionMode: 'new_ephemeral',
      metadata: { hasImages: true, currentTurnHasImages: true },
    };
    const imageMsg: PromptMessage = {
      role: 'user',
      content: 'Look at this',
      parts: [
        { type: 'text', text: 'Look at this' },
        { type: 'image', attachmentId: 'att-1', path: '/tmp/shot.png', mimeType: 'image/png', name: 'shot.png' },
      ],
    };

    assert.throws(
      () => assertVisionCapabilityBeforeSend(basePrepared, [imageMsg], deepseekConn, persistedTextOnly),
      (err: unknown) => err instanceof HostError && err.code === 'MODEL_IMAGES_UNSUPPORTED',
    );
    assert.doesNotThrow(() =>
      assertVisionCapabilityBeforeSend(basePrepared, [imageMsg], deepseekConn, overriddenVision),
    );

    // Historical image in earlier turn + text-only current turn must NOT be falsely blocked.
    const textFollowUpPrepared: PreparedRun = {
      messages: [],
      sessionMode: 'resume_owned',
      metadata: { hasImages: true, currentTurnHasImages: false },
    };
    assert.doesNotThrow(() =>
      assertVisionCapabilityBeforeSend(
        textFollowUpPrepared,
        [imageMsg, { role: 'assistant', content: 'I saw it' }, { role: 'user', content: 'Thanks, summarize in text' }],
        deepseekConn,
        persistedTextOnly,
      ),
    );

    // Mid-turn image steer on text-only model fails fast.
    assert.throws(
      () => assertSteerVisionCapability(imageMsg, deepseekConn, persistedTextOnly),
      (err: unknown) => err instanceof HostError && err.code === 'MODEL_IMAGES_UNSUPPORTED',
    );
    assert.doesNotThrow(() =>
      assertSteerVisionCapability({ role: 'user', content: 'text steer' }, deepseekConn, persistedTextOnly),
    );

    // Route resolution must also reject persisted text-only models (model.images === undefined)
    // via catalog lookup when options.images === true, and allow them when options.images === false.
    const store = createMemoryStore();
    store.put(MODEL_TABLE.connection, deepseekConn);
    store.put(MODEL_TABLE.model, persistedTextOnly);
    const directSel = { kind: 'direct' as const, connectionId: deepseekConn.id, modelId: persistedTextOnly.modelId };
    const blockedRoute = resolveModelRoute(store, directSel, { images: true });
    assert.equal(blockedRoute.picked, undefined);
    assert.equal(blockedRoute.candidates[0]?.reason, 'MODEL_IMAGES_UNSUPPORTED');
    const allowedRoute = resolveModelRoute(store, directSel, { images: false });
    assert.ok(allowedRoute.picked, 'text-only follow-up must remain eligible on persisted text-only model');
  });
});

describe('Wave 1B: voice dictation turn-context hint', () => {
  it('requires literal true and skips native slash commands', () => {
    assert.equal(buildVoiceDictationTurnContextSection(false, 'hello'), null);
    assert.equal(buildVoiceDictationTurnContextSection('true', 'hello'), null);
    assert.equal(buildVoiceDictationTurnContextSection(1, 'hello'), null);
    assert.equal(buildVoiceDictationTurnContextSection(true, '/compact'), null);
    assert.equal(buildVoiceDictationTurnContextSection(true, '  /clear now'), null);
    assert.equal(isNativeSlashCommandText('/compact'), true);
    assert.equal(isNativeSlashCommandText('please check /etc/hosts'), false);

    const section = buildVoiceDictationTurnContextSection(true, '帮我查一下今天的财报');
    assert.deepEqual(section, {
      kind: 'voice_dictation',
      lines: [VOICE_DICTATION_TURN_CONTEXT_LINE],
    });
  });
});

describe('Wave 1B: local Whisper repetition-loop hallucination filter', () => {
  it('detects single-letter loops and token-limit phrase loops while passing normal CJK and English speech', () => {
    assert.equal(detectWhisperRepeatLoop({ text: '啊'.repeat(15), durationSeconds: 5 }).isLoop, true);
    assert.equal(detectWhisperRepeatLoop({ text: 'ე'.repeat(20), durationSeconds: 8 }).isLoop, true);

    const phraseLoop = 'Thank you for watching. '.repeat(14);
    assert.equal(detectWhisperRepeatLoop({ text: phraseLoop, tokens: 210, durationSeconds: 20 }).isLoop, true);

    const normalChinese = '今天下午三点我们开产品评审会，重点讨论移动端 PDF 渲染清晰度和离线上传重试策略。';
    assert.equal(detectWhisperRepeatLoop({ text: normalChinese, tokens: 45, durationSeconds: 12 }).isLoop, false);

    const normalEnglish = 'Please review the pull request for the shell guard parser and verify edge cases.';
    assert.equal(detectWhisperRepeatLoop({ text: normalEnglish, tokens: 22, durationSeconds: 8 }).isLoop, false);
  });

  it('extracts token count from sherpa-onnx JSON output', () => {
    const res = parseSherpaResult('', '{"text": "hello world", "tokens": ["he", "llo", " ", "world"]}');
    assert.deepEqual(res, { text: 'hello world', tokens: 4 });
  });
});

describe('Wave 1B: browser screenshot auto-compression', () => {
  it('compresses oversized >4.5 MiB PNGs via active image encoder and falls back to Playwright JPEG on headless hosts', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'tidehand-shot-test-'));
    try {
      const bigPng = Buffer.alloc(TARGET_BROWSER_SCREENSHOT_BYTES + 250_000, 7);
      const smallJpeg = Buffer.alloc(180_000, 3);
      const seenJpegTimeouts: Array<number | undefined> = [];
      const fakePage = {
        screenshot: async (opts: { type?: string; fullPage?: boolean; timeout?: number }) => {
          if (opts.type === 'jpeg') {
            seenJpegTimeouts.push(opts.timeout);
            return smallJpeg;
          }
          return bigPng;
        },
        title: async () => 'Big Dashboard',
        url: () => 'https://example.com/report',
      };
      const deps = {
        profileRoot: tempDir,
        resolvePage: async () => ({ tabId: 'tab-1', page: fakePage }),
      } as never;

      // Desktop encoder path.
      registerImageEncoder({
        resizeAndEncode: async () => ({ bytes: Buffer.alloc(120_000, 1), mimeType: 'image/jpeg' }),
      });
      const fakeCtx = { profile: { id: 'p1', name: 'Default', dir: tempDir } } as never;
      const resDesktop = await executeBrowserScreenshot(deps, {} as never, { fullPage: true }, fakeCtx);
      assert.equal(resDesktop.compressed, true);
      assert.equal(resDesktop.originalBytes, bigPng.byteLength);
      assert.equal(resDesktop.bytes, 120_000);
      assert.ok(String(resDesktop.path).endsWith('.jpg'));

      // Headless fallback path (encoder returns null -> Playwright JPEG).
      registerImageEncoder({ resizeAndEncode: async () => null });
      const resHeadless = await executeBrowserScreenshot(deps, {} as never, { fullPage: true }, fakeCtx);
      assert.equal(resHeadless.compressed, true);
      assert.equal(resHeadless.bytes, smallJpeg.byteLength);
      assert.ok(String(resHeadless.path).endsWith('.jpg'));
      assert.ok(seenJpegTimeouts.length > 0 && seenJpegTimeouts.every((t) => typeof t === 'number' && t > 0));
    } finally {
      registerImageEncoder(null);
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

describe('Wave 1B: shell deletion guard hardening', () => {
  it('blocks trailing/bare wildcards, cross-segment cd, Windows MSYS2 //, .exe suffixes, ANSI-C escapes, and nested quotes', () => {
    const catastrophicCases = [
      'rm -rf /**',
      'rm -rf /.*',
      'rm -rf /*.*',
      'cd / && rm -rf *',
      'cd ~ && rm -rf **',
      'cd /etc && rm -rf .*',
      'rm.exe -rf /',
      'bash.exe -c "rm -rf /"',
      'cmd //c "rd //s //q C:\\\\"',
      'cmd.exe /c "del /s /q C:\\\\*.*"',
      "rm -rf $'/'",
      "rm -rf $'\\x2f'",
      "rm -rf $'\\U0000002f'",
      'rm -rf $"/"',
      'rm -rf /**/*',
      'cd / && bash -c "rm -rf *"',
      'cd / && find . -delete',
      'cd / && exec rm -rf *',
      'cd / && eval "rm -rf *"',
      'bash -c "bash -c \\"rm -rf \'/\'\\""',
      'bash -c "python3 -c \'import shutil; shutil.rmtree(\\"/\\")\'"',
      'python3 -c "import subprocess; subprocess.run(\'cmd /c rd /s /q C:\\\\\')"',
    ];
    for (const cmd of catastrophicCases) {
      const res = assessShellCommand(cmd, '/tmp/workspace');
      assert.equal(res.catastrophic, true, `Expected catastrophic=true for: ${cmd}`);
    }

    // Benign commands remain non-catastrophic.
    assert.equal(assessShellCommand('rm -rf dist/*', '/tmp/workspace').catastrophic, false);
    assert.equal(assessShellCommand('cd //d && rm -rf build', '/tmp/workspace').catastrophic, false);
  });
});
