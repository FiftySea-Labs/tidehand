import { Show } from 'solid-js';
import { usePreferences } from '../../i18n/preferences';
import { MarkdownContent } from '../../shared/execution/MarkdownContent';
import { Icon } from '../../ui/icons';
import { toast } from '../../ui/toast';
import { ProjectMarkdownEditor } from './editor/ProjectMarkdownEditor';
import type { ProjectFileReadResult } from './live-types';
import { formatBytes, stripMarkdownFrontmatter } from './project-file-utils';
import { ProjectPdfReader } from './ProjectPdfReader';

export function ProjectPdfNotesStage(props: {
  projectId: string;
  file: ProjectFileReadResult;
  canWrite: boolean;
  saving: boolean;
  pdfView: 'source' | 'split' | 'notes';
  onChangePdfView: (mode: 'source' | 'split' | 'notes') => void;
  pdfPageAnchor: number;
  pdfPageJumpSeq: number;
  pdfTotalPages: number;
  onPageChange: (page: number, total: number) => void;
  companionNotesRelPath?: string;
  companionNotesContent?: string;
  notesEditing: boolean;
  notesDraft: string;
  onStartNotesEdit: () => void;
  onCancelNotesEdit: () => void;
  onChangeNotesDraft: (next: string) => void;
  onSaveCompanionNotes: () => void;
  onClipToNotes: (params: { page: number; quote: string }) => void;
  onAskPdfPrompt?: (params: { prompt: string; sendImmediately?: boolean }) => void;
  onCompanionCitationClick: (cite: { fileName?: string; page: number; endPage?: number }) => void;
  onOpenLink: (target: string) => void;
}) {
  const { t } = usePreferences();

  return (
    <>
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
        <span class="project-tier-meta">
          {props.pdfTotalPages > 0 ? `p.${props.pdfPageAnchor} / ${props.pdfTotalPages}` : `p.${props.pdfPageAnchor}`} ·{' '}
          {formatBytes(props.file.size)}
        </span>
      </div>

      <div class={props.pdfView === 'split' ? 'project-pdf-split' : ''}>
        <Show when={props.pdfView !== 'notes'}>
          <ProjectPdfReader
            projectId={props.projectId}
            relPath={props.file.relPath}
            fileName={props.file.name}
            canWrite={props.canWrite}
            targetPage={props.pdfPageAnchor}
            targetPageSeq={props.pdfPageJumpSeq}
            onPageChange={props.onPageChange}
            onAskLeadBot={({ page, quote }) => {
              props.onAskPdfPrompt?.({
                prompt: `Regarding [${props.file.name} p.${page}]:\n> ${quote}\n\n`,
                sendImmediately: false,
              });
            }}
            onClipToNotes={props.onClipToNotes}
            onExtractTable={(page) => {
              props.onAskPdfPrompt?.({
                prompt: `Please extract the table(s) on [${props.file.name} p.${page}] into clean Markdown using docs_inspect_pdf with path "${props.file.relPath}" and renderPages: [${page}].`,
                sendImmediately: true,
              });
            }}
          />
        </Show>

        <Show when={props.pdfView !== 'source'}>
          <div class="project-l2-card" style={{ 'min-width': 0 }}>
            <div class="project-pdf-notes-header">
              <strong class="project-pdf-notes-title" title={props.companionNotesRelPath?.split('/').pop()}>
                {props.companionNotesRelPath?.split('/').pop()}
              </strong>
              <Show when={props.canWrite}>
                <Show
                  when={props.notesEditing}
                  fallback={
                    <button
                      type="button"
                      class="project-ghost-btn"
                      style={{ 'flex-shrink': 0, 'white-space': 'nowrap' }}
                      onClick={props.onStartNotesEdit}
                    >
                      <Icon name="edit" size="xs" />
                      <span>
                        {t(
                          props.companionNotesContent !== undefined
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
                    <MarkdownContent
                      text={stripMarkdownFrontmatter(content())}
                      scopeKey={`${props.projectId}:${props.companionNotesRelPath}`}
                      onNotice={(msg) => toast.info(msg)}
                      onOpenPdfCitation={props.onCompanionCitationClick}
                    />
                  )}
                </Show>
              }
            >
              <ProjectMarkdownEditor
                projectId={props.projectId}
                relPath={props.companionNotesRelPath ?? `${props.file.relPath}.notes.md`}
                value={props.notesDraft}
                mode="live_preview"
                isMarkdown={true}
                readOnly={!props.canWrite}
                onChange={props.onChangeNotesDraft}
                onSave={props.onSaveCompanionNotes}
                onOpenLink={props.onOpenLink}
              />
            </Show>
          </div>
        </Show>
      </div>
    </>
  );
}

export function ProjectImageOcrStage(props: {
  projectId: string;
  file: ProjectFileReadResult;
  canWrite: boolean;
  analyzingImage: boolean;
  onAnalyzeImage: () => void;
  companionNotesRelPath?: string;
  companionNotesContent?: string;
}) {
  const { t } = usePreferences();

  return (
    <div class="project-image-stage">
      <div class="project-image-stage-bar">
        <span class="project-conv-meta">
          {props.file.name} · {formatBytes(props.file.size)}
        </span>
        <Show when={props.canWrite}>
          <button
            type="button"
            class="project-neutral-cta"
            disabled={props.analyzingImage}
            onClick={props.onAnalyzeImage}
          >
            <Icon name="sparkles" size="xs" />
            <span>
              {t(props.analyzingImage ? 'desktop.projects.extractingImageOcr' : 'desktop.projects.extractImageOcr')}
            </span>
          </button>
        </Show>
      </div>
      <Show when={props.file.dataUrl}>
        <div class="project-l2-card" style={{ 'text-align': 'center' }}>
          <img
            src={props.file.dataUrl}
            alt={props.file.name}
            style={{ 'max-width': '100%', 'max-height': '540px', 'border-radius': '10px' }}
          />
        </div>
      </Show>
      <Show when={props.companionNotesContent}>
        {(content) => (
          <div class="project-l2-card">
            <div class="project-image-notes-head">
              <strong>{t('desktop.projects.openCompanionNotes')}</strong>
              <span class="project-conv-meta">{props.companionNotesRelPath?.split('/').pop()}</span>
            </div>
            <MarkdownContent
              text={stripMarkdownFrontmatter(content())}
              scopeKey={`${props.projectId}:${props.companionNotesRelPath}`}
            />
          </div>
        )}
      </Show>
    </div>
  );
}
