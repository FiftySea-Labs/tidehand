import assert from 'node:assert/strict';
import test from 'node:test';
import { isDocumentVisibleAndFocused } from './useDocumentFocus';

test('isDocumentVisibleAndFocused returns false when document is hidden', () => {
  const fakeDoc = {
    visibilityState: 'hidden',
    hasFocus: () => true,
  } as unknown as Document;
  assert.equal(isDocumentVisibleAndFocused(fakeDoc), false);
});

test('isDocumentVisibleAndFocused returns false when document is visible but unfocused', () => {
  const fakeDoc = {
    visibilityState: 'visible',
    hasFocus: () => false,
  } as unknown as Document;
  assert.equal(isDocumentVisibleAndFocused(fakeDoc), false);
});

test('isDocumentVisibleAndFocused returns true when document is both visible and focused', () => {
  const fakeDoc = {
    visibilityState: 'visible',
    hasFocus: () => true,
  } as unknown as Document;
  assert.equal(isDocumentVisibleAndFocused(fakeDoc), true);
});
