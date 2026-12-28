import { tokenize, type ShjLanguage } from '@speed-highlight/core';
import { createEffect, createMemo, createSignal, For, Show } from 'solid-js';
import type { LibraryPreviewEpubData } from '../../../../shared/library';
import { usePreferences } from '../../../i18n/preferences';
import { Action } from '../../../ui/components';
import { Icon } from '../../../ui/icons';
import { Loading } from '../../../ui/live';

const HIGHLIGHT_MAX_CHARS = 180_000;
const HIGHLIGHT_MAX_LINE_CHARS = 4_000;

function escapeCodeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

async function highlightCodeToLines(text: string, lang: ShjLanguage): Promise<string[]> {
  const normalized = text.replace(/\r\n/g, '\n');
  const out: string[] = [''];
  await tokenize(normalized, lang, (segment: string, token?: string) => {
    const parts = segment.split('\n');
    const safeToken = token && /^[a-z0-9_-]+$/i.test(token) ? token : undefined;
    for (let i = 0; i < parts.length; i += 1) {
      if (i > 0) out.push('');
      const piece = parts[i] ?? '';
      if (!piece) continue;
      const escaped = escapeCodeHtml(piece);
      out[out.length - 1] += safeToken ? `<span class="shj-syn-${safeToken}">${escaped}</span>` : escaped;
    }
  });
  return out;
}
const SHJ_LANGUAGES = new Set<string>([
  'asm',
  'bash',
  'bf',
  'c',
  'css',
  'csv',
  'diff',
  'docker',
  'git',
  'go',
  'html',
  'http',
  'ini',
  'java',
  'js',
  'jsdoc',
  'json',
  'leanpub-md',
  'log',
  'lua',
  'make',
  'md',
  'pl',
  'plain',
  'py',
  'regex',
  'rs',
  'sql',
  'todo',
  'toml',
  'ts',
  'uri',
  'xml',
  'yaml',
]);

function normalizeShjLanguage(raw?: string): ShjLanguage | undefined {
  const key = (raw ?? '').trim().toLowerCase();
  if (!key) return undefined;
  const aliases: Record<string, ShjLanguage> = {
    typescript: 'ts',
    tsx: 'ts',
    javascript: 'js',
    jsx: 'js',
    python: 'py',
    rust: 'rs',
    shell: 'bash',
    sh: 'bash',
    zsh: 'bash',
    yml: 'yaml',
    markdown: 'md',
    dockerfile: 'docker',
    makefile: 'make',
    cpp: 'c',
    cxx: 'c',
    cc: 'c',
    h: 'c',
    hpp: 'c',
  };
  const mapped = aliases[key] ?? key;
  return SHJ_LANGUAGES.has(mapped) ? (mapped as ShjLanguage) : undefined;
}

/**
 * Read-only line-numbered code/text preview with `@speed-highlight/core` syntax highlighting,
 * smooth scroll-to-line, and timed highlight flash for `:line` / `:start-end` anchors.
 */
