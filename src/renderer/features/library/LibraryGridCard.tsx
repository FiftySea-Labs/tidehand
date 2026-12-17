import { createEffect, createSignal, For, Match, Show, Switch } from 'solid-js';
import { createKeyedEffect } from '../../ui/reactivity';
import type { LibraryItem, LibraryPreviewPayload } from '../../../shared/library';
import { invoke } from '../../app/host';
import { Icon } from '../../ui/icons';
import { categoryIcon, formatLibraryBytes } from './library-helpers';

function extLabel(name: string): string {
  const dot = name.lastIndexOf('.');
  if (dot <= 0 || dot === name.length - 1) return 'FILE';
  return name.slice(dot + 1, dot + 6).toUpperCase();
}

const MAX_CACHE_ENTRIES = 120;
const MAX_CONCURRENT_FETCHES = 4;

// Shared singleton IntersectionObserver across all mounted library cards.
let sharedLibraryObserver: IntersectionObserver | undefined;
let sharedLibraryObserverCtor: typeof IntersectionObserver | undefined;
const libraryVisibilityCallbacks = new WeakMap<Element, () => void>();
let libraryObservedCount = 0;

function observeLibraryCardVisibleOnce(el: Element, onVisible: () => void): () => void {
  if (typeof IntersectionObserver === 'undefined') {
    onVisible();
    return () => {};
  }
  if (!sharedLibraryObserver || sharedLibraryObserverCtor !== IntersectionObserver) {
    sharedLibraryObserver?.disconnect();
    sharedLibraryObserverCtor = IntersectionObserver;
    sharedLibraryObserver = new IntersectionObserver(
      (entries) => {
        for (let i = 0; i < entries.length; i += 1) {
          const entry = entries[i]!;
          if (!entry.isIntersecting) continue;
          const cb = libraryVisibilityCallbacks.get(entry.target);
          if (cb) {
            libraryVisibilityCallbacks.delete(entry.target);
            sharedLibraryObserver?.unobserve?.(entry.target);
            libraryObservedCount = Math.max(0, libraryObservedCount - 1);
            cb();
          }
        }
        if (libraryObservedCount === 0 && sharedLibraryObserver) {
          sharedLibraryObserver.disconnect();
          sharedLibraryObserver = undefined;
        }
      },
      { rootMargin: '160px' },
    );
    libraryObservedCount = 0;
  }
  const observer = sharedLibraryObserver;
  let active = true;
  libraryVisibilityCallbacks.set(el, () => {
    active = false;
    onVisible();
  });
  libraryObservedCount += 1;
  observer.observe(el);
  return () => {
    if (!active) return;
    active = false;
    libraryVisibilityCallbacks.delete(el);
    observer.unobserve?.(el);
    libraryObservedCount = Math.max(0, libraryObservedCount - 1);
    if (libraryObservedCount === 0 && sharedLibraryObserver === observer) {
      observer.disconnect();
      sharedLibraryObserver = undefined;
    }
  };
}

const previewCache = new Map<string, LibraryPreviewPayload | null>();
const inflightRequests = new Map<string, Promise<LibraryPreviewPayload | null>>();
const pendingQueue: Array<() => void> = [];
let activeFetches = 0;

function cacheKeyOf(item: LibraryItem): string {
  return `${item.id}:${item.bytes}:${item.createdAt}`;
}

function setCacheEntry(key: string, value: LibraryPreviewPayload | null) {
  if (previewCache.has(key)) previewCache.delete(key);
  previewCache.set(key, value);
  while (previewCache.size > MAX_CACHE_ENTRIES) {
    const oldest = previewCache.keys().next().value;
    if (oldest !== undefined) previewCache.delete(oldest);
    else break;
  }
}

function scheduleFetch<T>(task: () => Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const run = () => {
      activeFetches += 1;
      task()
        .then(resolve, reject)
        .finally(() => {
          activeFetches -= 1;
          const next = pendingQueue.shift();
          if (next) next();
        });
    };
    if (activeFetches < MAX_CONCURRENT_FETCHES) run();
    else pendingQueue.push(run);
  });
}

