import assert from 'node:assert/strict';
import test from 'node:test';
import {
  handleLinkFaviconErrorEvent,
  handleLinkFaviconLoadEvent,
  isFaviconOriginFailed,
  isFaviconOriginLoaded,
  markFaviconOriginFailed,
  markFaviconOriginLoaded,
  onFaviconOriginFailed,
  resetLinkFaviconRuntimeForTests,
} from './link-favicon-runtime';

function makeMockFaviconDom(origin: string, naturalWidth: number, naturalHeight: number) {
  const wrapClasses = new Set<string>(['md-link-icon-wrap']);
  let removed = false;
  const wrap = {
    dataset: { faviconOrigin: origin },
    classList: {
      add: (cls: string) => wrapClasses.add(cls),
      remove: (cls: string) => wrapClasses.delete(cls),
      contains: (cls: string) => wrapClasses.has(cls),
    },
  };
  const img = {
    tagName: 'IMG',
    naturalWidth,
    naturalHeight,
    classList: {
      contains: (cls: string) => cls === 'md-link-favicon',
    },
    closest: (selector: string) => (selector === '.md-link-icon-wrap' ? wrap : null),
    remove: () => {
      removed = true;
    },
  };
  return {
    img,
    wrap,
    isRemoved: () => removed,
  };
}

test('link-favicon runtime caches valid loads, rejects 0x0 loads, and notifies listeners once per newly failed origin', () => {
  resetLinkFaviconRuntimeForTests();
  const notified: string[] = [];
  const unsubscribe = onFaviconOriginFailed((origin) => notified.push(origin));
  try {
    const okDom = makeMockFaviconDom('https://ok.example.com', 32, 32);
    handleLinkFaviconLoadEvent({ target: okDom.img } as unknown as Event);
    assert.equal(okDom.wrap.classList.contains('is-favicon-loaded'), true);
    assert.equal(okDom.isRemoved(), false);
    assert.equal(isFaviconOriginLoaded('https://ok.example.com'), true);
    assert.deepEqual(notified, []);

    // 0×0 image response falls back cleanly and records negative cache.
    const emptyDom = makeMockFaviconDom('https://empty.example.com', 0, 0);
    handleLinkFaviconLoadEvent({ target: emptyDom.img } as unknown as Event);
    assert.equal(emptyDom.isRemoved(), true);
    assert.equal(isFaviconOriginFailed('https://empty.example.com'), true);
    assert.deepEqual(notified, ['https://empty.example.com']);

    // Error event removes img and notifies listeners once per unique origin.
    const errDom = makeMockFaviconDom('https://dead.example.com', 0, 0);
    handleLinkFaviconErrorEvent({ target: errDom.img } as unknown as Event);
    assert.equal(errDom.isRemoved(), true);
    assert.equal(isFaviconOriginFailed('https://dead.example.com'), true);
    assert.deepEqual(notified, ['https://empty.example.com', 'https://dead.example.com']);

    // Duplicate failure for the same origin does not trigger redundant eviction.
    const errDom2 = makeMockFaviconDom('https://dead.example.com', 0, 0);
    handleLinkFaviconErrorEvent({ target: errDom2.img } as unknown as Event);
    assert.deepEqual(notified, ['https://empty.example.com', 'https://dead.example.com']);

    // Loaded and failed sets stay mutually exclusive.
    markFaviconOriginLoaded('https://flip.example.com');
    assert.equal(isFaviconOriginLoaded('https://flip.example.com'), true);
    markFaviconOriginFailed('https://flip.example.com');
    assert.equal(isFaviconOriginLoaded('https://flip.example.com'), false);
    assert.equal(isFaviconOriginFailed('https://flip.example.com'), true);
  } finally {
    unsubscribe();
    resetLinkFaviconRuntimeForTests();
  }
});
