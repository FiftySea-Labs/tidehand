import { Match, Show, Switch } from 'solid-js';
import { usePreferences } from '../../i18n/preferences';
import { Action, Modal } from '../../ui/components';
import type { ProjectActiveSelection, ProjectFileEntry, ProjectFolderViewMode } from './live-types';
import { ProjectConflictModal } from './ProjectConflictModal';
import { ProjectFolderTableView } from './ProjectFolderTableView';
import { ProjectFolderView } from './ProjectFolderView';
import { ProjectGalleryView } from './ProjectGalleryView';

export function ProjectFolderStageBody(props: {
  projectId: string;
  folderMode: ProjectFolderViewMode;
  entries: readonly ProjectFileEntry[];
  canWrite: boolean;
  canManage?: boolean;
  onSelectEntry: (sel: ProjectActiveSelection) => void;
  onMutated: () => void;
}) {
  return (
    <Switch>
      <Match when={props.folderMode === 'gallery'}>
        <div class="project-doc-measure">
          <ProjectGalleryView
            projectId={props.projectId}
            entries={[...props.entries]}
            canWrite={props.canWrite}
            onSelectEntry={props.onSelectEntry}
            onMutated={props.onMutated}
          />
        </div>
      </Match>
      <Match when={props.folderMode === 'table'}>
        <div class="project-doc-measure">
          <ProjectFolderTableView
            projectId={props.projectId}
            entries={[...props.entries]}
            canWrite={props.canWrite}
            canManage={props.canManage}
            onSelectEntry={props.onSelectEntry}
            onMutated={props.onMutated}
          />
        </div>
      </Match>
      <Match when={true}>
        <ProjectFolderView entries={[...props.entries]} mode="list" onSelectEntry={props.onSelectEntry} />
      </Match>
    </Switch>
  );
}

export function ProjectStageDialogs(props: {
  relPath: string;
  saving: boolean;
  lightboxImage?: { url: string; alt: string };
  onCloseLightbox: () => void;
  conflictState?: { diskContent: string; diskSha256: string; localContent: string };
  onReloadDisk: (diskContent: string) => void;
  onOverwriteDisk: (diskSha256: string) => void;
  onSaveConflictCopy: () => void;
  onCloseConflict: () => void;
  pendingNavOpen: boolean;
  onStayUnsaved: () => void;
  onDiscardUnsaved: () => void;
  onSaveAndLeave: () => void;
}) {
  const { t } = usePreferences();

  return (
    <>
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

      <Show when={props.pendingNavOpen}>
        <Modal title={t('desktop.projects.unsavedTitle')} onClose={props.onStayUnsaved}>
          <p>{t('desktop.projects.unsavedDesc')}</p>
          <div class="project-modal-actions">
            <Action onClick={props.onStayUnsaved}>{t('desktop.projects.unsavedStay')}</Action>
            <Action onClick={props.onDiscardUnsaved}>{t('desktop.projects.unsavedDiscard')}</Action>
            <button type="button" class="project-neutral-cta" onClick={props.onSaveAndLeave}>
              {t('desktop.projects.unsavedSaveAndLeave')}
            </button>
          </div>
        </Modal>
      </Show>
    </>
  );
}
