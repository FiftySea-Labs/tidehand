import assert from 'node:assert/strict';
import test from 'node:test';
import { clearMobileToastClearance, getMobileToastSnapshot, mobileToast, setMobileToastClearance } from './toastStore';

test('mobileToast deduplicates passive toasts, replaces stable ids, and caps visible stack to 3', () => {
  mobileToast.reset();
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

test('mobileToast extends default duration to 5000ms when action is attached and invokes onDismiss', () => {
  mobileToast.reset();
  let dismissed = false;
  const id = mobileToast.success('Applied update', {
    action: { label: 'Undo', accent: true, onPress: () => {} },
    onDismiss: () => {
      dismissed = true;
    },
  });
  const active = getMobileToastSnapshot().items.find((item) => item.id === id);
  assert.ok(active);
  assert.equal(active.duration, 5000);

  mobileToast.dismiss(id);
  assert.equal(dismissed, true);
  mobileToast.reset();
});

test('mobileToast clearance registry tracks the highest active dock offset cleanly', () => {
  mobileToast.reset();
  assert.equal(getMobileToastSnapshot().bottomClearance, 0);

  setMobileToastClearance('tab', 80);
  assert.equal(getMobileToastSnapshot().bottomClearance, 80);

  setMobileToastClearance('composer', 110);
  assert.equal(getMobileToastSnapshot().bottomClearance, 110);

  clearMobileToastClearance('composer');
  assert.equal(getMobileToastSnapshot().bottomClearance, 80);

  clearMobileToastClearance('tab');
  assert.equal(getMobileToastSnapshot().bottomClearance, 0);
  mobileToast.reset();
});
