import { ProjectReading } from './ProjectReading';
import { createSignal, For, Show } from 'solid-js';
import { invoke } from '../../app/host';
import { useRemoteContext } from '../../app/remote-context';
import { usePreferences } from '../../i18n/preferences';
import { AnchoredMenuPortal } from '../../ui/AnchoredMenuPortal';
import { Icon } from '../../ui/icons';
import { toast } from '../../ui/toast';
import { requestTree } from './project-directory-shortcuts';
import { newEntryDirectory, parentDir } from './project-entry-navigation';
import type { ProjectEditorMode } from './editor/ProjectMarkdownEditor';
import type {
  ProjectActiveSelection,
  ProjectConversationSummary,
  ProjectFileEntry,
  ProjectFileReadResult,
  ProjectFolderViewMode,
} from './live-types';
import type { DocStageMode } from './project-file-utils';
import { ProjectCompileExportModal } from './ProjectCompileExportModal';
import { ProjectFileHistoryModal } from './ProjectFileHistoryModal';

export function ProjectFileToolbar(props: {
  projectId: string;
  readingEnabled?: boolean;
  onResume?: (selection: ProjectActiveSelection) => void;
  canCreateEntry?: boolean;
  onOpenDirectory?: (relPath: string) => void;
  selection: ProjectActiveSelection;
  file?: ProjectFileReadResult;
  dirty: boolean;
  csvDirty: boolean;
  saving: boolean;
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
  onAddCsvRow: () => void;
  onSaveCsvEdit: () => void;
  relatedOpen: boolean;
  onToggleRelated: () => void;
  onCloseRelated: () => void;
  relatedList: readonly ProjectConversationSummary[];
  onOpenConversation: (conv: ProjectConversationSummary) => void;
  onQuoteFileToChat?: (relPath: string) => void;
  onFileRestored?: () => void;
  onBackToChat: () => void;
}) {
  const { t, formatError } = usePreferences();
  const remote = useRemoteContext();
  const supportsProjectsV6 = () =>
    !remote.isRemote() || Boolean(remote.activeHost()?.capabilities?.includes('projects-v6'));
  const [exportOpen, setExportOpen] = createSignal(false);
  const [historyOpen, setHistoryOpen] = createSignal(false);
  const [compileOpen, setCompileOpen] = createSignal(false);
  const [locationOpen, setLocationOpen] = createSignal(false);
  let pathButton: HTMLButtonElement | undefined;
  const path = () => props.selection.relPath;
  const ancestors = () => {
    const directories = [''];
    for (let dir = parentDir(path()); dir; dir = parentDir(dir)) directories.push(dir);
    return directories;
  };
  const copyPath = async () => {
    setLocationOpen(false);
    try {
      await navigator.clipboard.writeText(path());
      toast.success(t('common.action.copied'));
    } catch (error) {
      toast.error(formatError(error).message);
    }
  };
  let exportBtnRef: HTMLButtonElement | undefined;
  let relatedBtnRef: HTMLButtonElement | undefined;

  return (
    <div class="project-file-toolbar">
      <div class="project-file-crumb">
        <Icon name={props.selection.kind === 'dir' ? 'folder' : 'file'} size="sm" />
        <button
          ref={pathButton}
          type="button"
          title={path() || t('desktop.projects.settingsInboxDirRoot')}
          class="project-file-path"
          aria-expanded={locationOpen() ? 'true' : 'false'}
          onClick={() => setLocationOpen((open) => !open)}
        >
          <Show when={parentDir(path())}>
            <span>{parentDir(path())}/</span>
          </Show>
          <b>{path().split('/').pop() || t('desktop.projects.settingsInboxDirRoot')}</b>
        </button>
        <AnchoredMenuPortal
          open={locationOpen()}
          anchorEl={pathButton}
          minWidth={210}
          align="start"
          class="project-portal-menu project-location-menu"
          onClose={() => setLocationOpen(false)}
        >
          <Show when={props.onOpenDirectory && path()}>
            <For each={ancestors()}>
              {(dir) => (
                <button
                  type="button"
                  class="project-popover-item"
                  title={dir}
                  onClick={() => {
                    setLocationOpen(false);
                    props.onOpenDirectory?.(dir);
                  }}
                >
                  <Icon name="folder" size="xs" />
                  {dir || t('desktop.projects.settingsInboxDirRoot')}
                </button>
              )}
            </For>
          </Show>
          <Show when={path()}>
            <button
              type="button"
              class="project-popover-item"
              onClick={() => {
                setLocationOpen(false);
                requestTree({ action: 'reveal', projectId: props.projectId, path: path() });
              }}
            >
              <Icon name="search" size="xs" />
              {t('desktop.projects.navReveal')}
            </button>
            <button type="button" class="project-popover-item" onClick={() => void copyPath()}>
              <Icon name="copy" size="xs" />
              {t('desktop.projects.copyRelPath')}
            </button>
          </Show>
          <Show when={locationOpen() && props.readingEnabled && !props.dirty && !props.csvDirty}>
            <ProjectReading
              projectId={props.projectId}
              file={props.file}
              stage={pathButton?.closest<HTMLElement>('.project-file-stage') ?? undefined}
              onOpen={props.onResume}
              onClose={() => setLocationOpen(false)}
            />
          </Show>
          <Show when={props.canCreateEntry}>
            <button
              type="button"
              class="project-popover-item"
              onClick={() => {
                setLocationOpen(false);
                requestTree({ action: 'new', projectId: props.projectId, path: newEntryDirectory(props.selection) });
              }}
            >
              <Icon name="plus" size="xs" />
              {t('desktop.projects.navNewHere')}
            </button>
          </Show>
        </AnchoredMenuPortal>
        <Show when={props.dirty || props.csvDirty}>
          <span class="project-dirty-dot" title={t('desktop.projects.unsavedIndicator')} />
        </Show>
        <Show when={props.selection.kind === 'file' && props.file}>
          {(f) => (
            <span class="project-tier-meta">
              {'· '}
              {t(
                f().capability.tier === 'editable' || props.effectiveEditable
                  ? 'desktop.projects.tierEditable'
                  : f().capability.tier === 'view_only'
                    ? 'desktop.projects.tierViewOnly'
                    : 'desktop.projects.tierExternalOnly',
              )}
              <Show when={f().capability.aiReadOnly}>
                {' · '}
                <Icon name="shield" size="xs" />
                {t('desktop.projects.aiReadOnlyBadge')}
              </Show>
            </span>
          )}
        </Show>
      </div>

      <div class="project-file-actions">
        <Show when={props.selection.kind === 'dir'}>
          <div class="project-tabs">
            {(
              [
                ['list', 'list', 'desktop.projects.viewList'],
                ['table', 'fileSheet', 'desktop.projects.viewTable'],
                ['gallery', 'grid', 'desktop.projects.viewGallery'],
                ['calendar', 'calendar', 'desktop.projects.viewCalendar'],
              ] as const
            ).map(([mode, icon, labelKey]) => (
              <button
                type="button"
                class={['project-tab-btn', { 'is-active': props.folderMode === mode }]}
                onClick={() => props.onChangeFolderMode(mode)}
              >
                <Icon name={icon} size="xs" />
                <span>{t(labelKey)}</span>
              </button>
            ))}
          </div>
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
        </Show>

        <Show when={props.selection.kind === 'file'}>
          <Show when={props.onToggleZenMode}>
            <button
              type="button"
              class={['icon-button', { 'is-active': Boolean(props.zenMode) }]}
              title={t(props.zenMode ? 'desktop.projects.zenModeExit' : 'desktop.projects.zenModeEnter')}
              aria-pressed={props.zenMode ? 'true' : 'false'}
              onClick={() => props.onToggleZenMode?.()}
            >
              <Icon name="expand" size="xs" />
            </button>
          </Show>

          <Show when={props.canReadAloud && props.onToggleReadAloud}>
            <button
              type="button"
              class={['icon-button', { 'is-active': Boolean(props.isReadingAloud) }]}
              title={t(props.isReadingAloud ? 'desktop.projects.stopReadAloud' : 'desktop.projects.readAloud')}
              aria-label={t(props.isReadingAloud ? 'desktop.projects.stopReadAloud' : 'desktop.projects.readAloud')}
              onClick={() => props.onToggleReadAloud?.()}
            >
              <Icon name={props.isReadingAloud ? 'stop' : 'volume'} size="xs" />
            </button>
          </Show>

          <Show when={props.isMarkdownFile && props.hasOutline && props.onToggleOutline}>
            <button
              type="button"
              class={['icon-button', { 'is-active': Boolean(props.outlineOpen) }]}
              title={t('desktop.projects.outlineToc')}
              onClick={() => props.onToggleOutline?.()}
            >
              <Icon name="list" size="xs" />
            </button>
          </Show>

          <Show when={props.isHtmlFile && props.docMode !== 'source'}>
            <Show when={props.onReloadHtml}>
              <button
                type="button"
                class="icon-button"
                title={t('desktop.projects.htmlReloadPreview')}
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
                onClick={() => props.onExpandHtml?.()}
              >
                <Icon name="expand" size="xs" />
              </button>
            </Show>
          </Show>

          <Show when={props.isHtmlFile && !remote.isRemote() && props.onExportPdf}>
            <button
              type="button"
              class="icon-button"
              title={t('desktop.projects.exportPdf')}
              onClick={() => props.onExportPdf?.()}
            >
              <Icon name="filePdf" size="xs" />
            </button>
          </Show>

          <Show when={props.isMarkdownFile && (props.onCopyRichText || props.onExportHtml || props.onExportPdf)}>
            <button
              ref={exportBtnRef}
              type="button"
              class={['icon-button project-export-trigger', { 'is-active': exportOpen() }]}
              aria-expanded={exportOpen() ? 'true' : 'false'}
              aria-haspopup="menu"
              title={t('desktop.projects.exportDoc')}
              onClick={() => setExportOpen((v) => !v)}
            >
              <Icon name="upload" size="xs" />
            </button>
            <AnchoredMenuPortal
              open={exportOpen()}
              anchorEl={exportBtnRef}
              align="end"
              minWidth={188}
              class="project-portal-menu project-export-popover"
              onClose={() => setExportOpen(false)}
            >
              <Show when={props.onCopyRichText}>
                <button
                  type="button"
                  role="menuitem"
                  class="project-popover-item"
                  onClick={() => {
                    setExportOpen(false);
                    props.onCopyRichText?.();
                  }}
                >
                  <Icon name="copy" size="sm" />
                  <span>{t('desktop.projects.exportCopyRichText')}</span>
                </button>
              </Show>
              <Show when={props.onExportHtml}>
                <button
                  type="button"
                  role="menuitem"
                  class="project-popover-item"
                  onClick={() => {
                    setExportOpen(false);
                    props.onExportHtml?.();
                  }}
                >
                  <Icon name="file" size="sm" />
                  <span>{t('desktop.projects.exportHtml')}</span>
                </button>
              </Show>
              <Show when={!remote.isRemote() && props.onExportPdf}>
                <button
                  type="button"
                  role="menuitem"
                  class="project-popover-item"
                  onClick={() => {
                    setExportOpen(false);
                    props.onExportPdf?.();
                  }}
                >
                  <Icon name="filePdf" size="sm" />
                  <span>{t('desktop.projects.exportPdf')}</span>
                </button>
              </Show>
            </AnchoredMenuPortal>
          </Show>

          <Show when={props.onQuoteFileToChat}>
            <button
              type="button"
              class="icon-button"
              title={t('desktop.projects.mentionInChat')}
              onClick={() => props.onQuoteFileToChat?.(props.selection.relPath)}
            >
              <Icon name="chat" size="xs" />
            </button>
          </Show>
          <Show when={!remote.isRemote()}>
            <button
              type="button"
              class="icon-button"
              title={t('desktop.projects.revealInFinder')}
              onClick={() =>
                void invoke('projects.files.revealInFinder', {
                  projectId: props.projectId,
                  relPath: props.selection.relPath,
                }).catch((err) => toast.error(String(err)))
              }
            >
              <Icon name="folder" size="xs" />
            </button>
            <button
              type="button"
              class="icon-button"
              title={t('desktop.projects.openExternalApp')}
              onClick={() =>
                void invoke('projects.files.openExternal', {
                  projectId: props.projectId,
                  relPath: props.selection.relPath,
                }).catch((err) => toast.error(String(err)))
              }
            >
              <Icon name="arrowUpRight" size="xs" />
            </button>
          </Show>

          <Show when={props.file?.capability.tier === 'editable' || props.file?.ext.toLowerCase() === '.xlsx'}>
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

          <button
            ref={relatedBtnRef}
            type="button"
            class={['project-ghost-btn', { 'is-active': props.relatedOpen }]}
            aria-expanded={props.relatedOpen ? 'true' : 'false'}
            aria-haspopup="menu"
            onClick={props.onToggleRelated}
          >
            <Icon name="history" size="xs" />
            <span>{t('desktop.projects.relatedConversations', { count: props.relatedList.length })}</span>
            <Icon name="down" size="xs" />
          </button>
          <AnchoredMenuPortal
            open={props.relatedOpen}
            anchorEl={relatedBtnRef}
            align="end"
            minWidth={240}
            class="project-portal-menu"
            onClose={props.onCloseRelated}
          >
            <Show
              when={props.relatedList.length > 0}
              fallback={<p class="sidebar-empty">{t('desktop.projects.noRelatedConversations')}</p>}
            >
              <For each={props.relatedList}>
                {(conv) => (
                  <button
                    type="button"
                    role="menuitem"
                    class="project-popover-item"
                    onClick={() => {
                      props.onCloseRelated();
                      props.onOpenConversation(conv);
                    }}
                  >
                    <Icon name="chat" size="sm" />
                    <span>
                      {conv.title} · {conv.entityName}
                    </span>
                  </button>
                )}
              </For>
            </Show>
          </AnchoredMenuPortal>

          <Show when={props.isHtmlFile && !props.canEditCurrentFile}>
            <div class="project-tabs">
              <button
                type="button"
                class={['project-tab-btn', { 'is-active': props.docMode === 'read' }]}
                onClick={props.onSetDocModeRead}
              >
                {t('common.action.preview')}
              </button>
              <button
                type="button"
                class={['project-tab-btn', { 'is-active': props.docMode === 'source' }]}
                onClick={() => props.onViewHtmlSourceReadOnly?.()}
              >
                {t('desktop.projects.modeSource')}
              </button>
            </div>
          </Show>

          <Show when={props.canEditCurrentFile && (!props.file?.csvPreview || props.rawCsvMode)}>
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
              <div class="project-tabs">
                <button
                  type="button"
                  class={['project-tab-btn', { 'is-active': props.docMode === 'read' }]}
                  onClick={props.onSetDocModeRead}
                >
                  {props.isHtmlFile ? t('common.action.preview') : t('desktop.projects.modeRead')}
                </button>
                <Show when={props.isMarkdownFile}>
                  <button
                    type="button"
                    class={['project-tab-btn', { 'is-active': props.docMode === 'live_preview' }]}
                    onClick={() => props.onStartEdit('live_preview')}
                  >
                    {t('desktop.projects.modeLivePreview')}
                  </button>
                </Show>
                <Show when={props.canSplitView !== false}>
                  <button
                    type="button"
                    class={['project-tab-btn', { 'is-active': props.docMode === 'split' }]}
                    onClick={() => props.onStartEdit('split')}
                  >
                    {t('desktop.projects.modeSplit')}
                  </button>
                </Show>
                <button
                  type="button"
                  class={['project-tab-btn', { 'is-active': props.docMode === 'source' }]}
                  onClick={() => props.onStartEdit('source')}
                >
                  {t('desktop.projects.modeSource')}
                </button>
              </div>
              <Show when={props.docMode !== 'read'}>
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
          </Show>

          <Show
            when={
              props.file?.csvPreview &&
              !props.rawCsvMode &&
              !props.file?.csvPreview?.truncated &&
              props.canEditCurrentFile
            }
          >
            <button type="button" class="project-ghost-btn" onClick={props.onAddCsvRow}>
              <Icon name="plus" size="xs" />
              <span>{t('desktop.projects.addRow')}</span>
            </button>
            <button
              type="button"
              class="project-neutral-cta"
              disabled={props.saving || !props.csvDirty}
              onClick={props.onSaveCsvEdit}
            >
              {props.saving ? t('desktop.projects.saving') : t('desktop.projects.saveFile')}
            </button>
          </Show>
        </Show>

        <button type="button" class="icon-button" title={t('desktop.projects.backToChat')} onClick={props.onBackToChat}>
          <Icon name="close" size="sm" />
        </button>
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
