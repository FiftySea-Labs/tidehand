import assert from 'node:assert/strict';
import { test } from 'node:test';
import { tMobile } from '../../../i18n';
import { computeAdaptiveLayout } from '../../../theme/adaptiveLayout';
import { computeModalKeyboardLift, computeModalPresentation } from '../../ui/keyboardGeometry';
import {
  firstPage,
  pageCopy,
  pages,
  pairingPage,
  resolvePairHardwareBackAction,
  resolveVoyageSwipeStep,
  TOUR_VERSION,
  transition,
  type Tour,
} from './model';

test('the introduction is versioned, replayable and bypassed by direct pairing', () => {
  assert.equal(firstPage(null, false).page, 'intro');
  assert.equal(firstPage('old', false).page, 'intro');
  assert.equal(firstPage(null, true), pairingPage);
  assert.equal(firstPage(TOUR_VERSION, false), pairingPage);
  assert.equal(transition(pairingPage, { type: 'show', page: 'intro' }).page, 'intro');
});

test('swipe and skip cannot select either approval result', () => {
  let state = firstPage(null, false);
  assert.equal(transition(state, { type: 'step', by: -1 }), state);
  assert.equal(transition(state, { type: 'choose', decision: 'sent' }), state);
  assert.deepEqual(transition(state, { type: 'show', page: 'pair' }), pairingPage);
  for (const page of pages.slice(1)) {
    state = transition(state, { type: 'step', by: 1 });
    assert.deepEqual(state, { page, decision: null });
  }
  assert.equal(transition(state, { type: 'step', by: 1 }), state);
});

test('practice decisions can be retried and never survive page changes', () => {
  const waiting: Tour = { page: 'decision', decision: null };
  for (const decision of ['sent', 'saved'] as const) {
    const result = transition(waiting, { type: 'choose', decision });
    assert.equal(result.decision, decision);
    assert.deepEqual(transition(result, { type: 'choose', decision: null }), waiting);
    const next = transition(result, { type: 'step', by: 1 });
    assert.deepEqual(next, pairingPage);
    assert.deepEqual(transition(next, { type: 'step', by: -1 }), waiting);
  }
});

test('each page and result resolves localized labels for both screen sizes', () => {
  const states: Tour[] = pages.map((page) => ({ page, decision: null }));
  states.push({ page: 'decision', decision: 'saved' }, { page: 'decision', decision: 'sent' });
  for (const state of states) {
    for (const tablet of [true, false]) {
      const { title, body, action } = pageCopy(state, tablet);
      for (const key of [title, body, action] as const) {
        const en = tMobile('en', key),
          zh = tMobile('zh-CN', key);
        assert.ok(en && zh);
        assert.notEqual(en, zh);
        assert.notEqual(en, key);
        assert.notEqual(zh, key);
      }
    }
  }
  assert.notEqual(pageCopy(states[0]!, true).title, pageCopy(states[0]!, false).title);
});

test('cancelled swipe gestures never advance pages or mark the tour seen', () => {
  // System-cancelled gesture (e.g. notification pull / OS interruption) has success=false even with large translationX.
  assert.equal(resolveVoyageSwipeStep({ translationX: -200, velocityX: -1200 }, 390, false), null);
  assert.equal(resolveVoyageSwipeStep({ translationX: 200, velocityX: 1200 }, 390, false), null);

  // Completed gestures past threshold or velocity advance/retreat as expected.
  assert.equal(resolveVoyageSwipeStep({ translationX: -90, velocityX: -100 }, 390, true), 1);
  assert.equal(resolveVoyageSwipeStep({ translationX: 90, velocityX: 100 }, 390, true), -1);
  assert.equal(resolveVoyageSwipeStep({ translationX: -20, velocityX: -620 }, 390, true), 1);
  assert.equal(resolveVoyageSwipeStep({ translationX: -20, velocityX: -120 }, 390, true), null);
});

