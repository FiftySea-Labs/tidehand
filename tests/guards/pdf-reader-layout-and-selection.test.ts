import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';

test('PDF.js 6.x TextLayer selection, rotation, and full-width stage layout invariants hold in projects.css', () => {
  const css = readFileSync(resolve(process.cwd(), 'src/renderer/features/projects/projects.css'), 'utf8');

  assert.ok(css.includes('--total-scale-factor:'), 'TextLayer must define --total-scale-factor for pdfjs-dist 6.x');
  assert.ok(
    css.includes('font-size: calc(var(--text-scale-factor) * var(--font-height));'),
    'TextLayer spans must scale font-size from --font-height and --text-scale-factor',
  );
  assert.match(
    css,
    /\.project-pdf-text-layer\s+::selection\s*\{[^}]*color:\s*transparent;/s,
    'TextLayer ::selection must keep color: transparent to override global selection text color',
  );
  assert.ok(css.includes('.project-pdf-text-layer[data-main-rotation="90"]'), 'TextLayer must handle 90deg rotation');
  assert.ok(css.includes('.project-pdf-text-layer[data-main-rotation="180"]'), 'TextLayer must handle 180deg rotation');
  assert.ok(css.includes('.project-pdf-text-layer[data-main-rotation="270"]'), 'TextLayer must handle 270deg rotation');
  assert.ok(css.includes('.project-file-body.is-pdf-stage'), 'PDF stage must use compact full-height body layout');
  assert.ok(
    css.includes('.project-split-resizer.project-pdf-col-resizer'),
    'PDF column resizer must outrank .project-split-resizer in projects-studio.css',
  );

  const stageStart = css.indexOf('/* PDF Stage + PDF-first');
  const stageEnd = css.indexOf('/* Smart Folder views');
  assert.ok(stageStart >= 0 && stageEnd > stageStart, 'PDF stage CSS section markers must exist');
  const pdfStageSection = css.slice(stageStart, stageEnd);

  const readerStart = css.indexOf('/* ── PDF Deep Reading Engine');
  const readerEnd = css.indexOf('/* Project Search Panel */');
  assert.ok(readerStart >= 0 && readerEnd > readerStart, 'PDF reader CSS section markers must exist');
  const pdfReaderSection = css.slice(readerStart, readerEnd);

  assert.ok(!pdfStageSection.includes('var(--hairline)'), 'PDF stage CSS must use valid --line token, not --hairline');
  assert.ok(
    !pdfReaderSection.includes('var(--hairline)'),
    'PDF reader CSS must use valid --line token, not --hairline',
  );
});
