import assert from 'node:assert/strict';
import test from 'node:test';
import { classifyLocalImageHref } from './local-image-href';

test('classifyLocalImageHref accepts relative, absolute, and file:// image paths and strips query/hash', () => {
  assert.deepEqual(classifyLocalImageHref('snow_mountain.png'), {
    path: 'snow_mountain.png',
    name: 'snow_mountain.png',
  });
  assert.deepEqual(classifyLocalImageHref('./charts/q1-report.svg?v=2#top'), {
    path: 'charts/q1-report.svg',
    name: 'q1-report.svg',
  });
  assert.deepEqual(classifyLocalImageHref('assets/photo%20one.webp'), {
    path: 'assets/photo one.webp',
    name: 'photo one.webp',
  });
  assert.deepEqual(classifyLocalImageHref('file:///workspace/charts/pic.png'), {
    path: '/workspace/charts/pic.png',
    name: 'pic.png',
  });
});

test('classifyLocalImageHref rejects traversal, remote URLs, data URIs, control chars, and non-images', () => {
  assert.equal(classifyLocalImageHref('../secrets.png'), null);
  assert.equal(classifyLocalImageHref('a/../../b.png'), null);
  assert.equal(classifyLocalImageHref('https://example.com/pic.png'), null);
  assert.equal(classifyLocalImageHref('http://example.com/pic.png'), null);
  assert.equal(classifyLocalImageHref('data:image/png;base64,AAAA'), null);
  assert.equal(classifyLocalImageHref('javascript:alert(1).png'), null);
  assert.equal(classifyLocalImageHref('notes/report.md'), null);
  assert.equal(classifyLocalImageHref('bad\u0000name.png'), null);
  assert.equal(classifyLocalImageHref(''), null);
});
