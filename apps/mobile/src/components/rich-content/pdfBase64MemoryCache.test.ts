import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import {
  clearPdfBase64MemoryCache,
  deleteCachedPdfBase64,
  getPdfBase64CacheStats,
  MAX_PDF_BASE64_SINGLE_CHARS,
  readCachedPdfBase64,
  writeCachedPdfBase64,
} from './pdfBase64MemoryCache';

describe('pdfBase64MemoryCache (bounded LRU, disk freshness, and security wipe)', () => {
  beforeEach(() => {
    clearPdfBase64MemoryCache();
  });

  it('returns cached base64 only when size and modificationTime match, and evicts on overwrite', () => {
    const uri = 'file:///cache/library/doc-1-report.pdf';
    assert.equal(writeCachedPdfBase64(uri, 'OLD_BASE64', { size: 100, modificationTime: 1000 }), true);
    assert.equal(readCachedPdfBase64(uri, { size: 100, modificationTime: 1000 }), 'OLD_BASE64');

    // Same URI overwritten in-place on disk with new mtime or size MUST invalidate cache.
    assert.equal(readCachedPdfBase64(uri, { size: 100, modificationTime: 2000 }), null);
    assert.equal(getPdfBase64CacheStats().entries, 0);

    // Missing modificationTime MUST NOT reuse stale memory entry.
    assert.equal(writeCachedPdfBase64(uri, 'V2', { size: 120, modificationTime: 2000 }), true);
    assert.equal(readCachedPdfBase64(uri, { size: 120 }), null);
    assert.equal(getPdfBase64CacheStats().entries, 0);
  });

  it('skips entries exceeding single-file cap and evicts LRU entries to honor total char budget', () => {
    const huge = 'A'.repeat(MAX_PDF_BASE64_SINGLE_CHARS + 1);
    assert.equal(writeCachedPdfBase64('file:///huge.pdf', huge, { size: 1, modificationTime: 10 }), false);
    assert.equal(getPdfBase64CacheStats().entries, 0);

    const sevenM = 'B'.repeat(7 * 1024 * 1024);
    assert.equal(writeCachedPdfBase64('file:///a.pdf', sevenM, { size: 10, modificationTime: 10 }), true);
    // Second 7M entry exceeds 12M total budget -> must evict first entry cleanly.
    assert.equal(writeCachedPdfBase64('file:///b.pdf', sevenM, { size: 10, modificationTime: 20 }), true);
    assert.equal(readCachedPdfBase64('file:///a.pdf', { size: 10, modificationTime: 10 }), null);
    assert.equal(readCachedPdfBase64('file:///b.pdf', { size: 10, modificationTime: 20 }), sevenM);
    assert.equal(getPdfBase64CacheStats().entries, 1);
  });

  it('supports targeted deletion and full security wipe on host revocation', () => {
    writeCachedPdfBase64('file:///cache/hostA/a.pdf', 'AAA', { size: 3, modificationTime: 1 });
    writeCachedPdfBase64('file:///cache/hostB/b.pdf', 'BBB', { size: 3, modificationTime: 2 });
    clearPdfBase64MemoryCache('hostA');
    assert.equal(readCachedPdfBase64('file:///cache/hostA/a.pdf', { size: 3, modificationTime: 1 }), null);
    assert.equal(readCachedPdfBase64('file:///cache/hostB/b.pdf', { size: 3, modificationTime: 2 }), 'BBB');

    deleteCachedPdfBase64('file:///cache/hostB/b.pdf');
    assert.equal(getPdfBase64CacheStats().totalChars, 0);

    writeCachedPdfBase64('file:///cache/hostB/b.pdf', 'BBB', { size: 3, modificationTime: 2 });
    clearPdfBase64MemoryCache();
    assert.equal(getPdfBase64CacheStats().entries, 0);
  });
});
