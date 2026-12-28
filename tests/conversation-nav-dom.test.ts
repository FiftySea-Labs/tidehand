import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { createChatScrollController } from '../src/renderer/shared/execution/chat-scroll';
import {
  createDomConversationNavAdapter,
  createSingleDocumentNavAdapter,
  createVirtualConversationNavAdapter,
} from '../src/renderer/shared/execution/conversation-nav-adapter';
import {
  clampPreviewCardTop,
  extractHeadingLabel,
  extractRenderedHeadings,
  forwardOverlayWheel,
  shouldSuppressScrubClick,
} from '../src/renderer/shared/execution/reading-outline-dom';

type FakeNode = {
  nodeType: number;
  nodeValue?: string;
  tagName?: string;
  classList?: { contains: (cls: string) => boolean };
  attrs?: Record<string, string>;
  parent?: FakeNode | null;
  children: FakeNode[];
  firstChild: FakeNode | null;
  nextSibling: FakeNode | null;
  getAttribute?: (name: string) => string | null;
  closest?: (selector: string) => FakeNode | null;
  querySelectorAll?: (selector: string) => FakeNode[];
};

function makeText(value: string): FakeNode {
  return { nodeType: 3, nodeValue: value, children: [], firstChild: null, nextSibling: null };
}

function makeEl(
  tagName: string,
  options?: { classes?: string[]; attrs?: Record<string, string>; children?: FakeNode[] },
): FakeNode {
  const classes = new Set(options?.classes ?? []);
  const attrs = options?.attrs ?? {};
  const node: FakeNode = {
    nodeType: 1,
    tagName: tagName.toUpperCase(),
    classList: { contains: (cls: string) => classes.has(cls) },
    attrs,
    parent: null,
    children: [],
    firstChild: null,
    nextSibling: null,
    getAttribute: (name: string) => (Object.hasOwn(attrs, name) ? attrs[name]! : null),
    closest(selector: string) {
      const targets = selector
        .split(',')
        .map((s) => s.trim().toUpperCase())
        .filter(Boolean);
      let cur: FakeNode | null | undefined = node;
      while (cur) {
        if (cur.tagName && targets.includes(cur.tagName)) return cur;
        cur = cur.parent;
      }
      return null;
    },
    querySelectorAll() {
      const out: FakeNode[] = [];
      const visit = (cur: FakeNode, inProse: boolean) => {
        const nextInProse = inProse || Boolean(cur.classList?.contains('md-prose'));
        if (nextInProse && cur.tagName && ['H1', 'H2', 'H3', 'H4'].includes(cur.tagName)) {
          out.push(cur);
        }
        for (const child of cur.children) visit(child, nextInProse);
      };
      visit(node, false);
      return out;
    },
  };

  const kids = options?.children ?? [];
  for (let i = 0; i < kids.length; i += 1) {
    const kid = kids[i]!;
    kid.parent = node;
    kid.nextSibling = kids[i + 1] ?? null;
    node.children.push(kid);
  }
  node.firstChild = kids[0] ?? null;
  return node;
}

