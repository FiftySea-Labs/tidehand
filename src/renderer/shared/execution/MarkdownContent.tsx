import {
  COLLAPSED_CODE_LINES,
  LONG_CODE_LINES,
  pruneStreamingTrail,
  repairMermaidSource,
  STREAM_REVEAL_DEFAULTS,
  type StreamingRevealChunk,
} from '@tidehand/composer-kit';
import { createEffect, createMemo, createSignal, For, Match, onCleanup, Show, Switch, untrack } from 'solid-js';
import 'katex/dist/katex.min.css';
import remend from 'remend';
import { highlightHTML } from '@speed-highlight/core';
import type { ShjLanguage } from '@speed-highlight/core';
import type { ObjectRef } from '../../../shared/host';
import { invoke } from '../../app/host';
import { go, normalizeDesktopNavigationTarget } from '../../app/navigation';
import { useRemoteContext } from '../../app/remote-context';
import { usePreferences } from '../../i18n/preferences';
import { useResolvedTheme } from '../../theme/context';
import { IconButton, Modal } from '../../ui/components';
import { createSelectionSafeCommitter, shouldDeferStreamingCodeHighlight } from './code-highlight-policy';
import { Icon } from '../../ui/icons';
import { parseInlineChartSpec } from '../../../shared/inline-chart';
import { parseA2uiText, type A2uiUserAction, type MessageCardActionMeta } from './a2ui';
import { A2uiCard } from './A2uiCard';
import { HtmlArtifactFrame } from './HtmlArtifactFrame';
import { InlineChartBlock } from './InlineChartBlock';
import { MarkdownTableBlock } from './MarkdownTableBlock';
import { createStreamingReveal } from './createStreamingReveal';
import { ensureLinkFaviconListeners } from './link-favicon-runtime';
import {
  annotateStreamingTailHtml,
  extractHtmlVisibleUnits,
  type ProseBlock,
  reconcileProseBlocks,
  splitProseBlocks,
} from './markdown-blocks';
import {
  type ContentSegment,
  createMarkdownParser,
  getMarkdownCacheStats,
  lruGet,
  lruSet,
  reconcileSegments,
  renderInlineCellHtml,
  renderProseHtml,
  resetMarkdownParserCacheStats,
  safeHref,
  splitMarkdownSegments,
} from './markdown-parser';

import {
  cleanupOrphanMermaidErrorNode,
  computeClampedMermaidPngCanvas,
  rasterizeMermaidSvgToPngBlob,
} from './mermaid-export';

export { cleanupOrphanMermaidErrorNode, computeClampedMermaidPngCanvas, createMarkdownParser, getMarkdownCacheStats };

const LONG_MESSAGE_COLLAPSE_CHARS = 20_000;
const LONG_MESSAGE_PREVIEW_CHARS = 3_000;
const STREAMING_REMEND_OPTIONS = {
  inlineKatex: false,
  katex: true,
  images: false,
  linkMode: 'text-only' as const,
};

const SUPPORTED_HIGHLIGHT_LANGS = new Set<string>([
  'bash',
  'c',
  'css',
  'diff',
  'docker',
  'go',
  'html',
  'http',
  'ini',
  'java',
  'js',
  'json',
  'md',
  'py',
  'regex',
  'rs',
  'sql',
  'toml',
  'ts',
  'xml',
  'yaml',
]);

const LANG_ALIASES: Record<string, string> = {
  javascript: 'js',
  jsx: 'js',
  mjs: 'js',
  cjs: 'js',
  typescript: 'ts',
  tsx: 'ts',
  mts: 'ts',
  cts: 'ts',
  python: 'py',
  py3: 'py',
  sh: 'bash',
  shell: 'bash',
  zsh: 'bash',
  fish: 'bash',
  powershell: 'bash',
  ps1: 'bash',
  rust: 'rs',
  markdown: 'md',
  mdx: 'md',
  yml: 'yaml',
  dockerfile: 'docker',
  patch: 'diff',
  cpp: 'c',
  'c++': 'c',
  cc: 'c',
  cxx: 'c',
  h: 'c',
  hpp: 'c',
  objc: 'c',
  csharp: 'java',
  cs: 'java',
  kotlin: 'java',
  kt: 'java',
  swift: 'ts',
  scala: 'java',
  jsonc: 'json',
  json5: 'json',
  scss: 'css',
  sass: 'css',
  less: 'css',
  vue: 'html',
  svelte: 'html',
  astro: 'html',
  svg: 'xml',
  env: 'ini',
  dotenv: 'ini',
  conf: 'ini',
  properties: 'ini',
  sqlite: 'sql',
  postgres: 'sql',
  postgresql: 'sql',
  mysql: 'sql',
};

const HIGHLIGHT_CACHE_LIMIT = 512;
const codeHighlightCache = new Map<string, string>();

export function resetMarkdownCacheStats(): void {
  resetMarkdownParserCacheStats();
  codeHighlightCache.clear();
}

function lookupCachedHighlight(lang: string, code: string): string | undefined {
  const mapped = LANG_ALIASES[lang] ?? lang;
  if (!mapped || !SUPPORTED_HIGHLIGHT_LANGS.has(mapped) || code.length > 60_000) {
    return undefined;
  }
  return lruGet(codeHighlightCache, `${mapped}\u0000${code}`);
}

