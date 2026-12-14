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

const SHARE_EXPORT_TIMEOUT_MS = 20_000;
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
      text: msg.text,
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

let shareFrameSeq = 0;

/**
 * Renders a self-contained conversation share HTML document inside a hidden sandboxed
 * iframe and exports a crisp scaled PNG `Blob` + preview data URL.
 */
export function renderShareHtmlToPngBlob(
  html: string,
  width: number,
  scale = 2,
  signal?: AbortSignal,
): Promise<DesktopSharePngResult> {
  return new Promise<DesktopSharePngResult>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('SHARE_EXPORT_ABORTED'));
      return;
    }
    if (typeof document === 'undefined' || !document.body) {
      reject(new Error('SHARE_DOM_UNAVAILABLE'));
      return;
    }

    shareFrameSeq += 1;
    const reqId = `desktop-share-${shareFrameSeq}`;
    const iframe = document.createElement('iframe');
    iframe.setAttribute('sandbox', 'allow-scripts');
    iframe.setAttribute('aria-hidden', 'true');
    iframe.style.position = 'fixed';
    iframe.style.left = '-10000px';
    iframe.style.top = '0';
    iframe.style.width = `${width}px`;
    iframe.style.height = '800px';
    iframe.style.opacity = '0';
    iframe.style.pointerEvents = 'none';
    iframe.style.border = '0';

    let settled = false;
    let requested = false;

    const onAbort = () => {
      fail(new Error('SHARE_EXPORT_ABORTED'));
    };

    const cleanup = () => {
      clearTimeout(timer);
      window.removeEventListener('message', onMessage);
      signal?.removeEventListener('abort', onAbort);
      iframe.remove();
    };

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const succeed = (result: DesktopSharePngResult) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };

    const triggerExport = () => {
      if (requested || settled) return;
      requested = true;
      iframe.contentWindow?.postMessage({ type: 'tidehand-share-request', id: reqId, scale }, '*');
    };

    const onMessage = (event: MessageEvent) => {
      if (event.source !== iframe.contentWindow) return;
      const data = event.data as Record<string, unknown> | null;
      if (!data || typeof data !== 'object') return;
      if (data.type === 'tidehand-share-ready') {
        triggerExport();
        return;
      }
      if (data.type === 'tidehand-share-export' && data.id === reqId) {
        if (data.ok && typeof data.base64 === 'string' && data.base64.length > 0) {
          try {
            const blob = base64ToPngBlob(data.base64);
            succeed({
              blob,
              dataUrl: `data:image/png;base64,${data.base64}`,
              width: typeof data.width === 'number' ? data.width : width,
              height: typeof data.height === 'number' ? data.height : 0,
            });
          } catch {
            fail(new Error('SHARE_DECODE_FAILED'));
          }
        } else {
          const code = typeof data.error === 'string' ? data.error : 'SHARE_EXPORT_FAILED';
          fail(new Error(code));
        }
      }
    };

    const timer = setTimeout(() => {
      fail(new Error('SHARE_EXPORT_TIMEOUT'));
    }, SHARE_EXPORT_TIMEOUT_MS);

    signal?.addEventListener('abort', onAbort, { once: true });
    window.addEventListener('message', onMessage);
    iframe.addEventListener('load', () => {
      // Fallback trigger if the ready event fired before load settled.
      setTimeout(triggerExport, 60);
    });
    iframe.srcdoc = html;
    document.body.appendChild(iframe);
  });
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
