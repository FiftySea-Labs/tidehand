import assert from 'node:assert/strict';
import test from 'node:test';
import {
  COMPOSER_CAPSULE_RADIUS,
  COMPOSER_CONTROL_HEIGHT,
  COMPOSER_STACKED_RADIUS,
  COMPOSER_TOOLBAR_ROW_GAP,
  resolveComposerInputMetrics,
  resolveEffectiveMaxVisibleLines,
} from './composerInputMetrics';
import {
  COMPOSER_SINGLE_LINE_CARD_HEIGHT,
  estimateComposerLineWidth,
  resolveBottomComposerClearance,
  resolveComposerHorizontalInsets,
  resolveComposerStackedLayout,
  resolveSingleRowInputWidth,
  type ComposerMeasuredText,
} from './composerMultilineLayout';

test('resolveComposerHorizontalInsets clears flanking controls in single-line mode and spans full width when stacked', () => {
  const singleWithAttach = resolveComposerHorizontalInsets({
    hasLeadingButton: true,
    hasVoiceButton: true,
    stacked: false,
  });
  assert.deepEqual(singleWithAttach, { marginLeft: 42, marginRight: 84, marginBottom: 0 });

  const singleNoAttach = resolveComposerHorizontalInsets({
    hasLeadingButton: false,
    hasVoiceButton: true,
    stacked: false,
  });
  assert.deepEqual(singleNoAttach, { marginLeft: 4, marginRight: 84, marginBottom: 0 });

  const stacked = resolveComposerHorizontalInsets({
    hasLeadingButton: true,
    hasVoiceButton: true,
    stacked: true,
  });
  assert.deepEqual(stacked, {
    marginLeft: 4,
    marginRight: 4,
    marginBottom: COMPOSER_CONTROL_HEIGHT + COMPOSER_TOOLBAR_ROW_GAP,
  });

  // On a 360dp phone (cardWidth = 328dp), single-row slot is 182dp.
  assert.equal(resolveSingleRowInputWidth({ cardWidth: 328, hasLeadingButton: true }), 182);
});

test('resolveComposerStackedLayout switches cleanly with hysteresis and collapses immediately on clear', () => {
  const base = {
    singleRowInputWidth: 182,
    contentHeight: 34,
    maxInputHeight: 138,
    fontSize: 15,
    fontScale: 1,
  };

  // Empty draft is always a single-line capsule with internal scroll off.
  assert.deepEqual(
    resolveComposerStackedLayout({
      ...base,
      draft: '',
      prevStacked: true,
      measuredText: null,
    }),
    {
      stacked: false,
      scrollEnabled: false,
      cornerRadius: COMPOSER_CAPSULE_RADIUS,
      effectiveLines: 1,
    },
  );

  // Short single-line text stays in capsule mode.
  assert.deepEqual(
    resolveComposerStackedLayout({
      ...base,
      draft: '你好世界',
      prevStacked: false,
      measuredText: { text: '你好世界', lines: 1, maxLineWidth: 60 },
    }),
    {
      stacked: false,
      scrollEnabled: false,
      cornerRadius: COMPOSER_CAPSULE_RADIUS,
      effectiveLines: 1,
    },
  );

  // Crossing enter threshold (182 - 10 = 172) expands into stacked 2-row card.
  const entered = resolveComposerStackedLayout({
    ...base,
    draft: '中文积分换什么最划算啊',
    prevStacked: false,
    measuredText: { text: '中文积分换什么最划算啊', lines: 1, maxLineWidth: 175 },
  });
  assert.equal(entered.stacked, true);
  assert.equal(entered.scrollEnabled, false);
  assert.equal(entered.cornerRadius, COMPOSER_STACKED_RADIUS);

  // Deleting 1 character inside hysteresis band (156..172) keeps stacked mode without oscillating.
  const held = resolveComposerStackedLayout({
    ...base,
    draft: '中文积分换什么最划算',
    prevStacked: true,
    measuredText: { text: '中文积分换什么最划算', lines: 1, maxLineWidth: 162 },
  });
  assert.equal(held.stacked, true);

  // Deleting well past exit threshold (<= 156) collapses cleanly back to single-line capsule.
  const exited = resolveComposerStackedLayout({
    ...base,
    draft: '中文积分换什么',
    prevStacked: true,
    measuredText: { text: '中文积分换什么', lines: 1, maxLineWidth: 112 },
  });
  assert.equal(exited.stacked, false);
  assert.equal(exited.cornerRadius, COMPOSER_CAPSULE_RADIUS);

  // Explicit newline triggers stacked mode immediately even before onTextLayout fires.
  const newline = resolveComposerStackedLayout({
    ...base,
    draft: 'a\nb',
    prevStacked: false,
    measuredText: null,
  });
  assert.equal(newline.stacked, true);
  assert.equal(newline.scrollEnabled, false);
});