function isDesktopReducedMotion(): boolean {
  if (typeof document !== 'undefined' && document.documentElement.dataset.motion === 'reduce') {
    return true;
  }
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    try {
      return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    } catch {
      return false;
    }
  }
  return false;
}

function escapeCodeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

const STREAM_CODE_HIGHLIGHT_THROTTLE_MS = 120;

function CodeBlockView(props: {
  lang: string;
  code: string;
  streaming?: boolean;
  isStreamingTail?: boolean;
  entering?: boolean;
}) {
  const { t } = usePreferences();
  const [copied, setCopied] = createSignal(false);
  const [entering, setEntering] = createSignal(untrack(() => Boolean(props.entering) && !isDesktopReducedMotion()));
  // Keep code blocks that finished streaming expanded so they never snap shut at turn end.
  const [expanded, setExpanded] = createSignal(untrack(() => Boolean(props.streaming)));
  const [asyncHighlight, setAsyncHighlight] = createSignal<{ lang: string; code: string; html: string }>();
  let preRef: HTMLPreElement | undefined;
  const highlightCommitter = createSelectionSafeCommitter<{ lang: string; code: string; html: string }>(
    () => preRef,
    (result) => setAsyncHighlight(result),
  );
  onCleanup(() => highlightCommitter.dispose());

  createEffect(
    () => Boolean(props.streaming),
    (isStreaming) => {
      if (isStreaming) setExpanded(true);
    },
  );

  const codeLines = createMemo(() => (props.code ? props.code.split('\n') : []));
  const lineCount = () => codeLines().length;
  const isCollapsible = () => !props.streaming && lineCount() > LONG_CODE_LINES;
  const isCollapsed = () => isCollapsible() && !expanded();
  const visibleCode = createMemo(() =>
    isCollapsed() ? codeLines().slice(0, COLLAPSED_CODE_LINES).join('\n') : props.code,
  );
  const mappedLang = createMemo(() => LANG_ALIASES[props.lang] ?? props.lang);
  const highlighted = createMemo(() => {
    const code = visibleCode();
    const mapped = mappedLang();
    if (!props.streaming) {
      const syncCached = lookupCachedHighlight(props.lang, code);
      if (syncCached !== undefined) return syncCached;
    }
    const latest = asyncHighlight();
    if (!latest || latest.lang !== mapped) return undefined;
    if (latest.code === code) return latest.html;
    // During active streaming, preserve the last highlighted prefix and append newly arrived
    // characters escaped so syntax colors never flash back to monochrome between throttled passes.
    if (props.streaming && code.startsWith(latest.code)) {
      return `${latest.html}${escapeCodeHtml(code.slice(latest.code.length))}`;
    }
    return undefined;
  });

  let streamHighlightTimer: ReturnType<typeof setTimeout> | undefined;
  let lastStreamHighlightAt = 0;
  let highlightRunToken = 0;

  onCleanup(() => {
    highlightRunToken += 1;
    if (streamHighlightTimer !== undefined) {
      clearTimeout(streamHighlightTimer);
      streamHighlightTimer = undefined;
    }
  });

  createEffect(
    () => ({
      code: visibleCode(),
      lang: props.lang,
      streaming: Boolean(props.streaming),
      isStreamingTail: Boolean(props.isStreamingTail),
      lines: lineCount(),
    }),
    ({ code, lang, streaming, isStreamingTail, lines }) => {
      const mapped = LANG_ALIASES[lang] ?? lang;
      if (!mapped || !SUPPORTED_HIGHLIGHT_LANGS.has(mapped) || code.length > 60_000) {
        return;
      }
      if (
        shouldDeferStreamingCodeHighlight({ streaming, isStreamingTail, codeLength: code.length, lineCount: lines })
      ) {
        if (streamHighlightTimer !== undefined) {
          clearTimeout(streamHighlightTimer);
          streamHighlightTimer = undefined;
        }
        return;
      }
      const cacheKey = `${mapped}\u0000${code}`;
      if (!streaming && lruGet(codeHighlightCache, cacheKey) !== undefined) {
        return;
      }

      const runHighlight = (persistToCache: boolean) => {
        const token = ++highlightRunToken;
        if (streaming) lastStreamHighlightAt = performance.now();
        void highlightHTML(code, mapped as ShjLanguage)
          .then((html: string) => {
            if (persistToCache) {
              lruSet(codeHighlightCache, cacheKey, html, HIGHLIGHT_CACHE_LIMIT);
            }
            if (token === highlightRunToken) {
              highlightCommitter.commit({ lang: mapped, code, html });
            }
          })
          .catch(() => {
            // Plain unhighlighted fallback remains visible if syntax highlighting fails.
          });
      };

      if (!streaming) {
        if (streamHighlightTimer !== undefined) {
          clearTimeout(streamHighlightTimer);
          streamHighlightTimer = undefined;
        }
        runHighlight(true);
        return;
      }

      // Stream mode: throttle highlighting to ~120ms and avoid polluting the global LRU cache.
      const elapsed = performance.now() - lastStreamHighlightAt;
      if (lastStreamHighlightAt === 0 || elapsed >= STREAM_CODE_HIGHLIGHT_THROTTLE_MS) {
        if (streamHighlightTimer !== undefined) {
          clearTimeout(streamHighlightTimer);
          streamHighlightTimer = undefined;
        }
        runHighlight(false);
        return;
      }
      if (streamHighlightTimer !== undefined) {
        clearTimeout(streamHighlightTimer);
      }
      streamHighlightTimer = setTimeout(() => {
        streamHighlightTimer = undefined;
        runHighlight(false);
      }, STREAM_CODE_HIGHLIGHT_THROTTLE_MS - elapsed);
    },
  );

  async function copyCode() {
    try {
      await navigator.clipboard.writeText(props.code);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // Clipboard write may fail if document loses focus.
    }
  }

  return (
    <div
      class={['md-code-block', { 'is-collapsed': isCollapsed(), 'is-stream-entering': entering() }]}
      onAnimationEnd={(e) => {
        if (e.target === e.currentTarget && e.animationName === 'thStreamBlockIn') setEntering(false);
      }}
    >
      <div class="md-code-head">
        <span class="md-code-lang">
          {props.lang || 'text'}
          <Show when={lineCount() > 1}>
            <span class="md-code-lines">
              {' '}
              · {lineCount()} {t('desktop.execution.lines')}
            </span>
          </Show>
          <Show when={props.isStreamingTail}>
            <span class="th-stream-tail-dot is-header-dot" aria-hidden="true" />
          </Show>
        </span>
        <button type="button" class="md-code-copy" onClick={() => void copyCode()}>
          <Icon name={copied() ? 'check' : 'copy'} />
          <span>{copied() ? t('common.action.copied') : t('common.action.copy')}</span>
        </button>
      </div>
      <pre class="md-code-pre" ref={preRef}>
        <Show when={highlighted()} fallback={<code>{visibleCode()}</code>}>
          {(html) => <code class="shj-code" innerHTML={html()} />}
        </Show>
      </pre>
      <Show when={isCollapsible()}>
        <button type="button" class="md-code-fold-btn" onClick={() => setExpanded((v) => !v)}>
          <span>
            {expanded()
              ? t('common.longMsg.collapseCode')
              : t('common.longMsg.showMoreCode', { lines: lineCount() - COLLAPSED_CODE_LINES })}
          </span>
          <Icon name={expanded() ? 'up' : 'down'} />
        </button>
      </Show>
    </div>
  );
}

