import { createRoot, createSignal, flush } from 'solid-js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createBrowserOcclusionGuard } from '../../src/renderer/features/browser/browser-occlusion';
import type { Bot, ConversationMessage, Memory } from '../../src/renderer/features/bots/live-types';
import { MessageItem } from '../../src/renderer/features/bots/MessageItem';
import { MemoryListItem } from '../../src/renderer/features/bots/memory/MemoryListItem';
import { PresetAvatar } from '../../src/renderer/shared/avatar/PresetAvatar';
import { clearAttachmentPreviewUrlCache } from '../../src/renderer/shared/execution/attachment-preview-url';
import { createDomConversationNavAdapter } from '../../src/renderer/shared/execution/conversation-nav-adapter';
import { createConversationNavGuide } from '../../src/renderer/shared/execution/createConversationNavGuide';
import { HtmlArtifactFrame } from '../../src/renderer/shared/execution/HtmlArtifactFrame';
import { ImageGenerationBlock } from '../../src/renderer/shared/execution/ImageGenerationBlock';
import { MarkdownTableBlock } from '../../src/renderer/shared/execution/MarkdownTableBlock';
import { MessageAttachmentGallery } from '../../src/renderer/shared/execution/MessageAttachmentGallery';
import { flushUi, renderWithProviders, type RenderedView } from './render-helper';

