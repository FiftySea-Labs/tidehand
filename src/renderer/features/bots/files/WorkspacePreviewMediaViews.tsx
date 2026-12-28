import { createEffect, createMemo, createSignal, For, onCleanup, Show } from 'solid-js';
import type { LibraryPreviewEpubData } from '../../../../shared/library';
import { usePreferences } from '../../../i18n/preferences';
import { Action } from '../../../ui/components';
import { Icon } from '../../../ui/icons';
import { Loading } from '../../../ui/live';

/**
 * Read-only line-numbered code/text preview with smooth scroll-to-line and
 * timed highlight flash for `:line` / `:start-end` anchors.
 */
export function WorkspaceCodePreviewView(props: {
  text: string;
  truncated?: boolean;
  lineStart?: number;
  lineEnd?: number;
  wrapped?: boolean;
}) {
  const { t } = usePreferences();
  const [flashActive, setFlashActive] = createSignal(false);
  let stageRef: HTMLDivElement | undefined;

  const lines = createMemo(() => props.text.split(/\r?\n/));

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
      onCleanup(() => {
        cancelAnimationFrame(raf);
        window.clearTimeout(timer);
      });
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
        class={['workspace-preview-code-stage', { 'is-wrapped': props.wrapped !== false }]}
        role="region"
      >
        <For each={lines()}>
          {(lineText, idx) => {
            const lineNo = () => idx() + 1;
            return (
              <div
                data-line-no={lineNo()}
                class={['workspace-preview-code-line', { 'is-highlighted': isLineHighlighted(lineNo()) }]}
              >
                <span class="workspace-preview-code-line-no" aria-hidden="true">
                  {lineNo()}
                </span>
                <span class="workspace-preview-code-line-text">{lineText || ' '}</span>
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