let mermaidSeq = 0;
const mermaidCache = new Map<string, string>();
const MERMAID_CACHE_LIMIT = 80;

function MermaidBlockView(props: { code: string; streaming?: boolean }) {
  const { t } = usePreferences();
  const { scheme, tokens, themeSignature } = useResolvedTheme();
  const [mode, setMode] = createSignal<'preview' | 'code'>('preview');
  const [svg, setSvg] = createSignal<string>();
  const [error, setError] = createSignal<string>();
  const [zoomOpen, setZoomOpen] = createSignal(false);
  const [copied, setCopied] = createSignal(false);
  const [copiedPng, setCopiedPng] = createSignal(false);

  createEffect(
    () => ({ code: props.code.trim(), sig: themeSignature(), streaming: props.streaming }),
    ({ code, sig, streaming }) => {
      if (!code || streaming) return;
      const cacheKey = `${sig}\n${code}`;
      const cached = mermaidCache.get(cacheKey);
      if (cached) {
        setSvg(cached);
        setError(undefined);
        return;
      }
      let cancelled = false;
      const currentTokens = tokens();
      const isDark = scheme() === 'dark';
      void import('mermaid')
        .then(async ({ default: mermaid }) => {
          mermaid.initialize({
            startOnLoad: false,
            securityLevel: 'strict',
            suppressErrorRendering: true,
            theme: 'base',
            themeVariables: {
              darkMode: isDark,
              background: currentTokens['--surface'],
              mainBkg: currentTokens['--quiet'],
              primaryColor: currentTokens['--quiet'],
              primaryTextColor: currentTokens['--text'],
              primaryBorderColor: currentTokens['--field-line'],
              secondaryColor: currentTokens['--sidebar'],
              secondaryTextColor: currentTokens['--text'],
              tertiaryColor: currentTokens['--inspector'],
              lineColor: currentTokens['--muted'],
              textColor: currentTokens['--text'],
              nodeBorder: currentTokens['--field-line'],
              clusterBkg: currentTokens['--sidebar'],
              clusterBorder: currentTokens['--field-line'],
              edgeLabelBackground: currentTokens['--surface'],
              fontFamily: currentTokens['--font-sans'],
            },
            fontFamily: currentTokens['--font-sans'],
          });

          const attemptRender = async (source: string): Promise<{ svg: string }> => {
            const renderId = `tidehand-mmd-${++mermaidSeq}`;
            try {
              return await mermaid.render(renderId, source);
            } catch (err) {
              cleanupOrphanMermaidErrorNode(renderId);
              throw err;
            }
          };

          let result: { svg: string };
          try {
            result = await attemptRender(code);
          } catch (firstErr) {
            const repaired = repairMermaidSource(code);
            if (!repaired.changed || !repaired.repaired.trim()) throw firstErr;
            result = await attemptRender(repaired.repaired);
          }

          if (mermaidCache.size >= MERMAID_CACHE_LIMIT) {
            const oldest = mermaidCache.keys().next();
            if (!oldest.done) mermaidCache.delete(oldest.value);
          }
          mermaidCache.set(cacheKey, result.svg);
          if (!cancelled) {
            setSvg(result.svg);
            setError(undefined);
          }
        })
        .catch((err) => {
          if (!cancelled) {
            setSvg(undefined);
            setError(err instanceof Error ? err.message : 'Diagram render failed');
          }
        });
      return () => {
        cancelled = true;
      };
    },
  );

  async function copySource() {
    try {
      await navigator.clipboard.writeText(props.code);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // Ignore clipboard failures.
    }
  }

  async function exportOrCopyPng() {
    const markup = svg();
    if (!markup) return;
    try {
      const bg = tokens()['--surface'];
      const blob = await rasterizeMermaidSvgToPngBlob(markup, bg);
      if (!blob) return;
      if (typeof ClipboardItem !== 'undefined' && navigator.clipboard?.write) {
        try {
          await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
          setCopiedPng(true);
          setTimeout(() => setCopiedPng(false), 1500);
          return;
        } catch {
          // Fall back to PNG file download when image clipboard write is unavailable.
        }
      }
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'mermaid-diagram.png';
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1_000);
      setCopiedPng(true);
      setTimeout(() => setCopiedPng(false), 1500);
    } catch {
      // Best-effort PNG export.
    }
  }

  return (
    <div class="md-mermaid-block">
      <div class="md-code-head">
        <span class="md-code-lang">mermaid</span>
        <div class="md-mermaid-actions">
          <button
            type="button"
            class="md-code-copy"
            aria-pressed={mode() === 'preview' ? 'true' : 'false'}
            onClick={() => setMode('preview')}
          >
            <span>{t('common.action.preview')}</span>
          </button>
          <button
            type="button"
            class="md-code-copy"
            aria-pressed={mode() === 'code' ? 'true' : 'false'}
            onClick={() => setMode('code')}
          >
            <span>{t('desktop.execution.code')}</span>
          </button>
          <Show when={svg() && mode() === 'preview'}>
            <IconButton icon="eye" label={t('desktop.execution.zoomDiagram')} onClick={() => setZoomOpen(true)} />
            <button
              type="button"
              class="md-code-copy"
              title={t('desktop.execution.copyDiagramPng')}
              onClick={() => void exportOrCopyPng()}
            >
              <Icon name={copiedPng() ? 'check' : 'download'} />
              <span>{copiedPng() ? t('common.action.copied') : t('desktop.execution.copyPng')}</span>
            </button>
          </Show>
          <button type="button" class="md-code-copy" onClick={() => void copySource()}>
            <Icon name={copied() ? 'check' : 'copy'} />
            <span>{copied() ? t('common.action.copied') : t('common.action.copy')}</span>
          </button>
        </div>
      </div>
      <Show
        when={mode() === 'preview' && !props.streaming}
        fallback={
          <pre class="md-code-pre">
            <code>{props.code}</code>
          </pre>
        }
      >
        <Show
          when={svg()}
          fallback={
            <div class="md-mermaid-fallback">
              <Show when={error()} fallback={<span class="muted">{t('desktop.execution.renderingDiagram')}</span>}>
                {(msg) => <span class="muted">{msg()}</span>}
              </Show>
              <pre class="md-code-pre">
                <code>{props.code}</code>
              </pre>
            </div>
          }
        >
          {(diagram) => (
            <div
              class="md-mermaid-canvas"
              role="button"
              tabindex={0}
              aria-label={t('desktop.execution.zoomDiagram')}
              onClick={() => setZoomOpen(true)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  setZoomOpen(true);
                }
              }}
              innerHTML={diagram()}
            />
          )}
        </Show>
      </Show>
      <Show when={zoomOpen() && svg()}>
        <Modal title="Mermaid" class="modal-wide" onClose={() => setZoomOpen(false)}>
          <div class="md-mermaid-zoom" innerHTML={svg()!} />
        </Modal>
      </Show>
    </div>
  );
}

