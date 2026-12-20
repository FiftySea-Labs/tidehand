import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  computeMobilePdfSplitMetrics,
  extractMobileCitedPdfPages,
  formatMobileClippedPdfQuote,
  IPAD_PDF_SPLIT_MIN_WIDTH,
  resolveInitialMobilePdfMode,
} from './mobilePdfLayoutHelpers';

describe('mobilePdfLayoutHelpers (Phone & iPad PDF layout and companion notes)', () => {
  it('uses compact full-width single-pane metrics on Phone and narrow containers', () => {
    const phone = computeMobilePdfSplitMetrics({ isWide: false, containerWidth: 393 });
    assert.equal(phone.canSplit, false);
    assert.equal(phone.horizontalPadding, 8);
    assert.equal(phone.pdfPaneWidth, 393);

    const narrowPad = computeMobilePdfSplitMetrics({ isWide: true, containerWidth: IPAD_PDF_SPLIT_MIN_WIDTH - 10 });
    assert.equal(narrowPad.canSplit, false);
  });

  it('uses PDF-first asymmetric split on iPad (PDF >= 64%, Notes bounded <= 360pt)', () => {
    const ipadAir = computeMobilePdfSplitMetrics({ isWide: true, containerWidth: 820 });
    assert.equal(ipadAir.canSplit, true);
    assert.equal(ipadAir.horizontalPadding, 10);
    assert.ok(ipadAir.notesPaneWidth >= 276 && ipadAir.notesPaneWidth <= 360);
    assert.ok(ipadAir.pdfPaneWidth / 820 >= 0.63, `Expected PDF >= 63%, got ${ipadAir.pdfPaneWidth}/820`);

    const ipadPro = computeMobilePdfSplitMetrics({ isWide: true, containerWidth: 1180 });
    assert.equal(ipadPro.canSplit, true);
    assert.equal(ipadPro.notesPaneWidth, 360);
    assert.ok(ipadPro.pdfPaneWidth >= 800);
  });

  it('picks smart initial PDF mode per platform and note existence', () => {
    assert.equal(resolveInitialMobilePdfMode({ canSplit: true, hasCompanionNotes: true }), 'split');
    assert.equal(resolveInitialMobilePdfMode({ canSplit: true, hasCompanionNotes: false }), 'source');
    assert.equal(resolveInitialMobilePdfMode({ canSplit: false, hasCompanionNotes: true }), 'source');
  });

  it('extracts unique sorted [p.N] cited pages and formats clipped quotes with localized clean heading', () => {
    assert.deepEqual(extractMobileCitedPdfPages('Notes [p.5], [doc.pdf p.2], [p.5-7], [p.1]'), [1, 2, 5]);
    assert.deepEqual(extractMobileCitedPdfPages(null), []);

    const fresh = formatMobileClippedPdfQuote({
      fileName: '息壤-红利投资学习手册.pdf',
      headingSuffix: '笔记',
      page: 2,
      quote: '4% 分红 + 2% 价格增长',
    });
    assert.equal(fresh, '# 息壤-红利投资学习手册 笔记\n\n> 4% 分红 + 2% 价格增长\n> — [p.2]\n');

    const appended = formatMobileClippedPdfQuote({
      fileName: 'handbook.pdf',
      headingSuffix: 'Notes',
      existingContent: '# Existing\n\n- Keep my unsaved line',
      page: 4,
      quote: 'Line 1\nLine 2',
    });
    assert.ok(appended.includes('- Keep my unsaved line'));
    assert.ok(appended.includes('> Line 1\n> Line 2\n> — [p.4]'));
  });
});
