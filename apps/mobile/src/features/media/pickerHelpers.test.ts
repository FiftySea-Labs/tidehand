import assert from 'node:assert/strict';
import test from 'node:test';
import { RemoteProtocolError } from '@tidehand/remote-protocol';
import { formatRemoteErrorMessage } from '../security/aclPermissions';
import { createModalTransitionController } from '../ui/modalTransition';
import {
  createSingleFlightPickerGuard,
  inferVideoMimeFromNameOrMime,
  normalizeDocumentPickerError,
  normalizeLibraryPickerAsset,
  normalizeMediaPickerError,
  requiresAttachSheetDismissBeforePick,
} from './pickerHelpers';
import { MOBILE_MAX_UPLOAD_BYTES } from './transferClient';

test('normalizeLibraryPickerAsset preserves video metadata and bypasses image preprocessing', () => {
  const mov = normalizeLibraryPickerAsset(
    {
      uri: 'file:///tmp/IMG_6250.MOV',
      fileName: 'IMG_6250.MOV',
      mimeType: 'video/quicktime',
      type: 'video',
      width: 1080,
      height: 1920,
      duration: 12_400,
      fileSize: 8_400_000,
    },
    0,
    1_700_000_000_000,
  );
  assert.equal(mov.isImage, false);
  assert.equal(mov.isVideo, true);
  assert.equal(mov.skipUploadPreprocess, true);
  assert.equal(mov.mimeType, 'video/quicktime');
  assert.equal(mov.name, 'IMG_6250.MOV');
  assert.equal(mov.durationMs, 12_400);
  assert.equal(mov.fileSize, 8_400_000);

  // Video without explicit fileName/mimeType gets clean mp4 fallback instead of image/jpeg.
  const fallbackVid = normalizeLibraryPickerAsset(
    {
      uri: 'file:///var/mobile/temp/clip.mp4',
      type: 'video',
    },
    1,
    1_700_000_000_000,
  );
  assert.equal(fallbackVid.isImage, false);
  assert.equal(fallbackVid.isVideo, true);
  assert.equal(fallbackVid.skipUploadPreprocess, true);
  assert.equal(fallbackVid.mimeType, 'video/mp4');
  assert.equal(fallbackVid.name, 'video-1700000000000-2.mp4');

  // Photo assets continue to route as images.
  const photo = normalizeLibraryPickerAsset(
    {
      uri: 'file:///tmp/IMG_1001.HEIC',
      fileName: 'IMG_1001.HEIC',
      type: 'image',
      width: 4032,
      height: 3024,
    },
    0,
    1_700_000_000_000,
  );
  assert.equal(photo.isImage, true);
  assert.equal(photo.isVideo, false);
  assert.equal(photo.skipUploadPreprocess, undefined);
  assert.equal(photo.mimeType, 'image/heic');
});

test('normalizeDocumentPickerError maps native iOS PickingInProgress exception to DOCUMENT_PICKER_BUSY', () => {
  const busy = normalizeDocumentPickerError(
    new Error(
      "Calling the 'getDocumentAsync' function has failed\n→ Caused by: Different document picking in progress. Await other document picking first",
    ),
  );
  assert.equal(busy.message, 'DOCUMENT_PICKER_BUSY');

  const missingVc = normalizeDocumentPickerError(new Error('Could not find the current ViewController'));
  assert.equal(missingVc.message, 'PICKER_OPEN_FAILED');

  assert.equal(requiresAttachSheetDismissBeforePick('file'), true);
  assert.equal(requiresAttachSheetDismissBeforePick('library'), true);
  assert.equal(requiresAttachSheetDismissBeforePick('camera'), true);
  assert.equal(requiresAttachSheetDismissBeforePick('clipboard'), true);
});