test('resolveComposerStackedLayout gates internal scrolling strictly above the 6-line / maxHeight cap', () => {
  const base = {
    singleRowInputWidth: 182,
    maxInputHeight: 138,
    fontSize: 15,
    fontScale: 1,
  };

  // 6 lines stays non-scrollable so RN Fabric never jitters contentOffset during growth.
  const sixLines = resolveComposerStackedLayout({
    ...base,
    draft: '1\n2\n3\n4\n5\n6',
    prevStacked: true,
    measuredText: { text: '1\n2\n3\n4\n5\n6', lines: 6, maxLineWidth: 120 },
    contentHeight: 138,
  });
  assert.equal(sixLines.stacked, true);
  assert.equal(sixLines.scrollEnabled, false);

  // 7 lines enables internal scrolling.
  const sevenLines = resolveComposerStackedLayout({
    ...base,
    draft: '1\n2\n3\n4\n5\n6\n7',
    prevStacked: true,
    measuredText: { text: '1\n2\n3\n4\n5\n6\n7', lines: 7, maxLineWidth: 120 },
    contentHeight: 159,
  });
  assert.equal(sevenLines.stacked, true);
  assert.equal(sevenLines.scrollEnabled, true);

  // ContentHeight overflow safeguard also enables scrolling if measured lines lag.
  const heightOverflow = resolveComposerStackedLayout({
    ...base,
    draft: 'overflow text',
    prevStacked: true,
    measuredText: { text: 'overflow text', lines: 6, maxLineWidth: 280 },
    contentHeight: 148,
  });
  assert.equal(heightOverflow.scrollEnabled, true);

  // Long wrapped single paragraph without newlines keeps scrollEnabled true on the next keystroke
  // before onTextLayout fires, preventing scrollEnabled true->false->true flicker.
  const longSinglePara = '中文长文本输入测试'.repeat(20);
  const preLayoutKeystroke = resolveComposerStackedLayout({
    ...base,
    fullInputWidth: 296,
    draft: `${longSinglePara}新`,
    prevStacked: true,
    measuredText: { text: longSinglePara, lines: 9, maxLineWidth: 295 },
    contentHeight: 138,
  });
  assert.equal(preLayoutKeystroke.stacked, true);
  assert.equal(preLayoutKeystroke.scrollEnabled, true);
  assert.ok(preLayoutKeystroke.effectiveLines > 6);
});

test('estimateComposerLineWidth distinguishes CJK wide glyphs from Latin glyphs and respects fontScale', () => {
  const cjk = estimateComposerLineWidth('中文测试十个汉字宽度', 15, 1);
  const latin = estimateComposerLineWidth('abcdefghij', 15, 1);
  assert.equal(cjk, 150);
  assert.ok(latin < cjk * 0.65);
  assert.ok(estimateComposerLineWidth('中文测试', 15, 1.35) > estimateComposerLineWidth('中文测试', 15, 1));
});

