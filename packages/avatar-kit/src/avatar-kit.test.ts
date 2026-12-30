import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  AVATAR_TONE_IDS,
  AVATAR_TONE_PALETTES,
  aggregateAvatarStates,
  avatarPresetStyle,
  avatarStylePacks,
  entityInitial,
  avatarPresets,
  allocateAvatarPreset,
  isSingleGrapheme,
  normalizeAvatarTone,
  normalizeEntityAvatarConfig,
  presetAvatar,
  resolveBotAvatar,
  resolveDefaultBotAvatar,
  resolveDefaultFlowAvatar,
  resolveEntityAvatarState,
  resolveFlowAvatar,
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

  it('keeps all 336 IDs unique, exposes five unified style packs, and allocates unused default presets before reusing one', () => {
    const expectedStyles = ['default', 'editorial', 'origami', 'bauhaus', 'signal'] as const;
    const bots = avatarPresets('bot');
    const defaultBots = avatarPresets('bot', 'default');
    const flows = avatarPresets('flow');
    const defaultFlows = avatarPresets('flow', 'default');
    assert.equal(bots.length, 216);
    assert.equal(defaultBots.length, 152);
    assert.equal(flows.length, 120);
    assert.equal(defaultFlows.length, 88);
    assert.equal(new Set([...bots, ...flows].map(({ id }) => id)).size, 336);
    for (const kind of ['bot', 'flow'] as const) {
      assert.deepEqual(
        avatarStylePacks(kind).map((pack) => pack.id),
        expectedStyles,
      );
      for (const style of expectedStyles.slice(1)) {
        const items = avatarPresets(kind, style);
        assert.equal(items.length, kind === 'bot' ? 16 : 8);
        for (const preset of items) {
          const avatar = presetAvatar(preset.id);
          assert.equal(avatarPresetStyle(avatar), style);
          assert.deepEqual(normalizeEntityAvatarConfig(avatar, kind), avatar);
          assert.throws(() => normalizeEntityAvatarConfig(avatar, kind === 'bot' ? 'flow' : 'bot'), /INVALID_AVATAR/);
        }
      }
      const rows: { avatar: ReturnType<typeof presetAvatar> }[] = [];
      for (const preset of avatarPresets(kind, 'default')) {
        const avatar = allocateAvatarPreset(kind, rows);
        assert.deepEqual(avatar, presetAvatar(preset.id));
        assert.deepEqual(normalizeEntityAvatarConfig(avatar, kind), avatar);
        assert.throws(() => normalizeEntityAvatarConfig(avatar, kind === 'bot' ? 'flow' : 'bot'));
        rows.push({ avatar });
      }
      rows.push(rows[0]!);
      assert.deepEqual(allocateAvatarPreset(kind, rows), rows[1]!.avatar);
    }
    assert.equal(avatarPresetStyle(presetAvatar('breaker')), 'default');
    assert.equal(avatarPresetStyle(presetAvatar('sequence')), 'default');
    assert.equal(avatarPresetStyle(undefined), 'default');
  });

  it('discards obsolete or invalid records, including unversioned custom images', () => {
    const invalid = [
      { kind: 'tidekin', shape: 'tide', tone: 'coral' },
      { kind: 'pixel', shape: 'px-cat', tone: 'sage' },
      { kind: 'symbol', symbol: 'terminal', tone: 'ink' },
      { kind: 'emoji', emoji: '🧭', tone: 'amber' },
      { kind: 'image', assetId: 'a'.repeat(64), mimeType: 'image/webp', tone: 'ink' },
      { kind: 'initials', tone: 'sage' },
      { kind: 'preset', id: 'unknown', tone: 'coral' },
      { kind: 'image', version: 2, assetId: 'https://example.org/a.png', mimeType: 'image/png', tone: 'coral' },
      { kind: 'emoji', version: 2, emoji: 'AB', tone: 'amber' },
      { kind: 'initials', version: 3, tone: 'sage' },
    ];
    for (const avatar of invalid) {
      assert.throws(() => normalizeEntityAvatarConfig(avatar, 'bot'), /INVALID_AVATAR/);
      assert.throws(() => normalizeEntityAvatarConfig(avatar, 'flow'), /INVALID_AVATAR/);
    }
    for (const avatar of [null, undefined, ...invalid]) {
      assert.deepEqual(resolveBotAvatar({ id: 'atlas', avatarColor: 'forest', avatar }), presetAvatar('breaker'));
      assert.deepEqual(resolveFlowAvatar({ id: 'flow', avatar, allowShell: true }), presetAvatar('sequence'));
    }
    assert.deepEqual(resolveDefaultBotAvatar('quill', 'amber'), presetAvatar('breaker'));
    assert.deepEqual(resolveDefaultFlowAvatar('id', { hasSchedule: true }), presetAvatar('sequence'));
    assert.deepEqual(allocateAvatarPreset('bot', [{}]), presetAvatar('blue-whale'));
  });

  it('preserves new custom selections and derives preset tones from the catalog', () => {
    assert.equal(isSingleGrapheme('🧭'), true);
    assert.equal(isSingleGrapheme('👨‍💻'), true);
    assert.equal(isSingleGrapheme('❤️‍🔥'), true);
    assert.equal(isSingleGrapheme('A'), true);
    assert.equal(isSingleGrapheme('AB'), false);
    assert.equal(isSingleGrapheme(' 🧭 '), false);
    assert.equal(isSingleGrapheme(''), false);
    assert.equal(entityInitial('搭把手'), '搭');

    // Verify Hermes-compatible fallback when `Intl.Segmenter` is absent.
    const originalSegmenter = Intl.Segmenter;
    try {
      (Intl as unknown as { Segmenter?: unknown }).Segmenter = undefined;
      assert.equal(isSingleGrapheme('👨‍💻'), true);
      assert.equal(isSingleGrapheme('❤️‍🔥'), true);
      assert.equal(isSingleGrapheme('👍🏽'), true);
      assert.equal(isSingleGrapheme('🇺🇸'), true);
      assert.equal(isSingleGrapheme('1️⃣'), true);
      assert.equal(isSingleGrapheme('🧭'), true);
      assert.equal(isSingleGrapheme('A'), true);
      assert.equal(isSingleGrapheme('AB'), false);
      assert.equal(isSingleGrapheme('🧭🧭'), false);
      assert.equal(isSingleGrapheme('👨‍💻🤖'), false);
      assert.equal(entityInitial('👨‍💻 极客助手'), '👨‍💻');
      assert.equal(entityInitial('硬件创客搭档'), '硬');
    } finally {
      (Intl as unknown as { Segmenter?: unknown }).Segmenter = originalSegmenter;
    }
    for (const avatar of [
      { kind: 'image', version: 2, assetId: 'b'.repeat(64), mimeType: 'image/webp', tone: 'ink' },
      { kind: 'initials', version: 2, tone: 'cobalt' },
      { kind: 'emoji', version: 2, emoji: '🧭', tone: 'sage' },
    ]) {
      assert.deepEqual(resolveBotAvatar({ id: 'b', avatar }), avatar);
      assert.deepEqual(resolveFlowAvatar({ id: 'f', avatar }), avatar);
    }
    assert.deepEqual(
      normalizeEntityAvatarConfig({ kind: 'preset', id: 'fox', tone: 'ink' }, 'bot'),
      presetAvatar('fox'),
    );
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
