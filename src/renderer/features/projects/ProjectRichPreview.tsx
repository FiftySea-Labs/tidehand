import { For, Match, Show, Switch } from 'solid-js';
import type {
  LibraryPreviewDocxData,
  LibraryPreviewEpubData,
  LibraryPreviewPptxData,
  LibraryPreviewSheetData,
} from '../../../shared/library';
import { usePreferences } from '../../i18n/preferences';
import { HtmlArtifactFrame } from '../../shared/execution/HtmlArtifactFrame';
import { MarkdownContent } from '../../shared/execution/MarkdownContent';
import { Icon } from '../../ui/icons';
import { ProjectMarkdownEditor } from './editor/ProjectMarkdownEditor';
import type { ProjectFileReadResult } from './live-types';
import { ProjectEpubPreview } from './ProjectEpubPreview';

export interface ProjectRichPreviewPayload {
  relPath: string;
  name: string;
  ext: string;
  mimeType: string;
  bytes: number;
  previewKind:
    | 'image'
    | 'video'
    | 'pdf'
    | 'epub'
    | 'markdown'
    | 'text'
    | 'html'
    | 'sheet'
    | 'docx'
    | 'pptx'
    | 'unsupported';
  dataUrl?: string;
  text?: string;
  sheet?: LibraryPreviewSheetData;
  docx?: LibraryPreviewDocxData;
  pptx?: LibraryPreviewPptxData;
  epub?: LibraryPreviewEpubData;
  reason?: string;
}