test('resolveComposerStackedLayout holds native measurement across two-frame keystrokes without oscillation', () => {
  const base = {
    singleRowInputWidth: 182,
    fullInputWidth: 296,
    contentHeight: 34,
    maxInputHeight: 138,
    fontSize: 15,
    fontScale: 1,
    maxVisibleLines: 6,
  };

  // PoC 1A: Lowercase English (~6.0pt/char actual native width vs 8.4pt heuristic).
  // Typing "please fill in this list item" character by character must NEVER bounce stacked true->false.
  const lowercasePhrase = 'please fill in this list item';
  let prevStacked = false;
  let measuredText: ComposerMeasuredText | null = null;
  let lowercaseTransitions = 0;

  for (let i = 1; i <= lowercasePhrase.length; i += 1) {
    const draft = lowercasePhrase.slice(0, i);
    // Frame 1 (synchronous onChangeText before native onTextLayout arrives):
    const syncFrame = resolveComposerStackedLayout({
      ...base,
      draft,
      prevStacked,
      measuredText,
    });
    if (syncFrame.stacked !== prevStacked) lowercaseTransitions += 1;
    prevStacked = syncFrame.stacked;

    // Frame 2 (async native onTextLayout returns true SF Pro / Roboto ~6.0pt/char width):
    const actualWidth = Math.round(draft.length * 6.0);
    measuredText = { text: draft, lines: actualWidth > 296 ? 2 : 1, maxLineWidth: Math.min(actualWidth, 296) };
    const asyncFrame = resolveComposerStackedLayout({
      ...base,
      draft,
      prevStacked,
      measuredText,
    });
    if (asyncFrame.stacked !== prevStacked) lowercaseTransitions += 1;
    prevStacked = asyncFrame.stacked;
  }
  // At most 1 monotonic transition (single -> stacked near the end); zero oscillation!
  assert.ok(lowercaseTransitions <= 1, `expected <= 1 transition, got ${lowercaseTransitions}`);

  // PoC 1B: Uppercase wide English (~12.5pt/char actual native width vs 8.4pt heuristic).
  // Once native layout expands to stacked mode, subsequent keystrokes must NEVER collapse and re-expand.
  const uppercasePhrase = 'UPDATE THE REPORT NOW';
  prevStacked = false;
  measuredText = null;
  let uppercaseCollapses = 0;
  let hasExpanded = false;

  for (let i = 1; i <= uppercasePhrase.length; i += 1) {
    const draft = uppercasePhrase.slice(0, i);
    const syncFrame = resolveComposerStackedLayout({
      ...base,
      draft,
      prevStacked,
      measuredText,
    });
    if (hasExpanded && !syncFrame.stacked) uppercaseCollapses += 1;
    if (syncFrame.stacked) hasExpanded = true;
    prevStacked = syncFrame.stacked;

    const actualWidth = Math.round(draft.length * 12.5);
    measuredText = {
      text: draft,
      lines: Math.max(1, Math.ceil(actualWidth / 296)),
      maxLineWidth: Math.min(actualWidth, 296),
    };
    const asyncFrame = resolveComposerStackedLayout({
      ...base,
      draft,
      prevStacked,
      measuredText,
    });
    if (hasExpanded && !asyncFrame.stacked) uppercaseCollapses += 1;
    if (asyncFrame.stacked) hasExpanded = true;
    prevStacked = asyncFrame.stacked;
  }
  assert.equal(hasExpanded, true);
  assert.equal(uppercaseCollapses, 0);

  // PoC 1C: 7-line wide-character single paragraph (no newlines) keeps scrollEnabled=true on every keystroke.
  const widePara = 'WWWWWWWWWWWWWWWW'.repeat(12);
  const nextCharFrame = resolveComposerStackedLayout({
    ...base,
    draft: `${widePara}W`,
    prevStacked: true,
    measuredText: { text: widePara, lines: 7, maxLineWidth: 295 },
    contentHeight: 138,
  });
  assert.equal(nextCharFrame.stacked, true);
  assert.equal(nextCharFrame.scrollEnabled, true);
  assert.equal(nextCharFrame.effectiveLines, 7);

  // Pressing Enter on a 7-line wide paragraph preserves >= 8 effective lines and scrollEnabled=true.
  const enterFrame = resolveComposerStackedLayout({
    ...base,
    draft: `${widePara}\n`,
    prevStacked: true,
    measuredText: { text: widePara, lines: 7, maxLineWidth: 295 },
    contentHeight: 138,
  });
  assert.equal(enterFrame.stacked, true);
  assert.equal(enterFrame.scrollEnabled, true);
  assert.ok(enterFrame.effectiveLines >= 8);
});

