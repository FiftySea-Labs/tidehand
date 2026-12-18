import { afterEach, describe, expect, it } from 'vitest';
import { LibraryPreviewInspector } from '../../src/renderer/features/library/LibraryPreviewInspector';
import { AttachmentPreviewModal } from '../../src/renderer/shared/execution/AttachmentPreviewModal';
import type { AttachmentMeta } from '../../src/shared/host';
import type { LibraryItem } from '../../src/shared/library';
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

  it('LibraryPreviewInspector shows error fallback instead of spinning forever on remote video without previewUrl', async () => {
    const item: LibraryItem = {
      id: 'ws:bot-1:demo.mp4',
      entryKind: 'workspace_doc',
      origin: 'workspace_doc',
      name: 'demo.mp4',
      category: 'media',
      mimeType: 'video/mp4',
      bytes: 2_048_000,
      sha256: 'b'.repeat(64),
      createdAt: Date.now(),
      status: 'available',
      provenance: {
        sourceKind: 'bot',
        sourceId: 'bot-1',
        sourceName: 'Test BOT',
        workspaceRelPath: 'demo.mp4',
      },
    };

    view = renderWithProviders(
      () => <LibraryPreviewInspector item={item} canSendToBot={false} onSendToBot={() => {}} onClose={() => {}} />,
      {
        remoteHost: {
          hostId: 'host-remote-1',
          alias: 'Studio Mac',
          hostName: 'Studio Mac',
          fingerprint: 'fp-1',
          relayUrl: 'https://relay.example.com',
          pairedAt: Date.now(),
          connectionState: { kind: 'online', route: 'relay', connectedAt: Date.now() },
          subscriptionMode: 'full',
          pendingAttentionCount: 0,
        },
        handlers: {
          'library.preview': () => ({
            item,
            previewKind: 'video',
            reason: 'TRANSFER_REQUIRED',
          }),
        },
      },
    );

    await flushUi(5);
    const alert = view.container.querySelector('.attachment-image-error-card[role="alert"]');
    expect(alert).not.toBeNull();
    expect(alert?.textContent ?? '').toMatch(/Could not play this video/i);
  });
});