function formatBytes(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

export function ProjectRichPreview(props: {
  projectId: string;
  file: ProjectFileReadResult;
  canWrite: boolean;
  saving: boolean;
  pdfView: 'source' | 'split' | 'notes';
  onChangePdfView: (mode: 'source' | 'split' | 'notes') => void;
  pdfPageAnchor: number;
  onChangePdfPage: (page: number) => void;
  pdfStreamUrl?: string;
  videoStreamUrl?: string;
  richPreview?: ProjectRichPreviewPayload;
  selectedSheet?: string;
  onSelectSheet: (sheet: string) => void;
  selectedChapter?: number;
  onSelectChapter?: (chapter: number) => void;
  companionNotesRelPath?: string;
  companionNotesContent?: string;
  notesEditing: boolean;
  notesDraft: string;
  onStartNotesEdit: () => void;
  onCancelNotesEdit: () => void;
  onChangeNotesDraft: (next: string) => void;
  onSaveCompanionNotes: () => void;
  onOpenLink: (target: string) => void;
}) {
  const { t } = usePreferences();

  return (
    <Switch>
      {/* Real Streaming PDF + Companion Notes with [p.N] Anchor Sync */}
      <Match when={props.file.ext === '.pdf'}>
        <div
          style={{
            'margin-bottom': '14px',
            display: 'flex',
            'justify-content': 'space-between',
            'align-items': 'center',
            gap: '8px',
          }}
        >
          <div class="project-tabs">
            {(
              [
                ['source', 'desktop.projects.pdfSource'],
                ['split', 'desktop.projects.pdfSplit'],
                ['notes', 'desktop.projects.pdfNotes'],
              ] as const
            ).map(([mode, labelKey]) => (
              <button
                type="button"
                class={['project-tab-btn', { 'is-active': props.pdfView === mode }]}
                onClick={() => props.onChangePdfView(mode)}
              >
                {t(labelKey)}
              </button>
            ))}
          </div>
          <div style={{ display: 'flex', 'align-items': 'center', gap: '8px' }}>
            <span class="project-tier-meta">
              p.{props.pdfPageAnchor} · {formatBytes(props.file.size)}
            </span>
            <input
              type="number"
              min={1}
              value={props.pdfPageAnchor}
              class="project-page-jump-input"
              aria-label="Page number"
              onChange={(e) => props.onChangePdfPage(Math.max(1, Number(e.currentTarget.value) || 1))}
            />
          </div>
        </div>

        <div class={props.pdfView === 'split' ? 'project-pdf-split' : ''}>
          <Show when={props.pdfView !== 'notes'}>
            <div class="project-l2-card project-pdf-frame-card">
              <Show
                when={props.pdfStreamUrl}
                fallback={
                  <div style={{ padding: '16px' }}>
                    <div style={{ display: 'flex', 'align-items': 'center', gap: '8px', 'margin-bottom': '8px' }}>
                      <Icon name="filePdf" size="md" />
                      <strong>{props.file.name}</strong>
                    </div>
                    <p class="project-conv-meta" style={{ 'white-space': 'normal' }}>
                      {t('desktop.projects.pdfExternalHint')}
                    </p>
                  </div>
                }
              >
                {(url) => (
                  <iframe
                    title={props.file.name}
                    class="project-pdf-iframe"
                    src={`${url()}#page=${props.pdfPageAnchor}`}
                  />
                )}
              </Show>
            </div>
          </Show>

          <Show when={props.pdfView !== 'source'}>
            <div class="project-l2-card">
              <div
                style={{
                  display: 'flex',
                  'justify-content': 'space-between',
                  'align-items': 'center',
                  'margin-bottom': '10px',
                }}
              >
                <strong>{props.companionNotesRelPath?.split('/').pop()}</strong>
                <Show when={props.canWrite}>
                  <Show
                    when={props.notesEditing}
                    fallback={
                      <button type="button" class="project-ghost-btn" onClick={props.onStartNotesEdit}>
                        <Icon name="edit" size="xs" />
                        <span>
                          {t(
                            props.companionNotesContent
                              ? 'desktop.projects.editFile'
                              : 'desktop.projects.createCompanionNotes',
                          )}
                        </span>
                      </button>
                    }
                  >
                    <div style={{ display: 'flex', gap: '6px' }}>
                      <button type="button" class="project-ghost-btn" onClick={props.onCancelNotesEdit}>
                        {t('desktop.projects.cancelEdit')}
                      </button>
                      <button
                        type="button"
                        class="project-neutral-cta"
                        disabled={props.saving}
                        onClick={props.onSaveCompanionNotes}
                      >
                        {t('desktop.projects.saveFile')}
                      </button>
                    </div>
                  </Show>
                </Show>
              </div>
              <Show
                when={props.notesEditing}
                fallback={
                  <Show
                    when={props.companionNotesContent}
                    fallback={
                      <p class="project-conv-meta" style={{ 'white-space': 'normal' }}>
                        {t('desktop.projects.createCompanionNotes')}
                      </p>
                    }
                  >
                    {(content) => (
                      <div
                        onClick={(e) => {
                          const text = (e.target as HTMLElement | null)?.textContent ?? '';
                          const pm = text.match(/\[?p\.(\d+)\]?/i);
                          if (pm?.[1]) props.onChangePdfPage(Number(pm[1]));
                        }}
                      >
                        <MarkdownContent
                          text={content()}
                          scopeKey={`${props.projectId}:${props.companionNotesRelPath}`}
                        />
                      </div>
                    )}
                  </Show>
                }
              >
                <ProjectMarkdownEditor
                  projectId={props.projectId}
                  relPath={props.companionNotesRelPath ?? ''}
                  value={props.notesDraft}
                  mode="live_preview"
                  isMarkdown={true}
                  onChange={props.onChangeNotesDraft}
                  onSave={props.onSaveCompanionNotes}
                  onOpenLink={props.onOpenLink}
                />
              </Show>
            </div>
          </Show>
        </div>
      </Match>

      {/* Video Stream */}
      <Match when={props.videoStreamUrl}>
        {(url) => (
          <div class="project-l2-card" style={{ 'text-align': 'center' }}>
            <video src={url()} controls class="project-video-player" />
          </div>
        )}
      </Match>

      {/* Zero-egress HTML Sandbox */}
      <Match when={props.richPreview?.previewKind === 'html' && props.richPreview?.text}>
        <div class="project-l2-card" style={{ padding: 0, overflow: 'hidden' }}>
          <HtmlArtifactFrame html={props.richPreview!.text!} title={props.file.name} />
        </div>
      </Match>

      {/* Office XLSX Sheet Preview */}
      <Match when={props.richPreview?.previewKind === 'sheet' && props.richPreview?.sheet}>
        <div class="project-l2-card">
          <Show when={(props.richPreview?.sheet?.sheets?.length ?? 0) > 1}>
            <div class="project-tabs" style={{ 'margin-bottom': '10px' }}>
              <For each={props.richPreview?.sheet?.sheets ?? []}>
                {(name) => (
                  <button
                    type="button"
                    class={[
                      'project-tab-btn',
                      { 'is-active': (props.selectedSheet ?? props.richPreview?.sheet?.activeSheet) === name },
                    ]}
                    onClick={() => props.onSelectSheet(name)}
                  >
                    {name}
                  </button>
                )}
              </For>
            </div>
          </Show>
          <div class="project-csv-wrap">
            <table class="project-csv-table">
              <tbody>
                <For each={props.richPreview?.sheet?.rows ?? []}>
                  {(row) => (
                    <tr>
                      <For each={row}>{(cell) => <td>{cell}</td>}</For>
                    </tr>
                  )}
                </For>
              </tbody>
            </table>
          </div>
        </div>
      </Match>

      {/* Office DOCX Preview */}
      <Match when={props.richPreview?.previewKind === 'docx' && props.richPreview?.docx}>
        <div class="project-l2-card">
          <Show
            when={(props.richPreview?.docx?.blocks?.length ?? 0) > 0}
            fallback={
              <For each={props.richPreview?.docx?.paragraphs ?? []}>
                {(para) => <p style={{ margin: '0 0 10px', 'line-height': 1.65 }}>{para}</p>}
              </For>
            }
          >
            <For each={props.richPreview?.docx?.blocks ?? []}>
              {(block) => (
                <Switch>
                  <Match when={block.kind === 'heading'}>
                    <div
                      style={{
                        margin: '14px 0 8px',
                        'font-weight': 600,
                        'font-size':
                          block.kind === 'heading' && block.level === 1
                            ? '1.25rem'
                            : block.kind === 'heading' && block.level === 2
                              ? '1.1rem'
                              : '1rem',
                        'line-height': 1.4,
                      }}
                    >
                      {block.kind === 'heading' ? block.text : ''}
                    </div>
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
                  <Match when={block.kind === 'comment'}>
                    <div
                      class="project-conv-meta"
                      style={{
                        margin: '8px 0',
                        'padding-left': '10px',
                        'border-left': '2px solid var(--border-strong, var(--line))',
                      }}
                    >
                      {block.kind === 'comment' ? (block.author ? `[${block.author}] ${block.text}` : block.text) : ''}
                    </div>
                  </Match>
                  <Match when={block.kind === 'paragraph'}>
                    <p
                      style={{
                        margin: '0 0 10px',
                        'line-height': 1.65,
                        'padding-left':
                          block.kind === 'paragraph' && block.listLevel !== undefined
                            ? `${(block.listLevel + 1) * 14}px`
                            : undefined,
                      }}
                    >
                      {block.kind === 'paragraph'
                        ? block.listLevel !== undefined
                          ? `• ${block.text}`
                          : block.text
                        : ''}
                    </p>
                  </Match>
                </Switch>
              )}
            </For>
          </Show>
        </div>
      </Match>

      {/* Office PPTX Preview */}
      <Match when={props.richPreview?.previewKind === 'pptx' && props.richPreview?.pptx}>
        <div style={{ display: 'flex', 'flex-direction': 'column', gap: '12px' }}>
          <For each={props.richPreview?.pptx?.slides ?? []}>
            {(slide) => (
              <div class="project-l2-card">
                <div class="project-conv-meta" style={{ 'margin-bottom': '6px' }}>
                  {t('desktop.projects.pptxSlideLabel', {
                    index: slide.index,
                    total:
                      props.richPreview?.pptx?.totalSlides ?? props.richPreview?.pptx?.slides.length ?? slide.index,
                  })}
                  {slide.title ? ` · ${slide.title}` : ''}
                  {slide.imageCount ? ` · ${t('desktop.projects.pptxImagesBadge', { count: slide.imageCount })}` : ''}
                </div>
                <For each={slide.lines}>{(line) => <p style={{ margin: '0 0 6px' }}>{line}</p>}</For>
                <For each={slide.tables ?? []}>
                  {(rows) => (
                    <div style={{ 'overflow-x': 'auto', margin: '8px 0' }}>
                      <table class="project-csv-table">
                        <tbody>
                          <For each={rows}>
                            {(row) => (
                              <tr>
                                <For each={row}>{(cell) => <td>{cell}</td>}</For>
                              </tr>
                            )}
                          </For>
                        </tbody>
                      </table>
                    </div>
                  )}
                </For>
                <Show when={slide.notes}>
                  <details style={{ 'margin-top': '8px' }}>
                    <summary class="project-conv-meta" style={{ cursor: 'pointer' }}>
                      {t('desktop.projects.pptxSpeakerNotes')}
                    </summary>
                    <p class="project-conv-meta" style={{ margin: '6px 0 0', 'white-space': 'pre-wrap' }}>
                      {slide.notes}
                    </p>
                  </details>
                </Show>
              </div>
            )}
          </For>
        </div>
      </Match>

      {/* EPUB 2/3 Chapter Reader */}
      <Match when={props.richPreview?.previewKind === 'epub' && props.richPreview?.epub}>
        <ProjectEpubPreview epub={props.richPreview!.epub!} onSelectChapter={(ch) => props.onSelectChapter?.(ch)} />
      </Match>

      {/* View-only Image */}
      <Match when={props.file.dataUrl}>
        <div class="project-l2-card" style={{ 'text-align': 'center' }}>
          <img
            src={props.file.dataUrl}
            alt={props.file.name}
            style={{ 'max-width': '100%', 'max-height': '540px', 'border-radius': '10px' }}
          />
        </div>
      </Match>

      {/* External-only fallback */}
      <Match when={true}>
        <div class="project-l2-card">
          <div style={{ display: 'flex', 'align-items': 'center', gap: '10px', 'margin-bottom': '8px' }}>
            <Icon name="fileArchive" size="lg" />
            <div>
              <strong>{props.file.name}</strong>
              <div class="project-conv-meta">
                {props.file.ext || 'binary'} · {formatBytes(props.file.size)}
              </div>
            </div>
          </div>
          <p class="project-conv-meta" style={{ 'white-space': 'normal' }}>
            {t('desktop.projects.externalFileHint')}
          </p>
        </div>
      </Match>
    </Switch>
  );
}
