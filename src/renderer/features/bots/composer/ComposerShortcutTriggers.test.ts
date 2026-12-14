import assert from 'node:assert/strict';
import test from 'node:test';
import { detectComposerTrigger, type ComposerTrigger, type TrackedDraftMention } from '@tidehand/composer-kit';
import { createComposerTriggerController } from './composer-trigger-controller';

function createHarness(initialDraft = '') {
  let draft = initialDraft;
  let tracked: TrackedDraftMention[] = [];
  let caret = initialDraft.length;
  let syntheticSlashOpen = false;
  let dismissedFor: string | undefined;

  const typedTrigger = (): ComposerTrigger | undefined => {
    if (!draft || dismissedFor === draft) return undefined;
    return detectComposerTrigger(draft, caret, caret, {
      allowSlash: true,
      allowDunhaoSlash: true,
      trackedSpans: tracked,
    });
  };

  const controller = createComposerTriggerController({
    disabled: () => false,
    draft: () => draft,
    trackedMentions: () => tracked,
    typedTrigger,
    syntheticSlashOpen: () => syntheticSlashOpen,
    setSyntheticSlashOpen: (open) => {
      syntheticSlashOpen = open;
    },
    getSelection: () => ({ start: caret, end: caret }),
    applyDraftWithCaret: (nextText, nextTracked, nextCaret) => {
      draft = nextText;
      tracked = nextTracked;
      caret = nextCaret;
    },
    focusEditor: () => {},
    dismissCurrentTrigger: () => {
      dismissedFor = draft;
    },
    clearDismissed: () => {
      dismissedFor = undefined;
    },
  });

  return {
    controller,
    getDraft: () => draft,
    getCaret: () => caret,
    isSyntheticSlashOpen: () => syntheticSlashOpen,
    getTypedTrigger: () => typedTrigger(),
  };
}

test('Desktop trigger controller inserts `@` idempotently and cleans bare `@` + lead space on toggle off', () => {
  const h = createHarness('Review');
  h.controller.toggleMentionTrigger();
  assert.equal(h.getDraft(), 'Review @');
  assert.equal(h.getCaret(), 8);
  assert.equal(h.getTypedTrigger()?.mode, 'mention');

  // Toggle off cleanly removes both `@` and the auto-inserted space
  h.controller.toggleMentionTrigger();
  assert.equal(h.getDraft(), 'Review');
  assert.equal(h.getCaret(), 6);
  assert.equal(h.getTypedTrigger(), undefined);
});

test('Desktop trigger controller opens synthetic slash over non-empty draft without erasing text', () => {
  const h = createHarness('Summarize the release notes');
  h.controller.toggleSlashTrigger();
  assert.equal(h.getDraft(), 'Summarize the release notes');
  assert.equal(h.isSyntheticSlashOpen(), true);

  // Toggle off closes synthetic slash and preserves draft
  h.controller.toggleSlashTrigger();
  assert.equal(h.isSyntheticSlashOpen(), false);
  assert.equal(h.getDraft(), 'Summarize the release notes');
});

test('Desktop trigger controller switches cleanly between `@` and `/` modes without leaving bare sigils', () => {
  const h = createHarness('');
  h.controller.toggleSlashTrigger();
  assert.equal(h.getDraft(), '/');
  assert.equal(h.getTypedTrigger()?.mode, 'slash');

  // Switch from bare `/` to `@` strips `/` and inserts `@`
  h.controller.switchPaletteMode('mention');
  assert.equal(h.getDraft(), '@');
  assert.equal(h.getTypedTrigger()?.mode, 'mention');

  // Switch from bare `@` back to `/` strips `@` and inserts `/`
  h.controller.switchPaletteMode('slash');
  assert.equal(h.getDraft(), '/');
  assert.equal(h.getTypedTrigger()?.mode, 'slash');
});