const STREAM_TAIL_FADE_MS = 220;
const STREAM_DOT_EXIT_MS = 140;

function MarkdownProseBlockItem(props: {
  text: string;
  isTailBlock: boolean;
  revealing: boolean;
  allowWordTrail: boolean;
  dotState: 'live' | 'exiting' | 'hidden';
  allowRemoteImages: boolean;
  loadImageLabel: string;
  enablePdfCitations?: boolean;
  interactiveTaskCheckboxes?: boolean;
  animateEnter: boolean;
}) {
  const [entering, setEntering] = createSignal(untrack(() => props.animateEnter && !isDesktopReducedMotion()));
  const [pruneTick, setPruneTick] = createSignal(0);
  let prevVisibleUnits: string[] | null = null;
  let visibleTrail: StreamingRevealChunk[] = [];
  let nextVisChunkId = 1;
  let visPruneTimer: ReturnType<typeof setTimeout> | undefined;

  const clearVisPruneTimer = () => {
    if (visPruneTimer !== undefined) {
      clearTimeout(visPruneTimer);
      visPruneTimer = undefined;
    }
  };

  const scheduleVisPrune = (now: number) => {
    clearVisPruneTimer();
    if (visibleTrail.length === 0) return;
    const oldest = visibleTrail[0]!;
    const remaining = Math.max(16, STREAM_TAIL_FADE_MS - (now - oldest.revealedAt) + 12);
    visPruneTimer = setTimeout(() => {
      visPruneTimer = undefined;
      setPruneTick((v) => v + 1);
    }, remaining);
  };

  onCleanup(() => clearVisPruneTimer());

  const blockHtml = createMemo(() => {
    pruneTick();
    const isActiveTail = props.isTailBlock && (props.revealing || props.dotState !== 'hidden');
    const source = props.isTailBlock && props.revealing ? remend(props.text, STREAMING_REMEND_OPTIONS) : props.text;
    const baseHtml = renderProseHtml(
      source,
      props.allowRemoteImages,
      props.loadImageLabel,
      Boolean(props.enablePdfCitations),
      Boolean(props.interactiveTaskCheckboxes),
      !(isActiveTail && props.revealing),
    );
    if (!isActiveTail) {
      prevVisibleUnits = null;
      visibleTrail = [];
      clearVisPruneTimer();
      return baseHtml;
    }

    const now = performance.now();
    visibleTrail = pruneStreamingTrail(visibleTrail, now, STREAM_TAIL_FADE_MS);

    if (props.allowWordTrail && !isDesktopReducedMotion()) {
      const nextUnits = extractHtmlVisibleUnits(baseHtml);
      if (prevVisibleUnits === null) {
        // First mount of this tail block: `.is-stream-entering` handles initial entrance if newly added,
        // while switched-in long sessions stay settled with zero replay flash.
        prevVisibleUnits = nextUnits;
      } else {
        let common = 0;
        const minLen = Math.min(prevVisibleUnits.length, nextUnits.length);
        while (common < minLen && prevVisibleUnits[common] === nextUnits[common]) {
          common += 1;
        }
        if (nextUnits.length > prevVisibleUnits.length && common === prevVisibleUnits.length) {
          const delta = nextUnits.length - prevVisibleUnits.length;
          visibleTrail = pruneStreamingTrail(
            [...visibleTrail, { id: nextVisChunkId++, length: delta, revealedAt: now }],
            now,
            STREAM_TAIL_FADE_MS,
          );
        } else if (nextUnits.length < prevVisibleUnits.length) {
          visibleTrail = [];
        } else if (nextUnits.length > common && common < prevVisibleUnits.length) {
          // Only animate the genuinely newly appended delta past the previous length; never re-fade settled prefix.
          const delta = Math.max(0, nextUnits.length - prevVisibleUnits.length);
          if (delta > 0) {
            visibleTrail = pruneStreamingTrail(
              [...visibleTrail, { id: nextVisChunkId++, length: delta, revealedAt: now }],
              now,
              STREAM_TAIL_FADE_MS,
            );
          }
        }
        prevVisibleUnits = nextUnits;
      }
      if (visibleTrail.length > 0) {
        scheduleVisPrune(now);
      } else {
        clearVisPruneTimer();
      }
    } else {
      visibleTrail = [];
      clearVisPruneTimer();
    }

    return annotateStreamingTailHtml(baseHtml, visibleTrail, now, {
      fadeMs: STREAM_TAIL_FADE_MS,
      dotState: props.dotState,
    });
  });

  return (
    <div
      class={['md-prose-block', { 'is-stream-entering': entering() }]}
      onAnimationEnd={(e) => {
        if (e.target === e.currentTarget && e.animationName === 'thStreamReveal') setEntering(false);
      }}
      innerHTML={blockHtml()}
    />
  );
}

