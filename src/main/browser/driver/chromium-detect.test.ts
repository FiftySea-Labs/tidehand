import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { HostError } from '../../../shared/host';
import {
  chromiumBinaryCandidates,
  PROBE_VISIBLE_SENSITIVE_FORMS_EXPR,
  resolvePdfPaperSize,
  rewriteRefsWithRevision,
  sanitizeBrowserExportPdfName,
  toPlaywrightAriaRef,
} from './chromium-detect';

describe('chromium-detect driver helpers', () => {
  it('returns platform-specific chromium binary candidates', () => {
    const mac = chromiumBinaryCandidates('darwin', {});
    assert.ok(mac.some((p) => p.includes('Google Chrome.app')));
    assert.ok(mac.some((p) => p.includes('Brave Browser.app')));

    const win = chromiumBinaryCandidates('win32', {
      PROGRAMFILES: 'D:\\Programs',
      'PROGRAMFILES(X86)': 'D:\\Programs86',
      LOCALAPPDATA: 'D:\\LocalAppData',
    });
    assert.ok(win.some((p) => p.includes('D:\\Programs') && p.endsWith('chrome.exe')));
    assert.ok(win.some((p) => p.includes('D:\\LocalAppData') && p.endsWith('chrome.exe')));

    const linux = chromiumBinaryCandidates('linux', {});
    assert.ok(linux.includes('/usr/bin/google-chrome'));
    assert.ok(linux.includes('/usr/bin/chromium'));
  });

  it('rewrites ARIA refs with snapshot revision and validates ref revision', () => {
    const yaml = '- button "Submit" [ref=e12]\n- link "Docs" [ref=e3]';
    assert.equal(rewriteRefsWithRevision(yaml, 4), '- button "Submit" [ref=r4:e12]\n- link "Docs" [ref=r4:e3]');

    assert.equal(toPlaywrightAriaRef('r4:e12', 4), 'e12');

    assert.throws(
      () => toPlaywrightAriaRef('bad-ref', 4),
      (err: unknown) => err instanceof HostError && err.code === 'BROWSER_REF_INVALID',
    );
    assert.throws(
      () => toPlaywrightAriaRef('r2:e12', 4),
      (err: unknown) => err instanceof HostError && err.code === 'BROWSER_STALE_REF',
    );
  });

  it('resolves PDF paper dimensions with A4 fallback', () => {
    assert.deepEqual(resolvePdfPaperSize('A4'), { w: 8.27, h: 11.69 });
    assert.deepEqual(resolvePdfPaperSize('Letter'), { w: 8.5, h: 11 });
    assert.deepEqual(resolvePdfPaperSize('Legal'), { w: 8.5, h: 14 });
    assert.deepEqual(resolvePdfPaperSize('CustomUnknown'), { w: 8.27, h: 11.69 });
    assert.deepEqual(resolvePdfPaperSize('constructor'), { w: 8.27, h: 11.69 });
    assert.deepEqual(resolvePdfPaperSize('toString'), { w: 8.27, h: 11.69 });
  });

  it('sanitizes exported PDF filenames safely while preserving CJK characters', () => {
    assert.equal(sanitizeBrowserExportPdfName(undefined, 'abc12345'), 'browser-export-abc12345.pdf');
    assert.equal(sanitizeBrowserExportPdfName('   ', 'abc12345'), 'browser-export-abc12345.pdf');
    assert.equal(sanitizeBrowserExportPdfName('/etc/passwd/report.PDF', 'abc12345'), 'report.pdf');
    assert.equal(sanitizeBrowserExportPdfName('财务报表 2026?.pdf', 'abc12345'), '财务报表_2026_.pdf');
    assert.equal(sanitizeBrowserExportPdfName('summary', 'abc12345'), 'summary.pdf');
  });

  it('keeps sensitive form DOM probe as a raw JS string without transpiler helpers', () => {
    assert.equal(typeof PROBE_VISIBLE_SENSITIVE_FORMS_EXPR, 'string');
    assert.ok(PROBE_VISIBLE_SENSITIVE_FORMS_EXPR.includes('hasVisiblePasswordInput'));
    assert.ok(PROBE_VISIBLE_SENSITIVE_FORMS_EXPR.includes('hasVisiblePaymentInput'));
    assert.ok(!PROBE_VISIBLE_SENSITIVE_FORMS_EXPR.includes('__name'));
  });
});
