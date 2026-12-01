import assert from 'node:assert/strict';
import test from 'node:test';
import { formatHostHealthSummary } from './features/hosts/hostHealth';
import { normalizeClipboardImageBase64 } from './features/media/clipboardUtils';
import { selectDismissibleNotificationIds } from './features/notifications/notificationRuntime';
import { formatPairCountdown } from './features/pairing/pairCountdown';
import {
  allocateShareFileSlot,
  clearIncomingShareBatch,
  consumeIncomingShareForBot,
  formatIncomingShareText,
  getIncomingShareBatch,
  ingestIncomingShareUri,
  selectIncomingShareBot,
} from './features/share/incomingShareStore';
import { computeAdaptiveLayout } from './theme/adaptiveLayout';
import { hexContrastRatio, MOBILE_DENSITY_SPACE, resolveMobileTheme } from './theme/tokens';
import { interceptIncomingDeepLink } from './transport/pairIntentStore';

test('P2-1: incoming share URI routes to /incoming-share, isolates duplicate filenames via UUID, and hands off once to chosen BOT', () => {
  clearIncomingShareBatch();
  const route = interceptIncomingDeepLink(
    'tidehand://share?text=Review+this&url=https%3A%2F%2Ftidehand.app&file=file%3A%2F%2F%2Ftmp%2Fimage.jpg&name=image.jpg&mime=image%2Fjpeg&file=file%3A%2F%2F%2Ftmp%2Fimage2.jpg&name=image.jpg&mime=image%2Fjpeg',
  );
  assert.equal(route, '/incoming-share');

  const batch = getIncomingShareBatch();
  assert.ok(batch);
  assert.equal(formatIncomingShareText(batch), 'Review this\nhttps://tidehand.app');
  assert.equal(batch.files.length, 2);

  // Two files with identical filename must receive distinct UUID-isolated slots.
  const slot1 = allocateShareFileSlot('file:///cache/', batch.id, batch.files[0]!.name, batch.files[0]!.id);
  const slot2 = allocateShareFileSlot('file:///cache/', batch.id, batch.files[1]!.name, batch.files[1]!.id);
  assert.notEqual(slot1.dir, slot2.dir);
  assert.notEqual(slot1.path, slot2.path);
  assert.ok(slot1.path.endsWith('/image.jpg'));
  assert.ok(slot2.path.endsWith('/image.jpg'));

  assert.equal(selectIncomingShareBot(batch.id, 'bot-design'), true);
  // Wrong BOT cannot steal the share batch.
  assert.equal(consumeIncomingShareForBot('bot-other'), null);
  // Chosen BOT consumes it exactly once.
  const claimed = consumeIncomingShareForBot('bot-design');
  assert.ok(claimed && claimed.id === batch.id);
  assert.equal(consumeIncomingShareForBot('bot-design'), null);

  // Duplicate ingestion helper sanity check.
  const ingested = ingestIncomingShareUri('tidehand://share?text=hello');
  assert.ok(ingested);
  clearIncomingShareBatch(ingested.id);
  assert.equal(getIncomingShareBatch(), null);
});

test('P2-1: normalizeClipboardImageBase64 handles data URI and raw base64 safely', () => {
  const withPrefix = normalizeClipboardImageBase64('data:image/jpeg;base64,AAAA==');
  assert.deepEqual(withPrefix, { base64: 'AAAA==', mimeType: 'image/jpeg', ext: 'jpg' });
  const raw = normalizeClipboardImageBase64('BBBB==');
  assert.deepEqual(raw, { base64: 'BBBB==', mimeType: 'image/png', ext: 'png' });
  assert.equal(normalizeClipboardImageBase64('   '), null);
});

test('P2-2: selectDismissibleNotificationIds dismisses only settled attentions or revoked host notifications', () => {
  const presented = [
    { request: { identifier: 'n1', content: { data: { hostId: 'host-a', attentionId: 'att-1' } } } },
    { request: { identifier: 'n2', content: { data: { hostId: 'host-a', attentionId: 'att-2' } } } },
    { request: { identifier: 'n3', content: { data: { hostId: 'host-b', attentionId: 'att-1' } } } },
  ];

  assert.deepEqual(
    selectDismissibleNotificationIds(presented, {
      settledAttentionIds: new Set(['att-1']),
      hostId: 'host-a',
    }),
    ['n1'],
  );

  assert.deepEqual(
    selectDismissibleNotificationIds(presented, {
      hostId: 'host-a',
      dismissAllForHost: true,
    }),
    ['n1', 'n2'],
  );
});

test('P2-3: density spacing grid, highContrastBoost >= 7:1 WCAG AAA, pair countdown, host health, and iPad adaptive layout', () => {
  // All 3 density presets strictly adhere to the 4px spacing grid.
  for (const density of ['compact', 'standard', 'spacious'] as const) {
    for (const val of Object.values(MOBILE_DENSITY_SPACE[density])) {
      assert.equal(val % 4, 0, `${density} spacing ${val} must be multiple of 4px`);
    }
  }

  for (const mode of ['light', 'dark'] as const) {
    const boosted = resolveMobileTheme({
      mode,
      systemScheme: mode,
      presetId: 'stone',
      accent: 'theme',
      fontSize: 'default',
      density: 'compact',
      highContrastBoost: true,
      reduceMotion: true,
    });
    assert.equal(boosted.density, 'compact');
    assert.equal(boosted.highContrastBoost, true);
    assert.equal(boosted.reduceMotion, true);
    const ratio = hexContrastRatio(boosted.colors.text, boosted.colors.surface);
    assert.ok(ratio >= 7, `${mode} high-contrast primary text ratio ${ratio.toFixed(2)} must be >= 7`);
  }

  const now = 1_700_000_000_000;
  assert.deepEqual(formatPairCountdown(now + 125_000, now), { remainingSec: 125, expired: false, label: '02:05' });
  assert.deepEqual(formatPairCountdown(now - 500, now), { remainingSec: 0, expired: true, label: '00:00' });
  assert.equal(formatPairCountdown(undefined, now), null);

  const healthEn = formatHostHealthSummary(
    { hostVersion: '0.1.0', activeRunCount: 2, onlineDeviceCount: 3, uptimeSec: 3900 },
    'en',
  );
  assert.equal(healthEn, 'v0.1.0 · 2 running · 3 connected · up 1h 5m');
  const healthZh = formatHostHealthSummary(
    { hostVersion: '0.1.0', activeRunCount: 1, onlineDeviceCount: 1, uptimeSec: 180 },
    'zh-CN',
  );
  assert.equal(healthZh, 'v0.1.0 · 1 个运行中 · 1 台在线设备 · 已运行 3m');

  const phone = computeAdaptiveLayout(390);
  assert.equal(phone.isWide, false);
  assert.equal(phone.columns, 1);
  const ipad = computeAdaptiveLayout(1024);
  assert.equal(ipad.isWide, true);
  assert.equal(ipad.isDesktopWide, true);
  assert.equal(ipad.columns, 2);
  assert.equal(ipad.maxContentWidth, 840);
});
