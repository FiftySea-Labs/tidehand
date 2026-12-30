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
  openFileRelPath: (relPath: string, createNotesIfMissing: boolean) => Promise<void>;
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
}: ProjectEntrySubmitOptions) {
  const submittingEntry = useRef(false);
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
        setEntryDialog((current) => (current === cur ? null : current));
        await refreshDir();
        if (outcome?.createdRelPath && outcome.createdKind === 'file')
          void openFileRelPath(outcome.createdRelPath, false);
      } catch (err) {
        Alert.alert(tMobile(language, 'mobile.projects.title'), err instanceof Error ? err.message : String(err));
      } finally {
        submittingEntry.current = false;
      }
    },
    [
      offline,
      cacheFence,
      knownDirectory,
      createProjectEntry,
      entryDialog,
      language,
      moveProjectEntry,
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
