import { resolveUserMessagePlainDisplayText } from '@tidehand/remote-protocol';
import type { ShareCardAttachment, ShareCardMessage, ShareCardThemeColors } from '@tidehand/composer-kit';
import { DEFAULT_APPEARANCE_PREFERENCE, resolveAppearanceTokens } from '../../../shared/appearance';
import type { AttachmentMeta, ObjectRef } from '../../../shared/host';
import { invoke } from '../../app/host';
import { readBrowserSystemAppearance, readCachedAppearancePreference } from '../../theme/apply';

export interface DesktopSharePngResult {
  blob: Blob;
  dataUrl: string;
  width: number;
  height: number;
}

export interface DesktopShareableMessage {
  id: string;
  role: 'user' | 'assistant';
  senderName: string;
  text: string;
  createdAt?: number;
  attachments?: readonly AttachmentMeta[];
  attachmentOwner?: ObjectRef;
}

const MAX_TOTAL_EMBEDDED_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_SINGLE_EMBEDDED_IMAGE_BYTES = 4 * 1024 * 1024;

export function detectCurrentDesktopColorMode(): 'light' | 'dark' {
  if (typeof document !== 'undefined') {
    const scheme = document.documentElement.dataset.theme;
    if (scheme === 'dark' || scheme === 'light') return scheme;
  }
  return readBrowserSystemAppearance().dark ? 'dark' : 'light';
}

/**
 * Resolves exact theme-consistent long-image card colors from TideHand's shared
 * appearance token engine for either light or dark preview mode (zero hardcoded colors).
 */
export function resolveDesktopShareThemeColors(mode: 'light' | 'dark'): ShareCardThemeColors {
  const pref = readCachedAppearancePreference() ?? DEFAULT_APPEARANCE_PREFERENCE;
  const sys = readBrowserSystemAppearance();
  const snap = resolveAppearanceTokens({ ...pref, mode }, { ...sys, dark: mode === 'dark' });
  const t = snap.tokens;
  return {
    background: t['--surface'] ?? '',
    surfaceL2: t['--surface-l2'] ?? t['--quiet'] ?? '',
    userBubbleBg: t['--selected'] ?? t['--quiet'] ?? '',
    userBubbleBorder: t['--line'] ?? '',
    border: t['--line'] ?? '',
    text: t['--text'] ?? '',
    textSecondary: t['--text-secondary'] ?? t['--text'] ?? '',
    muted: t['--muted'] ?? '',
    accent: t['--accent'] ?? '',
    codeBg: t['--code-bg'] ?? t['--surface-l2'] ?? '',
    codeText: t['--code-text'] ?? t['--text'] ?? '',
    isDark: mode === 'dark',
  };
}

export function toggleDesktopShareId(current: readonly string[], id: string): string[] {
  if (current.includes(id)) {
    return current.filter((item) => item !== id);
  }
  return [...current, id];
}

export function toggleDesktopShareSelectAll(current: readonly string[], allIds: readonly string[]): string[] {
  if (allIds.length === 0) return [];
  const set = new Set(current);
  return allIds.every((id) => set.has(id)) ? [] : [...allIds];
}

function isImageAttachment(att: AttachmentMeta): boolean {
  if (att.kind === 'image') return true;
  if (att.mimeType?.toLowerCase().startsWith('image/')) return true;
  return /\.(png|jpe?g|gif|webp|avif|svg)$/i.test(att.name ?? '');
}

/**
 * Projects selected desktop messages into `ShareCardMessage[]`, embedding local image
 * attachments as bounded `data:` URIs via `attachments.read` without network egress.
 */
