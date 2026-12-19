import { For, Match, Show, Switch } from 'solid-js';
import type { LibraryPreviewDocxData, LibraryPreviewPptxData, LibraryPreviewSheetData } from '../../../shared/library';
import { usePreferences } from '../../i18n/preferences';
import { HtmlArtifactFrame } from '../../shared/execution/HtmlArtifactFrame';
import { MarkdownContent } from '../../shared/execution/MarkdownContent';
import { Icon } from '../../ui/icons';
import { ProjectMarkdownEditor } from './editor/ProjectMarkdownEditor';
import type { ProjectFileReadResult } from './live-types';

export interface ProjectRichPreviewPayload {
  relPath: string;
  name: string;
  ext: string;
  mimeType: string;
  bytes: number;
  previewKind: 'image' | 'video' | 'pdf' | 'markdown' | 'text' | 'html' | 'sheet' | 'docx' | 'pptx' | 'unsupported';
  dataUrl?: string;
  text?: string;
  sheet?: LibraryPreviewSheetData;
  docx?: LibraryPreviewDocxData;
  pptx?: LibraryPreviewPptxData;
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
          <For each={props.richPreview?.docx?.paragraphs ?? []}>
            {(para) => <p style={{ margin: '0 0 10px', 'line-height': 1.65 }}>{para}</p>}
          </For>
        </div>
      </Match>

      {/* Office PPTX Preview */}
      <Match when={props.richPreview?.previewKind === 'pptx' && props.richPreview?.pptx}>
        <div style={{ display: 'flex', 'flex-direction': 'column', gap: '12px' }}>
          <For each={props.richPreview?.pptx?.slides ?? []}>
            {(slide) => (
              <div class="project-l2-card">
                <div class="project-conv-meta" style={{ 'margin-bottom': '6px' }}>
                  Slide {slide.index}
                  {slide.title ? ` · ${slide.title}` : ''}
                </div>
                <For each={slide.lines}>{(line) => <p style={{ margin: '0 0 6px' }}>{line}</p>}</For>
              </div>
            )}
          </For>
        </div>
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
