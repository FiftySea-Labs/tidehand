import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveModalBackAction } from './modalStepBackLogic';

test('resolveModalBackAction steps back on Android/non-pageSheet when sub-view is open', () => {
  assert.equal(resolveModalBackAction({ canStepBack: true, isIosPageSheet: false }), 'step_back');
  assert.equal(resolveModalBackAction({ canStepBack: false, isIosPageSheet: false }), 'close');
});

test('resolveModalBackAction always resets and closes on iOS pageSheet to prevent UIKit dismissal wedge', () => {
  assert.equal(resolveModalBackAction({ canStepBack: true, isIosPageSheet: true }), 'reset_and_close');
  assert.equal(resolveModalBackAction({ canStepBack: false, isIosPageSheet: true }), 'reset_and_close');
});
