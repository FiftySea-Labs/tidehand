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

test('CR regression: switching from `@query` to `/` dismisses mention and activates synthetic slash cleanly', () => {
  const h = createHarness('hello @arc');
  assert.equal(h.getTypedTrigger()?.mode, 'mention');
  assert.equal(h.getTypedTrigger()?.query, 'arc');

  h.controller.switchPaletteMode('slash');
  assert.equal(h.getDraft(), 'hello @arc');
  assert.equal(h.isSyntheticSlashOpen(), true);
  assert.equal(h.getTypedTrigger(), undefined);

  // Toggling `/` off closes synthetic slash without resurrecting `@arc`
  h.controller.toggleSlashTrigger();
  assert.equal(h.isSyntheticSlashOpen(), false);
  assert.equal(h.getTypedTrigger(), undefined);
});

test('CR regression: re-clicking `/` after dismissing native `/` or `/co` reopens native slash without stacking synthetic mode', () => {
  const h = createHarness('/');
  assert.equal(h.getTypedTrigger()?.mode, 'slash');
  // Simulate Esc dismissal by dismissing via toggle off? Actually simulate external Esc by using a custom harness with dismiss
  let draft = '/';
  let tracked: TrackedDraftMention[] = [];
  let caret = 1;
  let syntheticSlashOpen = false;
  let dismissedFor: string | undefined = '/';

  const typedTrigger = (): ComposerTrigger | undefined => {
    if (!draft || dismissedFor === draft) return undefined;
    return detectComposerTrigger(draft, caret, caret, {
      allowSlash: true,
      allowDunhaoSlash: true,
      trackedSpans: tracked,
    });
  };
  const ctrl = createComposerTriggerController({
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

  // Dismissed `/` -> clicking `/` reopens native slash (syntheticSlashOpen remains false)
  ctrl.toggleSlashTrigger();
  assert.equal(syntheticSlashOpen, false);
  assert.equal(typedTrigger()?.mode, 'slash');
  assert.equal(draft, '/');

  // Clicking `/` again cleanly removes bare `/` and closes palette
  ctrl.toggleSlashTrigger();
  assert.equal(syntheticSlashOpen, false);
  assert.equal(draft, '');
  assert.equal(typedTrigger(), undefined);
});

test('CR regression: automatic leading space tracking does not strip a user-typed space after manual edits', () => {
  let draft = 'hello';
  let tracked: TrackedDraftMention[] = [];
  let caret = 5;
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
  const ctrl = createComposerTriggerController({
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

  // Auto-insert ` @` via button
  ctrl.toggleMentionTrigger();
  assert.equal(draft, 'hello @');

  // User deletes `@` and manually types `foo @`
  draft = 'hello foo @';
  caret = draft.length;

  // Toggle `@` off removes bare `@`, preserving user's manual space
  ctrl.toggleMentionTrigger();
  assert.equal(draft, 'hello foo ');
});

test('CR regression: openMentionTrigger and openSlashTrigger (forceOpen) keep an open palette open', () => {
  const h = createHarness('hello');
  h.controller.openMentionTrigger();
  assert.equal(h.getDraft(), 'hello @');
  assert.equal(h.getTypedTrigger()?.mode, 'mention');

  // Calling openMentionTrigger again (e.g. from `+` menu) never toggles it closed
  h.controller.openMentionTrigger();
  assert.equal(h.getDraft(), 'hello @');
  assert.equal(h.getTypedTrigger()?.mode, 'mention');

  h.controller.openSlashTrigger();
  assert.equal(h.getDraft(), 'hello');
  assert.equal(h.isSyntheticSlashOpen(), true);
  h.controller.openSlashTrigger();
  assert.equal(h.isSyntheticSlashOpen(), true);
});