function fetchGalleryPreview(item: LibraryItem): Promise<LibraryPreviewPayload | null> {
  const key = cacheKeyOf(item);
  if (previewCache.has(key)) {
    return Promise.resolve(previewCache.get(key) ?? null);
  }
  const existing = inflightRequests.get(key);
  if (existing) return existing;

  const promise = scheduleFetch(async () => {
    try {
      const payload = await invoke<LibraryPreviewPayload>('library.preview', {
        itemId: item.id,
        thumbnail: true,
      });
      setCacheEntry(key, payload);
      return payload;
    } catch {
      setCacheEntry(key, null);
      return null;
    } finally {
      inflightRequests.delete(key);
    }
  });
  inflightRequests.set(key, promise);
  return promise;
}

/**
 * Extracts clean, scannable preview lines for miniature gallery document covers.
 * Strips noisy Markdown syntax markers or HTML tags while preserving code indentation for plain/code files.
 */
export function extractGalleryTextLines(
  raw: string,
  kind: 'markdown' | 'html' | 'text',
  maxLines = 6,
): { heading?: string; lines: string[] } {
  const normalized = raw.replace(/\r\n?/g, '\n');
  if (kind === 'html') {
    const cleaned = normalized
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<[^>]+>/g, '\n')
      .replace(/&nbsp;/g, ' ')
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>');
    const lines = cleaned
      .split('\n')
      .map((line) => line.replace(/\s+/g, ' ').trim())
      .filter(Boolean)
      .slice(0, maxLines);
    return { heading: lines[0], lines: lines.slice(1) };
  }

  if (kind === 'markdown') {
    const rawLines = normalized.split('\n');
    let heading: string | undefined;
    const lines: string[] = [];
    let inFence = false;
    for (const rawLine of rawLines) {
      const trimmed = rawLine.trim();
      if (trimmed.startsWith('```')) {
        inFence = !inFence;
        continue;
      }
      if (!trimmed || /^[-*_]{3,}$/.test(trimmed)) continue;
      if (!inFence && !heading && /^#{1,4}\s+/.test(trimmed)) {
        heading = trimmed
          .replace(/^#{1,6}\s+/, '')
          .replace(/[*_`~]/g, '')
          .trim();
        continue;
      }
      const clean = trimmed
        .replace(/^#{1,6}\s+/, '')
        .replace(/^>\s?/, '')
        .replace(/^[-*+]\s+/, '· ')
        .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
        .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
        .replace(/[*_`~]/g, '')
        .replace(/\s+/g, ' ')
        .trim();
      if (!clean) continue;
      lines.push(clean);
      if (lines.length >= maxLines) break;
    }
    return { heading, lines };
  }

  const lines = normalized
    .split('\n')
    .map((line) => line.trimEnd())
    .filter((line) => line.trim().length > 0)
    .slice(0, maxLines);
  return { lines };
}

export function LibraryGridCard(props: { item: LibraryItem; selected: boolean; onSelect: () => void }) {
  let cardRef: HTMLButtonElement | undefined;
  const [visible, setVisible] = createSignal(false);
  const [preview, setPreview] = createSignal<LibraryPreviewPayload | null | undefined>(
    previewCache.get(cacheKeyOf(props.item)),
  );
  const [imgLoaded, setImgLoaded] = createSignal(false);

  // Lazy-trigger preview loading when card enters (or nears) the scroll viewport.
  createKeyedEffect(
    () => props.item.id,
    () => {
      const el = cardRef;
      if (!el) {
        setVisible(true);
        return;
      }
      return observeLibraryCardVisibleOnce(el, () => setVisible(true));
    },
    { skipInitial: false },
  );

  createEffect(
    () => ({ isVisible: visible(), item: props.item }),
    ({ isVisible, item }) => {
      if (!isVisible || item.status !== 'available') return;
      const key = cacheKeyOf(item);
      if (previewCache.has(key)) {
        setPreview(previewCache.get(key) ?? null);
        return;
      }
      let cancelled = false;
      void fetchGalleryPreview(item).then((result) => {
        if (!cancelled) setPreview(result);
      });
      return () => {
        cancelled = true;
      };
    },
  );

  const hasRichCover = () => {
    const data = preview();
    if (!data) return false;
    if (data.previewKind === 'image' && data.dataUrl) return true;
    if (data.previewKind === 'pdf' && data.dataUrl) return true;
    if ((data.previewKind === 'markdown' || data.previewKind === 'text' || data.previewKind === 'html') && data.text) {
      return data.text.trim().length > 0;
    }
    if (data.previewKind === 'sheet' && data.sheet && data.sheet.rows.length > 0) return true;
    if (data.previewKind === 'docx' && data.docx && data.docx.paragraphs.length > 0) return true;
    if (data.previewKind === 'pptx' && data.pptx && data.pptx.slides.length > 0) return true;
    return false;
  };

  return (
    <button
      ref={cardRef}
      type="button"
      class={['library-grid-card', { 'is-selected': props.selected }]}
      onClick={props.onSelect}
    >
      <div class={['library-grid-cover', { 'has-preview': hasRichCover() }]}>
        <span class="library-grid-ext">{extLabel(props.item.name)}</span>
        <Switch fallback={<Icon name={categoryIcon(props.item.category)} />}>
          <Match when={preview()?.previewKind === 'image' && preview()?.dataUrl}>
            <img
              src={preview()!.dataUrl!}
              alt={props.item.name}
              class={['library-grid-thumb-img', { 'is-loaded': imgLoaded() }]}
              loading="lazy"
              decoding="async"
              onLoad={() => setImgLoaded(true)}
            />
          </Match>

          <Match when={preview()?.previewKind === 'pdf' && preview()?.dataUrl}>
            <iframe
              src={`${preview()!.dataUrl!}#toolbar=0&navpanes=0&scrollbar=0&view=FitH`}
              title={props.item.name}
              class="library-grid-pdf-frame"
              tabindex={-1}
              aria-hidden="true"
            />
          </Match>

          <Match
            when={
              (preview()?.previewKind === 'markdown' ||
                preview()?.previewKind === 'text' ||
                preview()?.previewKind === 'html') &&
              preview()?.text?.trim()
            }
          >
            {(() => {
              const data = preview()!;
              const kind = data.previewKind === 'markdown' ? 'markdown' : data.previewKind === 'html' ? 'html' : 'text';
              const snippet = extractGalleryTextLines(data.text ?? '', kind, 6);
              const isCode = kind === 'text' && Boolean(data.language);
              return (
                <div class={['library-grid-doc-sheet', { 'is-code': isCode }]} aria-hidden="true">
                  <Show when={snippet.heading}>
                    <div class="library-grid-doc-heading">{snippet.heading}</div>
                  </Show>
                  <div class="library-grid-doc-lines">
                    <For each={snippet.lines}>{(line) => <p>{line}</p>}</For>
                  </div>
                </div>
              );
            })()}
          </Match>

          <Match when={preview()?.previewKind === 'sheet' && preview()?.sheet?.rows.length}>
            <div class="library-grid-sheet-sheet" aria-hidden="true">
              <table class="library-grid-sheet-table">
                <tbody>
                  <For each={preview()!.sheet!.rows.slice(0, 4)}>
                    {(row, rowIndex) => (
                      <tr class={rowIndex() === 0 ? 'is-header' : undefined}>
                        <For each={row.slice(0, 3)}>{(cell) => <td>{cell || '—'}</td>}</For>
                      </tr>
                    )}
                  </For>
                </tbody>
              </table>
            </div>
          </Match>

          <Match when={preview()?.previewKind === 'docx' && preview()?.docx?.paragraphs.length}>
            <div class="library-grid-doc-sheet" aria-hidden="true">
              <div class="library-grid-doc-heading">{preview()!.docx!.paragraphs[0]}</div>
              <div class="library-grid-doc-lines">
                <For each={preview()!.docx!.paragraphs.slice(1, 5)}>{(para) => <p>{para}</p>}</For>
              </div>
            </div>
          </Match>

          <Match when={preview()?.previewKind === 'pptx' && preview()?.pptx?.slides.length}>
            <div class="library-grid-doc-sheet" aria-hidden="true">
              <div class="library-grid-doc-heading">{preview()!.pptx!.slides[0]?.title || props.item.name}</div>
              <div class="library-grid-doc-lines">
                <For each={preview()!.pptx!.slides[0]?.lines.slice(0, 4) ?? []}>{(line) => <p>{line}</p>}</For>
              </div>
            </div>
          </Match>
        </Switch>
      </div>
      <div class="library-grid-body">
        <span class="library-grid-name">{props.item.name}</span>
        <div class="library-grid-sub">
          <span>{props.item.provenance.sourceName}</span>
          <span>{formatLibraryBytes(props.item.bytes)}</span>
        </div>
      </div>
    </button>
  );
}
