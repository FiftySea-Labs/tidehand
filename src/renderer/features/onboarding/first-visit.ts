import { createSignal } from 'solid-js';
import type { FirstIntent, FirstTaskReceipt } from '../../../shared/onboarding';

const savedKey = 'tidehand.local.firstVisit.saved.v1';
const seenKey = 'tidehand.local.firstVisit.seen.v1';
let windowDraft: string | undefined;

export function rememberWindowDraft(value: string | undefined) {
  windowDraft = value;
}
export function savedDraft() {
  try {
    return localStorage.getItem(savedKey) ?? '';
  } catch {
    return '';
  }
}
export function initialDraft() {
  return windowDraft ?? savedDraft();
}
const intentKey = savedKey + '.intent';
export function savedDraftIntent(): FirstIntent {
  try {
    const kind = localStorage.getItem(intentKey);
    if (kind === 'bot' || kind === 'flow') return kind;
  } catch {
    // Older drafts stored only the one-off request.
  }
  return 'once';
}
export function saveDraft(value: string, intent: FirstIntent = 'once') {
  try {
    if (value) {
      const previous = localStorage.getItem(intentKey);
      localStorage.setItem(intentKey, intent);
      try {
        localStorage.setItem(savedKey, value);
      } catch {
        if (previous) localStorage.setItem(intentKey, previous);
        else localStorage.removeItem(intentKey);
        return false;
      }
    } else {
      localStorage.removeItem(savedKey);
      localStorage.removeItem(intentKey);
    }
    return true;
  } catch {
    return false;
  }
}
export function shouldIntroduce() {
  try {
    return localStorage.getItem(seenKey) !== '1';
  } catch {
    return true;
  }
}
export function finishIntro() {
  try {
    localStorage.setItem(seenKey, '1');
  } catch {
    /* Nonpersistent windows can still enter the workspace. */
  }
}

export const [firstReply, setFirstReply] = createSignal<(FirstTaskReceipt & { weekly: boolean }) | undefined>();

// The navigation can replace the entire entry screen before the first message renders.
export function beginFirstConversation(receipt: FirstTaskReceipt, weekly: boolean) {
  setFirstReply({ ...receipt, weekly });
  const root = document.documentElement;
  root.dataset.firstHandoff = receipt.runId;
  setTimeout(() => {
    if (root.dataset.firstHandoff === receipt.runId) delete root.dataset.firstHandoff;
  }, 800);
}

const illuminatedSessions = new Set<string>();
export function hasIlluminatedFirstReply(sessionId: string) {
  return illuminatedSessions.has(sessionId);
}
export function illuminateFirstReply(element: HTMLDivElement, sessionId: string) {
  if (illuminatedSessions.has(sessionId)) return;
  illuminatedSessions.add(sessionId);
  element.classList.add('first-reply-lit');
}