function MarkdownProseSegment(props: {
  segKey: string;
  text: string;
  isTailSegment: boolean;
  revealing: boolean;
  allowWordTrail: boolean;
  dotState: 'live' | 'exiting' | 'hidden';
  allowRemoteImages: boolean;
  loadImageLabel: string;
  enablePdfCitations?: boolean;
  interactiveTaskCheckboxes?: boolean;
  segmentEnteredLive: boolean;
  onClick: (event: MouseEvent) => void;
  onKeyDown: (event: KeyboardEvent) => void;
}) {
  const blocks = createMemo<ProseBlock[]>((prev) =>
    reconcileProseBlocks(prev, splitProseBlocks(props.text, props.segKey)),
  );
  // Track initial block count on mount so historical messages never play block entrance animations.
  const initialBlockCount = untrack(() => (props.segmentEnteredLive ? 0 : blocks().length));

  return (
    <div
      class={['md-prose', { 'is-streaming-tail': props.isTailSegment && props.revealing }]}
      onClick={props.onClick}
      onKeyDown={props.onKeyDown}
    >
      <For each={blocks()} keyed={(block) => block.key}>
        {(blockAccessor, blockIdx) => (
          <MarkdownProseBlockItem
            text={blockAccessor().text}
            isTailBlock={props.isTailSegment && blockIdx() === blocks().length - 1}
            revealing={props.revealing}
            allowWordTrail={props.allowWordTrail && props.isTailSegment && blockIdx() === blocks().length - 1}
            dotState={props.isTailSegment && blockIdx() === blocks().length - 1 ? props.dotState : 'hidden'}
            allowRemoteImages={props.allowRemoteImages}
            loadImageLabel={props.loadImageLabel}
            enablePdfCitations={props.enablePdfCitations}
            interactiveTaskCheckboxes={props.interactiveTaskCheckboxes}
            animateEnter={Boolean(props.revealing && blockIdx() >= initialBlockCount)}
          />
        )}
      </For>
    </div>
  );
}

/**
 * Streaming-safe rich Markdown renderer supporting GFM tables, CJK typography,
 * syntax-highlighted code blocks, currency-safe KaTeX math, and interactive Mermaid diagrams.
 */