export function WorkspaceCodePreviewView(props: {
  text: string;
  language?: string;
  truncated?: boolean;
  lineStart?: number;
  lineEnd?: number;
  wrapped?: boolean;
}) {
  const { t } = usePreferences();
  const [flashActive, setFlashActive] = createSignal(false);
  const [highlightedLines, setHighlightedLines] = createSignal<string[] | undefined>();
  let stageRef: HTMLDivElement | undefined;

  const lines = createMemo(() => props.text.split(/\r?\n/));

  createEffect(
    () => ({ text: props.text, lang: normalizeShjLanguage(props.language) }),
    ({ text, lang }) => {
      if (!lang || text.length > HIGHLIGHT_MAX_CHARS) {
        setHighlightedLines(undefined);
        return;
      }
      const split = text.split(/\r?\n/);
      if (split.some((line) => line.length > HIGHLIGHT_MAX_LINE_CHARS)) {
        setHighlightedLines(undefined);
        return;
      }
      let cancelled = false;
      void highlightCodeToLines(text, lang)
        .then((htmlLines: string[]) => {
          if (cancelled) return;
          if (htmlLines.length === split.length) {
            setHighlightedLines(htmlLines);
          } else {
            setHighlightedLines(undefined);
          }
        })
        .catch(() => {
          if (!cancelled) setHighlightedLines(undefined);
        });
      return () => {
        cancelled = true;
      };
    },
  );

  createEffect(
    () => props.lineStart,
    (start) => {
      if (!start || start < 1) {
        setFlashActive(false);
        return;
      }
      setFlashActive(true);
      const raf = requestAnimationFrame(() => {
        const targetEl = stageRef?.querySelector<HTMLElement>(`[data-line-no="${start}"]`);
        targetEl?.scrollIntoView({ block: 'center', behavior: 'smooth' });
      });
      const timer = window.setTimeout(() => setFlashActive(false), 1_500);
      return () => {
        cancelAnimationFrame(raf);
        window.clearTimeout(timer);
      };
    },
  );

  const isLineHighlighted = (lineNo: number): boolean => {
    if (!flashActive() || !props.lineStart) return false;
    const end = props.lineEnd && props.lineEnd >= props.lineStart ? props.lineEnd : props.lineStart;
    return lineNo >= props.lineStart && lineNo <= end;
  };

  return (
    <>
      <Show when={props.truncated}>
        <p class="muted workspace-preview-truncated-note">{t('desktop.bots.filesPreviewTruncated')}</p>
      </Show>
      <div
        ref={stageRef}
        class={['workspace-preview-code-stage', 'shj-code', { 'is-wrapped': props.wrapped !== false }]}
        role="region"
      >
        <For each={lines()}>
          {(lineText, idx) => {
            const lineNo = () => idx() + 1;
            const lineHtml = () => highlightedLines()?.[idx()];
            return (
              <div
                data-line-no={lineNo()}
                class={['workspace-preview-code-line', { 'is-highlighted': isLineHighlighted(lineNo()) }]}
              >
                <span class="workspace-preview-code-line-no" aria-hidden="true">
                  {lineNo()}
                </span>
                <Show
                  when={lineHtml() !== undefined}
                  fallback={<span class="workspace-preview-code-line-text">{lineText || ' '}</span>}
                >
                  <span class="workspace-preview-code-line-text" innerHTML={lineHtml() || ' '} />
                </Show>
              </div>
            );
          }}
        </For>
      </div>
    </>
  );
}

/**
 * Streaming HTML5 audio preview backed by the `tidehand-preview://` Range protocol.
 */
export function WorkspaceAudioPreviewView(props: {
  name: string;
  audioUrl?: string;
  audioError: boolean;
  onError: () => void;
}) {
  const { t } = usePreferences();
  return (
    <Show
      when={props.audioUrl && !props.audioError}
      fallback={
        <Show when={props.audioError} fallback={<Loading active />}>
          <div class="workspace-preview-fallback" role="alert">
            <Icon name="alertCircle" size="md" />
            <strong>{props.name}</strong>
            <p class="muted">{t('desktop.bots.filesAudioDecodeFailed')}</p>
          </div>
        </Show>
      }
    >
      <div class="workspace-preview-audio-stage">
        <Icon name="fileAudio" size="lg" />
        <strong>{props.name}</strong>
        <audio
          class="workspace-preview-audio-player"
          src={props.audioUrl}
          controls
          preload="metadata"
          onError={() => props.onError()}
        />
      </div>
    </Show>
  );
}

/**
 * Chapter-paginated EPUB preview reusing host-extracted `LibraryPreviewEpubData`.
 */
export function WorkspaceEpubPreviewView(props: {
  epub: LibraryPreviewEpubData;
  onSelectChapter: (chapter: number) => void;
}) {
  const { t } = usePreferences();
  const total = () => Math.max(1, props.epub.totalChapters || 1);
  const active = () => Math.max(1, Math.min(total(), props.epub.activeChapter || 1));

  return (
    <div class="workspace-preview-sheet">
      <div class="workspace-preview-epub-nav">
        <Action disabled={active() <= 1} onClick={() => props.onSelectChapter(active() - 1)}>
          ‹
        </Action>
        <span class="muted tabular-nums">
          {props.epub.chapterTitle ? `${props.epub.chapterTitle} · ` : ''}
          {t('desktop.bots.filesEpubChapter', { index: active(), total: total() })}
        </span>
        <Action disabled={active() >= total()} onClick={() => props.onSelectChapter(active() + 1)}>
          ›
        </Action>
      </div>
      <div class="workspace-preview-doc">
        <For each={props.epub.blocks}>
          {(block) =>
            block.kind === 'heading' ? (
              <h4>{block.text}</h4>
            ) : block.kind === 'table' ? (
              <div class="workspace-preview-table-scroll">
                <table class="workspace-preview-table">
                  <tbody>
                    <For each={block.rows}>
                      {(row, rowIndex) => (
                        <tr>
                          <For each={row}>
                            {(cell) => (rowIndex() === 0 && block.hasHeaderRow ? <th>{cell}</th> : <td>{cell}</td>)}
                          </For>
                        </tr>
                      )}
                    </For>
                  </tbody>
                </table>
              </div>
            ) : (
              <p>{block.text}</p>
            )
          }
        </For>
      </div>
    </div>
  );
}
