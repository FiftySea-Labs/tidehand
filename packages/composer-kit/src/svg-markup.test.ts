import assert from 'node:assert/strict';
import test from 'node:test';
import { isStaticSvgMarkup } from './svg-markup';

test('isStaticSvgMarkup allows pure vector markup and rejects scripts, handlers, foreignObject, and remote image hrefs', () => {
  assert.equal(
    isStaticSvgMarkup('<svg viewBox="0 0 100 100"><circle cx="50" cy="50" r="40" fill="currentColor"/></svg>'),
    true,
  );
  assert.equal(isStaticSvgMarkup('<svg xmlns="http://www.w3.org/2000/svg"><use href="#icon"/></svg>'), true);
  assert.equal(isStaticSvgMarkup('<svg><script>alert(1)</script></svg>'), false);
  assert.equal(isStaticSvgMarkup('<svg onload="alert(1)"><rect width="10" height="10"/></svg>'), false);
  assert.equal(isStaticSvgMarkup('<svg><foreignObject><div>hi</div></foreignObject></svg>'), false);
  assert.equal(isStaticSvgMarkup('<svg><image href="https://example.com/a.png"/></svg>'), false);
  assert.equal(isStaticSvgMarkup('<svg><a xlink:href="javascript:alert(1)">x</a></svg>'), false);
  assert.equal(isStaticSvgMarkup('<svg viewBox="0 0 100 100"><rect width="10"'), false);
  assert.equal(isStaticSvgMarkup('<svg viewBox="0 0 10 10" />'), true);
  assert.equal(isStaticSvgMarkup('<div>not svg</div>'), false);
});