describe('Desktop scroll & rendering performance invariants', () => {
  let view: RenderedView | undefined;

  afterEach(() => {
    view?.unmount();
    view = undefined;
    clearAttachmentPreviewUrlCache();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    document.body.innerHTML = '';
  });

  it('createConversationNavGuide skips off-screen articles via IntersectionObserver, caches turn offsets, and throttles scrollActivityTick', () => {
    let ioCallback: ((entries: Array<{ target: Element; isIntersecting: boolean }>) => void) | undefined;
    const observedEls = new Set<Element>();
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        constructor(cb: (entries: Array<{ target: Element; isIntersecting: boolean }>) => void) {
          ioCallback = cb;
        }
        observe(el: Element) {
          observedEls.add(el);
        }
        unobserve(el: Element) {
          observedEls.delete(el);
        }
        disconnect() {
          observedEls.clear();
        }
      },
    );

    const rafQueue: FrameRequestCallback[] = [];
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
    vi.stubGlobal('cancelAnimationFrame', () => {});

    let nowMs = 1_000;
    vi.spyOn(performance, 'now').mockImplementation(() => nowMs);

    const scroller = document.createElement('div');
    let scrollTopVal = 0;
    Object.defineProperty(scroller, 'scrollTop', {
      get: () => scrollTopVal,
      set: (v: number) => {
        scrollTopVal = v;
      },
    });
    Object.defineProperty(scroller, 'scrollHeight', { value: 6000, configurable: true });
    Object.defineProperty(scroller, 'clientHeight', { value: 600, configurable: true });
    scroller.getBoundingClientRect = () =>
      ({
        top: 100,
        bottom: 700,
        left: 0,
        right: 900,
        width: 900,
        height: 600,
        x: 0,
        y: 100,
        toJSON: () => ({}),
      }) as DOMRect;

    const transcript = document.createElement('div');
    transcript.className = 'transcript';
    transcript.getBoundingClientRect = () =>
      ({
        top: 100 - scrollTopVal,
        bottom: 6100 - scrollTopVal,
        left: 100,
        right: 800,
        width: 700,
        height: 6000,
        x: 100,
        y: 100 - scrollTopVal,
        toJSON: () => ({}),
      }) as DOMRect;
    scroller.appendChild(transcript);

    const offscreenRectCalls: number[] = [];
    const visibleRectCalls: number[] = [];
    const articles: HTMLElement[] = [];

    for (let i = 0; i < 6; i += 1) {
      const userRow = document.createElement('div');
      userRow.dataset.messageId = `u-${i}`;
      userRow.getBoundingClientRect = () =>
        ({
          top: 100 + i * 900 - scrollTopVal,
          bottom: 160 + i * 900 - scrollTopVal,
          left: 100,
          right: 800,
          width: 700,
          height: 60,
          x: 100,
          y: 100 + i * 900 - scrollTopVal,
          toJSON: () => ({}),
        }) as DOMRect;
      transcript.appendChild(userRow);

      const article = document.createElement('article');
      article.className = 'message-bot';
      article.dataset.messageId = `a-${i}`;
      const bubble = document.createElement('div');
      bubble.className = 'message-bubble';
      article.appendChild(bubble);

      const topBase = 200 + i * 900;
      article.getBoundingClientRect = () => {
        if (i === 1) visibleRectCalls.push(scrollTopVal);
        else offscreenRectCalls.push(i);
        return {
          top: topBase - scrollTopVal,
          bottom: topBase + 400 - scrollTopVal,
          left: 100,
          right: 800,
          width: 700,
          height: 400,
          x: 100,
          y: topBase - scrollTopVal,
          toJSON: () => ({}),
        } as DOMRect;
      };
      transcript.appendChild(article);
      articles.push(article);
    }
    document.body.appendChild(scroller);

    const baseAdapter = createDomConversationNavAdapter();
    let anchorTopCalls = 0;
    const spiedAdapter = {
      ...baseAdapter,
      getAnchorTop(el: HTMLElement, id: string, idx: number) {
        anchorTopCalls += 1;
        return baseAdapter.getAnchorTop(el, id, idx);
      },
    };

    const turns = Array.from({ length: 6 }, (_, i) => ({
      id: `u-${i}`,
      messageIndex: i * 2,
      turnNumber: i + 1,
      promptPreview: `Turn ${i + 1}`,
      createdAt: 1000 + i,
    }));

    let guide!: ReturnType<typeof createConversationNavGuide>;
    let disposeRoot!: () => void;

    createRoot((dispose) => {
      disposeRoot = dispose;
      guide = createConversationNavGuide({
        sessionKey: () => 'bot:s1',
        turns: () => turns,
        adapter: spiedAdapter,
      });
    });
    guide.bindStage(scroller);
    guide.bindScroller(scroller);

    try {
      flush();
      while (rafQueue.length > 0) rafQueue.shift()!(nowMs);

      // Deliver initial IntersectionObserver state marking only article 1 as visible.
      expect(observedEls.size).toBe(6);
      ioCallback?.(
        articles.map((el, idx) => ({
          target: el,
          isIntersecting: idx === 1,
        })),
      );
      while (rafQueue.length > 0) rafQueue.shift()!(nowMs);

      // Reset counters after initial layout settlement.
      offscreenRectCalls.length = 0;
      visibleRectCalls.length = 0;
      const anchorCallsBeforeScroll = anchorTopCalls;
      const tickBefore = guide.scrollActivityTick();

      // Simulate 10 rapid scroll events within 160ms (< 300ms throttle window).
      for (let step = 1; step <= 10; step += 1) {
        nowMs += 16;
        scrollTopVal = step * 30;
        scroller.dispatchEvent(new Event('scroll'));
        while (rafQueue.length > 0) rafQueue.shift()!(nowMs);
      }

      // Off-screen articles must NEVER have getBoundingClientRect called during scroll.
      expect(offscreenRectCalls).toHaveLength(0);
      expect(visibleRectCalls.length).toBeGreaterThan(0);

      // Layer 2 turn offset cache avoids repeated DOM queries across consecutive scroll frames.
      const anchorCallsDuringScroll = anchorTopCalls - anchorCallsBeforeScroll;
      expect(anchorCallsDuringScroll).toBeLessThanOrEqual(turns.length);

      // Scroll activity ticks are throttled instead of bumping on every single scroll event.
      expect(guide.scrollActivityTick() - tickBefore).toBeLessThanOrEqual(2);
    } finally {
      disposeRoot();
    }
  });

  it('browser-occlusion guard ignores inline style and transcript mutations', async () => {
    const surface = document.createElement('div');
    const rectSpy = vi.fn(
      () =>
        ({
          left: 600,
          top: 44,
          right: 1100,
          bottom: 800,
          width: 500,
          height: 756,
          x: 600,
          y: 44,
          toJSON: () => ({}),
        }) as DOMRect,
    );
    surface.getBoundingClientRect = rectSpy;
    document.body.appendChild(surface);

    const scroller = document.createElement('div');
    scroller.className = 'entity-scroll';
    const transcript = document.createElement('div');
    transcript.className = 'transcript';
    const row = document.createElement('div');
    row.className = 'transcript-virtual-row';
    transcript.appendChild(row);
    scroller.appendChild(transcript);
    document.body.appendChild(scroller);

    const guard = createBrowserOcclusionGuard({
      doc: document,
      getSurfaceElement: () => surface,
      captureSnapshot: async () => null,
      setNativeVisible: () => {},
      syncBounds: () => {},
      onSnapshotChange: () => {},
    });

    // Initial evaluation runs once.
    expect(rectSpy).toHaveBeenCalledTimes(1);

    // Mutate virtual row inline style and transcript class: neither should trigger occlusion evaluation.
    row.style.transform = 'translateY(420px)';
    row.classList.add('is-hovered');
    const span = document.createElement('span');
    span.textContent = 'streaming delta';
    row.appendChild(span);

    await flushUi(4);
    expect(rectSpy).toHaveBeenCalledTimes(1);

    guard.dispose();
  });

  it('MemoryListItem and MarkdownTableBlock share singleton ResizeObservers across multiple instances', async () => {
    let resizeObserverCount = 0;
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor() {
          resizeObserverCount += 1;
        }
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );

    const memories: Memory[] = Array.from({ length: 8 }, (_, idx) => ({
      id: `mem-${idx}`,
      version: 1,
      text: `Memory entry ${idx} with enough text to render.`,
      tier: 'essential',
      enabled: true,
      status: 'active',
      updatedAt: Date.now() - idx * 1000,
    }));

    view = renderWithProviders(() => (
      <div>
        <ul>
          {memories.map((memory) => (
            <MemoryListItem
              memory={memory}
              filter="active"
              today="2026-12-17"
              lifecycleSupported={true}
              expanded={false}
              menuOpen={false}
              onToggleExpand={() => {}}
              onTogglePin={() => {}}
              onEdit={() => {}}
              onRestore={() => {}}
              onOpenMenu={() => {}}
              onContextMenu={() => {}}
            />
          ))}
        </ul>
        <MarkdownTableBlock
          raw="| A | B |\n|---|---|\n| 1 | 2 |"
          headers={['A', 'B']}
          rows={[['1', '2']]}
          align={[null, null]}
          renderCellHtml={(text) => text}
          onProseClick={() => {}}
          onProseKeyDown={() => {}}
        />
        <MarkdownTableBlock
          raw="| C | D |\n|---|---|\n| 3 | 4 |"
          headers={['C', 'D']}
          rows={[['3', '4']]}
          align={[null, null]}
          renderCellHtml={(text) => text}
          onProseClick={() => {}}
          onProseKeyDown={() => {}}
        />
      </div>
    ));
    await flushUi(3);

    // 8 MemoryListItems share 1 ResizeObserver + 2 MarkdownTableBlocks share 1 ResizeObserver = 2 total.
    expect(resizeObserverCount).toBe(2);
  });

  it('HtmlArtifactFrame defers sandbox registration and iframe mount until near viewport via shared IntersectionObserver', async () => {
    let ioCount = 0;
    let ioCb: ((entries: Array<{ target: Element; isIntersecting: boolean }>) => void) | undefined;
    const targets: Element[] = [];
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        constructor(cb: (entries: Array<{ target: Element; isIntersecting: boolean }>) => void) {
          ioCount += 1;
          ioCb = cb;
        }
        observe(el: Element) {
          targets.push(el);
        }
        unobserve() {}
        disconnect() {}
      },
    );

    view = renderWithProviders(
      () => (
        <div>
          <HtmlArtifactFrame title="Card A" html="<div>A</div>" />
          <HtmlArtifactFrame title="Card B" html="<div>B</div>" />
        </div>
      ),
      {
        handlers: {
          'artifactSandbox.registerView': (input) => ({
            id: 'art-1',
            url: `tidehand-artifact://sandbox/${String((input as { html?: string }).html?.length ?? 0)}`,
          }),
        },
      },
    );
    await flushUi(3);

    // Both cards share a single IntersectionObserver and defer registration while off-screen.
    expect(ioCount).toBe(1);
    expect(targets).toHaveLength(2);
    expect(view.bridge.calls.filter((c) => c.action === 'artifactSandbox.registerView')).toHaveLength(0);
    expect(view.container.querySelectorAll('iframe.artifact-iframe')).toHaveLength(0);
    expect(view.container.querySelectorAll('.artifact-iframe-placeholder')).toHaveLength(2);

    // Scrolling Card A near the viewport triggers sandbox registration & mounts its iframe only.
    ioCb?.([{ target: targets[0]!, isIntersecting: true }]);
    await flushUi(4);

    expect(view.bridge.calls.filter((c) => c.action === 'artifactSandbox.registerView')).toHaveLength(1);
    expect(view.container.querySelectorAll('iframe.artifact-iframe')).toHaveLength(1);
  });

  it('inline attachment and generated images prefer local preview protocol with async decoding and fall back cleanly', async () => {
    const owner = { kind: 'bot' as const, id: 'bot-img-1' };
    view = renderWithProviders(
      () => (
        <div>
          <MessageAttachmentGallery
            owner={owner}
            attachments={[
              {
                id: 'att-local-1',
                botId: 'bot-img-1',
                name: 'shot.png',
                kind: 'image',
                mimeType: 'image/png',
                bytes: 2048,
                sha256: 'a'.repeat(64),
                createdAt: 1_700_000_000_000,
                width: 800,
                height: 600,
              },
            ]}
            onPreviewAttachment={() => {}}
          />
          <ImageGenerationBlock
            owner={owner}
            block={{
              id: 'gen-1',
              kind: 'image_generation',
              status: 'completed',
              prompt: 'calm coast',
              attachment: {
                id: 'att-gen-1',
                botId: 'bot-img-1',
                name: 'coast.png',
                kind: 'image',
                mimeType: 'image/png',
                bytes: 4096,
                sha256: 'b'.repeat(64),
                createdAt: 1_700_000_000_000,
                width: 1024,
                height: 768,
              },
            }}
          />
        </div>
      ),
      {
        handlers: {
          'previewProtocol.registerAttachment': (input) => ({
            url: `tidehand-preview://local/${String((input as { attachmentId?: string }).attachmentId ?? '')}`,
          }),
          'attachments.read': () => ({
            meta: { id: 'fallback', name: 'fallback.png', kind: 'image', mimeType: 'image/png', bytes: 100 },
            dataUrl: 'data:image/png;base64,AAAA',
          }),
        },
      },
    );
    await flushUi(4);

    // Local preview protocol was used and `attachments.read` Base64 IPC was avoided completely.
    expect(view.bridge.calls.filter((c) => c.action === 'previewProtocol.registerAttachment')).toHaveLength(2);
    expect(view.bridge.calls.filter((c) => c.action === 'attachments.read')).toHaveLength(0);

    const galleryImg = view.container.querySelector<HTMLImageElement>('img.msg-img-el');
    const genImg = view.container.querySelector<HTMLImageElement>('img.img-gen-image');
    expect(galleryImg?.getAttribute('src')).toBe('tidehand-preview://local/att-local-1');
    expect(galleryImg?.getAttribute('decoding')).toBe('async');
    expect(galleryImg?.getAttribute('loading')).toBe('lazy');
    expect(genImg?.getAttribute('src')).toBe('tidehand-preview://local/att-gen-1');
    expect(genImg?.getAttribute('decoding')).toBe('async');
    expect(genImg?.getAttribute('loading')).toBe('lazy');
  });

  it('multiple active PresetAvatars share one IntersectionObserver and one rAF scheduler loop', async () => {
    let ioCount = 0;
    let ioCb: ((entries: Array<{ target: Element; isIntersecting: boolean }>) => void) | undefined;
    const observed: Element[] = [];
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        constructor(cb: (entries: Array<{ target: Element; isIntersecting: boolean }>) => void) {
          ioCount += 1;
          ioCb = cb;
        }
        observe(el: Element) {
          observed.push(el);
        }
        unobserve() {}
        disconnect() {}
      },
    );

    const rafCallbacks = new Map<number, FrameRequestCallback>();
    let rafSeq = 0;
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      const id = ++rafSeq;
      rafCallbacks.set(id, cb);
      return id;
    });
    vi.stubGlobal('cancelAnimationFrame', (id: number) => {
      rafCallbacks.delete(id);
    });

    view = renderWithProviders(() => (
      <div>
        <PresetAvatar id="breaker" size={38} state="working" hero={false} still={false} seed="b1" />
        <PresetAvatar id="saturn" size={38} state="working" hero={false} still={false} seed="b2" />
        <PresetAvatar id="radio" size={38} state="thinking" hero={false} still={false} seed="b3" />
        <PresetAvatar id="breaker" size={38} state="working" hero={false} still={false} seed="b4" />
      </div>
    ));
    await flushUi(2);

    expect(ioCount).toBe(1);
    expect(observed).toHaveLength(4);
    expect(rafCallbacks.size).toBe(0);

    // Mark all 4 avatars visible: only ONE shared rAF callback is scheduled across all 4 instances.
    ioCb?.(observed.map((target) => ({ target, isIntersecting: true })));
    expect(rafCallbacks.size).toBe(1);

    // Unmounting cleanly cancels the shared rAF loop.
    view.unmount();
    view = undefined;
    expect(rafCallbacks.size).toBe(0);
  });

  it('PresetAvatar shared rAF scheduler never spawns parallel loops when a one-shot animation completes mid-frame', async () => {
    let ioCb: ((entries: Array<{ target: Element; isIntersecting: boolean }>) => void) | undefined;
    const observed: Element[] = [];
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        constructor(cb: (entries: Array<{ target: Element; isIntersecting: boolean }>) => void) {
          ioCb = cb;
        }
        observe(el: Element) {
          observed.push(el);
        }
        unobserve() {}
        disconnect() {}
      },
    );

    const rafCallbacks = new Map<number, FrameRequestCallback>();
    let rafSeq = 0;
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      const id = ++rafSeq;
      rafCallbacks.set(id, cb);
      return id;
    });
    vi.stubGlobal('cancelAnimationFrame', (id: number) => {
      rafCallbacks.delete(id);
    });

    let nowMs = 1_000;
    vi.spyOn(performance, 'now').mockImplementation(() => nowMs);

    const [stateA, setStateA] = createSignal<'working' | 'done'>('working');
    view = renderWithProviders(() => (
      <div>
        <PresetAvatar id="breaker" size={38} state={stateA()} hero={false} still={false} seed="a" />
        <PresetAvatar id="saturn" size={38} state="working" hero={false} still={false} seed="b" />
      </div>
    ));
    await flushUi(2);

    ioCb?.(observed.map((target) => ({ target, isIntersecting: true })));
    expect(rafCallbacks.size).toBe(1);

    // Transition Avatar A from working -> done (triggers 0.8s one-shot completion animation).
    setStateA('done');
    await flushUi(2);
    ioCb?.(observed.map((target) => ({ target, isIntersecting: true })));
    expect(rafCallbacks.size).toBe(1);

    // Advance past 0.8s so Avatar A finishes its one-shot inside runSharedAvatarFrame while Avatar B stays working.
    for (let step = 0; step < 30; step += 1) {
      nowMs += 45;
      const pending = [...rafCallbacks.entries()];
      rafCallbacks.clear();
      for (const [, cb] of pending) cb(nowMs);
      expect(rafCallbacks.size).toBe(1);
    }

    // Unmounting must cancel the single rAF handle with zero leaked orphan loops.
    view.unmount();
    view = undefined;
    expect(rafCallbacks.size).toBe(0);
  });

  it('HtmlArtifactFrame re-registers on props.html updates and after off-screen unmount without blank stall', async () => {
    let ioCb: ((entries: Array<{ target: Element; isIntersecting: boolean }>) => void) | undefined;
    let cardTarget: Element | undefined;
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        constructor(cb: (entries: Array<{ target: Element; isIntersecting: boolean }>) => void) {
          ioCb = cb;
        }
        observe(el: Element) {
          cardTarget = el;
        }
        unobserve() {}
        disconnect() {}
      },
    );

    let seq = 0;
    const [html, setHtml] = createSignal('<div>version 1</div>');
    view = renderWithProviders(() => <HtmlArtifactFrame title="Dynamic Card" html={html()} />, {
      handlers: {
        'artifactSandbox.registerView': () => {
          seq += 1;
          return { id: `art-${seq}`, url: `tidehand-artifact://sandbox/v${seq}` };
        },
      },
    });
    await flushUi(3);

    ioCb?.([{ target: cardTarget!, isIntersecting: true }]);
    await flushUi(4);
    expect(view.container.querySelector('iframe.artifact-iframe')?.getAttribute('src')).toBe(
      'tidehand-artifact://sandbox/v1',
    );

    // Updating props.html must re-register and keep the iframe mounted with the new URL.
    setHtml('<div>version 2</div>');
    await flushUi(4);
    expect(view.container.querySelector('iframe.artifact-iframe')?.getAttribute('src')).toBe(
      'tidehand-artifact://sandbox/v2',
    );

    // Leaving the viewport unmounts the iframe and clears the old URL; re-entering registers a fresh view.
    ioCb?.([{ target: cardTarget!, isIntersecting: false }]);
    await flushUi(3);
    expect(view.container.querySelector('iframe.artifact-iframe')).toBeNull();

    ioCb?.([{ target: cardTarget!, isIntersecting: true }]);
    await flushUi(4);
    expect(view.container.querySelector('iframe.artifact-iframe')?.getAttribute('src')).toBe(
      'tidehand-artifact://sandbox/v3',
    );
  });

  it('createConversationNavGuide restores Layer 1 capsule immediately when a folded long reply is unfolded', () => {
    let ioCallback: ((entries: Array<{ target: Element; isIntersecting: boolean }>) => void) | undefined;
    const observedEls = new Set<Element>();
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        constructor(cb: (entries: Array<{ target: Element; isIntersecting: boolean }>) => void) {
          ioCallback = cb;
        }
        observe(el: Element) {
          observedEls.add(el);
        }
        unobserve(el: Element) {
          observedEls.delete(el);
        }
        disconnect() {
          observedEls.clear();
        }
      },
    );

    let roCallback: ((entries: Array<{ target: Element }>) => void) | undefined;
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(cb: (entries: Array<{ target: Element }>) => void) {
          roCallback = cb;
        }
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );

    const rafQueue: FrameRequestCallback[] = [];
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
    vi.stubGlobal('cancelAnimationFrame', () => {});

    const scroller = document.createElement('div');
    Object.defineProperty(scroller, 'scrollHeight', { value: 3000, configurable: true });
    Object.defineProperty(scroller, 'clientHeight', { value: 600, configurable: true });
    scroller.getBoundingClientRect = () =>
      ({
        top: 100,
        bottom: 700,
        left: 0,
        right: 900,
        width: 900,
        height: 600,
        x: 0,
        y: 100,
        toJSON: () => ({}),
      }) as DOMRect;

    const transcript = document.createElement('div');
    transcript.className = 'transcript';
    transcript.getBoundingClientRect = () =>
      ({
        top: 100,
        bottom: 3100,
        left: 100,
        right: 800,
        width: 700,
        height: 3000,
        x: 100,
        y: 100,
        toJSON: () => ({}),
      }) as DOMRect;
    scroller.appendChild(transcript);

    const article = document.createElement('article');
    article.className = 'message-bot is-folded';
    article.dataset.messageId = 'a-long';
    const bubble = document.createElement('div');
    bubble.className = 'message-bubble';
    const prose = document.createElement('div');
    prose.className = 'md-prose';
    const heading = document.createElement('h2');
    heading.textContent = 'Deep Section';
    heading.getBoundingClientRect = () =>
      ({
        top: 120,
        bottom: 150,
        left: 100,
        right: 800,
        width: 700,
        height: 30,
        x: 100,
        y: 120,
        toJSON: () => ({}),
      }) as DOMRect;
    prose.appendChild(heading);
    bubble.appendChild(prose);
    article.appendChild(bubble);

    let folded = true;
    const rectForArticle = () =>
      ({
        top: folded ? 120 : -200,
        bottom: folded ? 200 : 1200,
        left: 100,
        right: 800,
        width: 700,
        height: folded ? 80 : 1400,
        x: 100,
        y: folded ? 120 : -200,
        toJSON: () => ({}),
      }) as DOMRect;
    article.getBoundingClientRect = rectForArticle;
    bubble.getBoundingClientRect = rectForArticle;
    transcript.appendChild(article);
    document.body.appendChild(scroller);

    let guide!: ReturnType<typeof createConversationNavGuide>;
    let disposeRoot!: () => void;
    createRoot((dispose) => {
      disposeRoot = dispose;
      guide = createConversationNavGuide({
        sessionKey: () => 'bot:fold',
        turns: () => [],
      });
    });
    guide.bindStage(scroller);
    guide.bindScroller(scroller);

    try {
      flush();
      while (rafQueue.length > 0) rafQueue.shift()!(1000);
      // Even while folded, the article stays registered with IntersectionObserver.
      expect(observedEls.has(article)).toBe(true);
      ioCallback?.([{ target: article, isIntersecting: true }]);
      while (rafQueue.length > 0) rafQueue.shift()!(1016);
      expect(guide.activeCapsule()).toBeNull();

      // Unfold the article and simulate content-only ResizeObserver firing on `.transcript`.
      folded = false;
      article.classList.remove('is-folded');
      roCallback?.([{ target: transcript }]);
      while (rafQueue.length > 0) rafQueue.shift()!(1032);
      flush();
      expect(guide.activeCapsule()?.messageId).toBe('a-long');
    } finally {
      disposeRoot();
    }
  });

  it('browser-occlusion guard detects nested dialog removal, listbox insertion, and wrapped menus inside .entity-scroll', async () => {
    const surface = document.createElement('div');
    surface.getBoundingClientRect = () =>
      ({
        left: 600,
        top: 44,
        right: 1100,
        bottom: 800,
        width: 500,
        height: 756,
        x: 600,
        y: 44,
        toJSON: () => ({}),
      }) as DOMRect;
    document.body.appendChild(surface);

    const scroller = document.createElement('div');
    scroller.className = 'entity-scroll';
    document.body.appendChild(scroller);

    const guard = createBrowserOcclusionGuard({
      doc: document,
      getSurfaceElement: () => surface,
      captureSnapshot: async () => 'data:image/jpeg;base64,SNAP',
      setNativeVisible: () => {},
      syncBounds: () => {},
      onSnapshotChange: () => {},
    });

    // 1. Mount and remove a wrapper containing an open <dialog> inside .entity-scroll.
    const wrapper = document.createElement('div');
    const dlg = document.createElement('dialog');
    dlg.setAttribute('open', '');
    dlg.getBoundingClientRect = () =>
      ({
        left: 100,
        top: 100,
        right: 900,
        bottom: 700,
        width: 800,
        height: 600,
        x: 100,
        y: 100,
        toJSON: () => ({}),
      }) as DOMRect;
    wrapper.appendChild(dlg);
    scroller.appendChild(wrapper);
    await flushUi(4);
    expect(guard.isOccluded()).toBe(true);

    wrapper.remove();
    await flushUi(4);
    expect(guard.isOccluded()).toBe(false);

    // 2. Insert an intersecting [role="listbox"] inside .entity-scroll.
    const listbox = document.createElement('div');
    listbox.setAttribute('role', 'listbox');
    listbox.getBoundingClientRect = () =>
      ({
        left: 620,
        top: 100,
        right: 820,
        bottom: 300,
        width: 200,
        height: 200,
        x: 620,
        y: 100,
        toJSON: () => ({}),
      }) as DOMRect;
    scroller.appendChild(listbox);
    await flushUi(4);
    expect(guard.isOccluded()).toBe(true);
    listbox.remove();
    await flushUi(4);
    expect(guard.isOccluded()).toBe(false);

    // 3. Insert a wrapper containing an intersecting [role="menu"] inside .entity-scroll.
    const menuWrap = document.createElement('div');
    const menu = document.createElement('div');
    menu.setAttribute('role', 'menu');
    menu.getBoundingClientRect = () =>
      ({
        left: 650,
        top: 120,
        right: 850,
        bottom: 260,
        width: 200,
        height: 140,
        x: 650,
        y: 120,
        toJSON: () => ({}),
      }) as DOMRect;
    menuWrap.appendChild(menu);
    scroller.appendChild(menuWrap);
    await flushUi(4);
    expect(guard.isOccluded()).toBe(true);

    guard.dispose();
  });

  it('ImageGenerationBlock does not re-register preview protocol on parent prop refresh and archived punctuation-only MessageItem hides empty overflow menu', async () => {
    const [prompt, setPrompt] = createSignal('coast v1');
    const bot: Bot = {
      id: 'bot-img-2',
      version: 1,
      name: 'Coastal',
      role: 'Helper',
      archived: true,
      updatedAt: 1_700_000_000_000,
    };
    const msg: ConversationMessage = {
      id: 'msg-punct',
      seq: 1,
      role: 'assistant',
      text: '---',
      createdAt: 1_700_000_000_000,
    };

    view = renderWithProviders(
      () => (
        <div>
          <ImageGenerationBlock
            botId="bot-img-2"
            block={{
              id: 'gen-2',
              kind: 'image_generation',
              status: 'completed',
              prompt: prompt(),
              attachment: {
                id: 'att-gen-2',
                botId: 'bot-img-2',
                name: 'coast.png',
                kind: 'image',
                mimeType: 'image/png',
                bytes: 4096,
                sha256: 'c'.repeat(64),
                createdAt: 1_700_000_000_000,
                width: 1024,
                height: 768,
              },
            }}
          />
          <MessageItem
            bot={bot}
            message={msg}
            archived={true}
            onReply={() => {}}
            onFork={() => {}}
            onRetry={() => {}}
            onEditResend={() => {}}
            onDelete={() => {}}
            onPreviewAttachment={() => {}}
          />
        </div>
      ),
      {
        handlers: {
          'previewProtocol.registerAttachment': () => ({ url: 'tidehand-preview://local/att-gen-2' }),
        },
      },
    );
    await flushUi(4);

    expect(view.bridge.calls.filter((c) => c.action === 'previewProtocol.registerAttachment')).toHaveLength(1);
    setPrompt('coast v2');
    await flushUi(4);
    expect(view.bridge.calls.filter((c) => c.action === 'previewProtocol.registerAttachment')).toHaveLength(1);

    // Archived punctuation-only message with no runId/onSideQuestion must not render an empty overflow menu trigger.
    expect(view.container.querySelector('.msg-action-more-btn')).toBeNull();
  });
});
