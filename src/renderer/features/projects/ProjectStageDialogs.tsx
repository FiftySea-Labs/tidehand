import { For, Match, Show, Switch } from 'solid-js';
import type { ProjectManifestV1, ProjectWordCountSummary } from '../../../shared/projects';
import { createHostQuery } from '../../app/host';
import { usePreferences } from '../../i18n/preferences';
import { Action, Modal } from '../../ui/components';
import { Icon } from '../../ui/icons';
import type { ProjectActiveSelection, ProjectFileEntry, ProjectFolderViewMode } from './live-types';
import { ProjectConflictModal } from './ProjectConflictModal';
import { ProjectFolderCalendarView } from './ProjectFolderCalendarView';
import { ProjectFolderTableView } from './ProjectFolderTableView';
import { ProjectFolderView } from './ProjectFolderView';
import { ProjectGalleryView } from './ProjectGalleryView';
import { ProjectHoverPreviewCard, type WikiLinkHoverPreviewState } from './ProjectHoverPreviewCard';

export function ProjectFolderStageBody(props: {
  hostId?: string;
  projectId: string;
  relDir: string;
  manifest?: ProjectManifestV1;
  folderMode: ProjectFolderViewMode;
  entries: readonly ProjectFileEntry[];
  canWrite: boolean;
  canManage?: boolean;
  onSelectEntry: (sel: ProjectActiveSelection) => void;
  onMutated: () => void;
}) {
  const { t } = usePreferences();
  const wordSummaryQuery = createHostQuery<ProjectWordCountSummary>(
    'projects.files.wordCountSummary',
    () => ({ projectId: props.projectId, relDir: props.relDir }),
    true,
  );

  const summary = () => wordSummaryQuery.data();
  const targetPercent = () => {
    const s = summary();
    if (!s?.targetWords || s.targetWords <= 0) return undefined;
    return Math.min(100, Math.round((s.totalWords / s.targetWords) * 100));
  };

  return (
    <div class="project-folder-stage-wide">
      <Show when={summary()?.fileCount ? summary() : undefined}>
        {(s) => (
          <div class="project-word-summary-strip">
            <div class="project-word-summary-row">
              <span class="project-word-num">
                {t('desktop.projects.wordCountSummary', {
                  files: s().fileCount.toLocaleString(),
                  words: s().totalWords.toLocaleString(),
                })}
              </span>
              <Show when={targetPercent() !== undefined && s().targetWords}>
                <span class="project-word-num project-word-target-meta">
                  {t('desktop.projects.wordCountTarget', {
                    words: s().totalWords.toLocaleString(),
                    target: s().targetWords!.toLocaleString(),
                    percent: targetPercent()!,
                  })}
                </span>
              </Show>
            </div>
            <Show when={targetPercent() !== undefined}>
              <div
                class="project-word-progress-track"
                role="progressbar"
                aria-valuenow={targetPercent()}
                aria-valuemin={0}
                aria-valuemax={100}
              >
                <div class="project-word-progress-fill" style={{ width: `${targetPercent()}%` }} />
              </div>
            </Show>
          </div>
        )}
      </Show>

      <Switch>
        <Match when={props.folderMode === 'calendar'}>
          <ProjectFolderCalendarView
            hostId={props.hostId}
            projectId={props.projectId}
            relDir={props.relDir}
            manifest={props.manifest}
            canWrite={props.canWrite}
            onSelectEntry={props.onSelectEntry}
            onMutated={() => {
              wordSummaryQuery.refresh();
              props.onMutated();
            }}
          />
        </Match>
        <Match when={props.folderMode === 'gallery'}>
          <ProjectGalleryView
            projectId={props.projectId}
            entries={[...props.entries]}
            canWrite={props.canWrite}
            onSelectEntry={props.onSelectEntry}
            onMutated={props.onMutated}
          />
        </Match>
        <Match when={props.folderMode === 'table'}>
          <ProjectFolderTableView
            projectId={props.projectId}
            entries={[...props.entries]}
            canWrite={props.canWrite}
            canManage={props.canManage}
            onSelectEntry={props.onSelectEntry}
            onMutated={props.onMutated}
          />
        </Match>
        <Match when={true}>
          <ProjectFolderView entries={[...props.entries]} mode="list" onSelectEntry={props.onSelectEntry} />
        </Match>
      </Switch>
    </div>
  );
}

