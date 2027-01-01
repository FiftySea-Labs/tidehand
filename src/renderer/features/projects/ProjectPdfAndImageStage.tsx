import { createEffect, createMemo, createSignal, onCleanup, Show } from 'solid-js';
import { usePreferences } from '../../i18n/preferences';
import { MarkdownContent } from '../../shared/execution/MarkdownContent';
import { Icon } from '../../ui/icons';
import type { ProjectEditorMode } from './editor/ProjectMarkdownEditor';
import type { ProjectFileReadResult } from './live-types';
import { formatBytes, stripMarkdownFrontmatter } from './project-file-utils';
import { ProjectPdfNotesPane } from './ProjectPdfNotesPane';
import { ProjectPdfReader } from './ProjectPdfReader';
import { SlidingSegmentedControl } from './SlidingSegmentedControl';

const PDF_NOTES_WIDTH_KEY = 'tidehand.project.pdfNotesWidth';
const PDF_STACKED_RATIO_KEY = 'tidehand.project.pdfStackedRatio';
const DEFAULT_NOTES_WIDTH = 360;
const MIN_NOTES_WIDTH = 280;
const MAX_NOTES_WIDTH = 540;
const STACKED_BREAKPOINT_PX = 780;

function readStoredNumber(key: string, fallback: number, min: number, max: number): number {
  try {
    const raw = Number(window.localStorage.getItem(key));
    if (Number.isFinite(raw) && raw >= min && raw <= max) return raw;
  } catch {
    // Ignore storage access failures.
  }
  return fallback;
}

