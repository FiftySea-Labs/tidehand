import { afterEach, describe, expect, it } from 'vitest';
import { AttachmentPreviewModal } from '../../src/renderer/shared/execution/AttachmentPreviewModal';
import type { AttachmentMeta } from '../../src/shared/host';
import { flushUi, renderWithProviders, type RenderedView } from './render-helper';

function makeVideoAttachment(overrides: Partial<AttachmentMeta> = {}): AttachmentMeta {
  return {
    id: 'att-vid-1',
    botId: 'bot-1',
    owner: { kind: 'bot', id: 'bot-1' },
    name: 'gameplay.mp4',
    mimeType: 'video/mp4',
    bytes: 4_200_000,
    kind: 'file',
    sha256: 'a'.repeat(64),
    createdAt: Date.now(),
    ...overrides,
  };
}

describe('AttachmentPreviewModal video playback', () => {
  let view: RenderedView | undefined;

  afterEach(() => {
    view?.unmount();
    view = undefined;
  });

  it('registers local video attachments over tidehand-preview:// and renders native video controls with error fallback', async () => {
    const att = makeVideoAttachment();
    view = renderWithProviders(() => <AttachmentPreviewModal botId="bot-1" attachment={att} onClose={() => {}} />, {
      handlers: {
        'attachments.read': () => ({
          meta: att,
          previewKind: 'video',
        }),
        'previewProtocol.registerAttachment': () => ({
          id: 'tok-1',
          url: 'tidehand-preview://asset/tok-1/gameplay.mp4',
        }),
      },
    });

    await flushUi(5);
    const video = view.container.querySelector('video.attachment-video-player') as HTMLVideoElement | null;
    expect(video).not.toBeNull();
    expect(video?.getAttribute('src')).toBe('tidehand-preview://asset/tok-1/gameplay.mp4');
    expect(video?.hasAttribute('controls')).toBe(true);

    // Triggering media decode error swaps to the calm L2 fallback alert.
    video?.dispatchEvent(new Event('error'));
    await flushUi(2);
    const alert = view.container.querySelector('.attachment-image-error-card[role="alert"]');
    expect(alert).not.toBeNull();
    expect(alert?.textContent ?? '').toMatch(/Could not play this video/i);
  });

  it('uses remote previewUrl directly without re-registering local previewProtocol', async () => {
    const att = makeVideoAttachment({ id: 'att-vid-remote', name: 'remote-demo.webm', mimeType: 'video/webm' });
    view = renderWithProviders(() => <AttachmentPreviewModal botId="bot-1" attachment={att} onClose={() => {}} />, {
      handlers: {
        'attachments.read': () => ({
          meta: att,
          previewKind: 'video',
          previewUrl: 'tidehand-preview://asset/tok-remote/remote-demo.webm',
        }),
      },
    });

    await flushUi(5);
    const video = view.container.querySelector('video.attachment-video-player') as HTMLVideoElement | null;
    expect(video).not.toBeNull();
    expect(video?.getAttribute('src')).toBe('tidehand-preview://asset/tok-remote/remote-demo.webm');
    expect(view.bridge.calls.some((c) => c.action === 'previewProtocol.registerAttachment')).toBe(false);
  });
});
