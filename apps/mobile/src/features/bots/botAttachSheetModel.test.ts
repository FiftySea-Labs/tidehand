import assert from 'node:assert/strict';
import test from 'node:test';
import {
  BOT_ATTACH_MEDIA_TILES,
  createLatestClipboardCheckRunner,
  resolveBotAttachSheetSections,
  runSafeClipboardImageCheck,
} from './botAttachSheetModel';

test('BOT_ATTACH_MEDIA_TILES defines the 3-column Camera, Photos, and Files quick actions', () => {
  assert.deepEqual(
    BOT_ATTACH_MEDIA_TILES.map((t) => ({ kind: t.kind, icon: t.icon })),
    [
      { kind: 'camera', icon: 'camera' },
      { kind: 'library', icon: 'image' },
      { kind: 'file', icon: 'file' },
    ],
  );
});

test('resolveBotAttachSheetSections hides clipboard shortcut by default and groups shortcuts + location', () => {
  const sections = resolveBotAttachSheetSections({
    hasClipboardImage: false,
    hasSlash: true,
    hasMention: true,
    locationEnabled: true,
  });

  assert.equal(sections.mediaTiles.length, 3);
  assert.equal(sections.showClipboardShortcut, false);
  assert.deepEqual(sections.shortcutItems, ['slash', 'mention']);
  assert.equal(sections.showQuickInputSection, true);
  assert.equal(sections.showLocationSection, true);
  assert.equal(sections.showLocationDivider, true);
});

test('resolveBotAttachSheetSections exposes clipboard shortcut only when clipboard has an image', () => {
  const withImage = resolveBotAttachSheetSections({
    hasClipboardImage: true,
    hasSlash: true,
    hasMention: false,
    locationEnabled: false,
  });

  assert.equal(withImage.showClipboardShortcut, true);
  assert.deepEqual(withImage.shortcutItems, ['slash']);
  assert.equal(withImage.showQuickInputSection, true);
  assert.equal(withImage.showLocationSection, false);
  assert.equal(withImage.showLocationDivider, false);
});

test('resolveBotAttachSheetSections omits Quick input section when neither / nor @ is wired', () => {
  const withoutShortcuts = resolveBotAttachSheetSections({
    hasClipboardImage: false,
    hasSlash: false,
    hasMention: false,
    locationEnabled: true,
  });

  assert.deepEqual(withoutShortcuts.shortcutItems, []);
  assert.equal(withoutShortcuts.showQuickInputSection, false);
  assert.equal(withoutShortcuts.showLocationSection, true);
  assert.equal(withoutShortcuts.showLocationDivider, true);
});

test('runSafeClipboardImageCheck returns boolean result and silently falls back to false on error', async () => {
  assert.equal(await runSafeClipboardImageCheck(async () => true), true);
  assert.equal(await runSafeClipboardImageCheck(async () => false), false);
  assert.equal(
    await runSafeClipboardImageCheck(async () => {
      throw new Error('clipboard unavailable');
    }),
    false,
  );
});

test('createLatestClipboardCheckRunner discards stale out-of-order and post-cancel responses', async () => {
  const runner = createLatestClipboardCheckRunner();
  const observed: boolean[] = [];

  let resolveFirst!: (value: boolean) => void;
  let resolveSecond!: (value: boolean) => void;
  const firstPromise = new Promise<boolean>((r) => {
    resolveFirst = r;
  });
  const secondPromise = new Promise<boolean>((r) => {
    resolveSecond = r;
  });

  const p1 = runner.refresh(
    () => firstPromise,
    (v) => observed.push(v),
  );
  const p2 = runner.refresh(
    () => secondPromise,
    (v) => observed.push(v),
  );

  // Newer check completes first, older stale check finishes later and must not overwrite it.
  resolveSecond(false);
  await p2;
  resolveFirst(true);
  await p1;
  assert.deepEqual(observed, [false]);

  // Any in-flight check completing after cancel() must be ignored.
  let resolveThird!: (value: boolean) => void;
  const p3 = runner.refresh(
    () =>
      new Promise<boolean>((r) => {
        resolveThird = r;
      }),
    (v) => observed.push(v),
  );
  runner.cancel();
  resolveThird(true);
  await p3;
  assert.deepEqual(observed, [false]);
});
