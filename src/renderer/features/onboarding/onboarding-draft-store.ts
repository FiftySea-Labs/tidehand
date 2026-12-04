import { createSignal } from 'solid-js';
import type { OnboardingEntityKind } from '../../../shared/onboarding';

const DRAFT_STORAGE_KEY = 'tidehand.onboarding.parkedDraft.v1';

export interface ParkedOnboardingDraft {
  prompt: string;
  preferredKind: 'auto' | OnboardingEntityKind;
  returnToModal?: boolean;
  parkedAt: number;
}

function readStoredDraft(): ParkedOnboardingDraft | null {
  try {
    const raw = window.sessionStorage.getItem(DRAFT_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<ParkedOnboardingDraft>;
    if (typeof parsed.prompt !== 'string' || !parsed.prompt.trim()) return null;
    return {
      prompt: parsed.prompt,
      preferredKind: parsed.preferredKind === 'bot' || parsed.preferredKind === 'flow' ? parsed.preferredKind : 'auto',
      returnToModal: parsed.returnToModal === true,
      parkedAt: typeof parsed.parkedAt === 'number' ? parsed.parkedAt : Date.now(),
    };
  } catch {
    return null;
  }
}

function writeStoredDraft(draft: ParkedOnboardingDraft | null) {
  try {
    if (!draft) window.sessionStorage.removeItem(DRAFT_STORAGE_KEY);
    else window.sessionStorage.setItem(DRAFT_STORAGE_KEY, JSON.stringify(draft));
  } catch {
    // Ignore sessionStorage restrictions.
  }
}

const [parkedDraft, setParkedDraftSignal] = createSignal<ParkedOnboardingDraft | null>(readStoredDraft());

export function getParkedOnboardingDraft(): ParkedOnboardingDraft | null {
  return parkedDraft();
}

export function parkOnboardingDraft(draft: Omit<ParkedOnboardingDraft, 'parkedAt'>) {
  const next: ParkedOnboardingDraft = { ...draft, parkedAt: Date.now() };
  setParkedDraftSignal(next);
  writeStoredDraft(next);
}

export function clearParkedOnboardingDraft() {
  setParkedDraftSignal(null);
  writeStoredDraft(null);
}
