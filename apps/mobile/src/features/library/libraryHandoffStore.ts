import type { MobileLibraryStagedAttachment } from './libraryClient';

/**
 * Ephemeral in-memory one-shot handoff store for "Continue with BOT" from Mobile Library.
 *
 * Security & UX invariants:
 * - Zero re-upload: the Mac host already staged the file via `library.stageToTarget`
 *   and returned an authoritative `attachment.id` bound to `targetBotId`.
 * - Zero auto-send: attaching to the BOT composer draft never triggers an LLM run
 *   without explicit user confirmation.
 * - Cross-BOT isolation: only `targetBotId` can claim and consume the pending handoff.
 * - Pure TypeScript (no React Native imports) so it runs directly in Node unit tests.
 */
export interface MobileLibraryComposerHandoff {
  id: string;
  createdAt: number;
  targetBotId: string;
  sessionMode: 'current' | 'new';
  note?: string;
  attachment: MobileLibraryStagedAttachment;
}

let pendingHandoff: MobileLibraryComposerHandoff | null = null;
const listeners = new Set<() => void>();

function notify(): void {
  for (const fn of listeners) {
    try {
      fn();
    } catch {
      // Ignore subscriber errors.
    }
  }
}

export function setLibraryComposerHandoff(handoff: MobileLibraryComposerHandoff | null): void {
  pendingHandoff = handoff;
  notify();
}

export function getLibraryComposerHandoff(): MobileLibraryComposerHandoff | null {
  return pendingHandoff;
}

/**
 * One-shot claim by the destination BOT composer. Returns null unless
 * `targetBotId` matches `botId`, preventing accidental cross-BOT leakage.
 */
export function consumeLibraryComposerHandoffForBot(botId: string): MobileLibraryComposerHandoff | null {
  if (!pendingHandoff || pendingHandoff.targetBotId !== botId) return null;
  const claimed = pendingHandoff;
  pendingHandoff = null;
  notify();
  return claimed;
}

export function clearLibraryComposerHandoff(id?: string): void {
  if (!pendingHandoff) return;
  if (id && pendingHandoff.id !== id) return;
  pendingHandoff = null;
  notify();
}

export function subscribeLibraryComposerHandoff(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