export function ProjectPdfNotesStage(props: {
  projectId: string;
  file: ProjectFileReadResult;
  canWrite: boolean;
  saving: boolean;
  autoSaveEnabled?: boolean;
  hideStageHeader?: boolean;
  pdfView: 'source' | 'split' | 'notes';
  onChangePdfView: (mode: 'source' | 'split' | 'notes') => void;
  pdfPageAnchor: number;
  pdfPageJumpSeq: number;
  pdfTotalPages: number;
  onPageChange: (page: number, total: number) => void;
  companionNotesRelPath?: string;
  companionNotesExists: boolean;
  companionNotesContent?: string;
  notesEditing: boolean;
  notesMode: ProjectEditorMode;
  notesDirty: boolean;
  notesDraft: string;
  onStartNotesEdit: (mode?: ProjectEditorMode) => void;
  onFinishNotesEdit: () => void;
  onCancelNotesEdit: () => void;
  onChangeNotesDraft: (next: string) => void;
  onNotesComposingChange?: (composing: boolean) => void;
  onSaveCompanionNotes: (exitEdit?: boolean) => void;
  onToggleNotesCheckbox: (index: number) => Promise<boolean> | boolean;
  onClipToNotes: (params: { page: number; quote: string }) => void;
  onAskPdfPrompt?: (params: { prompt: string; sendImmediately?: boolean }) => void;
  onCompanionCitationClick: (cite: { fileName?: string; page: number; endPage?: number }) => void;
  onOpenLink: (target: string) => void;
  onOpenStandaloneNotes?: (relPath: string) => void;
  onAskAiSelection?: (payload: { relPath: string; selectedText: string; promptPrefix: string }) => void;
  resolveLocalImageUrl?: (rawHref: string) => Promise<{ url: string; name: string } | null>;
  onOpenImageLightbox?: (url: string, alt: string) => void;
  onAssetSaved?: () => void;
}) {
  const { t } = usePreferences();
  const [stageWidth, setStageWidth] = createSignal(0);
  const [notesWidth, setNotesWidth] = createSignal(
    readStoredNumber(PDF_NOTES_WIDTH_KEY, DEFAULT_NOTES_WIDTH, MIN_NOTES_WIDTH, MAX_NOTES_WIDTH),
  );
  const [stackedPdfRatio, setStackedPdfRatio] = createSignal(readStoredNumber(PDF_STACKED_RATIO_KEY, 0.6, 0.35, 0.78));
  const [resizing, setResizing] = createSignal<'col' | 'row' | undefined>();
  const [stageBodyEl, setStageBodyEl] = createSignal<HTMLDivElement>();
  let stopResize: (() => void) | undefined;

  onCleanup(() => stopResize?.());

  createEffect(
    () => stageBodyEl(),
    (el) => {
      if (!el || typeof ResizeObserver === 'undefined') return;
      const measure = () => {
        const w = el.clientWidth;
        if (w > 0) setStageWidth(w);
      };
      measure();
      const ro = new ResizeObserver(measure);
      ro.observe(el);
      return () => ro.disconnect();
    },
  );

  const isStacked = createMemo(() => stageWidth() > 0 && stageWidth() < STACKED_BREAKPOINT_PX);

  const clampedNotesWidth = createMemo(() => {
    const sw = stageWidth();
    const maxAllowed =
      sw > 0 ? Math.min(MAX_NOTES_WIDTH, Math.max(MIN_NOTES_WIDTH, Math.floor(sw * 0.48))) : MAX_NOTES_WIDTH;
    return Math.max(MIN_NOTES_WIDTH, Math.min(maxAllowed, notesWidth()));
  });

  function startColResize(e: PointerEvent) {
    if (e.button !== 0) return;
    e.preventDefault();
    stopResize?.();
    setResizing('col');
    const startX = e.clientX;
    const baseWidth = clampedNotesWidth();
    const sw = stageBodyEl()?.clientWidth ?? stageWidth();
    const maxAllowed =
      sw > 0 ? Math.min(MAX_NOTES_WIDTH, Math.max(MIN_NOTES_WIDTH, Math.floor(sw * 0.48))) : MAX_NOTES_WIDTH;

    const onMove = (ev: PointerEvent) => {
      const dx = ev.clientX - startX;
      setNotesWidth(Math.max(MIN_NOTES_WIDTH, Math.min(maxAllowed, Math.round(baseWidth - dx))));
    };
    const cleanup = () => {
      setResizing(undefined);
      try {
        window.localStorage.setItem(PDF_NOTES_WIDTH_KEY, String(notesWidth()));
      } catch {
        // Ignore storage errors.
      }
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', cleanup);
      window.removeEventListener('pointercancel', cleanup);
      stopResize = undefined;
    };
    stopResize = cleanup;
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', cleanup);
    window.addEventListener('pointercancel', cleanup);
  }

  function startRowResize(e: PointerEvent) {
    const bodyEl = stageBodyEl();
    if (e.button !== 0 || !bodyEl) return;
    e.preventDefault();
    stopResize?.();
    setResizing('row');
    const startY = e.clientY;
    const totalH = Math.max(240, bodyEl.clientHeight);
    const baseRatio = stackedPdfRatio();

    const onMove = (ev: PointerEvent) => {
      const dy = ev.clientY - startY;
      const next = Math.max(0.35, Math.min(0.78, Number((baseRatio + dy / totalH).toFixed(3))));
      setStackedPdfRatio(next);
    };
    const cleanup = () => {
      setResizing(undefined);
      try {
        window.localStorage.setItem(PDF_STACKED_RATIO_KEY, String(stackedPdfRatio()));
      } catch {
        // Ignore storage errors.
      }
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', cleanup);
      window.removeEventListener('pointercancel', cleanup);
      stopResize = undefined;
    };
    stopResize = cleanup;
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', cleanup);
    window.addEventListener('pointercancel', cleanup);
  }

  const modeOptions = createMemo(() => [
    { value: 'source' as const, label: t('desktop.projects.pdfSource') },
    { value: 'split' as const, label: t('desktop.projects.pdfSplit') },
    {
      value: 'notes' as const,
      label: t('desktop.projects.pdfNotes'),
      badgeDot: props.notesDirty ? ('warning' as const) : undefined,
    },
  ]);

  function handleSummarizePdf() {
    const notesPath = props.companionNotesRelPath ?? `${props.file.relPath.replace(/\.[^/.]+$/, '')}.notes.md`;
    props.onAskPdfPrompt?.({
      prompt: t('desktop.projects.pdfSummarizePrompt', { pdfPath: props.file.relPath, notesPath }),
      sendImmediately: true,
    });
  }

  return (
    <div class="project-pdf-stage">
      <Show when={!props.hideStageHeader}>
        <div class="project-pdf-stage-header">
          <SlidingSegmentedControl
            size="sm"
            options={modeOptions()}
            value={props.pdfView}
            onChange={props.onChangePdfView}
            ariaLabel={props.file.name}
          />

          <div class="project-pdf-stage-meta">
            <Show when={props.pdfView === 'source' && !props.companionNotesExists && props.onAskPdfPrompt}>
              <button type="button" class="project-ghost-btn" onClick={handleSummarizePdf}>
                <Icon name="sparkles" size="xs" />
                <span>{t('desktop.projects.pdfSummarizeWithAi')}</span>
              </button>
            </Show>
            <span class="project-tier-meta">{formatBytes(props.file.size)}</span>
          </div>
        </div>
      </Show>

      <div
        ref={setStageBodyEl}
        class={[
          'project-pdf-stage-body',
          {
            'project-pdf-split': props.pdfView === 'split',
            'is-stacked': props.pdfView === 'split' && isStacked(),
            'is-resizing': Boolean(resizing()),
          },
        ]}
      >
        <Show when={props.pdfView !== 'notes'}>
          <div
            class="project-pdf-primary-pane"
            style={
              props.pdfView === 'split' && isStacked()
                ? { flex: `0 0 ${Math.round(stackedPdfRatio() * 100)}%` }
                : undefined
            }
          >
            <ProjectPdfReader
              projectId={props.projectId}
              relPath={props.file.relPath}
              fileName={props.file.name}
              canWrite={props.canWrite}
              onAnnotationsMutated={props.onAssetSaved}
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
          </div>
        </Show>

        <Show when={props.pdfView === 'split'}>
          <Show
            when={!isStacked()}
            fallback={
              <div
                class={['project-pdf-row-resizer', { 'is-dragging': resizing() === 'row' }]}
                title={t('desktop.projects.pdfResizeSplitHint')}
                onPointerDown={startRowResize}
                onDblClick={() => {
                  setStackedPdfRatio(0.6);
                  try {
                    window.localStorage.setItem(PDF_STACKED_RATIO_KEY, '0.6');
                  } catch {
                    // Ignore storage errors.
                  }
                }}
              />
            }
          >
            <div
              class={['project-split-resizer project-pdf-col-resizer', { 'is-dragging': resizing() === 'col' }]}
              title={t('desktop.projects.pdfResizeSplitHint')}
              onPointerDown={startColResize}
              onDblClick={() => {
                setNotesWidth(DEFAULT_NOTES_WIDTH);
                try {
                  window.localStorage.setItem(PDF_NOTES_WIDTH_KEY, String(DEFAULT_NOTES_WIDTH));
                } catch {
                  // Ignore storage errors.
                }
              }}
            />
          </Show>
        </Show>

        <Show when={props.pdfView !== 'source'}>
          <div
            class={['project-pdf-notes-shell', props.pdfView === 'notes' ? 'is-full' : 'is-split']}
            style={props.pdfView === 'split' && !isStacked() ? { width: `${clampedNotesWidth()}px` } : undefined}
          >
            <ProjectPdfNotesPane
              variant={props.pdfView === 'notes' ? 'full' : 'split'}
              projectId={props.projectId}
              file={props.file}
              canWrite={props.canWrite}
              saving={props.saving}
              autoSaveEnabled={props.autoSaveEnabled}
              pdfPageAnchor={props.pdfPageAnchor}
              companionNotesRelPath={props.companionNotesRelPath}
              companionNotesExists={props.companionNotesExists}
              companionNotesContent={props.companionNotesContent}
              notesEditing={props.notesEditing}
              notesMode={props.notesMode}
              notesDirty={props.notesDirty}
              notesDraft={props.notesDraft}
              onStartNotesEdit={props.onStartNotesEdit}
              onFinishNotesEdit={props.onFinishNotesEdit}
              onCancelNotesEdit={props.onCancelNotesEdit}
              onChangeNotesDraft={props.onChangeNotesDraft}
              onNotesComposingChange={props.onNotesComposingChange}
              onSaveCompanionNotes={props.onSaveCompanionNotes}
              onToggleNotesCheckbox={props.onToggleNotesCheckbox}
              onCompanionCitationClick={props.onCompanionCitationClick}
              onOpenLink={props.onOpenLink}
              onOpenStandaloneNotes={props.onOpenStandaloneNotes}
              onAskPdfPrompt={props.onAskPdfPrompt}
              onAskAiSelection={props.onAskAiSelection}
              resolveLocalImageUrl={props.resolveLocalImageUrl}
              onOpenImageLightbox={props.onOpenImageLightbox}
              onAssetSaved={props.onAssetSaved}
            />
          </div>
        </Show>
      </div>
    </div>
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
