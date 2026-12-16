import assert from 'node:assert/strict';
import test from 'node:test';
import {
  COMPOSER_CAPSULE_RADIUS,
  COMPOSER_CONTROL_HEIGHT,
  COMPOSER_STACKED_RADIUS,
  COMPOSER_TOOLBAR_ROW_GAP,
} from './composerInputMetrics';
import {
  estimateComposerLineWidth,
  resolveBottomComposerClearance,
  resolveComposerHorizontalInsets,
  resolveComposerStackedLayout,
  resolveSingleRowInputWidth,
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

test('resolveBottomComposerClearance expands dynamically with measured multiline composerDockHeight', () => {
  const restingSingle = resolveBottomComposerClearance({
    keyboardHeight: 0,
    bottomInset: 24,
    composerDockHeight: 60,
    fallbackExtraHeight: 0,
  });
  assert.equal(restingSingle, 24 + 94);

  const keyboardExpanded = resolveBottomComposerClearance({
    keyboardHeight: 320,
    bottomInset: 24,
    composerDockHeight: 220,
    fallbackExtraHeight: 38,
  });
  assert.equal(keyboardExpanded, 236);
  assert.ok(keyboardExpanded > 86 + 38);
});