export function MarkdownContent(props: {
  text: string;
  streaming?: boolean;
  disabled?: boolean;
  scopeKey?: string;
  workspaceOwner?: ObjectRef;
  onA2uiAction?: (
    action: A2uiUserAction,
    summary: string,
    blockId: string,
    cardAction?: MessageCardActionMeta,
    displayText?: string,
  ) => void | Promise<void>;
  onArtifactMessage?: (text: string) => void;
  onArtifactDraft?: (text: string) => void;
  onNotice?: (text: string) => void;
  onOpenPdfCitation?: (cite: { fileName?: string; page: number; endPage?: number }) => void;
  interactiveTaskCheckboxes?: boolean;
  resolveLocalImageUrl?: (imgPath: string) => Promise<{ url: string; name: string } | null>;
  onOpenImageLightbox?: (url: string, alt: string) => void;
}) {
  const { remoteChatContentEnabled, t } = usePreferences();
  ensureLinkFaviconListeners();
  const remote = useRemoteContext();
  const reveal = createStreamingReveal({
    text: () => props.text,
    streaming: () => Boolean(props.streaming),
    fadeMs: STREAM_TAIL_FADE_MS,
  });
  let currentDotState: 'live' | 'exiting' | 'hidden' = untrack(() => (props.streaming ? 'live' : 'hidden'));
  const [tailDotState, setTailDotState] = createSignal<'live' | 'exiting' | 'hidden'>(currentDotState);
  let dotExitTimer: ReturnType<typeof setTimeout> | undefined;
  createEffect(
    () => reveal.revealing(),
    (isRevealing) => {
      if (dotExitTimer !== undefined) {
        clearTimeout(dotExitTimer);
        dotExitTimer = undefined;
      }
      if (isRevealing) {
        currentDotState = 'live';
        setTailDotState('live');
        return;
      }
      if (currentDotState === 'live') {
        currentDotState = 'exiting';
        setTailDotState('exiting');
        dotExitTimer = setTimeout(() => {
          dotExitTimer = undefined;
          currentDotState = 'hidden';
          setTailDotState('hidden');
        }, STREAM_DOT_EXIT_MS);
      }
    },
  );
  onCleanup(() => {
    if (dotExitTimer !== undefined) clearTimeout(dotExitTimer);
  });

  // Auto-keep replies that were actively streamed expanded so crossing 20k chars never snaps shut on settle.
  const [expandedLong, setExpandedLong] = createSignal(untrack(() => Boolean(props.streaming)));
  createEffect(
    () => Boolean(props.streaming),
    (isStreaming) => {
      if (isStreaming) setExpandedLong(true);
    },
  );
  let rootRef: HTMLDivElement | undefined;
  const isVeryLong = () => !reveal.revealing() && reveal.text().length > LONG_MESSAGE_COLLAPSE_CHARS && !expandedLong();
  const visibleText = () =>
    isVeryLong() ? reveal.text().slice(0, LONG_MESSAGE_PREVIEW_CHARS) + '\n\n…' : reveal.text();
  const segments = createMemo<ContentSegment[]>((prev) =>
    reconcileSegments(prev, splitMarkdownSegments(visibleText())),
  );
  const initialSegmentCount = untrack(() => (props.streaming && reveal.text().length <= 240 ? 0 : segments().length));

  // Hydrate workspace/project-relative Markdown image slots (`![alt](local.png)`) via `tidehand-preview://`.
  createEffect(
    () => ({
      owner: props.workspaceOwner,
      customResolver: props.resolveLocalImageUrl,
      text: visibleText(),
      streaming: props.streaming,
      isRemote: remote.isRemote(),
    }),
    ({ owner, customResolver, streaming, isRemote }) => {
      if (streaming || !rootRef) return;
      if (!customResolver && (!owner || owner.kind !== 'bot')) return;
      const slots = Array.from(rootRef.querySelectorAll<HTMLElement>('.local-img-slot[data-local-img-path]'));
      if (slots.length === 0) return;
      let cancelled = false;
      for (const slot of slots) {
        if (slot.dataset.localImgHydrated === '1') continue;
        const imgPath = slot.dataset.localImgPath;
        if (!imgPath) continue;
        slot.dataset.localImgHydrated = '1';
        const resolveUrl = async (): Promise<{ url: string; name: string } | null> => {
          if (customResolver) {
            return customResolver(imgPath);
          }
          if (!owner) return null;
          if (isRemote) {
            const fetched = await invoke<{ name: string; mimeType: string; base64: string }>(
              'remote.workspaceReadImage',
              { botId: owner.id, relativePath: imgPath },
            );
            const registered = await invoke<{ url: string }>('previewProtocol.registerDataUrl', {
              dataUrl: `data:${fetched.mimeType};base64,${fetched.base64}`,
              name: fetched.name,
            });
            return { url: registered.url, name: fetched.name };
          }
          return invoke<{ url: string; name: string }>('previewProtocol.registerWorkspaceImage', {
            owner,
            path: imgPath,
          });
        };
        void resolveUrl()
          .then((res) => {
            if (cancelled || !slot.isConnected) return;
            if (!res?.url) {
              slot.classList.add('is-missing');
              return;
            }
            const img = document.createElement('img');
            img.src = res.url;
            img.alt = slot.dataset.localImgAlt ?? res.name;
            img.loading = 'lazy';
            img.decoding = 'async';
            img.className = 'md-local-img';
            if (props.onOpenImageLightbox) {
              img.style.cursor = 'zoom-in';
              img.addEventListener('click', (e) => {
                e.preventDefault();
                e.stopPropagation();
                props.onOpenImageLightbox?.(res.url, img.alt);
              });
            }
            img.onerror = () => {
              const fallback = document.createElement('span');
              fallback.className = 'local-img-slot is-missing';
              fallback.textContent = slot.dataset.localImgAlt || res.name;
              img.replaceWith(fallback);
            };
            slot.replaceWith(img);
          })
          .catch(() => {
            if (!cancelled && slot.isConnected) {
              slot.classList.add('is-missing');
            }
          });
      }
      return () => {
        cancelled = true;
      };
    },
  );

  function copyLocalLinkPath(path: string) {
    if (!path) return;
    void navigator.clipboard
      ?.writeText(path)
      .then(() => {
        props.onNotice?.(t('common.action.copied'));
      })
      .catch(() => {});
  }

  function navigateInternalRoute(internalRoute: string) {
    const flowRunMatch = /^flows\/[^/]+\/runs\/([^/]+)$/.exec(internalRoute);
    const desktopCandidate = flowRunMatch ? `runs/${flowRunMatch[1]}` : internalRoute;
    const normalized = normalizeDesktopNavigationTarget(desktopCandidate);
    if (normalized) go(normalized);
  }

  function openPdfCitationElement(el: HTMLElement | null): boolean {
    if (!el || !props.onOpenPdfCitation) return false;
    const rawPage = el.dataset.pdfCitePage;
    if (!rawPage) return false;
    const page = Number.parseInt(rawPage, 10);
    if (!Number.isInteger(page) || page < 1) return false;
    const rawEnd = el.dataset.pdfCiteEndPage;
    const endPage = rawEnd ? Number.parseInt(rawEnd, 10) : undefined;
    const fileName = el.dataset.pdfCiteFile?.trim() || undefined;
    props.onOpenPdfCitation({
      ...(fileName ? { fileName } : {}),
      page,
      ...(endPage && Number.isInteger(endPage) && endPage >= page ? { endPage } : {}),
    });
    return true;
  }

  function handleProseClick(event: MouseEvent) {
    const target = event.target as HTMLElement | null;
    const pdfCiteEl = target?.closest<HTMLElement>('[data-pdf-cite-page]');
    if (pdfCiteEl && openPdfCitationElement(pdfCiteEl)) {
      event.preventDefault();
      return;
    }
    const internalEl = target?.closest<HTMLElement>('[data-internal-route]');
    if (internalEl?.dataset.internalRoute) {
      event.preventDefault();
      navigateInternalRoute(internalEl.dataset.internalRoute);
      return;
    }
    const anchor = target?.closest<HTMLAnchorElement>('a[href]');
    if (anchor) {
      const safeUrl = safeHref(anchor.getAttribute('href'));
      event.preventDefault();
      if (!safeUrl) return;
      // Route ordinary https/http/mailto links through window.open so Electron's
      // setWindowOpenHandler opens them safely via shell.openExternal (leaving
      // IPC `links.open` strictly restricted to pending OAuth/MCP login URLs).
      window.open(safeUrl, '_blank', 'noopener,noreferrer');
      return;
    }
    const localChip = target?.closest<HTMLElement>('[data-copy-path]');
    if (localChip?.dataset.copyPath) {
      event.preventDefault();
      copyLocalLinkPath(localChip.dataset.copyPath);
      return;
    }
    const btn = target?.closest<HTMLButtonElement>('[data-remote-img-load="1"]');
    if (!btn) return;
    const gate = btn.closest<HTMLElement>('[data-remote-img-src]');
    const src = gate?.dataset.remoteImgSrc;
    if (!gate || !src) return;
    const img = document.createElement('img');
    img.src = src;
    img.alt = gate.dataset.remoteImgAlt ?? '';
    img.loading = 'lazy';
    img.decoding = 'async';
    img.className = 'a2ui-image';
    gate.replaceWith(img);
  }

  function handleProseKeyDown(event: KeyboardEvent) {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    const target = event.target as HTMLElement | null;
    const pdfCiteEl = target?.closest<HTMLElement>('[data-pdf-cite-page]');
    if (pdfCiteEl && openPdfCitationElement(pdfCiteEl)) {
      event.preventDefault();
      return;
    }
    const internalEl = target?.closest<HTMLElement>('[data-internal-route]');
    if (internalEl?.dataset.internalRoute) {
      event.preventDefault();
      navigateInternalRoute(internalEl.dataset.internalRoute);
      return;
    }
    const localChip = target?.closest<HTMLElement>('[data-copy-path]');
    if (localChip?.dataset.copyPath) {
      event.preventDefault();
      copyLocalLinkPath(localChip.dataset.copyPath);
    }
  }

  return (
    <div ref={rootRef} class={['md-content', { 'is-streaming': reveal.revealing() }]}>
      <For each={segments()} keyed={(seg) => seg.key}>
        {(segAccessor, segIndex) => (
          <Switch>
            <Match when={segAccessor().kind === 'markdown'}>
              <MarkdownProseSegment
                segKey={segAccessor().key}
                text={
                  segAccessor().kind === 'markdown'
                    ? (segAccessor() as Extract<ContentSegment, { kind: 'markdown' }>).text
                    : ''
                }
                isTailSegment={segIndex() === segments().length - 1}
                revealing={reveal.revealing()}
                allowWordTrail={
                  reveal.revealing() && reveal.text().length <= STREAM_REVEAL_DEFAULTS.wordFadeDisableLength
                }
                dotState={segIndex() === segments().length - 1 ? tailDotState() : 'hidden'}
                allowRemoteImages={remoteChatContentEnabled()}
                loadImageLabel={t('desktop.execution.loadImage')}
                enablePdfCitations={Boolean(props.onOpenPdfCitation)}
                interactiveTaskCheckboxes={Boolean(props.interactiveTaskCheckboxes)}
                segmentEnteredLive={Boolean(reveal.revealing() && segIndex() >= initialSegmentCount)}
                onClick={handleProseClick}
                onKeyDown={handleProseKeyDown}
              />
            </Match>
            <Match when={segAccessor().kind === 'table'}>
              <MarkdownTableBlock
                raw={
                  segAccessor().kind === 'table'
                    ? (segAccessor() as Extract<ContentSegment, { kind: 'table' }>).raw
                    : ''
                }
                headers={
                  segAccessor().kind === 'table'
                    ? (segAccessor() as Extract<ContentSegment, { kind: 'table' }>).headers
                    : []
                }
                rows={
                  segAccessor().kind === 'table'
                    ? (segAccessor() as Extract<ContentSegment, { kind: 'table' }>).rows
                    : []
                }
                align={
                  segAccessor().kind === 'table'
                    ? (segAccessor() as Extract<ContentSegment, { kind: 'table' }>).align
                    : []
                }
                renderCellHtml={(cellText) =>
                  renderInlineCellHtml(
                    cellText,
                    remoteChatContentEnabled(),
                    t('desktop.execution.loadImage'),
                    Boolean(props.onOpenPdfCitation),
                    !(reveal.revealing() && segIndex() === segments().length - 1),
                  )
                }
                onProseClick={handleProseClick}
                onProseKeyDown={handleProseKeyDown}
                entering={Boolean(reveal.revealing() && segIndex() >= initialSegmentCount)}
                isStreamingTail={Boolean(reveal.revealing() && segIndex() === segments().length - 1)}
              />
            </Match>
            <Match when={segAccessor().kind === 'mermaid'}>
              <MermaidBlockView
                code={
                  segAccessor().kind === 'mermaid'
                    ? (segAccessor() as Extract<ContentSegment, { kind: 'mermaid' }>).code
                    : ''
                }
                streaming={props.streaming}
              />
            </Match>
            <Match when={segAccessor().kind === 'chart'}>
              {(() => {
                const segment = segAccessor();
                if (segment.kind !== 'chart') return null;
                const parsed = props.streaming ? null : parseInlineChartSpec(segment.code);
                return parsed ? (
                  <InlineChartBlock spec={parsed} raw={segment.code} />
                ) : (
                  <CodeBlockView lang="json" code={segment.code} />
                );
              })()}
            </Match>
            <Match when={segAccessor().kind === 'html_artifact'}>
              <HtmlArtifactFrame
                title={
                  segAccessor().kind === 'html_artifact' &&
                  (segAccessor() as Extract<ContentSegment, { kind: 'html_artifact' }>).lang === 'svg'
                    ? t('desktop.execution.svgPreview')
                    : t('desktop.execution.htmlPreview')
                }
                html={
                  segAccessor().kind === 'html_artifact'
                    ? (segAccessor() as Extract<ContentSegment, { kind: 'html_artifact' }>).code
                    : ''
                }
                lang={
                  segAccessor().kind === 'html_artifact'
                    ? (segAccessor() as Extract<ContentSegment, { kind: 'html_artifact' }>).lang
                    : 'html'
                }
                defaultView={
                  segAccessor().kind === 'html_artifact'
                    ? (segAccessor() as Extract<ContentSegment, { kind: 'html_artifact' }>).defaultView
                    : 'preview'
                }
                streaming={props.streaming}
                onSendMessage={props.onArtifactMessage}
                onInsertDraft={props.onArtifactDraft}
                onNotice={props.onNotice}
              />
            </Match>
            <Match when={segAccessor().kind === 'a2ui'}>
              {(() => {
                const segment = segAccessor();
                if (segment.kind !== 'a2ui') return null;
                const parsed = parseA2uiText(segment.code);
                return parsed.length > 0 ? (
                  <A2uiCard
                    block={{
                      id: `md-a2ui-${segment.index}`,
                      kind: 'a2ui',
                      surfaceId: `md-surface-${segment.index}`,
                      messages: parsed,
                    }}
                    scopeKey={props.scopeKey}
                    disabled={props.disabled || props.streaming}
                    onAction={props.onA2uiAction}
                  />
                ) : (
                  <CodeBlockView lang="json" code={segment.code} />
                );
              })()}
            </Match>
            <Match when={segAccessor().kind === 'code'}>
              <CodeBlockView
                lang={
                  segAccessor().kind === 'code' ? (segAccessor() as Extract<ContentSegment, { kind: 'code' }>).lang : ''
                }
                code={
                  segAccessor().kind === 'code' ? (segAccessor() as Extract<ContentSegment, { kind: 'code' }>).code : ''
                }
                streaming={reveal.revealing()}
                isStreamingTail={Boolean(reveal.revealing() && segIndex() === segments().length - 1)}
                entering={Boolean(reveal.revealing() && segIndex() >= initialSegmentCount)}
              />
            </Match>
          </Switch>
        )}
      </For>
      <Show when={isVeryLong()}>
        <button type="button" class="text-link md-expand-btn" onClick={() => setExpandedLong(true)}>
          {t('desktop.execution.showFullMessageKChars', { length1000: Math.round(props.text.length / 1000) })}
        </button>
      </Show>
    </div>
  );
}
