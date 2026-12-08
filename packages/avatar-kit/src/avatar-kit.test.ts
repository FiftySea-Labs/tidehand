import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  AVATAR_TONE_IDS,
  AVATAR_TONE_PALETTES,
  aggregateAvatarStates,
  entityInitial,
  FLOW_SYMBOL_IDS,
  isSingleGrapheme,
  normalizeAvatarTone,
  normalizeEntityAvatarConfig,
  PIXEL_SHAPE_IDS,
  resolveBotAvatar,
  resolveDefaultBotAvatar,
  resolveDefaultFlowAvatar,
  resolveEntityAvatarState,
  resolveFlowAvatar,
  TIDEKIN_SHAPE_IDS,
} from './index';

describe('@tidehand/avatar-kit', () => {
  it('normalizes canonical tones and migrates legacy desktop/mobile aliases', () => {
    for (const tone of AVATAR_TONE_IDS) {
      assert.equal(normalizeAvatarTone(tone), tone);
      assert.ok(AVATAR_TONE_PALETTES.light[tone].bg);
      assert.ok(AVATAR_TONE_PALETTES.dark[tone].fg);
    }
    assert.equal(normalizeAvatarTone('slate'), 'cobalt');
    assert.equal(normalizeAvatarTone('forest'), 'sage');
    assert.equal(normalizeAvatarTone('graphite'), 'ink');
    assert.equal(normalizeAvatarTone('  SLATE '), 'cobalt');
    assert.equal(normalizeAvatarTone('neon-pink'), undefined);
    assert.equal(normalizeAvatarTone(''), undefined);
  });

  it('provides curated starter BOT defaults and deterministic hashes for custom BOTs', () => {
    assert.deepEqual(resolveDefaultBotAvatar('harbor'), { kind: 'tidekin', shape: 'tide', tone: 'coral' });
    assert.deepEqual(resolveDefaultBotAvatar('atlas'), { kind: 'tidekin', shape: 'owl', tone: 'cobalt' });
    assert.deepEqual(resolveDefaultBotAvatar('quill'), { kind: 'tidekin', shape: 'sprout', tone: 'sage' });
    assert.deepEqual(resolveDefaultBotAvatar('harbor', 'forest'), { kind: 'tidekin', shape: 'tide', tone: 'sage' });

    const first = resolveDefaultBotAvatar('bot-custom-42');
    const second = resolveDefaultBotAvatar('bot-custom-42');
    assert.deepEqual(first, second);
    assert.ok(TIDEKIN_SHAPE_IDS.includes(first.shape));
    assert.ok(AVATAR_TONE_IDS.includes(first.tone));
  });

  it('infers Flow default symbols from workflow hints and stays deterministic', () => {
    assert.equal(resolveDefaultFlowAvatar('f1', { hasSchedule: true }).symbol, 'clock');
    assert.equal(resolveDefaultFlowAvatar('f2', { allowShell: true }).symbol, 'terminal');
    assert.equal(resolveDefaultFlowAvatar('f3', { isDag: true }).symbol, 'workflow');
    assert.equal(resolveDefaultFlowAvatar('f4', { allowWebSearch: true }).symbol, 'globe');

    const a = resolveDefaultFlowAvatar('flow-xyz');
    const b = resolveDefaultFlowAvatar('flow-xyz');
    assert.deepEqual(a, b);
    assert.ok(FLOW_SYMBOL_IDS.includes(a.symbol));
  });

  it('validates single-grapheme emoji and rejects unsafe or mismatched entity configs', () => {
    assert.equal(isSingleGrapheme('🧭'), true);
    assert.equal(isSingleGrapheme('👨‍💻'), true);
    assert.equal(isSingleGrapheme('A'), true);
    assert.equal(isSingleGrapheme('AB'), false);
    assert.equal(isSingleGrapheme(' 🧭 '), false);
    assert.equal(isSingleGrapheme(''), false);

    assert.deepEqual(normalizeEntityAvatarConfig({ kind: 'pixel', shape: PIXEL_SHAPE_IDS[0], tone: 'slate' }, 'bot'), {
      kind: 'pixel',
      shape: 'px-cat',
      tone: 'cobalt',
    });

    // Flows cannot adopt anthropomorphic BOT companion shapes.
    assert.throws(() => normalizeEntityAvatarConfig({ kind: 'tidekin', shape: 'cat', tone: 'coral' }, 'flow'));
    // Reject non-SHA256 image asset references (e.g. external URLs or data URIs).
    assert.throws(() =>
      normalizeEntityAvatarConfig(
        { kind: 'image', assetId: 'https://evil.example/a.png', mimeType: 'image/webp', tone: 'coral' },
        'bot',
      ),
    );

    const validSha = 'a'.repeat(64);
    assert.deepEqual(
      normalizeEntityAvatarConfig({ kind: 'image', assetId: validSha, mimeType: 'image/webp', tone: 'ink' }, 'flow'),
      { kind: 'image', assetId: validSha, mimeType: 'image/webp', tone: 'ink' },
    );

    // Resolver gracefully falls back when stored avatar is malformed.
    const fallbackBot = resolveBotAvatar({ id: 'harbor', avatar: { kind: 'emoji', emoji: 'too-long', tone: 'coral' } });
    assert.equal(fallbackBot.kind, 'tidekin');
    const fallbackFlow = resolveFlowAvatar({ id: 'flow-1', allowShell: true });
    assert.equal(fallbackFlow.kind, 'symbol');
    assert.equal(fallbackFlow.symbol, 'terminal');
    assert.equal(entityInitial('搭把手'), '搭');
  });

  it('enforces strict 7-state priority precedence for live avatar state', () => {
    // offline overrides everything when archived / paused / host offline
    assert.equal(
      resolveEntityAvatarState({
        archived: true,
        hasPendingAttention: true,
        runs: [{ status: 'running', hasActiveToolStep: true }],
      }),
      'offline',
    );
    assert.equal(resolveEntityAvatarState({ paused: true }), 'offline');
    assert.equal(resolveEntityAvatarState({ hostOnline: false }), 'offline');

    // waiting > error > working > thinking > done > idle
    assert.equal(
      resolveEntityAvatarState({
        hasPendingAttention: true,
        runs: [
          { status: 'failed', unreadError: true },
          { status: 'running', hasActiveToolStep: true },
        ],
      }),
      'waiting',
    );
    assert.equal(
      resolveEntityAvatarState({
        runs: [{ status: 'waiting_approval' }, { status: 'running', hasActiveToolStep: true }],
      }),
      'waiting',
    );
    assert.equal(
      resolveEntityAvatarState({
        runs: [
          { status: 'failed', unreadError: true },
          { status: 'running', hasActiveToolStep: true },
        ],
      }),
      'error',
    );
    assert.equal(
      resolveEntityAvatarState({
        hasActionableError: true,
        runs: [{ status: 'running', hasActiveToolStep: true }],
      }),
      'error',
    );
    assert.equal(
      resolveEntityAvatarState({
        hasWaitingDecision: true,
        hasActionableError: true,
      }),
      'waiting',
    );
    assert.equal(
      resolveEntityAvatarState({
        runs: [{ status: 'running', hasActiveToolStep: true }, { status: 'queued' }],
      }),
      'working',
    );
    assert.equal(
      resolveEntityAvatarState({
        runs: [{ status: 'running', hasActiveToolStep: false }],
      }),
      'thinking',
    );
    assert.equal(
      resolveEntityAvatarState({
        runs: [{ status: 'preparing' }],
      }),
      'thinking',
    );
    assert.equal(
      resolveEntityAvatarState({
        runs: [{ status: 'succeeded', unreadDone: true }],
      }),
      'done',
    );
    assert.equal(
      resolveEntityAvatarState({
        runs: [{ status: 'succeeded', unreadDone: false }],
      }),
      'idle',
    );

    assert.equal(aggregateAvatarStates(['idle', 'thinking', 'waiting', 'working']), 'waiting');
    assert.equal(aggregateAvatarStates(['idle', 'offline']), 'idle');
  });
});
