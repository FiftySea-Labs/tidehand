import {
  detectComposerTrigger,
  insertTriggerAtCaret,
  removeBareTriggerAtCaret,
  type ComposerTrigger,
  type TrackedDraftMention,
} from '@tidehand/composer-kit';

export interface ComposerTriggerControllerParams {
  disabled: () => boolean;
  draft: () => string;
  trackedMentions: () => TrackedDraftMention[];
  typedTrigger: () => ComposerTrigger | undefined;
  syntheticSlashOpen: () => boolean;
  setSyntheticSlashOpen: (open: boolean) => void;
  getSelection: () => { start: number; end: number };
  applyDraftWithCaret: (text: string, tracked: TrackedDraftMention[], caret: number) => void;
  focusEditor: () => void;
  dismissCurrentTrigger: (active: ComposerTrigger) => void;
  clearDismissed: () => void;
  onBeforeTrigger?: () => void;
}

interface AutoAtLeadSpaceRecord {
  text: string;
  start: number;
}

/**
 * Shared Desktop `@` and `/` clickable trigger state machine for 1:1 BOT and Multi-BOT Group composers.
 * Handles idempotent insertion, toggle-off cleanup of bare sigils (including automatic leading spaces),
 * synthetic slash mode over non-empty drafts, and `@ | /` palette mode switching.
 */
export function createComposerTriggerController(params: ComposerTriggerControllerParams) {
  let lastAutoAt: AutoAtLeadSpaceRecord | undefined;

  function matchesAutoLeadSpace(text: string, triggerStart: number): boolean {
    return Boolean(lastAutoAt && lastAutoAt.text === text && lastAutoAt.start === triggerStart);
  }

  function reset() {
    lastAutoAt = undefined;
    params.setSyntheticSlashOpen(false);
  }

  function markMentionPicked() {
    lastAutoAt = undefined;
  }

  function toggleMentionTrigger(options?: { forceOpen?: boolean }) {
    if (params.disabled()) return;
    params.onBeforeTrigger?.();
    params.setSyntheticSlashOpen(false);
    const active = params.typedTrigger();
    if (active?.mode === 'mention') {
      if (options?.forceOpen) {
        params.clearDismissed();
        queueMicrotask(() => params.focusEditor());
        return;
      }
      if (active.query === '') {
        const currentDraft = params.draft();
        const cleaned = removeBareTriggerAtCaret(currentDraft, params.trackedMentions(), active, {
          hadLeadSpace: matchesAutoLeadSpace(currentDraft, active.start),
        });
        lastAutoAt = undefined;
        params.clearDismissed();
        params.applyDraftWithCaret(cleaned.text, cleaned.tracked, cleaned.caret);
      } else {
        params.dismissCurrentTrigger(active);
      }
      return;
    }

    let baseText = params.draft();
    let baseTracked = params.trackedMentions();
    let sel = params.getSelection();
    if (active?.mode === 'slash' && active.query === '') {
      const cleaned = removeBareTriggerAtCaret(baseText, baseTracked, active);
      baseText = cleaned.text;
      baseTracked = cleaned.tracked;
      sel = { start: cleaned.caret, end: cleaned.caret };
    }

    const inserted = insertTriggerAtCaret(baseText, baseTracked, sel, '@');
    if (inserted.inserted) {
      lastAutoAt = inserted.addedLeadSpace ? { text: inserted.text, start: inserted.caret - 1 } : undefined;
    }
    params.clearDismissed();
    params.applyDraftWithCaret(inserted.text, inserted.tracked, inserted.caret);
  }

  function toggleSlashTrigger(options?: { forceOpen?: boolean }) {
    if (params.disabled()) return;
    params.onBeforeTrigger?.();
    if (params.syntheticSlashOpen()) {
      if (!options?.forceOpen) {
        params.setSyntheticSlashOpen(false);
      }
      queueMicrotask(() => params.focusEditor());
      return;
    }
    const active = params.typedTrigger();
    if (active?.mode === 'slash') {
      if (options?.forceOpen) {
        params.clearDismissed();
        queueMicrotask(() => params.focusEditor());
        return;
      }
      if (active.query === '') {
        const cleaned = removeBareTriggerAtCaret(params.draft(), params.trackedMentions(), active);
        params.clearDismissed();
        params.applyDraftWithCaret(cleaned.text, cleaned.tracked, cleaned.caret);
      } else {
        params.dismissCurrentTrigger(active);
      }
      return;
    }

    let baseText = params.draft();
    let baseTracked = params.trackedMentions();
    const sel = params.getSelection();
    let nextCaret = sel.end;
    let dismissedActiveMention = false;
    if (active?.mode === 'mention') {
      if (active.query === '') {
        const cleaned = removeBareTriggerAtCaret(baseText, baseTracked, active, {
          hadLeadSpace: matchesAutoLeadSpace(baseText, active.start),
        });
        lastAutoAt = undefined;
        baseText = cleaned.text;
        baseTracked = cleaned.tracked;
        nextCaret = cleaned.caret;
      } else {
        // Keep the user's `@query` text intact and dismiss that mention so synthetic slash takes over cleanly.
        params.dismissCurrentTrigger(active);
        dismissedActiveMention = true;
      }
    }

    if (!baseText.trim()) {
      params.clearDismissed();
      const inserted = insertTriggerAtCaret('', [], { start: 0, end: 0 }, '/');
      params.applyDraftWithCaret(inserted.text, inserted.tracked, inserted.caret);
      return;
    }

    // If the draft already matches a native slash trigger (e.g. `/` or `/co` previously dismissed via Esc),
    // re-open that native trigger instead of stacking synthetic slash on top of it.
    if (!dismissedActiveMention) {
      const nativeSlash = detectComposerTrigger(baseText, nextCaret, nextCaret, {
        allowSlash: true,
        allowDunhaoSlash: true,
        trackedSpans: baseTracked,
      });
      if (nativeSlash?.mode === 'slash') {
        params.clearDismissed();
        if (baseText !== params.draft()) {
          params.applyDraftWithCaret(baseText, baseTracked, nextCaret);
        } else {
          queueMicrotask(() => params.focusEditor());
        }
        return;
      }
      params.clearDismissed();
    }

    if (baseText !== params.draft()) {
      params.applyDraftWithCaret(baseText, baseTracked, nextCaret);
    } else {
      queueMicrotask(() => params.focusEditor());
    }
    params.setSyntheticSlashOpen(true);
  }

  function openMentionTrigger() {
    toggleMentionTrigger({ forceOpen: true });
  }

  function openSlashTrigger() {
    toggleSlashTrigger({ forceOpen: true });
  }

  function switchPaletteMode(target: 'mention' | 'slash') {
    if (target === 'mention') openMentionTrigger();
    else openSlashTrigger();
  }

  return {
    reset,
    markMentionPicked,
    toggleMentionTrigger,
    toggleSlashTrigger,
    openMentionTrigger,
    openSlashTrigger,
    switchPaletteMode,
  };
}