test('Android hardware back action closes scanner, cancels active pairing, locks commit, and steps back onboarding', () => {
  assert.equal(
    resolvePairHardwareBackAction({ scanOpen: true, pairingPhase: 'idle', direct: false, tourPage: 'pair' }),
    'close_scan',
  );
  assert.equal(
    resolvePairHardwareBackAction({
      scanOpen: false,
      pairingPhase: 'awaiting_approval',
      direct: true,
      tourPage: 'pair',
    }),
    'cancel_pairing',
  );
  assert.equal(
    resolvePairHardwareBackAction({ scanOpen: false, pairingPhase: 'resolving', direct: false, tourPage: 'pair' }),
    'cancel_pairing',
  );
  assert.equal(
    resolvePairHardwareBackAction({ scanOpen: false, pairingPhase: 'connecting', direct: true, tourPage: 'pair' }),
    'consume',
  );
  assert.equal(
    resolvePairHardwareBackAction({ scanOpen: false, pairingPhase: 'connected', direct: true, tourPage: 'pair' }),
    'consume',
  );
  assert.equal(
    resolvePairHardwareBackAction({ scanOpen: false, pairingPhase: 'idle', direct: false, tourPage: 'decision' }),
    'step_back',
  );
  assert.equal(
    resolvePairHardwareBackAction({ scanOpen: false, pairingPhase: 'idle', direct: false, tourPage: 'intro' }),
    'default',
  );
  assert.equal(
    resolvePairHardwareBackAction({ scanOpen: false, pairingPhase: 'idle', direct: true, tourPage: 'pair' }),
    'default',
  );
});

test('iPad breakpoints, short viewports, and soft-keyboard lift across rotation/Split View', () => {
  assert.equal(computeAdaptiveLayout(599, 844).useCenteredModal, false);
  assert.equal(computeAdaptiveLayout(600, 844).useCenteredModal, true);
  assert.equal(computeAdaptiveLayout(699, 1024).isWide, false);
  assert.equal(computeAdaptiveLayout(700, 1024).isWide, true);
  assert.equal(computeAdaptiveLayout(959, 834).isDesktopWide, false);
  assert.equal(computeAdaptiveLayout(960, 834).isDesktopWide, true);

  assert.equal(computeAdaptiveLayout(844, 519).isShortViewport, true);
  assert.equal(computeAdaptiveLayout(844, 520).isShortViewport, false);

  // When keyboardWillChangeFrame reports the new portrait/Split-View frame before onLayout catches up,
  // recomputing with the updated viewport restores full docked keyboard clearance.
  const portraitKb = { screenY: 850, width: 834, height: 344 };
  assert.equal(
    computeModalKeyboardLift({
      platform: 'ios',
      frame: portraitKb,
      viewportWidth: 1194,
      viewportHeight: 834,
      fullViewportHeight: 834,
      systemBarBottom: 20,
      isPad: true,
    }),
    0,
  );
  assert.equal(
    computeModalKeyboardLift({
      platform: 'ios',
      frame: portraitKb,
      viewportWidth: 834,
      viewportHeight: 1194,
      fullViewportHeight: 1194,
      systemBarBottom: 20,
      isPad: true,
    }),
    344,
  );

  const splitKb = { screenY: 874, width: 507, height: 320 };
  const splitLift = computeModalKeyboardLift({
    platform: 'ios',
    frame: splitKb,
    viewportWidth: 507,
    viewportHeight: 1194,
    fullViewportHeight: 1194,
    systemBarBottom: 20,
    isPad: true,
  });
  assert.equal(splitLift, 320);

  // Expanded alignRight card width caps cleanly at min(460, floor(width * 0.45) - 32).
  const expanded = computeModalPresentation({
    width: 1194,
    height: 834,
    keyboardHeight: 0,
    topInset: 24,
    bottomInset: 20,
    preferredMaxWidth: Math.min(460, Math.floor(1194 * 0.45) - 32),
  });
  assert.equal(expanded.centered, true);
  assert.equal(expanded.cardWidth, 460);
});
