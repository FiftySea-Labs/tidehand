import assert from 'node:assert/strict';
import test from 'node:test';
import { latexToMathMl, shouldUseRichMathView } from './latex-to-mathml';

test('shouldUseRichMathView keeps simple formulas lightweight and upgrades complex LaTeX', () => {
  assert.equal(shouldUseRichMathView('E = mc^2'), false);
  assert.equal(shouldUseRichMathView('a + b = c'), false);
  assert.equal(shouldUseRichMathView('\\frac{-b \\pm \\sqrt{b^2 - 4ac}}{2a}'), true);
  assert.equal(shouldUseRichMathView('\\sum_{i=1}^{n} i^2'), true);
  assert.equal(shouldUseRichMathView('\\begin{pmatrix} 1 & 2 \\\\ 3 & 4 \\end{pmatrix}'), true);
});

test('latexToMathMl compiles fractions, roots, limits, matrices, and escapes XML safely', () => {
  const quad = latexToMathMl('\\frac{-b \\pm \\sqrt{b^2 - 4ac}}{2a}');
  assert.ok(quad.startsWith('<math xmlns="http://www.w3.org/1998/Math/MathML" display="block">'));
  assert.ok(quad.includes('<mfrac>'));
  assert.ok(quad.includes('<msqrt>'));
  assert.ok(quad.includes('±'));

  const sum = latexToMathMl('\\sum_{i=1}^{n} x_i');
  assert.ok(sum.includes('<munderover>'));
  assert.ok(sum.includes('∑'));
  assert.ok(sum.includes('<msub>'));

  const matrix = latexToMathMl('\\begin{pmatrix} 1 & 2 \\\\ 3 & 4 \\end{pmatrix}');
  assert.ok(matrix.includes('<mtable'));
  assert.ok(matrix.includes('<mtr><mtd><mn>1</mn></mtd><mtd><mn>2</mn></mtd></mtr>'));

  const xss = latexToMathMl('\\text{<script>alert(1)</script>}');
  assert.ok(!xss.includes('<script>'));
  assert.ok(xss.includes('&lt;script&gt;'));

  // Regression guards: deep brace nesting never overflows call stack, single-char \frac12 parses cleanly, array skips column spec.
  const deep = latexToMathMl(`${'{'.repeat(5000)}x${'}'.repeat(5000)}`);
  assert.ok(deep.startsWith('<math'));

  const compactFrac = latexToMathMl('\\frac12');
  assert.ok(compactFrac.includes('<mfrac><mn>1</mn><mn>2</mn></mfrac>'));

  const arr = latexToMathMl('\\begin{array}{cc} a & b \\\\ c & d \\end{array}');
  assert.ok(!arr.includes('<mi>c</mi><mi>c</mi>'));
  assert.ok(arr.includes('<mtr><mtd><mi>a</mi></mtd><mtd><mi>b</mi></mtd></mtr>'));
});