export async function buildDesktopShareCardMessages(
  messages: readonly DesktopShareableMessage[],
): Promise<ShareCardMessage[]> {
  let remainingBytes = MAX_TOTAL_EMBEDDED_IMAGE_BYTES;
  const out: ShareCardMessage[] = [];

  for (const msg of messages) {
    let cardAttachments: ShareCardAttachment[] | undefined;
    if (msg.attachments?.length) {
      cardAttachments = [];
      for (const att of msg.attachments) {
        const owner =
          att.owner ?? (att.botId ? { kind: 'bot' as const, id: att.botId } : undefined) ?? msg.attachmentOwner;
        if (
          !isImageAttachment(att) ||
          !owner ||
          remainingBytes <= 0 ||
          (typeof att.bytes === 'number' && att.bytes > MAX_SINGLE_EMBEDDED_IMAGE_BYTES)
        ) {
          cardAttachments.push({ kind: 'file', name: att.name });
          continue;
        }
        try {
          const payload = await invoke<{ meta: AttachmentMeta; dataUrl?: string }>('attachments.read', {
            owner,
            attachmentId: att.id,
          });
          const dataUrl = payload?.dataUrl;
          if (dataUrl?.startsWith('data:image/')) {
            const approxBytes = Math.floor((dataUrl.length * 3) / 4);
            if (approxBytes <= MAX_SINGLE_EMBEDDED_IMAGE_BYTES && approxBytes <= remainingBytes) {
              remainingBytes -= approxBytes;
              cardAttachments.push({ kind: 'image', name: att.name, dataUri: dataUrl });
              continue;
            }
          }
          cardAttachments.push({ kind: 'file', name: att.name });
        } catch {
          cardAttachments.push({ kind: 'file', name: att.name });
        }
      }
    }

    out.push({
      id: msg.id,
      role: msg.role,
      senderName: msg.senderName,
      text: msg.role === 'user' ? resolveUserMessagePlainDisplayText({ text: msg.text }) : msg.text,
      createdAt: msg.createdAt,
      attachments: cardAttachments,
    });
  }

  return out;
}

function base64ToPngBlob(base64: string): Blob {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new Blob([bytes], { type: 'image/png' });
}

/**
 * Renders a zero-script conversation share HTML document via the local Desktop main-process
 * offscreen snapshot renderer (`shareImage.renderPng`), returning a crisp scaled PNG `Blob`
 * + preview data URL without weakening the main window CSP.
 */
export async function renderShareHtmlToPngBlob(
  html: string,
  width: number,
  scale = 2,
  signal?: AbortSignal,
  appearance?: 'light' | 'dark',
): Promise<DesktopSharePngResult> {
  if (signal?.aborted) {
    throw new Error('SHARE_EXPORT_ABORTED');
  }

  let onAbort: (() => void) | undefined;
  const abortPromise = signal
    ? new Promise<never>((_resolve, reject) => {
        onAbort = () => {
          void invoke('shareImage.cancel').catch(() => {
            // Best-effort cancellation propagation to the main-process offscreen queue.
          });
          reject(new Error('SHARE_EXPORT_ABORTED'));
        };
        signal.addEventListener('abort', onAbort, { once: true });
      })
    : undefined;

  let payload: { base64?: string; width?: number; height?: number };
  try {
    const invokePromise = invoke<{ base64?: string; width?: number; height?: number }>('shareImage.renderPng', {
      html,
      width,
      scale,
      appearance: appearance ?? detectCurrentDesktopColorMode(),
    });
    payload = abortPromise ? await Promise.race([invokePromise, abortPromise]) : await invokePromise;
  } finally {
    if (signal && onAbort) signal.removeEventListener('abort', onAbort);
  }
  if (signal?.aborted) {
    throw new Error('SHARE_EXPORT_ABORTED');
  }
  if (!payload || typeof payload.base64 !== 'string' || payload.base64.length === 0) {
    throw new Error('SHARE_EXPORT_FAILED');
  }

  let blob: Blob;
  try {
    blob = base64ToPngBlob(payload.base64);
  } catch {
    throw new Error('SHARE_DECODE_FAILED');
  }

  return {
    blob,
    dataUrl: `data:image/png;base64,${payload.base64}`,
    width: typeof payload.width === 'number' && payload.width > 0 ? payload.width : width,
    height: typeof payload.height === 'number' && payload.height > 0 ? payload.height : 0,
  };
}

export async function copyPngBlobToClipboard(blob: Blob): Promise<void> {
  if (typeof navigator === 'undefined' || !navigator.clipboard?.write || typeof ClipboardItem === 'undefined') {
    throw new Error('CLIPBOARD_IMAGE_UNSUPPORTED');
  }
  await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
}

export function downloadPngBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1_000);
}