test('formatRemoteErrorMessage renders dynamic MB limits and picker errors cleanly in en and zh-CN', () => {
  assert.equal(MOBILE_MAX_UPLOAD_BYTES, 50 * 1024 * 1024);

  const tooLarge50En = formatRemoteErrorMessage(
    new RemoteProtocolError('ATTACHMENT_TOO_LARGE', { maxBytes: 50 * 1024 * 1024 }),
    'en',
  );
  assert.match(tooLarge50En, /50 MB/);

  // Older Host enforcing 20 MiB still formats with its authoritative 20 MB cap.
  const tooLarge20Zh = formatRemoteErrorMessage(
    new RemoteProtocolError('ATTACHMENT_TOO_LARGE', { maxBytes: 20 * 1024 * 1024 }),
    'zh-CN',
  );
  assert.match(tooLarge20Zh, /20 MB/);

  const busyZh = formatRemoteErrorMessage(new Error('DOCUMENT_PICKER_BUSY'), 'zh-CN');
  assert.ok(busyZh.includes('文件选择器'));
  assert.ok(!busyZh.includes('getDocumentAsync'));

  const photoPermEn = formatRemoteErrorMessage(new Error('PHOTO_PERMISSION_DENIED'), 'en');
  assert.match(photoPermEn, /Settings/i);
});

test('modal transition handoff defers all native pickers and clipboard reads until onDismiss fires', () => {
  const events: string[] = [];
  const ctrl = createModalTransitionController({
    fallbackMs: 0,
    scheduleFrame: (cb) => {
      cb();
      return () => {};
    },
  });

  const dispatchAttachAction = (kind: 'camera' | 'library' | 'file' | 'clipboard') => {
    events.push(`close-sheet:${kind}`);
    if (requiresAttachSheetDismissBeforePick(kind)) {
      ctrl.scheduleAfterDismiss(() => events.push(`open-picker:${kind}`));
    } else {
      events.push(`open-picker:${kind}`);
    }
  };

  dispatchAttachAction('file');
  assert.deepEqual(events, ['close-sheet:file']);
  assert.equal(ctrl.hasPending(), true);

  ctrl.notifyDismissed();
  assert.deepEqual(events, ['close-sheet:file', 'open-picker:file']);
  assert.equal(ctrl.hasPending(), false);

  dispatchAttachAction('clipboard');
  assert.deepEqual(events, ['close-sheet:file', 'open-picker:file', 'close-sheet:clipboard']);
  assert.equal(ctrl.hasPending(), true);

  ctrl.notifyDismissed();
  assert.deepEqual(events, ['close-sheet:file', 'open-picker:file', 'close-sheet:clipboard', 'open-picker:clipboard']);
  assert.equal(ctrl.hasPending(), false);
});

test('single-flight picker guard, video MIME fallback, and media error normalization behave deterministically', async () => {
  assert.equal(inferVideoMimeFromNameOrMime('demo.mov', 'application/octet-stream'), 'video/quicktime');
  assert.equal(inferVideoMimeFromNameOrMime('clip.mkv', ''), 'video/x-matroska');
  assert.equal(inferVideoMimeFromNameOrMime('clip.mp4', 'video/mp4'), 'video/mp4');

  assert.equal(normalizeMediaPickerError(new Error('PHOTO_PERMISSION_DENIED')).message, 'PHOTO_PERMISSION_DENIED');
  assert.equal(normalizeMediaPickerError(new Error('CAMERA_PERMISSION_DENIED')).message, 'CAMERA_PERMISSION_DENIED');
  assert.equal(
    normalizeMediaPickerError(new Error('Could not find current ViewController')).message,
    'PICKER_OPEN_FAILED',
  );

  const docGuard = createSingleFlightPickerGuard('DOCUMENT_PICKER_BUSY');
  let releaseFirst!: () => void;
  const firstPromise = docGuard.run(
    () =>
      new Promise<string>((resolve) => {
        releaseFirst = () => resolve('done');
      }),
  );
  assert.equal(docGuard.isBusy(), true);
  await assert.rejects(() => docGuard.run(async () => 'second'), /DOCUMENT_PICKER_BUSY/);
  releaseFirst();
  assert.equal(await firstPromise, 'done');
  assert.equal(docGuard.isBusy(), false);
  assert.equal(await docGuard.run(async () => 'after'), 'after');
});
