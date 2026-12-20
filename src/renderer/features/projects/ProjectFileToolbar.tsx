import { createEffect, createSignal, For, Show } from 'solid-js';
import { invoke } from '../../app/host';
import { useRemoteContext } from '../../app/remote-context';
import { usePreferences } from '../../i18n/preferences';
import { Icon } from '../../ui/icons';
import { toast } from '../../ui/toast';
import type { ProjectEditorMode } from './editor/ProjectMarkdownEditor';
import type {
  ProjectActiveSelection,
  ProjectConversationSummary,
  ProjectFileReadResult,
  ProjectFolderViewMode,
} from './live-types';
import type { DocStageMode } from './project-file-utils';

export function ProjectFileToolbar(props: {
  projectId: string;
  selection: ProjectActiveSelection;
  file?: ProjectFileReadResult;
  dirty: boolean;
  csvDirty: boolean;
  saving: boolean;
  folderMode: ProjectFolderViewMode;
  onChangeFolderMode: (mode: ProjectFolderViewMode) => void;
  docMode: DocStageMode;
  canSplitView?: boolean;
  onSetDocModeRead: () => void;
  onStartEdit: (mode: ProjectEditorMode | 'split') => void;
  onCancelTextEdit: () => void;
  onSaveTextEdit: (exitToRead: boolean) => void;
  isMarkdownFile: boolean;
  canEditCurrentFile: boolean;
  outlineOpen?: boolean;
  hasOutline?: boolean;
  onToggleOutline?: () => void;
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
  onBackToChat: () => void;
}) {
  const { t } = usePreferences();
  const remote = useRemoteContext();
  const [exportOpen, setExportOpen] = createSignal(false);

  createEffect(
    () => exportOpen(),
    (isOpen) => {
      if (!isOpen) return;
      const onKey = (e: KeyboardEvent) => {
        if (e.key === 'Escape') setExportOpen(false);
      };
      const onPointerDown = (e: MouseEvent) => {
        const target = e.target as HTMLElement | null;
        if (target?.closest('.project-export-popover') || target?.closest('.project-export-trigger')) return;
        setExportOpen(false);
      };
      window.addEventListener('keydown', onKey);
      window.addEventListener('pointerdown', onPointerDown);
      return () => {
        window.removeEventListener('keydown', onKey);
        window.removeEventListener('pointerdown', onPointerDown);
      };
    },
  );

  return (
    <div class="project-file-toolbar">
      <div class="project-file-crumb">
        <Icon name={props.selection.kind === 'dir' ? 'folder' : 'file'} size="sm" />
        <span class="project-file-path">{props.selection.relPath}</span>
        <Show when={props.dirty || props.csvDirty}>
          <span class="project-dirty-dot" title={t('desktop.projects.unsavedIndicator')} />
        </Show>
        <Show when={props.selection.kind === 'file' && props.file}>
          {(f) => (
            <span class="project-tier-meta">
              {'· '}
              {t(
                f().capability.tier === 'editable'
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
        </Show>

        <Show when={props.selection.kind === 'file'}>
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

          <Show when={props.isMarkdownFile && (props.onCopyRichText || props.onExportHtml || props.onExportPdf)}>
            <div style={{ position: 'relative' }}>
              <button
                type="button"
                class="icon-button project-export-trigger"
                title={t('desktop.projects.exportDoc')}
                onClick={() => setExportOpen((v) => !v)}
              >
                <Icon name="upload" size="xs" />
              </button>
              <Show when={exportOpen()}>
                <div class="project-anchored-popover is-right project-export-popover">
                  <Show when={props.onCopyRichText}>
                    <button
                      type="button"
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
                </div>
              </Show>
            </div>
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

          <button type="button" class="project-ghost-btn" onClick={props.onToggleRelated}>
            <Icon name="history" size="xs" />
            <span>{t('desktop.projects.relatedConversations', { count: props.relatedList.length })}</span>
            <Icon name="down" size="xs" />
          </button>
          <Show when={props.relatedOpen}>
            <div class="project-anchored-popover is-right">
              <Show
                when={props.relatedList.length > 0}
                fallback={<p class="sidebar-empty">{t('desktop.projects.noRelatedConversations')}</p>}
              >
                <For each={props.relatedList}>
                  {(conv) => (
                    <button
                      type="button"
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
            </div>
          </Show>

          <Show when={props.canEditCurrentFile && (!props.file?.csvPreview || props.rawCsvMode)}>
            <Show
              when={props.isMarkdownFile}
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
                  {t('desktop.projects.modeRead')}
                </button>
                <button
                  type="button"
                  class={['project-tab-btn', { 'is-active': props.docMode === 'live_preview' }]}
                  onClick={() => props.onStartEdit('live_preview')}
                >
                  {t('desktop.projects.modeLivePreview')}
                </button>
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
    </div>
  );
}