export function ProjectStageDialogs(props: {
  relPath: string;
  saving: boolean;
  hoverPreview?: WikiLinkHoverPreviewState;
  onOpenHoverPreview?: (relPath: string) => void;
  onKeepHoverOpen?: () => void;
  onDismissHover?: () => void;
  lightboxImage?: { url: string; alt: string };
  onCloseLightbox: () => void;
  conflictState?: { diskContent: string; diskSha256: string; localContent: string };
  onReloadDisk: (diskContent: string) => void;
  onOverwriteDisk: (diskSha256: string) => void;
  onSaveConflictCopy: () => void;
  onCloseConflict: () => void;
}) {
  const { t } = usePreferences();

  return (
    <>
      <Show when={props.onOpenHoverPreview && props.onKeepHoverOpen && props.onDismissHover}>
        <ProjectHoverPreviewCard
          preview={props.hoverPreview}
          onOpen={(relPath) => props.onOpenHoverPreview?.(relPath)}
          onKeepOpen={() => props.onKeepHoverOpen?.()}
          onDismiss={() => props.onDismissHover?.()}
        />
      </Show>
      <Show when={props.lightboxImage}>
        {(img) => (
          <Modal title={img().alt || t('desktop.projects.imagePreview')} onClose={props.onCloseLightbox}>
            <div class="project-lightbox-stage">
              <img src={img().url} alt={img().alt} class="project-lightbox-img" />
            </div>
          </Modal>
        )}
      </Show>

      <Show when={props.conflictState}>
        {(conflict) => (
          <ProjectConflictModal
            relPath={props.relPath}
            diskContent={conflict().diskContent}
            localContent={conflict().localContent}
            busy={props.saving}
            onReloadDisk={() => props.onReloadDisk(conflict().diskContent)}
            onOverwriteDisk={() => props.onOverwriteDisk(conflict().diskSha256)}
            onSaveCopy={props.onSaveConflictCopy}
            onClose={props.onCloseConflict}
          />
        )}
      </Show>
    </>
  );
}

export function ProjectAmbiguousFileModal(props: {
  pick?: {
    queryName: string;
    candidates: Array<{ relativePath: string; displayPath: string }>;
    lineStart?: number;
    lineEnd?: number;
  };
  onSelect: (relativePath: string, lineStart?: number, lineEnd?: number) => void;
  onClose: () => void;
}) {
  const { t } = usePreferences();
  return (
    <Show when={props.pick} keyed>
      {(pick) => (
        <Modal
          title={t('desktop.bots.filesChooseMatchTitle')}
          class="workspace-preview-candidates-modal"
          onClose={props.onClose}
        >
          <p class="muted">{t('desktop.bots.filesChooseMatchHint', { name: pick.queryName })}</p>
          <div class="workspace-preview-candidates-list">
            <For each={pick.candidates}>
              {(cand) => (
                <button
                  type="button"
                  class="workspace-preview-candidate-btn"
                  onClick={() => props.onSelect(cand.relativePath, pick.lineStart, pick.lineEnd)}
                >
                  <Icon name="fileGeneric" size="sm" />
                  <span>{cand.displayPath}</span>
                </button>
              )}
            </For>
          </div>
          <div class="dialog-footer-actions">
            <Action onClick={props.onClose}>{t('desktop.base.close')}</Action>
          </div>
        </Modal>
      )}
    </Show>
  );
}
