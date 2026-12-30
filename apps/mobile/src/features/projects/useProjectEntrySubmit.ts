import { type Dispatch, type SetStateAction, useRef, useCallback } from 'react';
import { Alert } from 'react-native';
import { tMobile, type MobileLanguage } from '../../i18n';
import type { MobileProjectEntryDialogState } from './MobileProjectSheets';
import { executeMobileProjectEntryDialog } from './projectEntrySubmit';

type ProjectEntrySubmitOptions = Omit<Parameters<typeof executeMobileProjectEntryDialog>[0], 'dialog'> & {
  entryDialog: MobileProjectEntryDialogState;
  setEntryDialog: Dispatch<SetStateAction<MobileProjectEntryDialogState>>;
  language: MobileLanguage;
  refreshDir: () => Promise<void>;
  openFileRelPath: (relPath: string, createNotesIfMissing: boolean) => Promise<void>;
};

export function useProjectEntrySubmit({
  projectId,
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
  return useCallback(async () => {
    if (!projectId || !entryDialog) return;
    const cur = entryDialog;
    if (cur.mode !== 'move' && !(cur.mode === 'create' && cur.templateId) && !cur.value.trim()) return;
    if (submittingEntry.current) return;
    submittingEntry.current = true;
    try {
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
  }, [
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
  ]);
}
