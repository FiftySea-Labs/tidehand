import assert from 'node:assert/strict';
import test from 'node:test';
import type { TrackedDraftMention } from '@tidehand/composer-kit';
import {
  getComposerSelection,
  renderComposerDom,
  serializeComposerElement,
  setComposerSelection,
} from '../src/renderer/shared/composer/composer-dom';

/** Minimal DOM mock supporting Text, Element, DocumentFragment, Range, and Selection for unit tests. */
class MockNode {
  nodeType: number;
  parentNode: MockNode | null = null;
  childNodes: MockNode[] = [];
  textContent: string | null = null;

  constructor(nodeType: number) {
    this.nodeType = nodeType;
  }

  get firstChild(): MockNode | null {
    return this.childNodes[0] ?? null;
  }

  contains(other: MockNode | null): boolean {
    let cur = other;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }

  append(...nodes: MockNode[]): void {
    for (const node of nodes) {
      if (node.nodeType === 11) {
        const kids = [...node.childNodes];
        node.childNodes = [];
        for (const kid of kids) this.append(kid);
      } else {
        if (node.parentNode) {
          const idx = node.parentNode.childNodes.indexOf(node);
          if (idx >= 0) node.parentNode.childNodes.splice(idx, 1);
        }
        node.parentNode = this;
        this.childNodes.push(node);
      }
    }
  }

  replaceChildren(...nodes: MockNode[]): void {
    for (const child of this.childNodes) child.parentNode = null;
    this.childNodes = [];
    this.append(...nodes);
  }
}

class MockText extends MockNode {
  constructor(text: string) {
    super(3);
    this.textContent = text;
  }
}

class MockElement extends MockNode {
  tagName: string;
  className = '';
  contentEditable = 'inherit';
  title = '';
  innerHTML = '';
  dataset: Record<string, string> = {};
  attrs = new Map<string, string>();

  constructor(tagName: string) {
    super(1);
    this.tagName = tagName.toUpperCase();
  }

  setAttribute(name: string, value: string): void {
    this.attrs.set(name, value);
  }
}

class MockFragment extends MockNode {
  constructor() {
    super(11);
  }
}

interface MockRange {
  startContainer: MockNode;
  startOffset: number;
  endContainer: MockNode;
  endOffset: number;
  readonly collapsed: boolean;
  setStart(node: MockNode, offset: number): void;
  setEnd(node: MockNode, offset: number): void;
}

function withMockDom(
  run: (env: { root: MockElement; el: (tag: string, ...children: (MockNode | string)[]) => MockElement }) => void,
): void {
  const prevNode = (globalThis as { Node?: unknown }).Node;
  const prevDoc = (globalThis as { document?: unknown }).document;
  const prevWin = (globalThis as { window?: unknown }).window;

  let activeRange: MockRange | null = null;
  const makeRange = (): MockRange => {
    const r: MockRange = {
      startContainer: new MockElement('div'),
      startOffset: 0,
      endContainer: new MockElement('div'),
      endOffset: 0,
      get collapsed() {
        return this.startContainer === this.endContainer && this.startOffset === this.endOffset;
      },
      setStart(node, offset) {
        this.startContainer = node;
        this.startOffset = offset;
      },
      setEnd(node, offset) {
        this.endContainer = node;
        this.endOffset = offset;
      },
    };
    return r;
  };

  (globalThis as { Node?: unknown }).Node = { ELEMENT_NODE: 1, TEXT_NODE: 3 };
  (globalThis as { document?: unknown }).document = {
    createElement: (tag: string) => new MockElement(tag),
    createTextNode: (text: string) => new MockText(text),
    createDocumentFragment: () => new MockFragment(),
    createRange: () => makeRange(),
  };
  (globalThis as { window?: unknown }).window = {
    getSelection: () => ({
      get rangeCount() {
        return activeRange ? 1 : 0;
      },
      getRangeAt: (idx: number) => {
        if (idx !== 0 || !activeRange) throw new Error('no range');
        return activeRange;
      },
      removeAllRanges: () => {
        activeRange = null;
      },
      addRange: (r: MockRange) => {
        activeRange = r;
      },
    }),
  };

  const el = (tag: string, ...children: (MockNode | string)[]): MockElement => {
    const node = new MockElement(tag);
    for (const child of children) {
      node.append(typeof child === 'string' ? new MockText(child) : child);
    }
    return node;
  };

  try {
    run({ root: new MockElement('div'), el });
  } finally {
    (globalThis as { Node?: unknown }).Node = prevNode;
    (globalThis as { document?: unknown }).document = prevDoc;
    (globalThis as { window?: unknown }).window = prevWin;
  }
}

