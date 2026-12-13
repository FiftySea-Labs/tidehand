import assert from 'node:assert/strict';
import test from 'node:test';
import {
  clearMobileToastClearance,
  clearMobileToastKeyboardAnchor,
  getMobileToastSnapshot,
  mobileToast,
  pauseAllMobileToastTimers,
  resumeAllMobileToastTimers,
  setMobileToastClearance,
  setMobileToastKeyboardAnchor,
  setMobileToastReduceMotion,
} from './toastStore';

test('mobileToast deduplicates passive toasts, replaces stable ids, and caps visible stack to 3', () => {
  mobileToast.reset();
  setMobileToastReduceMotion(true);
  const id1 = mobileToast.neutral('Dismissed', { duration: 0 });
  const idDup = mobileToast.neutral('Dismissed', { duration: 0 });
  assert.equal(idDup, id1);
  assert.equal(getMobileToastSnapshot().items.length, 1);

  const id2 = mobileToast.success('Saved', { id: 'fixed', duration: 0 });
  const id2Updated = mobileToast.warning('Updated', { id: 'fixed', duration: 0 });
  assert.equal(id2Updated, id2);
  assert.equal(getMobileToastSnapshot().items[1]?.tone, 'warning');
  assert.equal(getMobileToastSnapshot().items[1]?.message, 'Updated');

  mobileToast.info('Three', { duration: 0 });
  mobileToast.error('Four', { duration: 0 });
  assert.deepEqual(
    getMobileToastSnapshot().items.map((item) => item.message),
    ['Dismissed', 'Updated', 'Three'],
  );

  // Dismissing one active toast admits the queued error toast with dismissible = true.
  mobileToast.dismiss(id1);
  const items = getMobileToastSnapshot().items;
  assert.deepEqual(
    items.map((item) => item.message),
    ['Updated', 'Three', 'Four'],
  );
  assert.equal(items[2]?.tone, 'error');
  assert.equal(items[2]?.dismissible, true);

  mobileToast.reset();
  assert.equal(getMobileToastSnapshot().items.length, 0);
});

test('mobileToast does not prematurely expire queued passive duplicates before admission', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  try {
    mobileToast.reset();
    setMobileToastReduceMotion(true);
    const idA = mobileToast.neutral('A', { duration: 0 });
    mobileToast.neutral('B', { duration: 0 });
    mobileToast.neutral('C', { duration: 0 });
    mobileToast.neutral('D', { duration: 1000 });
    // Duplicate while queued must NOT start timer early.
    mobileToast.neutral('D', { duration: 1000 });

    t.mock.timers.tick(5000);
    mobileToast.dismiss(idA);
    assert.deepEqual(
      getMobileToastSnapshot().items.map((item) => item.message),
      ['B', 'C', 'D'],
    );
    mobileToast.reset();
  } finally {
    t.mock.timers.reset();
  }
});

test('mobileToast marks exiting for 140ms transition and pauses timers while app is backgrounded', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  try {
    mobileToast.reset();
    setMobileToastReduceMotion(false);
    let dismissed = false;
    const id = mobileToast.success('Applied update', {
      duration: 2000,
      action: { label: 'Undo', accent: true, onPress: () => {} },
      onDismiss: () => {
        dismissed = true;
      },
    });

    t.mock.timers.tick(1200);
    pauseAllMobileToastTimers();
    t.mock.timers.tick(5000);
    assert.equal(getMobileToastSnapshot().items.length, 1);
    assert.equal(dismissed, false);

    resumeAllMobileToastTimers();
    mobileToast.dismiss(id);
    assert.equal(getMobileToastSnapshot().items[0]?.exiting, true);

    t.mock.timers.tick(140);
    assert.equal(getMobileToastSnapshot().items.length, 0);
    assert.equal(dismissed, true);
    mobileToast.reset();
  } finally {
    t.mock.timers.reset();
  }
});

test('mobileToast tracks fixed clearances and keyboard-attached composer anchors independently', () => {
  mobileToast.reset();
  assert.equal(getMobileToastSnapshot().bottomClearance, 0);
  assert.equal(getMobileToastSnapshot().composerClosedBottom, 0);
  assert.equal(getMobileToastSnapshot().composerHeight, 0);

  setMobileToastClearance('tab', 80);
  setMobileToastKeyboardAnchor('bot-chat', { closedBottom: 112, height: 76 });
  assert.equal(getMobileToastSnapshot().bottomClearance, 80);
  assert.equal(getMobileToastSnapshot().composerClosedBottom, 112);
  assert.equal(getMobileToastSnapshot().composerHeight, 76);

  clearMobileToastKeyboardAnchor('bot-chat');
  assert.equal(getMobileToastSnapshot().composerHeight, 0);
  assert.equal(getMobileToastSnapshot().bottomClearance, 80);

  clearMobileToastClearance('tab');
  assert.equal(getMobileToastSnapshot().bottomClearance, 0);
  mobileToast.reset();
});
