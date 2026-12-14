import {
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

/**
 * Shared Desktop `@` and `/` clickable trigger state machine for 1:1 BOT and Multi-BOT Group composers.
 * Handles idempotent insertion, toggle-off cleanup of bare sigils (including automatic leading spaces),
 * synthetic slash mode over non-empty drafts, and `@ | /` palette mode switching.
 */
export function createComposerTriggerController(params: ComposerTriggerControllerParams) {
  let lastAtAddedLeadSpace = false;

  function reset() {
    lastAtAddedLeadSpace = false;
    params.setSyntheticSlashOpen(false);
  }

  function markMentionPicked() {
    lastAtAddedLeadSpace = false;
  }

  function toggleMentionTrigger() {
    if (params.disabled()) return;
    params.onBeforeTrigger?.();
    params.setSyntheticSlashOpen(false);
    const active = params.typedTrigger();
    if (active?.mode === 'mention') {
      if (active.query === '') {
        const cleaned = removeBareTriggerAtCaret(params.draft(), params.trackedMentions(), active, {
          hadLeadSpace: lastAtAddedLeadSpace,
        });
        lastAtAddedLeadSpace = false;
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
    lastAtAddedLeadSpace = inserted.inserted ? inserted.addedLeadSpace : lastAtAddedLeadSpace;
    params.clearDismissed();
    params.applyDraftWithCaret(inserted.text, inserted.tracked, inserted.caret);
  }

  function toggleSlashTrigger() {
    if (params.disabled()) return;
    params.onBeforeTrigger?.();
    if (params.syntheticSlashOpen()) {
      params.setSyntheticSlashOpen(false);
      queueMicrotask(() => params.focusEditor());
      return;
    }
    const active = params.typedTrigger();
    if (active?.mode === 'slash') {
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
    let nextCaret = params.getSelection().start;
    if (active?.mode === 'mention' && active.query === '') {
      const cleaned = removeBareTriggerAtCaret(baseText, baseTracked, active, {
        hadLeadSpace: lastAtAddedLeadSpace,
      });
      lastAtAddedLeadSpace = false;
      baseText = cleaned.text;
      baseTracked = cleaned.tracked;
      nextCaret = cleaned.caret;
    }

    params.clearDismissed();
    if (!baseText.trim()) {
      const inserted = insertTriggerAtCaret('', [], { start: 0, end: 0 }, '/');
      params.applyDraftWithCaret(inserted.text, inserted.tracked, inserted.caret);
      return;
    }
    if (baseText !== params.draft()) {
      params.applyDraftWithCaret(baseText, baseTracked, nextCaret);
    } else {
      queueMicrotask(() => params.focusEditor());
    }
    params.setSyntheticSlashOpen(true);
  }

  function switchPaletteMode(target: 'mention' | 'slash') {
    if (target === 'mention') toggleMentionTrigger();
    else toggleSlashTrigger();
  }

  return {
    reset,
    markMentionPicked,
    toggleMentionTrigger,
    toggleSlashTrigger,
    switchPaletteMode,
  };
}