describe('conversation-nav DOM helpers & scroll controller integration', () => {
  it('strips hidden KaTeX MathML annotations while keeping visible rendered heading text', () => {
    const heading = makeEl('h2', {
      children: [
        makeText('Complexity '),
        makeEl('span', {
          classes: ['katex'],
          children: [
            makeEl('span', {
              classes: ['katex-mathml'],
              children: [makeText('O(n \\log n)')],
            }),
            makeEl('span', {
              classes: ['katex-html'],
              attrs: { 'aria-hidden': 'true' },
              children: [makeText('O(n log n)')],
            }),
          ],
        }),
      ],
    });

    assert.equal(extractHeadingLabel(heading as unknown as Element), 'Complexity O(n log n)');
  });

  it('extracts prose H1-H4 headings while excluding blockquotes, tables, details, and code blocks', () => {
    const h2Overview = makeEl('h2', { children: [makeText('Overview')] });
    const h3Quoted = makeEl('h3', { children: [makeText('Quoted heading')] });
    const h4InTable = makeEl('h4', { children: [makeText('Table heading')] });
    const h3InDetails = makeEl('h3', { children: [makeText('Folded heading')] });
    const h3DuplicateA = makeEl('h3', { children: [makeText('Trade-offs')] });
    const h3DuplicateB = makeEl('h3', { children: [makeText('Trade-offs')] });
    const h2OutsideProse = makeEl('h2', { children: [makeText('Inside code or card')] });

    const article = makeEl('article', {
      children: [
        makeEl('div', { classes: ['md-code-block'], children: [h2OutsideProse] }),
        makeEl('div', {
          classes: ['md-prose'],
          children: [
            h2Overview,
            makeEl('blockquote', { children: [h3Quoted] }),
            makeEl('table', { children: [h4InTable] }),
            makeEl('details', { children: [h3InDetails] }),
            h3DuplicateA,
            h3DuplicateB,
          ],
        }),
      ],
    });

    const result = extractRenderedHeadings(article as unknown as Element);
    assert.equal(result.elements.length, 3);
    assert.strictEqual(result.elements[1], h3DuplicateA);
    assert.strictEqual(result.elements[2], h3DuplicateB);
    assert.deepEqual(
      result.outline.map(({ level, depth, text }) => ({ level, depth, text })),
      [
        { level: 2, depth: 0, text: 'Overview' },
        { level: 3, depth: 1, text: 'Trade-offs' },
        { level: 3, depth: 1, text: 'Trade-offs' },
      ],
    );
  });

  it('forwards overlay wheel events and scrolls the underlying scroller', () => {
    const dispatched: string[] = [];
    const scrolled: Array<{ left?: number; top?: number }> = [];
    const fakeScroller = {
      dispatchEvent(ev: Event) {
        dispatched.push(ev.type);
        return true;
      },
      scrollBy(opts: ScrollToOptions) {
        scrolled.push({ left: opts.left, top: opts.top });
      },
    };
    forwardOverlayWheel(fakeScroller as unknown as HTMLElement, { deltaX: 0, deltaY: 120 } as WheelEvent);
    assert.deepEqual(scrolled, [{ left: 0, top: 120 }]);
    if (typeof WheelEvent === 'function') {
      assert.deepEqual(dispatched, ['wheel']);
    }
  });

  it('unpins auto-scroll when unpinForNavigation is called before programmatic jump', () => {
    let scrollTopVal = 0;
    const listeners = new Map<string, Set<EventListener>>();
    const fakeEl = {
      get scrollTop() {
        return scrollTopVal;
      },
      set scrollTop(v: number) {
        scrollTopVal = v;
      },
      scrollHeight: 3000,
      clientHeight: 600,
      addEventListener(type: string, fn: EventListener) {
        const set = listeners.get(type) ?? new Set();
        set.add(fn);
        listeners.set(type, set);
      },
      removeEventListener(type: string, fn: EventListener) {
        listeners.get(type)?.delete(fn);
      },
    };

    const origRaf = globalThis.requestAnimationFrame;
    const origCancelRaf = globalThis.cancelAnimationFrame;
    const queued: FrameRequestCallback[] = [];
    globalThis.requestAnimationFrame = (cb) => {
      queued.push(cb);
      return queued.length;
    };
    globalThis.cancelAnimationFrame = () => {};

    try {
      const ctrl = createChatScrollController();
      ctrl.attach(fakeEl as unknown as HTMLElement);
      ctrl.update({ sessionKey: 'bot:s1', count: 5, tailKey: 'm5' });
      assert.equal(scrollTopVal, 3000);

      // Programmatic jump disengages bottom pinning so subsequent tail updates do not pull user back down.
      ctrl.unpinForNavigation();
      scrollTopVal = 400;
      queued.length = 0;
      ctrl.update({ sessionKey: 'bot:s1', count: 5, tailKey: 'm5:streaming-delta' });
      for (const cb of queued) cb(0);
      assert.equal(scrollTopVal, 400);
      ctrl.dispose();
    } finally {
      globalThis.requestAnimationFrame = origRaf;
      globalThis.cancelAnimationFrame = origCancelRaf;
    }
  });

  it('keeps conversation-nav.css strictly free of backdrop-filter and raw color literals', () => {
    const css = readFileSync(join(process.cwd(), 'src/renderer/shared/execution/conversation-nav.css'), 'utf8');
    const stripped = css.replace(/\/\*[\s\S]*?\*\//g, '');
    assert.doesNotMatch(stripped, /backdrop-filter\s*:/i);
    assert.doesNotMatch(stripped, /#[0-9a-fA-F]{3,8}\b/);
    assert.doesNotMatch(stripped, /\brgba?\s*\(/i);
    assert.match(css, /data-motion="reduce"/);
    assert.match(css, /prefers-reduced-motion:\s*reduce/);
    assert.match(css, /min\(340px,\s*calc\(100cqi\s*-\s*16px\)\)/);
    assert.match(css, /min\(320px,\s*calc\(100cqi\s*-\s*16px\)\)/);
    assert.match(css, /\.turn-narrow-menu[\s\S]*?-webkit-app-region:\s*no-drag/);

    const workspaceCss = readFileSync(join(process.cwd(), 'src/renderer/app/workspace/workspace.css'), 'utf8');
    assert.match(workspaceCss, /\.entity-scroll-stage[\s\S]*?container-type:\s*inline-size/);
  });

  it('suppresses follow-up click only after a completed drag scrub, never after cancel or tap', () => {
    assert.equal(shouldSuppressScrubClick(true, false), true);
    assert.equal(shouldSuppressScrubClick(false, false), false);
    assert.equal(shouldSuppressScrubClick(true, true), false);
    assert.equal(shouldSuppressScrubClick(false, true), false);

    const railSource = readFileSync(join(process.cwd(), 'src/renderer/shared/execution/TurnNavRail.tsx'), 'utf8');
    assert.match(railSource, /onUp\s*=\s*\([^)]*\)\s*=>\s*\{[\s\S]*?endScrub\(false\)/);
    assert.match(railSource, /onCancel\s*=\s*\([^)]*\)\s*=>\s*\{[\s\S]*?endScrub\(true\)/);
    assert.match(railSource, /shouldSuppressScrubClick\(scrubState\.moved,\s*cancelled\)/);
  });

  it('clamps turn preview card vertical placement within rail bounds', () => {
    assert.equal(clampPreviewCardTop(12, 420, 56), 56);
    assert.equal(clampPreviewCardTop(410, 420, 56), 364);
    assert.equal(clampPreviewCardTop(200, 420, 56), 200);
    assert.equal(clampPreviewCardTop(10, 90, 56), 45);
  });

  it('wires refreshKey in all desktop chat pages and forwards group message attachments', () => {
    for (const rel of [
      'src/renderer/features/bots/BotPage.tsx',
      'src/renderer/features/bots/EmbeddedBotChatPane.tsx',
      'src/renderer/features/groups/use-group-chat-transcript.ts',
    ]) {
      const src = readFileSync(join(process.cwd(), rel), 'utf8');
      assert.match(src, /refreshKey:/, `${rel} should bind refreshKey into createConversationNavGuide`);
    }
    const groupTranscriptSrc = readFileSync(
      join(process.cwd(), 'src/renderer/features/groups/use-group-chat-transcript.ts'),
      'utf8',
    );
    assert.match(groupTranscriptSrc, /attachmentNames:/);
    assert.match(groupTranscriptSrc, /attachmentCount:/);
  });

  it('virtual conversation adapter projects off-screen turn tops, delegates scrollToIndex, and pins active replies', () => {
    const scrolledTo: Array<{ index: number; align: string; behavior: string }> = [];
    const keptHistory: Array<string | null> = [];
    const mountedScrollToCalls: Array<{ top?: number }> = [];

    const mountedEl = {
      dataset: { messageId: 'm-mounted' },
      getBoundingClientRect: () => ({ top: 240, bottom: 320, left: 40, right: 640, height: 80, width: 600 }),
    };

    const fakeScroller = {
      scrollTop: 500,
      getBoundingClientRect: () => ({ top: 60, bottom: 760, left: 0, right: 900, height: 700, width: 900 }),
      querySelector(selector: string) {
        if (selector.includes('m-mounted')) return mountedEl;
        if (selector === '.transcript') return { getBoundingClientRect: () => ({ width: 700 }) };
        return null;
      },
      querySelectorAll() {
        return [];
      },
      scrollTo(opts: ScrollToOptions) {
        mountedScrollToCalls.push({ top: opts.top });
      },
    } as unknown as HTMLElement;

    const adapter = createVirtualConversationNavAdapter({
      getItemStart: (index) => (index === 0 ? 120 : index === 15 ? 3200 : null),
      scrollToIndex: (index, opts) => scrolledTo.push({ index, align: opts.align, behavior: opts.behavior }),
      onKeepMessageChange: (id) => keptHistory.push(id),
    });

    // Mounted turn uses exact DOM rect; unmounted turn projects scrollerTop + itemStart - scrollTop.
    assert.equal(adapter.getAnchorTop(fakeScroller, 'm-mounted', 4), 240);
    assert.equal(adapter.getAnchorTop(fakeScroller, 'm-offscreen-top', 0), 60 + 120 - 500);
    assert.equal(adapter.getAnchorTop(fakeScroller, 'm-offscreen-bottom', 15), 60 + 3200 - 500);
    assert.equal(adapter.getAnchorTop(fakeScroller, 'm-unknown', 99), null);
    assert.equal(adapter.getContentWidth?.(fakeScroller), 700);

    // Off-screen turn jump delegates to virtualizer.scrollToIndex with instant ('auto') behavior;
    // mounted turn scrolls container directly.
    assert.equal(adapter.scrollToMessageId?.(fakeScroller, 'm-offscreen-bottom', 15, 12), true);
    assert.equal(scrolledTo.length, 1);
    assert.equal(scrolledTo[0]?.index, 15);
    assert.equal(scrolledTo[0]?.align, 'start');
    assert.equal(scrolledTo[0]?.behavior, 'auto');

    assert.equal(adapter.scrollToMessageId?.(fakeScroller, 'm-mounted', 4, 12), true);
    assert.equal(mountedScrollToCalls.length, 1);
    assert.equal(mountedScrollToCalls[0]?.top, 500 + (240 - (60 + 12)));

    // Keeping active Layer 1 reply alive in virtualizer keptIndexes.
    adapter.keepMessageMounted?.('m-long-reply');
    adapter.keepMessageMounted?.(null);
    assert.deepEqual(keptHistory, ['m-long-reply', null]);
  });

  it('single-document adapter tracks settled report root with .md-prose alignment and yields while streaming', () => {
    const proseEl = { tagName: 'DIV' } as unknown as HTMLElement;
    let connected = true;
    const docEl = {
      get isConnected() {
        return connected;
      },
      querySelector(selector: string) {
        return selector === '.md-prose' ? proseEl : null;
      },
    } as unknown as HTMLElement;
    const innerStage = { tagName: 'DIV' } as unknown as HTMLElement;
    const scroller = { firstElementChild: innerStage } as unknown as HTMLElement;

    let active = false;
    const adapter = createSingleDocumentNavAdapter({
      getElement: () => (active ? null : docEl),
      getDocumentId: () => 'run-42',
    });

    const settled = adapter.getMountedReadingCandidates(scroller);
    assert.equal(settled.length, 1);
    assert.equal(settled[0]?.id, 'run-42');
    assert.strictEqual(settled[0]?.element, docEl);
    assert.strictEqual(settled[0]?.alignElement, proseEl);
    assert.strictEqual(adapter.getObservedContentElement?.(scroller), innerStage);

    // Active/streaming run suppresses outline capsule cleanly (D2-A).
    active = true;
    assert.deepEqual(adapter.getMountedReadingCandidates(scroller), []);

    // Disconnected DOM element also returns empty safely.
    active = false;
    connected = false;
    assert.deepEqual(adapter.getMountedReadingCandidates(scroller), []);
  });

  it('DOM adapter and RunDetailCanvas / FlowRunViewport / DesktopRuns / FlowPage report outline wiring are intact', () => {
    const domAdapter = createDomConversationNavAdapter();
    assert.equal(typeof domAdapter.getMountedReadingCandidates, 'function');
    assert.equal(typeof domAdapter.getAnchorTop, 'function');

    const root = process.cwd();
    const runDetail = readFileSync(join(root, 'src/renderer/shared/execution/run-detail/RunDetailCanvas.tsx'), 'utf8');
    assert.match(runDetail, /createSingleDocumentNavAdapter/);
    assert.match(runDetail, /<ReplyReadingCapsule\s+guide=\{readingGuide\}\s+variant="report"/);

    const desktopRuns = readFileSync(join(root, 'src/renderer/features/operations/DesktopRuns.tsx'), 'utf8');
    assert.match(desktopRuns, /class="runs-stage-shell"/);
    assert.match(desktopRuns, /scrollStage=\{stageShellEl\(\)\}/);

    const flowPage = readFileSync(join(root, 'src/renderer/features/flows/FlowPage.tsx'), 'utf8');
    assert.match(flowPage, /class="flow-runs-stage-shell"/);
    assert.match(flowPage, /scrollStage=\{runsStageShellEl\(\)\}/);

    const runDetailCss = readFileSync(join(root, 'src/renderer/shared/execution/run-detail/run-detail.css'), 'utf8');
    assert.match(runDetailCss, /\.runs-stage-shell[\s\S]*?container-type:\s*inline-size/);

    const flowsCss = readFileSync(join(root, 'src/renderer/features/flows/flows.css'), 'utf8');
    assert.match(flowsCss, /\.flow-runs-stage-shell[\s\S]*?container-type:\s*inline-size/);
  });
});
