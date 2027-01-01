import { type Dispatch, type SetStateAction, useEffect, useRef, useCallback, useState } from 'react';
import type { NewDraft } from './quick-capture/ProjectDraftEditor';
import { canWriteOffline } from './projectWriteAccess';
import type { ProjectCacheSecurityFence } from './projectOfflineCache';
import { Alert } from 'react-native';
import { tMobile, type MobileLanguage } from '../../i18n';
import type { MobileProjectEntryDialogState } from './MobileProjectSheets';
import { executeMobileProjectEntryDialog } from './projectEntrySubmit';

type ProjectEntrySubmitOptions = Omit<Parameters<typeof executeMobileProjectEntryDialog>[0], 'dialog'> & {
  offline: boolean;
  cacheFence: ProjectCacheSecurityFence | null;
  knownDirectory: boolean;
  entryDialog: MobileProjectEntryDialogState;
  setEntryDialog: Dispatch<SetStateAction<MobileProjectEntryDialogState>>;
  language: MobileLanguage;
  refreshDir: () => Promise<void>;
  openFileRelPath: (relPath: string, createNotesIfMissing: boolean, focusNewMarkdown?: boolean) => Promise<unknown>;
  onEntryRelocated?: (oldRelPath: string, newRelPath: string) => void;
};

export function useProjectEntrySubmit({
  projectId,
  offline,
  cacheFence,
  knownDirectory,
  relDir,
  entryDialog,
  setEntryDialog,
  createProjectEntry,
  renameProjectEntry,
  moveProjectEntry,
  language,
  refreshDir,
  openFileRelPath,
  onEntryRelocated,
}: ProjectEntrySubmitOptions) {
  const submittingEntry = useRef(false);
  const identity = JSON.stringify([cacheFence?.hostId, cacheFence?.principalId, cacheFence?.aclVersion, projectId]);
  const active = useRef(identity);
  const currentDialog = useRef(entryDialog);
  currentDialog.current = entryDialog;
  active.current = identity;
  useEffect(
    () => () => {
      active.current = '';
    },
    [],
  );
  const [draft, setDraft] = useState<NewDraft>();
  useEffect(() => {
    setDraft(undefined);
    setEntryDialog(null);
  }, [projectId, cacheFence?.hostId, cacheFence?.aclVersion, cacheFence?.principalId, setEntryDialog]);
  const submitEntryDialog = useCallback(
    async (afterDismiss: (action: () => void) => void) => {
      if (!projectId || !entryDialog) return;
      const cur = entryDialog;
      if (cur.mode !== 'move' && !(cur.mode === 'create' && cur.templateId) && !cur.value.trim()) return;
      if (submittingEntry.current) return;
      submittingEntry.current = true;
      try {
        if (offline && cur.mode === 'create') {
          const parentRelDir = cur.templateDir || (cur.targetDir ?? relDir);
          if (
            !cacheFence ||
            !canWriteOffline(cacheFence, projectId) ||
            (!cur.templateId && (!knownDirectory || parentRelDir !== relDir)) ||
            /[\\/\0]/.test(cur.value) ||
            /^\.{1,2}$/.test(cur.value.trim())
          ) {
            Alert.alert(tMobile(language, 'mobile.projects.offlineUnavailable'));
            return;
          }
          const name = cur.value.trim();
          const template = cur.templateId || cur.kind !== 'md' ? { id: cur.templateId, kind: cur.kind } : undefined;
          afterDismiss(() => {
            if (!canWriteOffline(cacheFence, projectId)) return;
            setDraft({
              ...cacheFence,
              projectId,
              parentRelDir,
              fileName: template || /\.(md|markdown)$/i.test(name) ? name : name + '.md',
              template,
            });
          });
          return;
        }
        const outcome = await executeMobileProjectEntryDialog({
          projectId,
          relDir,
          dialog: cur,
          createProjectEntry,
          renameProjectEntry,
          moveProjectEntry,
        });
        if (active.current !== identity || currentDialog.current !== cur) return;
        const path = outcome?.createdRelPath;
        const fresh =
          cur.mode === 'create' && cur.kind === 'md' && !cur.templateId && /\.(md|markdown)$/i.test(path ?? '');
        afterDismiss(() => {
          if (active.current !== identity) return;
          if (outcome?.movedFromRelPath && outcome?.movedToRelPath) {
            onEntryRelocated?.(outcome.movedFromRelPath, outcome.movedToRelPath);
          }
          void refreshDir();
          if (path && outcome?.createdKind === 'file') void openFileRelPath(path, false, fresh);
        });
      } catch (err) {
        if (active.current !== identity || currentDialog.current !== cur) return;
        const duplicate =
          (err as { code?: string })?.code === 'FILE_ALREADY_EXISTS' ||
          (err instanceof Error && err.message === 'FILE_ALREADY_EXISTS');
        Alert.alert(
          tMobile(language, 'mobile.projects.title'),
          duplicate
            ? tMobile(language, 'mobile.projects.syncNameTaken')
            : err instanceof Error
              ? err.message
              : String(err),
        );
      } finally {
        submittingEntry.current = false;
      }
    },
    [
      identity,
      offline,
      cacheFence,
      knownDirectory,
      createProjectEntry,
      entryDialog,
      language,
      moveProjectEntry,
      onEntryRelocated,
      openFileRelPath,
      projectId,
      refreshDir,
      relDir,
      renameProjectEntry,
      setEntryDialog,
    ],
  );
  return { submitEntryDialog, draft, setDraft };
}
