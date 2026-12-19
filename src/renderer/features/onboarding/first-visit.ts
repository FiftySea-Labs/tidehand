import { createSignal } from 'solid-js';
import type { FirstTaskReceipt } from '../../../shared/onboarding';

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
export function saveDraft(value: string) {
  try {
    if (value) localStorage.setItem(savedKey, value);
    else localStorage.removeItem(savedKey);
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
export function resetFirstReplyIlluminationForTests() {
  illuminatedSessions.clear();
}
