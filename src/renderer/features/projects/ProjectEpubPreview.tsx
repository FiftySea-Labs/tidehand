import { createMemo, For, Match, Show, Switch } from 'solid-js';
import type { LibraryPreviewEpubData } from '../../../shared/library';
import { usePreferences } from '../../i18n/preferences';
import { Icon } from '../../ui/icons';
import { SelectMenu } from '../../ui/SelectMenu';

/**
 * Calm editorial EPUB 2/3 chapter reader for Desktop Projects.
 * Uses `SelectMenu` (never native `<select>`) for TOC navigation plus Prev/Next chapter controls.
 */
export function ProjectEpubPreview(props: {
  epub: LibraryPreviewEpubData;
  onSelectChapter: (chapter: number) => void;
}) {
  const { t } = usePreferences();

  const tocOptions = createMemo(() => {
    const items = props.epub.toc ?? [];
    if (items.length === 0) {
      return Array.from({ length: Math.max(1, props.epub.totalChapters) }, (_, idx) => ({
        value: String(idx + 1),
        label: `${idx + 1}. ${t('desktop.projects.epubChapterFallback', { index: idx + 1 })}`,
      }));
    }
    const seen = new Set<number>();
    const out: Array<{ value: string; label: string }> = [];
    for (const entry of items) {
      if (seen.has(entry.chapterIndex)) continue;
      seen.add(entry.chapterIndex);
      const indent = entry.depth > 0 ? `${'\u2003'.repeat(Math.min(3, entry.depth))}` : '';
      out.push({
        value: String(entry.chapterIndex),
        label: `${indent}${entry.title}`,
      });
    }
    if (!seen.has(props.epub.activeChapter)) {
      out.unshift({
        value: String(props.epub.activeChapter),
        label:
          props.epub.chapterTitle || t('desktop.projects.epubChapterFallback', { index: props.epub.activeChapter }),
      });
    }
    return out;
  });

  const canPrev = () => props.epub.activeChapter > 1;
  const canNext = () => props.epub.activeChapter < props.epub.totalChapters;

  return (
    <div class="project-epub-reader">
      <div class="project-epub-header">
        <div class="project-epub-meta">
          <strong class="project-epub-title">{props.epub.title}</strong>
          <Show when={props.epub.author}>
            <span class="project-conv-meta">{props.epub.author}</span>
          </Show>
        </div>

        <div class="project-epub-nav">
          <div class="project-epub-toc-select">
            <SelectMenu
              variant="compact"
              ariaLabel={t('desktop.projects.epubTocLabel')}
              value={String(props.epub.activeChapter)}
              options={tocOptions()}
              onChange={(val) => {
                const parsed = Number.parseInt(val, 10);
                if (Number.isInteger(parsed) && parsed >= 1) props.onSelectChapter(parsed);
              }}
            />
          </div>
          <span class="project-epub-counter">
            {props.epub.activeChapter} / {props.epub.totalChapters}
          </span>
          <button
            type="button"
            class="icon-button"
            disabled={!canPrev()}
            title={t('desktop.projects.epubPrevChapter')}
            onClick={() => props.onSelectChapter(props.epub.activeChapter - 1)}
          >
            <Icon name="back" size="xs" />
          </button>
          <button
            type="button"
            class="icon-button"
            disabled={!canNext()}
            title={t('desktop.projects.epubNextChapter')}
            onClick={() => props.onSelectChapter(props.epub.activeChapter + 1)}
          >
            <Icon name="next" size="xs" />
          </button>
        </div>
      </div>

      <article class="project-l2-card project-epub-body">
        <For each={props.epub.blocks}>
          {(block) => (
            <Switch>
              <Match when={block.kind === 'heading'}>
                <div
                  class="project-epub-heading"
                  style={{
                    'font-size':
                      block.kind === 'heading' && block.level === 1
                        ? '1.35rem'
                        : block.kind === 'heading' && block.level === 2
                          ? '1.15rem'
                          : '1.02rem',
                  }}
                >
                  {block.kind === 'heading' ? block.text : ''}
                </div>
              </Match>
              <Match when={block.kind === 'blockquote'}>
                <blockquote class="project-epub-quote">{block.kind === 'blockquote' ? block.text : ''}</blockquote>
              </Match>
              <Match when={block.kind === 'list_item'}>
                <p
                  class="project-epub-list-item"
                  style={{
                    'padding-left': `${((block.kind === 'list_item' ? block.depth : 0) ?? 0) * 14 + 14}px`,
                  }}
                >
                  • {block.kind === 'list_item' ? block.text : ''}
                </p>
              </Match>
              <Match when={block.kind === 'code'}>
                <pre class="project-epub-code">
                  <code>{block.kind === 'code' ? block.text : ''}</code>
                </pre>
              </Match>
              <Match when={block.kind === 'table'}>
                <div style={{ 'overflow-x': 'auto', margin: '10px 0' }}>
                  <table class="project-csv-table">
                    <tbody>
                      <For each={block.kind === 'table' ? block.rows : []}>
                        {(row, rowIdx) => (
                          <tr>
                            <For each={row}>
                              {(cell) => (
                                <Show
                                  when={block.kind === 'table' && block.hasHeaderRow && rowIdx() === 0}
                                  fallback={<td>{cell}</td>}
                                >
                                  <th>{cell}</th>
                                </Show>
                              )}
                            </For>
                          </tr>
                        )}
                      </For>
                    </tbody>
                  </table>
                </div>
              </Match>
              <Match when={block.kind === 'paragraph'}>
                <p class="project-epub-para">{block.kind === 'paragraph' ? block.text : ''}</p>
              </Match>
            </Switch>
          )}
        </For>

        <Show when={props.epub.truncated}>
          <p class="project-conv-meta" style={{ 'margin-top': '12px' }}>
            {t('desktop.projects.epubChapterTruncated')}
          </p>
        </Show>

        <div class="project-epub-footer-nav">
          <button
            type="button"
            class="project-ghost-btn"
            disabled={!canPrev()}
            onClick={() => props.onSelectChapter(props.epub.activeChapter - 1)}
          >
            <Icon name="back" size="xs" />
            <span>{t('desktop.projects.epubPrevChapter')}</span>
          </button>
          <button
            type="button"
            class="project-ghost-btn"
            disabled={!canNext()}
            onClick={() => props.onSelectChapter(props.epub.activeChapter + 1)}
          >
            <span>{t('desktop.projects.epubNextChapter')}</span>
            <Icon name="next" size="xs" />
          </button>
        </div>
      </article>
    </div>
  );
}