test('composer-dom renders and serializes atomic inline chips with exact UTF-16 offsets and selection slicing', () => {
  withMockDom(({ root }) => {
    const text = 'Compare @a.ts and @mock.png now';
    const tracked: TrackedDraftMention[] = [
      { kind: 'file', id: 'src/a.ts', label: 'a.ts', displayText: '@a.ts', start: 8, end: 13 },
      { kind: 'attachment', id: 'att_1', label: 'mock.png', displayText: '@mock.png', start: 18, end: 27 },
    ];
    const meta = new Map([['att_1', { name: 'mock.png', mimeType: 'image/png' }]]);

    const rebuilt = renderComposerDom(root as unknown as HTMLElement, text, tracked, { attachmentMetaById: meta });
    assert.equal(rebuilt, true);
    // Second render with identical state is a no-op.
    assert.equal(renderComposerDom(root as unknown as HTMLElement, text, tracked, { attachmentMetaById: meta }), false);

    // Attachment chip resolves image file visual from filename (not opaque ID).
    const chips = root.childNodes.filter(
      (n) => n instanceof MockElement && n.dataset.composerChip === '1',
    ) as MockElement[];
    assert.equal(chips.length, 2);
    assert.equal(chips[0]?.dataset.fileVisual, 'code');
    assert.equal(chips[1]?.dataset.fileVisual, 'image');

    const snap = serializeComposerElement(root as unknown as HTMLElement);
    assert.equal(snap.text, text);
    assert.deepEqual(snap.tracked, tracked);

    // Selection round-trip across chips supports clean clipboard copy/cut slicing.
    setComposerSelection(root as unknown as HTMLElement, 0, text.length);
    const fullSel = getComposerSelection(root as unknown as HTMLElement);
    assert.deepEqual(fullSel, { start: 0, end: text.length });
    assert.equal(snap.text.slice(fullSel.start, fullSel.end), 'Compare @a.ts and @mock.png now');

    setComposerSelection(root as unknown as HTMLElement, 8, 27);
    const chipSel = getComposerSelection(root as unknown as HTMLElement);
    assert.deepEqual(chipSel, { start: 8, end: 27 });
    assert.equal(snap.text.slice(chipSel.start, chipSel.end), '@a.ts and @mock.png');
  });
});

test('composer-dom serializes browser block wrappers without double newlines and maps selections inside divs', () => {
  withMockDom(({ root, el }) => {
    // Case 1: `hello<div><br></div>` -> single trailing newline, NOT `\n\n`.
    root.replaceChildren(new MockText('hello'), el('div', el('br')));
    assert.equal(serializeComposerElement(root as unknown as HTMLElement).text, 'hello\n');
    setComposerSelection(root as unknown as HTMLElement, 6, 6);
    assert.deepEqual(getComposerSelection(root as unknown as HTMLElement), { start: 6, end: 6 });

    // Case 2: `hello<div><br></div><div>world</div>` -> blank line preserved as `\n\n`.
    root.replaceChildren(new MockText('hello'), el('div', el('br')), el('div', 'world'));
    assert.equal(serializeComposerElement(root as unknown as HTMLElement).text, 'hello\n\nworld');

    // Case 3: `<div>hello</div><div>world</div>` -> selection round-trips accurately for every offset `0..11`.
    root.replaceChildren(el('div', 'hello'), el('div', 'world'));
    assert.equal(serializeComposerElement(root as unknown as HTMLElement).text, 'hello\nworld');
    for (let offset = 0; offset <= 11; offset++) {
      setComposerSelection(root as unknown as HTMLElement, offset, offset);
      assert.deepEqual(
        getComposerSelection(root as unknown as HTMLElement),
        { start: offset, end: offset },
        `offset ${offset} must round-trip inside block-wrapped DOM`,
      );
    }

    // Case 4: Sole empty placeholder `<div><br></div>` serializes as empty string.
    root.replaceChildren(el('div', el('br')));
    assert.equal(serializeComposerElement(root as unknown as HTMLElement).text, '');

    // Case 5: `renderComposerDom` trailing newline sentinel `<br>` round-trips cleanly.
    renderComposerDom(root as unknown as HTMLElement, 'line1\n', []);
    assert.equal(serializeComposerElement(root as unknown as HTMLElement).text, 'line1\n');
    setComposerSelection(root as unknown as HTMLElement, 6, 6);
    assert.deepEqual(getComposerSelection(root as unknown as HTMLElement), { start: 6, end: 6 });
  });
});
