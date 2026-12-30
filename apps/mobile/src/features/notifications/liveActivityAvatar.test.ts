import assert from 'node:assert/strict';
import test from 'node:test';
import { avatarPresets, type EntityAvatarConfig } from '@tidehand/avatar-kit';
import {
  buildLiveActivityAvatarCacheKey,
  buildLiveActivityAvatarFileName,
  buildLiveActivityAvatarRasterEntry,
} from './liveActivityAvatar';

const SAFE_NATIVE_FILENAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,43}\.png$/;

test('all 336 avatar-kit presets yield valid <=48-char native filenames and non-empty vector layers', () => {
  const allPresets = [...avatarPresets('bot'), ...avatarPresets('flow')];
  assert.equal(allPresets.length, 336);
  const seenFileNames = new Set<string>();

  for (const preset of allPresets) {
    const config: EntityAvatarConfig = {
      kind: 'preset',
      id: preset.id,
      tone: 'sage',
    };
    const key = buildLiveActivityAvatarCacheKey(config);
    const fileName = buildLiveActivityAvatarFileName(config);
    assert.equal(key, `preset:${preset.id}:sage`);
    assert.ok(fileName, `expected filename for ${preset.id}`);
    assert.ok(fileName.length <= 48, `filename ${fileName} must be <= 48 chars total`);
    assert.match(fileName, SAFE_NATIVE_FILENAME_RE, `filename ${fileName} must satisfy native sanitizer`);
    assert.equal(seenFileNames.has(fileName), false, `duplicate filename ${fileName}`);
    seenFileNames.add(fileName);

    const entry = buildLiveActivityAvatarRasterEntry({
      config,
      entityKind: preset.entity,
      entityName: preset.id,
    });
    assert.ok(entry, `expected raster entry for ${preset.id}`);
    assert.equal(entry.kind, 'vector');
    assert.equal(entry.presetId, preset.id);
    assert.ok((entry.layers?.length ?? 0) > 0, `expected vector layers for ${preset.id}`);
  }
});

test('preset cache keys and filenames change on preset or tone edits and hash safely when overly long', () => {
  const a: EntityAvatarConfig = { kind: 'preset', id: 'pocket-bot', tone: 'sage' };
  const b: EntityAvatarConfig = { kind: 'preset', id: 'pocket-bot', tone: 'coral' };
  const c: EntityAvatarConfig = { kind: 'preset', id: 'snail', tone: 'sage' };

  assert.equal(buildLiveActivityAvatarFileName(a), 'p1-pocket-bot-sage.png');
  assert.notEqual(buildLiveActivityAvatarCacheKey(a), buildLiveActivityAvatarCacheKey(b));
  assert.notEqual(buildLiveActivityAvatarFileName(a), buildLiveActivityAvatarFileName(b));
  assert.notEqual(buildLiveActivityAvatarFileName(a), buildLiveActivityAvatarFileName(c));

  // Long or non-ASCII preset identifiers hash into a safe bounded `.png` filename.
  const longConfig: EntityAvatarConfig = {
    kind: 'preset',
    id: 'very-long-future-preset-identifier-exceeding-forty-eight-characters',
    tone: 'cobalt',
  };
  const hashedFile = buildLiveActivityAvatarFileName(longConfig);
  assert.ok(hashedFile);
  assert.ok(hashedFile.length <= 48);
  assert.match(hashedFile, SAFE_NATIVE_FILENAME_RE);

  // Overly long unknown tone falls back to canonical `coral` and never exceeds 48 chars.
  const badToneConfig = {
    kind: 'preset',
    id: 'pocket-bot',
    tone: 'extremelylonginvalidtonenameexceedingbudget',
  } as unknown as EntityAvatarConfig;
  const badToneFile = buildLiveActivityAvatarFileName(badToneConfig);
  assert.equal(badToneFile, 'p1-pocket-bot-coral.png');
  assert.ok(badToneFile.length <= 48);
});

test('custom image avatars keep backward-compatible filenames and reject invalid URIs or asset IDs', () => {
  const assetId = 'a1b2c3d4'.repeat(8);
  const imgConfig: EntityAvatarConfig = {
    kind: 'image',
    version: 2,
    assetId,
    mimeType: 'image/png',
    tone: 'cobalt',
  };
  assert.equal(buildLiveActivityAvatarCacheKey(imgConfig), `image:${assetId}`);
  assert.equal(buildLiveActivityAvatarFileName(imgConfig), `avatar-${assetId.slice(0, 16)}.png`);

  const validEntry = buildLiveActivityAvatarRasterEntry({
    config: imgConfig,
    entityKind: 'bot',
    entityName: 'Photo Bot',
    imageUri: `file:///var/caches/tidehand-avatars/${assetId}.png`,
  });
  assert.ok(validEntry);
  assert.equal(validEntry.kind, 'image');
  assert.equal(validEntry.imageUri, `file:///var/caches/tidehand-avatars/${assetId}.png`);

  assert.equal(
    buildLiveActivityAvatarRasterEntry({
      config: imgConfig,
      entityKind: 'bot',
      entityName: 'Photo Bot',
      imageUri: 'https://evil.example/avatar.png',
    }),
    null,
  );

  const badAsset: EntityAvatarConfig = {
    kind: 'image',
    version: 2,
    assetId: '../escape',
    mimeType: 'image/png',
    tone: 'coral',
  };
  assert.equal(buildLiveActivityAvatarCacheKey(badAsset), null);
  assert.equal(buildLiveActivityAvatarFileName(badAsset), null);
});

test('emoji and initials avatars do not require rasterized cache filenames', () => {
  const emojiCfg: EntityAvatarConfig = { kind: 'emoji', version: 2, emoji: '🤖', tone: 'teal' };
  const initCfg: EntityAvatarConfig = { kind: 'initials', version: 2, tone: 'violet' };

  assert.equal(buildLiveActivityAvatarCacheKey(emojiCfg), null);
  assert.equal(buildLiveActivityAvatarFileName(emojiCfg), null);
  assert.equal(buildLiveActivityAvatarCacheKey(initCfg), null);
  assert.equal(buildLiveActivityAvatarFileName(initCfg), null);
});
