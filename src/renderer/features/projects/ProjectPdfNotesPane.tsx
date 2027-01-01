import {
  computeMarkdownDocumentStats,
  findOutlineHeadingByAnchor,
  resolveProjectFileLinkCandidate,
} from '@tidehand/composer-kit';
import { createEffect, createMemo, createSignal, For, Show } from 'solid-js';
import { usePreferences } from '../../i18n/preferences';
import { MarkdownContent } from '../../shared/execution/MarkdownContent';
import { AnchoredMenuPortal } from '../../ui/AnchoredMenuPortal';
import { Icon } from '../../ui/icons';
import { toast } from '../../ui/toast';
import {
  ProjectMarkdownEditor,
  type ProjectEditorMode,
  type ProjectEditorSelectionAction,
} from './editor/ProjectMarkdownEditor';
import { jumpToProjectHeading } from './editor/projectReadingActions';
import type { ProjectFileReadResult } from './live-types';
import { extractOutlineHeadings, preprocessProjectReadingMarkdown, type OutlineHeading } from './project-file-utils';
import { ProjectOutlineRail } from './ProjectFileStagePanels';

const FENCED_CODE_RE = /```[\s\S]*?```|~~~[\s\S]*?~~~/g;
const PDF_PAGE_CITE_RE = /\[(?:([^\]\n]+?)\s+)?p\.(\d+)(?:\s*[-–—]\s*\d+)?\](?!\()/gi;

/**
 * Extracts unique, sorted `[p.N]` page numbers cited for the current PDF inside companion notes.
 * Ignores fenced code blocks, Markdown link labels `[see p.3](url)`, and citations targeting another PDF.
 */
export function extractCitedPdfPages(markdown: string | undefined, currentPdfName?: string): number[] {
  if (!markdown) return [];
  const cleaned = markdown.replace(FENCED_CODE_RE, '');
  const curNameLower = currentPdfName?.trim().toLowerCase();
  const pages = new Set<number>();
  for (const match of cleaned.matchAll(PDF_PAGE_CITE_RE)) {
    const explicitFile = match[1]?.trim();
    if (explicitFile && curNameLower) {
      const explicitBase = explicitFile.replace(/\\/g, '/').split('/').pop()?.toLowerCase();
      if (explicitBase !== curNameLower && explicitFile.toLowerCase() !== curNameLower) continue;
    }
    const num = Number.parseInt(match[2] ?? '', 10);
    if (Number.isInteger(num) && num >= 1) pages.add(num);
  }
  return Array.from(pages).sort((a, b) => a - b);
}

export function ProjectPdfNotesPane(props: {
  variant: 'split' | 'full';
  projectId: string;
  projectRootPath?: string;
  file: ProjectFileReadResult;
  canWrite: boolean;
  saving: boolean;
  autoSaveEnabled?: boolean;
  pdfPageAnchor: number;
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
  onCompanionCitationClick: (cite: { fileName?: string; page: number; endPage?: number }) => void;
  onOpenLink: (target: string) => void;
  onOpenStandaloneNotes?: (relPath: string) => void;
  onAskPdfPrompt?: (params: { prompt: string; sendImmediately?: boolean }) => void;
  onAskAiSelection?: (payload: { relPath: string; selectedText: string; promptPrefix: string }) => void;
  resolveLocalImageUrl?: (rawHref: string) => Promise<{ url: string; name: string } | null>;
  onOpenImageLightbox?: (url: string, alt: string) => void;
  onAssetSaved?: () => void;
}) {
  const { t } = usePreferences();
  const [outlineOpen, setOutlineOpen] = createSignal(false);
  const [modeMenuOpen, setModeMenuOpen] = createSignal(false);
  let modeBtnRef: HTMLButtonElement | undefined;
  const [scrollLine, setScrollLine] = createSignal<number>();
  const [scrollLineSeq, setScrollLineSeq] = createSignal(0);
  const [insertSnippet, setInsertSnippet] = createSignal<{ seq: number; text: string }>();
  let insertSeq = 0;
  let readingEl: HTMLDivElement | undefined;

  const resolvedNotesRelPath = createMemo(
    () => props.companionNotesRelPath ?? `${props.file.relPath.replace(/\.[^/.]+$/, '')}.notes.md`,
  );
  const notesFileName = createMemo(() => resolvedNotesRelPath().split('/').pop() ?? `${props.file.name}.notes.md`);
  const activeMarkdownText = createMemo(() =>
    props.notesEditing ? props.notesDraft : (props.companionNotesContent ?? ''),
  );
  const hasContent = createMemo(() => Boolean(props.companionNotesContent?.trim()));
  // Clear pending snippet whenever exiting edit mode or switching files so remount never replays it.
  createEffect(
    () => ({ editing: props.notesEditing, rel: props.file.relPath }),
    ({ editing }) => {
      if (!editing) setInsertSnippet(undefined);
    },
  );

  const citedPages = createMemo(() => extractCitedPdfPages(activeMarkdownText(), props.file.name));
  const outlineHeadings = createMemo(() => extractOutlineHeadings(activeMarkdownText()));
  const stats = createMemo(() =>
    activeMarkdownText().trim() ? computeMarkdownDocumentStats(activeMarkdownText()) : null,
  );

  const processedReadingMarkdown = createMemo(() => {
    const raw = props.companionNotesContent;
    if (!raw) return '';
    // `preprocessProjectReadingMarkdown` already strips YAML frontmatter once.
    return preprocessProjectReadingMarkdown(raw, resolvedNotesRelPath());
  });

  function handleInsertPageAnchor() {
    insertSeq += 1;
    setInsertSnippet({ seq: insertSeq, text: `[p.${props.pdfPageAnchor}] ` });
  }

  function handleJumpHeading(heading: OutlineHeading) {
    jumpToProjectHeading({
      heading,
      docMode: props.notesEditing ? props.notesMode : 'read',
      readingContainer: readingEl,
      onJumpEditorLine: (line) => {
        setScrollLine(line);
        setScrollLineSeq((v) => v + 1);
      },
    });
  }

  async function handleCopyNotes() {
    const text = activeMarkdownText();
    if (!text.trim()) return;
    try {
      await navigator.clipboard.writeText(text);
      toast.success(t('common.action.copied'));
    } catch {
      // Clipboard unavailable in restricted contexts.
    }
  }

  function handleAskSummarizeOrRefine() {
    const notesPath = resolvedNotesRelPath();
    if (!hasContent()) {
      props.onAskPdfPrompt?.({
        prompt: t('desktop.projects.pdfSummarizePrompt', { pdfPath: props.file.relPath, notesPath }),
        sendImmediately: true,
      });
    } else {
      props.onAskPdfPrompt?.({
        prompt: t('desktop.projects.pdfRefineNotesPrompt', { pdfPath: props.file.relPath, notesPath }),
        sendImmediately: false,
      });
    }
  }

  function handleReadingClick(event: MouseEvent) {
    const targetEl = event.target as HTMLElement | null;
    const linkEl = targetEl?.closest('a[href]') as HTMLAnchorElement | null;
    if (linkEl) {
      const href = linkEl.getAttribute('href') ?? '';
      if (href.startsWith('#project-link:')) {
        event.preventDefault();
        event.stopPropagation();
        const raw = href.slice('#project-link:'.length);
        let decoded = raw;
        try {
          decoded = decodeURIComponent(raw);
        } catch {
          // Keep raw target if percent-encoding is malformed.
        }
        if (decoded.startsWith('#') && decoded.length > 1) {
          const hit = findOutlineHeadingByAnchor(outlineHeadings(), decoded.slice(1));
          if (hit) {
            handleJumpHeading(hit);
            return;
          }
        }
        props.onOpenLink(decoded);
        return;
      }
      if (href.startsWith('#') && href.length > 1) {
        event.preventDefault();
        event.stopPropagation();
        const hit = findOutlineHeadingByAnchor(outlineHeadings(), href.slice(1));
        if (hit) handleJumpHeading(hit);
        else props.onOpenLink(href);
        return;
      }
      if (href && !/^(?:https?:|mailto:|tel:|#)/i.test(href)) {
        event.preventDefault();
        event.stopPropagation();
        props.onOpenLink(href);
        return;
      }
    }

    const copyPathEl = targetEl?.closest<HTMLElement>('[data-copy-path]');
    const copyPath = copyPathEl?.dataset.copyPath?.trim();
    if (copyPath) {
      const isRel = !copyPath.startsWith('/') && !/^[a-zA-Z]:[\\/]/.test(copyPath);
      const targetRel = isRel
        ? copyPath
        : resolveProjectFileLinkCandidate({ rawPath: copyPath, projectRootPath: props.projectRootPath })?.relPath;
      if (targetRel) {
        event.preventDefault();
        event.stopPropagation();
        props.onOpenLink(targetRel);
        return;
      }
    }

    if (!props.canWrite) return;
    const inputTarget = event.target as HTMLInputElement | null;
    if (inputTarget?.tagName !== 'INPUT' || inputTarget.type !== 'checkbox') return;
    const container = event.currentTarget as HTMLElement;
    const boxes = Array.from(container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'));
    const idx = boxes.indexOf(inputTarget);
    if (idx >= 0) {
      void Promise.resolve(props.onToggleNotesCheckbox(idx)).then((ok) => {
        if (ok === false) inputTarget.checked = !inputTarget.checked;
      });
    }
  }

  return (
    <section class={['project-pdf-notes-pane', props.variant === 'full' ? 'is-full' : 'is-split']}>
      <header class="project-pdf-notes-header">
        <div class="project-pdf-notes-heading">
          <strong class="project-pdf-notes-title" title={notesFileName()}>
            {notesFileName()}
          </strong>
          <Show when={props.notesDirty}>
            <span class="project-dirty-dot" title={t('desktop.projects.unsavedIndicator')} />
          </Show>
          <Show when={props.variant === 'full' && stats()}>
            {(st) => (
              <span class="project-pdf-notes-stats">
                {t('desktop.projects.statsChars', { count: st().chars })}
                <Show when={citedPages().length > 0}>
                  {' · '}
                  {t('desktop.projects.pdfNotesCitationCount', { count: citedPages().length })}
                </Show>
              </span>
            )}
          </Show>
        </div>

        <div class="project-pdf-notes-actions">
          <Show when={props.variant === 'full' && outlineHeadings().length > 0}>
            <button
              type="button"
              class={['icon-button', { 'is-active': outlineOpen() }]}
              title={t('desktop.projects.outlineToc')}
              onClick={() => setOutlineOpen((v) => !v)}
            >
              <Icon name="list" size="xs" />
            </button>
          </Show>

          <Show when={(hasContent() || props.notesEditing) && !(props.variant === 'split' && props.notesEditing)}>
            <button
              type="button"
              class="icon-button"
              title={t('desktop.projects.pdfCopyNotes')}
              onClick={() => void handleCopyNotes()}
            >
              <Icon name="copy" size="xs" />
            </button>
          </Show>

          <Show when={props.onAskPdfPrompt && hasContent() && !(props.variant === 'split' && props.notesEditing)}>
            <button
              type="button"
              class="icon-button"
              title={t('desktop.projects.pdfAskNotesAi')}
              onClick={handleAskSummarizeOrRefine}
            >
              <Icon name="sparkles" size="xs" />
            </button>
          </Show>

          <Show
            when={
              props.companionNotesExists &&
              props.onOpenStandaloneNotes &&
              !(props.variant === 'split' && props.notesEditing)
            }
          >
            <button
              type="button"
              class="icon-button"
              title={t('desktop.projects.pdfOpenStandaloneNotes')}
              onClick={() => props.onOpenStandaloneNotes?.(resolvedNotesRelPath())}
            >
              <Icon name="arrowUpRight" size="xs" />
            </button>
          </Show>

          <Show when={props.canWrite && (hasContent() || props.notesEditing)}>
            <Show when={props.notesEditing}>
              <button
                type="button"
                class="project-ghost-btn project-pdf-insert-anchor-btn"
                title={t('desktop.projects.pdfInsertPageAnchor', { page: props.pdfPageAnchor })}
                onClick={handleInsertPageAnchor}
              >
                <Icon name="plus" size="xs" />
                <span>{`p.${props.pdfPageAnchor}`}</span>
              </button>
              <Show
                when={props.autoSaveEnabled}
                fallback={
                  <Show when={props.notesDirty || props.saving}>
                    <button
                      type="button"
                      class="project-neutral-cta"
                      disabled={props.saving || !props.notesDirty}
                      onClick={() => props.onSaveCompanionNotes(false)}
                    >
                      {props.saving ? t('desktop.projects.saving') : t('desktop.projects.saveFile')}
                    </button>
                  </Show>
                }
              >
                <span
                  class={[
                    'project-autosave-status',
                    { 'is-saving': props.saving, 'is-dirty': props.notesDirty && !props.saving },
                  ]}
                >
                  <span class="project-autosave-dot" aria-hidden="true" />
                  <span>
                    {props.saving
                      ? t('desktop.projects.autoSaveSaving')
                      : props.notesDirty
                        ? t('desktop.projects.autoSavePending')
                        : t('desktop.projects.autoSaveSaved')}
                  </span>
                </span>
              </Show>
            </Show>

            <button
              ref={modeBtnRef}
              type="button"
              class={['project-mode-pill', { 'is-open': modeMenuOpen() }]}
              aria-haspopup="menu"
              aria-expanded={modeMenuOpen() ? 'true' : 'false'}
              onClick={() => setModeMenuOpen((v) => !v)}
            >
              <Icon name={!props.notesEditing ? 'eye' : props.notesMode === 'source' ? 'fileCode' : 'edit'} size="xs" />
              <span>
                {!props.notesEditing
                  ? t('desktop.projects.modeRead')
                  : props.notesMode === 'source'
                    ? t('desktop.projects.modeSource')
                    : t('desktop.projects.modeLivePreview')}
              </span>
              <Icon name="down" size="xs" />
            </button>

            <AnchoredMenuPortal
              open={modeMenuOpen()}
              anchorEl={modeBtnRef}
              align="end"
              minWidth={164}
              class="project-portal-menu project-mode-menu"
              onClose={() => setModeMenuOpen(false)}
            >
              <button
                type="button"
                role="menuitem"
                class={[
                  'project-popover-item',
                  { 'is-selected': props.notesEditing && props.notesMode === 'live_preview' },
                ]}
                onClick={() => {
                  setModeMenuOpen(false);
                  props.onStartNotesEdit('live_preview');
                }}
              >
                <Icon name="edit" size="sm" />
                <span class="project-tree-name">{t('desktop.projects.modeLivePreview')}</span>
                <Show when={props.notesEditing && props.notesMode === 'live_preview'}>
                  <Icon name="check" size="xs" />
                </Show>
              </button>
              <button
                type="button"
                role="menuitem"
                class={['project-popover-item', { 'is-selected': !props.notesEditing }]}
                onClick={() => {
                  setModeMenuOpen(false);
                  props.onFinishNotesEdit();
                }}
              >
                <Icon name="eye" size="sm" />
                <span class="project-tree-name">{t('desktop.projects.modeRead')}</span>
                <Show when={!props.notesEditing}>
                  <Icon name="check" size="xs" />
                </Show>
              </button>
              <button
                type="button"
                role="menuitem"
                class={['project-popover-item', { 'is-selected': props.notesEditing && props.notesMode === 'source' }]}
                onClick={() => {
                  setModeMenuOpen(false);
                  props.onStartNotesEdit('source');
                }}
              >
                <Icon name="fileCode" size="sm" />
                <span class="project-tree-name">{t('desktop.projects.modeSource')}</span>
                <Show when={props.notesEditing && props.notesMode === 'source'}>
                  <Icon name="check" size="xs" />
                </Show>
              </button>
            </AnchoredMenuPortal>
          </Show>
        </div>
      </header>

      <Show when={citedPages().length > 0}>
        <div class="project-pdf-cited-rail" aria-label={t('desktop.projects.pdfCitedPages')}>
          <span class="project-pdf-cited-label">{t('desktop.projects.pdfCitedPages')}</span>
          <div class="project-pdf-cited-chips">
            <For each={citedPages()}>
              {(page) => (
                <button
                  type="button"
                  class={['md-pdf-cite-chip', { 'is-current': page === props.pdfPageAnchor }]}
                  onClick={() => props.onCompanionCitationClick({ page })}
                >
                  {`p.${page}`}
                </button>
              )}
            </For>
          </div>
        </div>
      </Show>

      <div class={['project-pdf-notes-body', { 'is-editing': props.notesEditing }]}>
        <Show
          when={props.notesEditing}
          fallback={
            <Show
              when={hasContent()}
              fallback={
                <div class="project-pdf-notes-empty">
                  <Icon name="fileDoc" size="lg" />
                  <h4 class="project-pdf-notes-empty-title">{t('desktop.projects.pdfNotesEmptyTitle')}</h4>
                  <p class="project-pdf-notes-empty-desc">{t('desktop.projects.pdfNotesEmptyDesc')}</p>
                  <div class="project-pdf-notes-empty-actions">
                    <Show when={props.canWrite}>
                      <button
                        type="button"
                        class="project-neutral-cta"
                        onClick={() => props.onStartNotesEdit('live_preview')}
                      >
                        <Icon name="edit" size="xs" />
                        <span>{t('desktop.projects.pdfNotesStartWriting')}</span>
                      </button>
                    </Show>
                    <Show when={props.onAskPdfPrompt}>
                      <button type="button" class="project-ghost-btn" onClick={handleAskSummarizeOrRefine}>
                        <Icon name="sparkles" size="xs" />
                        <span>{t('desktop.projects.pdfSummarizeWithAi')}</span>
                      </button>
                    </Show>
                  </div>
                </div>
              }
            >
              <div class="project-pdf-notes-read-wrap">
                <div ref={readingEl} class="project-pdf-notes-read-content" onClick={handleReadingClick}>
                  <MarkdownContent
                    text={processedReadingMarkdown()}
                    scopeKey={`${props.projectId}:${resolvedNotesRelPath()}`}
                    onNotice={(msg) => toast.info(msg)}
                    onOpenPdfCitation={props.onCompanionCitationClick}
                    interactiveTaskCheckboxes={props.canWrite}
                    resolveLocalImageUrl={props.resolveLocalImageUrl}
                    onOpenImageLightbox={props.onOpenImageLightbox}
                  />
                </div>
                <Show when={props.variant === 'full' && outlineOpen() && outlineHeadings().length > 0}>
                  <ProjectOutlineRail headings={outlineHeadings()} onJumpHeading={handleJumpHeading} />
                </Show>
              </div>
            </Show>
          }
        >
          <div class="project-pdf-notes-editor-wrap">
            <div class="project-pdf-notes-editor-main">
              <ProjectMarkdownEditor
                projectId={props.projectId}
                relPath={resolvedNotesRelPath()}
                value={props.notesDraft}
                mode={props.notesMode}
                isMarkdown={true}
                compact={props.variant === 'split'}
                readOnly={!props.canWrite}
                initialCursorEnd={true}
                scrollToLine={scrollLine()}
                scrollToLineSeq={scrollLineSeq()}
                insertSnippet={insertSnippet()}
                onInsertSnippetConsumed={(seq) => setInsertSnippet((cur) => (cur?.seq === seq ? undefined : cur))}
                onChange={props.onChangeNotesDraft}
                onComposingChange={props.onNotesComposingChange}
                onSave={() => props.onSaveCompanionNotes(false)}
                onOpenLink={props.onOpenLink}
                onAskAiSelection={
                  props.onAskAiSelection
                    ? (act: ProjectEditorSelectionAction) =>
                        props.onAskAiSelection?.({
                          relPath: resolvedNotesRelPath(),
                          selectedText: act.selectedText,
                          promptPrefix: act.promptPrefix,
                        })
                    : undefined
                }
                onOpenImageLightbox={props.onOpenImageLightbox}
                onAssetSaved={props.onAssetSaved}
              />
            </div>
            <Show when={props.variant === 'full' && outlineOpen() && outlineHeadings().length > 0}>
              <ProjectOutlineRail headings={outlineHeadings()} onJumpHeading={handleJumpHeading} />
            </Show>
          </div>
        </Show>
      </div>
    </section>
  );
}