test('resolveComposerStackedLayout respects landscape maxVisibleLines cap and suppresses stale contentHeight', () => {
  // PoC 3: Landscape viewport (375pt) clamps maxHeight to 105pt (~4 lines), so 5 lines must enable scroll immediately.
  const landscapeMetrics = resolveComposerInputMetrics(14, 'android', { stacked: true, maxViewportHeight: 375 });
  const effectiveMaxLines = resolveEffectiveMaxVisibleLines(landscapeMetrics, 1);
  assert.equal(effectiveMaxLines, 4);

  const fiveLinesLandscape = resolveComposerStackedLayout({
    draft: '1\n2\n3\n4\n5',
    prevStacked: true,
    singleRowInputWidth: 240,
    fullInputWidth: 340,
    measuredText: { text: '1\n2\n3\n4\n5', lines: 5, maxLineWidth: 60 },
    contentHeight: 0,
    maxInputHeight: landscapeMetrics.maxHeight,
    fontSize: landscapeMetrics.fontSize,
    fontScale: 1,
    maxVisibleLines: effectiveMaxLines,
  });
  assert.equal(fiveLinesLandscape.stacked, true);
  assert.equal(fiveLinesLandscape.scrollEnabled, true);

  // Stale contentHeight from an earlier 8-line draft must not keep scrollEnabled=true once native
  // layout confirms a shorter 2-line draft (e.g. switching sessions or editing a 2-line message).
  const switchedToShortDraft = resolveComposerStackedLayout({
    draft: 'line 1\nline 2',
    prevStacked: true,
    singleRowInputWidth: 182,
    fullInputWidth: 296,
    measuredText: { text: 'line 1\nline 2', lines: 2, maxLineWidth: 80 },
    contentHeight: 180,
    maxInputHeight: 138,
    fontSize: 15,
    fontScale: 1,
    maxVisibleLines: 6,
  });
  assert.equal(switchedToShortDraft.stacked, true);
  assert.equal(switchedToShortDraft.scrollEnabled, false);
});

test('resolveBottomComposerClearance tracks multiline card expansion without jumping on transient overlays', () => {
  const restingSingle = resolveBottomComposerClearance({
    keyboardHeight: 0,
    bottomInset: 24,
    composerCardHeight: COMPOSER_SINGLE_LINE_CARD_HEIGHT,
    fallbackExtraHeight: 0,
  });
  assert.equal(restingSingle, 24 + 94);

  const keyboardSingle = resolveBottomComposerClearance({
    keyboardHeight: 320,
    bottomInset: 24,
    composerCardHeight: COMPOSER_SINGLE_LINE_CARD_HEIGHT,
    fallbackExtraHeight: 38,
  });
  assert.equal(keyboardSingle, 86 + 38);

  // Expanding to a 6-line stacked card (178pt = +128pt over single-line 50pt) expands clearance by +128pt.
  const keyboardSixLines = resolveBottomComposerClearance({
    keyboardHeight: 320,
    bottomInset: 24,
    composerCardHeight: 178,
    fallbackExtraHeight: 38,
  });
  assert.equal(keyboardSixLines, 86 + 38 + (178 - COMPOSER_SINGLE_LINE_CARD_HEIGHT));

  // Opening a 310pt `@`/`/` palette does NOT change composerCardHeight, so list padding does NOT jump.
  const paletteOpenSameCard = resolveBottomComposerClearance({
    keyboardHeight: 320,
    bottomInset: 24,
    composerCardHeight: COMPOSER_SINGLE_LINE_CARD_HEIGHT,
    fallbackExtraHeight: 38,
  });
  assert.equal(paletteOpenSameCard, keyboardSingle);
});

test('extraTrailingWidth reserves single-line space for explicit Steer pill without affecting stacked insets', () => {
  const baseInsets = resolveComposerHorizontalInsets({
    hasLeadingButton: true,
    hasVoiceButton: true,
    stacked: false,
  });
  const steerInsets = resolveComposerHorizontalInsets({
    hasLeadingButton: true,
    hasVoiceButton: true,
    extraTrailingWidth: 66,
    stacked: false,
  });
  assert.equal(steerInsets.marginLeft, baseInsets.marginLeft);
  assert.equal(steerInsets.marginRight, baseInsets.marginRight + 66);

  const baseWidth = resolveSingleRowInputWidth({ cardWidth: 343, hasLeadingButton: true, hasVoiceButton: true });
  const steerWidth = resolveSingleRowInputWidth({
    cardWidth: 343,
    hasLeadingButton: true,
    hasVoiceButton: true,
    extraTrailingWidth: 66,
  });
  assert.equal(steerWidth, baseWidth - 66);

  // Stacked mode keeps full-width text area regardless of extraTrailingWidth.
  const stackedWithSteer = resolveComposerHorizontalInsets({
    hasLeadingButton: true,
    hasVoiceButton: true,
    extraTrailingWidth: 66,
    stacked: true,
  });
  const stackedBase = resolveComposerHorizontalInsets({
    hasLeadingButton: true,
    hasVoiceButton: true,
    stacked: true,
  });
  assert.deepEqual(stackedWithSteer, stackedBase);
});
