import { PROJECT_READING_CAPABILITY } from '@tidehand/remote-protocol';
import { createSignal, For, Show } from 'solid-js';
import { invoke } from '../../app/host';
import { useRemoteContext } from '../../app/remote-context';
import { formatShortcutDisplay } from '../../app/shortcuts';
import { usePreferences } from '../../i18n/preferences';
import { AnchoredMenuPortal } from '../../ui/AnchoredMenuPortal';
import { Icon, type IconName } from '../../ui/icons';
import { toast } from '../../ui/toast';
import type { ProjectEditorMode } from './editor/ProjectMarkdownEditor';
import type {
  ProjectActiveSelection,
  ProjectConversationSummary,
  ProjectFileEntry,
  ProjectFileReadResult,
  ProjectFolderViewMode,
} from './live-types';
import { ProjectBreadcrumbBar } from './ProjectBreadcrumbBar';
import { ProjectCompileExportModal } from './ProjectCompileExportModal';
import { ProjectFileHistoryModal } from './ProjectFileHistoryModal';
import { requestTree } from './project-directory-shortcuts';
import type { DocStageMode } from './project-file-utils';
import { ProjectReading } from './ProjectReading';

export function ProjectFileToolbar(props: {
  projectId: string;
  readingEnabled?: boolean;
  onResume?: (selection: ProjectActiveSelection) => void;
  canWrite?: boolean;
  canManage?: boolean;
  canCreateEntry?: boolean;
  canRenameCurrent?: boolean;
  onSelectEntry?: (selection: ProjectActiveSelection) => void;
  selection: ProjectActiveSelection;
  file?: ProjectFileReadResult;
  dirty: boolean;
  csvDirty: boolean;
  saving: boolean;
  autoSaveEnabled?: boolean;
  autoSaveStatus?: 'idle' | 'saving' | 'saved' | 'paused';
  onToggleAutoSave?: (enabled: boolean) => void;
  onRequestAddProperty?: () => void;
  folderMode: ProjectFolderViewMode;
  folderEntries?: readonly ProjectFileEntry[];
  onChangeFolderMode: (mode: ProjectFolderViewMode) => void;
  zenMode?: boolean;
  onToggleZenMode?: () => void;
  docMode: DocStageMode;
  canSplitView?: boolean;
  onSetDocModeRead: () => void;
  onStartEdit: (mode: ProjectEditorMode | 'split') => void;
  onCancelTextEdit: () => void;
  onSaveTextEdit: (exitToRead: boolean) => void;
  isMarkdownFile: boolean;
  isHtmlFile?: boolean;
  onReloadHtml?: () => void;
  onExpandHtml?: () => void;
  onViewHtmlSourceReadOnly?: () => void;
  canEditCurrentFile: boolean;
  effectiveEditable?: boolean;
  canRestoreHistory?: boolean;
  historySha256?: string;
  outlineOpen?: boolean;
  hasOutline?: boolean;
  onToggleOutline?: () => void;
  canReadAloud?: boolean;
  isReadingAloud?: boolean;
  onToggleReadAloud?: () => void;
  onCopyRichText?: () => void;
  onExportHtml?: () => void;
  onExportPdf?: () => void;
  rawCsvMode: boolean;
  onSetRawCsvMode?: (raw: boolean) => void;
  onAddCsvRow: () => void;
  onSaveCsvEdit: () => void;
  isPdfFile?: boolean;
  pdfView?: 'source' | 'split' | 'notes';
  pdfNotesDirty?: boolean;
  pdfHasCompanionNotes?: boolean;
  onChangePdfView?: (mode: 'source' | 'split' | 'notes') => void;
  onSummarizePdf?: () => void;
  relatedList: readonly ProjectConversationSummary[];
  onOpenConversation: (conv: ProjectConversationSummary) => void;
  onQuoteFileToChat?: (relPath: string, kind?: 'file' | 'dir') => void;
  onFileRestored?: () => void;
}) {
  const { t } = usePreferences();
  const remote = useRemoteContext();
  const supportsProjectsV6 = () =>
    !remote.isRemote() || Boolean(remote.activeHost()?.capabilities?.includes('projects-v6'));
  const supportsReadingSync = () =>
    !remote.isRemote() || Boolean(remote.activeHost()?.capabilities?.includes(PROJECT_READING_CAPABILITY));
  const [modeMenuOpen, setModeMenuOpen] = createSignal(false);
  const [moreMenuOpen, setMoreMenuOpen] = createSignal(false);
  const [folderModeMenuOpen, setFolderModeMenuOpen] = createSignal(false);
  const [folderMoreOpen, setFolderMoreOpen] = createSignal(false);
  const [csvModeOpen, setCsvModeOpen] = createSignal(false);
  const [pdfModeOpen, setPdfModeOpen] = createSignal(false);
  const [historyOpen, setHistoryOpen] = createSignal(false);
  const [compileOpen, setCompileOpen] = createSignal(false);
  let modeBtnRef: HTMLButtonElement | undefined;
  let moreBtnRef: HTMLButtonElement | undefined;
  let folderModeBtnRef: HTMLButtonElement | undefined;
  let folderMoreBtnRef: HTMLButtonElement | undefined;
  let csvModeBtnRef: HTMLButtonElement | undefined;
  let pdfModeBtnRef: HTMLButtonElement | undefined;

  const folderModesMeta = [
    ['list', 'list', 'desktop.projects.viewList'],
    ['table', 'fileSheet', 'desktop.projects.viewTable'],
    ['gallery', 'grid', 'desktop.projects.viewGallery'],
    ['calendar', 'calendar', 'desktop.projects.viewCalendar'],
  ] as const;

  const currentFolderModeMeta = () => folderModesMeta.find(([m]) => m === props.folderMode) ?? folderModesMeta[0];

  const currentModeMeta = (): { icon: IconName; label: string } => {
    if (props.docMode === 'read') {
      return {
        icon: 'eye',
        label: props.isHtmlFile ? t('common.action.preview') : t('desktop.projects.modeRead'),
      };
    }
    if (props.docMode === 'live_preview') {
      return { icon: 'edit', label: t('desktop.projects.modeLivePreview') };
    }
    if (props.docMode === 'split') {
      return { icon: 'split', label: t('desktop.projects.modeSplit') };
    }
    return { icon: 'fileCode', label: t('desktop.projects.modeSource') };
  };

  const shouldShowTierBadge = () => {
    const f = props.file;
    if (!f || props.selection.kind !== 'file') return false;
    if (props.effectiveEditable && !props.isMarkdownFile) return true;
    const editable = f.capability.tier === 'editable' || Boolean(props.effectiveEditable);
    return !editable || Boolean(f.capability.aiReadOnly);
  };

  return (
    <div class="project-file-toolbar">
      <div class="project-file-crumb">
        <ProjectBreadcrumbBar
          projectId={props.projectId}
          selection={props.selection}
          canWrite={props.canWrite}
          canManage={props.canManage}
          canCreate={props.canCreateEntry}
          canRenameCurrent={props.canRenameCurrent}
          onSelectEntry={props.onSelectEntry}
        />
        <Show when={props.selection.kind === 'file' && shouldShowTierBadge() && props.file}>
          {(f) => (
            <span class="project-tier-meta">
              <Show
                when={!(f().capability.tier === 'editable' || props.effectiveEditable)}
                fallback={
                  <Show when={props.effectiveEditable && !props.isMarkdownFile}>
                    <span>{t('desktop.projects.tierEditable')}</span>
                  </Show>
                }
              >
                <span>
                  {t(
                    f().capability.tier === 'view_only'
                      ? 'desktop.projects.tierViewOnly'
                      : 'desktop.projects.tierExternalOnly',
                  )}
                </span>
              </Show>
              <Show when={f().capability.aiReadOnly}>
                <Icon name="shield" size="xs" />
                <span>{t('desktop.projects.aiReadOnlyBadge')}</span>
              </Show>
            </span>
          )}
        </Show>
      </div>

      <div class="project-file-actions">
        <Show when={props.selection.kind === 'dir'}>
          <button
            ref={folderModeBtnRef}
            type="button"
            class={['project-mode-pill', { 'is-open': folderModeMenuOpen() }]}
            aria-haspopup="menu"
            aria-expanded={folderModeMenuOpen() ? 'true' : 'false'}
            onClick={() => setFolderModeMenuOpen((v) => !v)}
          >
            <Icon name={currentFolderModeMeta()[1]} size="xs" />
            <span>{t(currentFolderModeMeta()[2])}</span>
            <Icon name="down" size="xs" />
          </button>

          <AnchoredMenuPortal
            open={folderModeMenuOpen()}
            anchorEl={folderModeBtnRef}
            align="end"
            minWidth={156}
            class="project-portal-menu project-mode-menu"
            onClose={() => setFolderModeMenuOpen(false)}
          >
            <For each={folderModesMeta}>
              {([mode, icon, labelKey]) => (
                <button
                  type="button"
                  role="menuitem"
                  class={['project-popover-item', { 'is-selected': props.folderMode === mode }]}
                  onClick={() => {
                    setFolderModeMenuOpen(false);
                    props.onChangeFolderMode(mode);
                  }}
                >
                  <Icon name={icon} size="sm" />
                  <span class="project-tree-name">{t(labelKey)}</span>
                  <Show when={props.folderMode === mode}>
                    <Icon name="check" size="xs" />
                  </Show>
                </button>
              )}
            </For>
          </AnchoredMenuPortal>

          <Show when={supportsProjectsV6()}>
            <button
              type="button"
              class="project-ghost-btn"
              title={t('desktop.projects.compileExportTitle')}
              onClick={() => setCompileOpen(true)}
            >
              <Icon name="upload" size="xs" />
              <span>{t('desktop.projects.compileExportBtn')}</span>
            </button>
          </Show>

          <Show when={props.onQuoteFileToChat}>
            <button
              type="button"
              class="icon-button"
              title={t('desktop.projects.quoteFolderToChat')}
              aria-label={t('desktop.projects.quoteFolderToChat')}
              onClick={() => props.onQuoteFileToChat?.(props.selection.relPath, 'dir')}
            >
              <span aria-hidden="true" style={{ 'font-weight': 600, 'font-size': '14px', 'line-height': 1 }}>
                @
              </span>
            </button>
          </Show>

          <Show when={props.canCreateEntry || !remote.isRemote()}>
            <button
              ref={folderMoreBtnRef}
              type="button"
              class={['icon-button', { 'is-active': folderMoreOpen() }]}
              title={t('desktop.projects.folderMoreActions')}
              aria-label={t('desktop.projects.folderMoreActions')}
              aria-haspopup="menu"
              aria-expanded={folderMoreOpen() ? 'true' : 'false'}
              onClick={() => setFolderMoreOpen((v) => !v)}
            >
              <Icon name="more" size="xs" />
            </button>
            <AnchoredMenuPortal
              open={folderMoreOpen()}
              anchorEl={folderMoreBtnRef}
              align="end"
              minWidth={204}
              class="project-portal-menu"
              onClose={() => setFolderMoreOpen(false)}
            >
              <Show when={props.canCreateEntry}>
                <button
                  type="button"
                  role="menuitem"
                  class="project-popover-item"
                  onClick={() => {
                    setFolderMoreOpen(false);
                    requestTree({ action: 'new', projectId: props.projectId, path: props.selection.relPath });
                  }}
                >
                  <Icon name="plus" size="sm" />
                  <span>{t('desktop.projects.navNewHere')}</span>
                </button>
              </Show>
              <Show when={!remote.isRemote()}>
                <Show when={props.canCreateEntry}>
                  <div class="project-popover-divider" />
                </Show>
                <button
                  type="button"
                  role="menuitem"
                  class="project-popover-item"
                  onClick={() => {
                    setFolderMoreOpen(false);
                    void invoke('projects.files.revealInFinder', {
                      projectId: props.projectId,
                      relPath: props.selection.relPath,
                    }).catch((err) => toast.error(String(err)));
                  }}
                >
                  <Icon name="folder" size="sm" />
                  <span>{t('desktop.projects.revealInFinder')}</span>
                </button>
              </Show>
            </AnchoredMenuPortal>
          </Show>
        </Show>

        <Show when={props.selection.kind === 'file'}>
          <Show when={props.isReadingAloud && props.onToggleReadAloud}>
            <button
              type="button"
              class="project-ghost-btn is-active"
              title={t('desktop.projects.stopReadAloud')}
              onClick={() => props.onToggleReadAloud?.()}
            >
              <Icon name="stop" size="xs" />
              <span>{t('desktop.projects.stopReadAloud')}</span>
            </button>
          </Show>

          <Show when={props.isHtmlFile && props.docMode !== 'source'}>
            <Show when={props.onReloadHtml}>
              <button
                type="button"
                class="icon-button"
                title={t('desktop.projects.htmlReloadPreview')}
                aria-label={t('desktop.projects.htmlReloadPreview')}
                onClick={() => props.onReloadHtml?.()}
              >
                <Icon name="refresh" size="xs" />
              </button>
            </Show>
            <Show when={props.onExpandHtml}>
              <button
                type="button"
                class="icon-button"
                title={t('desktop.execution.expandPreview')}
                aria-label={t('desktop.execution.expandPreview')}
                onClick={() => props.onExpandHtml?.()}
              >
                <Icon name="expand" size="xs" />
              </button>
            </Show>
          </Show>

          <Show when={props.canEditCurrentFile && !props.file?.csvPreview}>
            <Show
              when={props.isMarkdownFile || props.isHtmlFile}
              fallback={
                <Show
                  when={props.docMode !== 'read'}
                  fallback={
                    <button type="button" class="project-ghost-btn" onClick={() => props.onStartEdit('source')}>
                      <Icon name="edit" size="xs" />
                      <span>{t('desktop.projects.editFile')}</span>
                    </button>
                  }
                >
                  <button type="button" class="project-ghost-btn" onClick={props.onCancelTextEdit}>
                    {t('desktop.projects.cancelEdit')}
                  </button>
                  <button
                    type="button"
                    class="project-neutral-cta"
                    disabled={props.saving}
                    onClick={() => props.onSaveTextEdit(true)}
                  >
                    {props.saving ? t('desktop.projects.saving') : t('desktop.projects.saveFile')}
                  </button>
                </Show>
              }
            >
              <Show when={props.docMode !== 'read'}>
                <Show when={props.autoSaveEnabled !== false}>
                  <span
                    class={[
                      'project-autosave-status',
                      {
                        'is-saving': props.saving || props.autoSaveStatus === 'saving',
                        'is-paused': props.autoSaveStatus === 'paused',
                        'is-dirty': props.dirty && !props.saving,
                      },
                    ]}
                  >
                    <span class="project-autosave-dot" aria-hidden="true" />
                    <span>
                      {props.saving || props.autoSaveStatus === 'saving'
                        ? t('desktop.projects.autoSaveSaving')
                        : props.autoSaveStatus === 'paused'
                          ? t('desktop.projects.autoSavePaused')
                          : props.dirty
                            ? t('desktop.projects.autoSavePending')
                            : t('desktop.projects.autoSaveSaved')}
                    </span>
                  </span>
                </Show>
                <Show
                  when={
                    (props.autoSaveEnabled === false || props.autoSaveStatus === 'paused') &&
                    (props.dirty || props.saving)
                  }
                >
                  <button
                    type="button"
                    class="project-neutral-cta"
                    disabled={props.saving || !props.dirty}
                    onClick={() => props.onSaveTextEdit(false)}
                  >
                    {props.saving ? t('desktop.projects.saving') : t('desktop.projects.saveFile')}
                  </button>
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
                <Icon name={currentModeMeta().icon} size="xs" />
                <span>{currentModeMeta().label}</span>
                <Icon name="down" size="xs" />
              </button>

              <AnchoredMenuPortal
                open={modeMenuOpen()}
                anchorEl={modeBtnRef}
                align="end"
                minWidth={172}
                class="project-portal-menu project-mode-menu"
                onClose={() => setModeMenuOpen(false)}
              >
                <Show when={props.isMarkdownFile}>
                  <button
                    type="button"
                    role="menuitem"
                    class={['project-popover-item', { 'is-selected': props.docMode === 'live_preview' }]}
                    onClick={() => {
                      setModeMenuOpen(false);
                      props.onStartEdit('live_preview');
                    }}
                  >
                    <Icon name="edit" size="sm" />
                    <span class="project-tree-name">{t('desktop.projects.modeLivePreview')}</span>
                    <Show
                      when={props.docMode === 'live_preview'}
                      fallback={
                        <Show when={props.docMode === 'read'}>
                          <span class="project-menu-kbd">{formatShortcutDisplay('Mod+E', t)}</span>
                        </Show>
                      }
                    >
                      <Icon name="check" size="xs" />
                    </Show>
                  </button>
                </Show>
                <button
                  type="button"
                  role="menuitem"
                  class={['project-popover-item', { 'is-selected': props.docMode === 'read' }]}
                  onClick={() => {
                    setModeMenuOpen(false);
                    props.onSetDocModeRead();
                  }}
                >
                  <Icon name="eye" size="sm" />
                  <span class="project-tree-name">
                    {props.isHtmlFile ? t('common.action.preview') : t('desktop.projects.modeRead')}
                  </span>
                  <Show
                    when={props.docMode === 'read'}
                    fallback={
                      <Show when={props.isMarkdownFile}>
                        <span class="project-menu-kbd">{formatShortcutDisplay('Mod+E', t)}</span>
                      </Show>
                    }
                  >
                    <Icon name="check" size="xs" />
                  </Show>
                </button>
                <Show when={props.canSplitView !== false}>
                  <button
                    type="button"
                    role="menuitem"
                    class={['project-popover-item', { 'is-selected': props.docMode === 'split' }]}
                    onClick={() => {
                      setModeMenuOpen(false);
                      props.onStartEdit('split');
                    }}
                  >
                    <Icon name="split" size="sm" />
                    <span class="project-tree-name">{t('desktop.projects.modeSplit')}</span>
                    <Show when={props.docMode === 'split'}>
                      <Icon name="check" size="xs" />
                    </Show>
                  </button>
                </Show>
                <button
                  type="button"
                  role="menuitem"
                  class={['project-popover-item', { 'is-selected': props.docMode === 'source' }]}
                  onClick={() => {
                    setModeMenuOpen(false);
                    props.onStartEdit('source');
                  }}
                >
                  <Icon name="fileCode" size="sm" />
                  <span class="project-tree-name">{t('desktop.projects.modeSource')}</span>
                  <Show when={props.docMode === 'source'}>
                    <Icon name="check" size="xs" />
                  </Show>
                </button>
              </AnchoredMenuPortal>
            </Show>
          </Show>

          <Show when={props.isHtmlFile && !props.canEditCurrentFile}>
            <button
              ref={modeBtnRef}
              type="button"
              class={['project-mode-pill', { 'is-open': modeMenuOpen() }]}
              aria-haspopup="menu"
              aria-expanded={modeMenuOpen() ? 'true' : 'false'}
              onClick={() => setModeMenuOpen((v) => !v)}
            >
              <Icon name={currentModeMeta().icon} size="xs" />
              <span>{currentModeMeta().label}</span>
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
                class={['project-popover-item', { 'is-selected': props.docMode === 'read' }]}
                onClick={() => {
                  setModeMenuOpen(false);
                  props.onSetDocModeRead();
                }}
              >
                <Icon name="eye" size="sm" />
                <span class="project-tree-name">{t('common.action.preview')}</span>
                <Show when={props.docMode === 'read'}>
                  <Icon name="check" size="xs" />
                </Show>
              </button>
              <button
                type="button"
                role="menuitem"
                class={['project-popover-item', { 'is-selected': props.docMode === 'source' }]}
                onClick={() => {
                  setModeMenuOpen(false);
                  props.onViewHtmlSourceReadOnly?.();
                }}
              >
                <Icon name="fileCode" size="sm" />
                <span class="project-tree-name">{t('desktop.projects.modeSource')}</span>
                <Show when={props.docMode === 'source'}>
                  <Icon name="check" size="xs" />
                </Show>
              </button>
            </AnchoredMenuPortal>
          </Show>

          <Show when={props.isPdfFile && props.pdfView && props.onChangePdfView}>
            <Show when={props.pdfView === 'source' && !props.pdfHasCompanionNotes && props.onSummarizePdf}>
              <button type="button" class="project-ghost-btn" onClick={() => props.onSummarizePdf?.()}>
                <Icon name="sparkles" size="xs" />
                <span>{t('desktop.projects.pdfSummarizeWithAi')}</span>
              </button>
            </Show>
            <button
              ref={pdfModeBtnRef}
              type="button"
              class={['project-mode-pill', { 'is-open': pdfModeOpen() }]}
              aria-haspopup="menu"
              aria-expanded={pdfModeOpen() ? 'true' : 'false'}
              onClick={() => setPdfModeOpen((v) => !v)}
            >
              <Icon
                name={props.pdfView === 'split' ? 'split' : props.pdfView === 'notes' ? 'file' : 'filePdf'}
                size="xs"
              />
              <span>
                {t(
                  props.pdfView === 'split'
                    ? 'desktop.projects.pdfSplit'
                    : props.pdfView === 'notes'
                      ? 'desktop.projects.pdfNotes'
                      : 'desktop.projects.pdfSource',
                )}
              </span>
              <Show when={props.pdfNotesDirty}>
                <span class="project-dirty-dot" aria-hidden="true" />
              </Show>
              <Icon name="down" size="xs" />
            </button>
            <AnchoredMenuPortal
              open={pdfModeOpen()}
              anchorEl={pdfModeBtnRef}
              align="end"
              minWidth={172}
              class="project-portal-menu project-mode-menu"
              onClose={() => setPdfModeOpen(false)}
            >
              {(
                [
                  ['source', 'filePdf', 'desktop.projects.pdfSource'],
                  ['split', 'split', 'desktop.projects.pdfSplit'],
                  ['notes', 'file', 'desktop.projects.pdfNotes'],
                ] as const
              ).map(([val, iconName, labelKey]) => (
                <button
                  type="button"
                  role="menuitem"
                  class={['project-popover-item', { 'is-selected': props.pdfView === val }]}
                  onClick={() => {
                    setPdfModeOpen(false);
                    props.onChangePdfView?.(val);
                  }}
                >
                  <Icon name={iconName} size="sm" />
                  <span class="project-tree-name">{t(labelKey)}</span>
                  <Show when={props.pdfView === val}>
                    <Icon name="check" size="xs" />
                  </Show>
                </button>
              ))}
            </AnchoredMenuPortal>
          </Show>

          <Show when={Boolean(props.file?.csvPreview) && props.canEditCurrentFile}>
            <Show when={!props.rawCsvMode && !props.file?.csvPreview?.truncated}>
              <button type="button" class="project-ghost-btn" onClick={props.onAddCsvRow}>
                <Icon name="plus" size="xs" />
                <span>{t('desktop.projects.addRow')}</span>
              </button>
            </Show>
            <Show when={props.rawCsvMode ? props.dirty || props.saving : props.csvDirty || props.saving}>
              <button
                type="button"
                class="project-neutral-cta"
                disabled={props.saving || !(props.rawCsvMode ? props.dirty : props.csvDirty)}
                onClick={() => {
                  if (props.rawCsvMode) props.onSaveTextEdit(false);
                  else props.onSaveCsvEdit();
                }}
              >
                {props.saving ? t('desktop.projects.saving') : t('desktop.projects.saveFile')}
              </button>
            </Show>
            <Show when={props.onSetRawCsvMode}>
              <button
                ref={csvModeBtnRef}
                type="button"
                class={['project-mode-pill', { 'is-open': csvModeOpen() }]}
                aria-haspopup="menu"
                aria-expanded={csvModeOpen() ? 'true' : 'false'}
                onClick={() => setCsvModeOpen((v) => !v)}
              >
                <Icon name={props.rawCsvMode ? 'fileCode' : 'fileSheet'} size="xs" />
                <span>{t(props.rawCsvMode ? 'desktop.projects.modeSource' : 'desktop.projects.csvModeTable')}</span>
                <Icon name="down" size="xs" />
              </button>
              <AnchoredMenuPortal
                open={csvModeOpen()}
                anchorEl={csvModeBtnRef}
                align="end"
                minWidth={164}
                class="project-portal-menu project-mode-menu"
                onClose={() => setCsvModeOpen(false)}
              >
                <button
                  type="button"
                  role="menuitem"
                  class={['project-popover-item', { 'is-selected': !props.rawCsvMode }]}
                  onClick={() => {
                    setCsvModeOpen(false);
                    props.onSetRawCsvMode?.(false);
                  }}
                >
                  <Icon name="fileSheet" size="sm" />
                  <span class="project-tree-name">{t('desktop.projects.csvModeTable')}</span>
                  <Show when={!props.rawCsvMode}>
                    <Icon name="check" size="xs" />
                  </Show>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  class={['project-popover-item', { 'is-selected': props.rawCsvMode }]}
                  onClick={() => {
                    setCsvModeOpen(false);
                    props.onSetRawCsvMode?.(true);
                  }}
                >
                  <Icon name="fileCode" size="sm" />
                  <span class="project-tree-name">{t('desktop.projects.modeSource')}</span>
                  <Show when={props.rawCsvMode}>
                    <Icon name="check" size="xs" />
                  </Show>
                </button>
              </AnchoredMenuPortal>
            </Show>
          </Show>

          <Show when={!props.isMarkdownFile && props.file?.ext.toLowerCase() === '.xlsx'}>
            <button
              type="button"
              class={['icon-button', { 'is-active': historyOpen() }]}
              title={t('desktop.projects.fileHistoryTitle')}
              aria-label={t('desktop.projects.fileHistoryTitle')}
              onClick={() => setHistoryOpen(true)}
            >
              <Icon name="clock" size="xs" />
            </button>
          </Show>

          <Show when={props.onQuoteFileToChat}>
            <button
              type="button"
              class="icon-button"
              title={t('desktop.projects.mentionInChat')}
              aria-label={t('desktop.projects.mentionInChat')}
              onClick={() => props.onQuoteFileToChat?.(props.selection.relPath, 'file')}
            >
              <span aria-hidden="true" style={{ 'font-weight': 600, 'font-size': '14px', 'line-height': 1 }}>
                @
              </span>
            </button>
          </Show>

          <Show when={props.isMarkdownFile && props.hasOutline && props.onToggleOutline}>
            <button
              type="button"
              class={['icon-button', { 'is-active': Boolean(props.outlineOpen) }]}
              title={t('desktop.projects.contextRailTitle')}
              aria-label={t('desktop.projects.contextRailTitle')}
              aria-pressed={props.outlineOpen ? 'true' : 'false'}
              onClick={() => props.onToggleOutline?.()}
            >
              <Icon name="sidebarRight" size="xs" />
            </button>
          </Show>

          <button
            ref={moreBtnRef}
            type="button"
            class={['icon-button project-file-more-btn', { 'is-active': moreMenuOpen() }]}
            title={t('desktop.projects.fileMoreActions')}
            aria-label={t('desktop.projects.fileMoreActions')}
            aria-haspopup="menu"
            aria-expanded={moreMenuOpen() ? 'true' : 'false'}
            onClick={() => setMoreMenuOpen((v) => !v)}
          >
            <Icon name="more" size="xs" />
          </button>

          <AnchoredMenuPortal
            open={moreMenuOpen()}
            anchorEl={moreBtnRef}
            align="end"
            minWidth={236}
            maxHeight={560}
            class="project-portal-menu project-file-more-menu"
            onClose={() => setMoreMenuOpen(false)}
          >
            <Show when={props.onToggleZenMode}>
              <button
                type="button"
                role="menuitem"
                class="project-popover-item"
                onClick={() => {
                  setMoreMenuOpen(false);
                  props.onToggleZenMode?.();
                }}
              >
                <Icon name="expand" size="sm" />
                <span class="project-tree-name">
                  {t(props.zenMode ? 'desktop.projects.zenModeExit' : 'desktop.projects.zenModeEnter')}
                </span>
              </button>
            </Show>

            <Show when={props.canReadAloud && props.onToggleReadAloud}>
              <button
                type="button"
                role="menuitem"
                class="project-popover-item"
                onClick={() => {
                  setMoreMenuOpen(false);
                  props.onToggleReadAloud?.();
                }}
              >
                <Icon name={props.isReadingAloud ? 'stop' : 'volume'} size="sm" />
                <span class="project-tree-name">
                  {t(props.isReadingAloud ? 'desktop.projects.stopReadAloud' : 'desktop.projects.readAloud')}
                </span>
              </button>
            </Show>

            <Show when={props.isMarkdownFile && props.canEditCurrentFile && props.onRequestAddProperty}>
              <button
                type="button"
                role="menuitem"
                class="project-popover-item"
                onClick={() => {
                  setMoreMenuOpen(false);
                  props.onRequestAddProperty?.();
                }}
              >
                <Icon name="tag" size="sm" />
                <span class="project-tree-name">{t('desktop.projects.addProperty')}</span>
              </button>
            </Show>

            <Show
              when={
                props.file?.capability.tier === 'editable' &&
                !(!props.isMarkdownFile && props.file?.ext.toLowerCase() === '.xlsx')
              }
            >
              <button
                type="button"
                role="menuitem"
                class="project-popover-item"
                onClick={() => {
                  setMoreMenuOpen(false);
                  setHistoryOpen(true);
                }}
              >
                <Icon name="clock" size="sm" />
                <span class="project-tree-name">{t('desktop.projects.fileHistoryTitle')}</span>
              </button>
            </Show>

            <Show
              when={
                props.canEditCurrentFile &&
                (props.isMarkdownFile || props.isHtmlFile) &&
                (!props.file?.csvPreview || props.rawCsvMode) &&
                props.onToggleAutoSave
              }
            >
              <button
                type="button"
                role="menuitemcheckbox"
                aria-checked={props.autoSaveEnabled !== false ? 'true' : 'false'}
                class="project-popover-item"
                onClick={() => props.onToggleAutoSave?.(props.autoSaveEnabled === false)}
              >
                <Icon name="refresh" size="sm" />
                <span class="project-tree-name">{t('desktop.projects.autoSaveLabel')}</span>
                <Show when={props.autoSaveEnabled !== false}>
                  <Icon name="check" size="xs" />
                </Show>
              </button>
            </Show>

            <Show when={props.relatedList.length > 0}>
              <div class="project-popover-divider" />
              <div class="project-menu-section-label">
                {t('desktop.projects.relatedConversations', { count: props.relatedList.length })}
              </div>
              <For each={props.relatedList.slice(0, 5)}>
                {(conv) => (
                  <button
                    type="button"
                    role="menuitem"
                    class="project-popover-item"
                    onClick={() => {
                      setMoreMenuOpen(false);
                      props.onOpenConversation(conv);
                    }}
                  >
                    <Icon name="chat" size="sm" />
                    <span class="project-tree-name">
                      {conv.title} · {conv.entityName}
                    </span>
                  </button>
                )}
              </For>
            </Show>

            <Show
              when={
                (props.isMarkdownFile && (props.onCopyRichText || props.onExportHtml || props.onExportPdf)) ||
                (props.isHtmlFile && !remote.isRemote() && props.onExportPdf)
              }
            >
              <div class="project-popover-divider" />
              <Show when={props.isMarkdownFile && props.onCopyRichText}>
                <button
                  type="button"
                  role="menuitem"
                  class="project-popover-item"
                  onClick={() => {
                    setMoreMenuOpen(false);
                    props.onCopyRichText?.();
                  }}
                >
                  <Icon name="copy" size="sm" />
                  <span class="project-tree-name">{t('desktop.projects.exportCopyRichText')}</span>
                </button>
              </Show>
              <Show when={props.isMarkdownFile && props.onExportHtml}>
                <button
                  type="button"
                  role="menuitem"
                  class="project-popover-item"
                  onClick={() => {
                    setMoreMenuOpen(false);
                    props.onExportHtml?.();
                  }}
                >
                  <Icon name="file" size="sm" />
                  <span class="project-tree-name">{t('desktop.projects.exportHtml')}</span>
                </button>
              </Show>
              <Show when={!remote.isRemote() && props.onExportPdf && (props.isMarkdownFile || props.isHtmlFile)}>
                <button
                  type="button"
                  role="menuitem"
                  class="project-popover-item"
                  onClick={() => {
                    setMoreMenuOpen(false);
                    props.onExportPdf?.();
                  }}
                >
                  <Icon name="filePdf" size="sm" />
                  <span class="project-tree-name">{t('desktop.projects.exportPdf')}</span>
                </button>
              </Show>
            </Show>

            <Show
              when={moreMenuOpen() && props.readingEnabled && supportsReadingSync() && !props.dirty && !props.csvDirty}
            >
              <div class="project-popover-divider" />
              <div class="project-menu-section-label" title={t('desktop.projects.readingSyncHint')}>
                <Icon name="devices" size="xs" />
                <span>{t('desktop.projects.readingSyncSection')}</span>
              </div>
              <ProjectReading
                projectId={props.projectId}
                file={props.file}
                stage={moreBtnRef?.closest<HTMLElement>('.project-file-stage') ?? undefined}
                onOpen={props.onResume}
                onClose={() => setMoreMenuOpen(false)}
              />
            </Show>

            <Show when={!remote.isRemote()}>
              <div class="project-popover-divider" />
              <button
                type="button"
                role="menuitem"
                class="project-popover-item"
                onClick={() => {
                  setMoreMenuOpen(false);
                  void invoke('projects.files.revealInFinder', {
                    projectId: props.projectId,
                    relPath: props.selection.relPath,
                  }).catch((err) => toast.error(String(err)));
                }}
              >
                <Icon name="folder" size="sm" />
                <span class="project-tree-name">{t('desktop.projects.revealInFinder')}</span>
              </button>
              <button
                type="button"
                role="menuitem"
                class="project-popover-item"
                onClick={() => {
                  setMoreMenuOpen(false);
                  void invoke('projects.files.openExternal', {
                    projectId: props.projectId,
                    relPath: props.selection.relPath,
                  }).catch((err) => toast.error(String(err)));
                }}
              >
                <Icon name="arrowUpRight" size="sm" />
                <span class="project-tree-name">{t('desktop.projects.openExternalApp')}</span>
              </button>
            </Show>
          </AnchoredMenuPortal>
        </Show>
      </div>

      <Show when={compileOpen() && props.selection.kind === 'dir'}>
        <ProjectCompileExportModal
          projectId={props.projectId}
          relDir={props.selection.relPath}
          fallbackEntries={props.folderEntries}
          onClose={() => setCompileOpen(false)}
        />
      </Show>
      <Show when={historyOpen() && props.selection.kind === 'file'}>
        <ProjectFileHistoryModal
          projectId={props.projectId}
          relPath={props.selection.relPath}
          currentSha256={props.historySha256 ?? props.file?.sha256}
          canWrite={props.canRestoreHistory ?? props.canEditCurrentFile}
          onRestored={props.onFileRestored}
          onClose={() => setHistoryOpen(false)}
        />
      </Show>
    </div>
  );
}
