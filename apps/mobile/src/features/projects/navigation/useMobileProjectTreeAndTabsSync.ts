import { useCallback, useEffect, useRef, useState } from 'react';
import type { ProjectPadRailTab } from '../layout/projectPadLayoutTypes';
import type { MobileProjectEntryDialogState } from '../MobileProjectSheets';
import type { MobileProjectDirResponse, MobileProjectFileEntry, MobileProjectFileReadResult } from '../projectClient';
import {
  buildMobileProjectPinScopeKey,
  remapMobilePinnedProjectDirsOnMove,
  removeMobilePinnedProjectDirPrefix,
  useMobilePinnedProjectDirs,
} from '../tree/projectPinnedDirsStore';
import { useMobileProjectTree } from '../tree/useMobileProjectTree';
import { executeHistoryStepWithRollback, useMobileProjectTabs } from './useMobileProjectTabs';

export function useMobileProjectTreeAndTabsSync(params: {
  useWideSplit: boolean;
  canLoadProject: boolean;
  activeHostId: string;
  fenceKey: string;
  projectId?: string;
  fileFilter: 'all' | 'md' | 'pdf' | 'media' | 'sheet';
  fileSort: 'name' | 'recent';
  dirData: MobileProjectDirResponse | null;
  openedFile: MobileProjectFileReadResult | null;
  entryMenuTarget: MobileProjectFileEntry | null;
  projectFsEvent?: unknown;
  listProjectDir: (input: {
    projectId: string;
    relDir?: string;
    filter?: 'all' | 'md' | 'pdf' | 'media' | 'sheet';
    sort?: 'name' | 'recent';
    includeFrontmatter?: boolean;
  }) => Promise<MobileProjectDirResponse>;
  refreshDir: () => Promise<void>;
  openFileRelPath: (relPath: string, createNotesIfMissing?: boolean) => Promise<boolean>;
  setOpenedFile: (file: MobileProjectFileReadResult | null) => void;
  setPadRailTab: (tab: ProjectPadRailTab) => void;
  setPhoneTab: (tab: 'chat' | 'files' | 'flows' | 'tasks') => void;
  setRelDir: (relDir: string) => void;
  setEntryDialog: (dialog: MobileProjectEntryDialogState) => void;
  setEditorDirty: (dirty: boolean) => void;
  confirmLeaveIfDirty: (action: () => void) => void;
}) {
  const {
    useWideSplit,
    canLoadProject,
    activeHostId,
    fenceKey,
    projectId,
    fileFilter,
    fileSort,
    dirData,
    openedFile,
    entryMenuTarget,
    projectFsEvent,
    listProjectDir,
    refreshDir,
    openFileRelPath,
    setOpenedFile,
    setPadRailTab,
    setPhoneTab,
    setRelDir,
    setEntryDialog,
    setEditorDirty,
    confirmLeaveIfDirty,
  } = params;

  const pinScopeKey = buildMobileProjectPinScopeKey({
    hostId: activeHostId,
    fenceKey,
    projectId,
  });

  const { pinnedDirs, isDirPinned, toggleDirPin } = useMobilePinnedProjectDirs(pinScopeKey);

  // Retain root `pinnedEntries` so subfolder navigation on Phone still renders pinned files cleanly.
  const [rootDataSnapshot, setRootDataSnapshot] = useState<MobileProjectDirResponse | null>(null);
  useEffect(() => {
    setRootDataSnapshot(null);
  }, [pinScopeKey]);
  useEffect(() => {
    if (dirData && dirData.relDir === '') {
      setRootDataSnapshot(dirData);
    }
  }, [dirData]);

  const tree = useMobileProjectTree({
    enabled: Boolean(useWideSplit && canLoadProject),
    verifyPinnedEnabled: Boolean(canLoadProject),
    scopeKey: pinScopeKey,
    projectId,
    filter: fileFilter,
    sort: fileSort,
    rootData: dirData?.relDir === '' ? dirData : rootDataSnapshot,
    pinnedDirs,
    listDir: listProjectDir,
  });

  useEffect(() => {
    if (projectFsEvent) {
      tree.refreshOpenBranches();
    }
  }, [projectFsEvent, tree.refreshOpenBranches]);

  const refreshDirAndTree = useCallback(async () => {
    tree.refreshOpenBranches();
    await refreshDir();
  }, [refreshDir, tree.refreshOpenBranches]);

  const tabsCtrl = useMobileProjectTabs(pinScopeKey);
  const [stageFolderRelDir, setStageFolderRelDir] = useState<string | null>(null);
  const restoredScopeRef = useRef<string | null>(null);

  useEffect(() => {
    setStageFolderRelDir(null);
  }, [pinScopeKey]);

  // Restore last active persisted document tab on initial project entry on Pad.
  useEffect(() => {
    if (!useWideSplit || !canLoadProject || restoredScopeRef.current === pinScopeKey) return;
    restoredScopeRef.current = pinScopeKey;
    if (!openedFile && tabsCtrl.restoredActiveRelPath) {
      void openFileRelPath(tabsCtrl.restoredActiveRelPath, false);
    }
  }, [canLoadProject, openFileRelPath, openedFile, pinScopeKey, tabsCtrl.restoredActiveRelPath, useWideSplit]);

  useEffect(() => {
    if (openedFile?.relPath) {
      setStageFolderRelDir(null);
      tabsCtrl.recordOpen(openedFile.relPath);
    }
  }, [openedFile?.relPath, tabsCtrl.recordOpen]);

  const closeTabImmediate = useCallback(
    (relPath: string) => {
      const nextRelPath = tabsCtrl.closeTab(relPath, openedFile?.relPath);
      if (!nextRelPath) {
        setOpenedFile(null);
      } else if (nextRelPath !== openedFile?.relPath) {
        void openFileRelPath(nextRelPath, false);
      }
    },
    [openFileRelPath, openedFile?.relPath, setOpenedFile, tabsCtrl],
  );

  const handleCloseTab = useCallback(
    (relPath: string) => {
      if (relPath === openedFile?.relPath) {
        confirmLeaveIfDirty(() => closeTabImmediate(relPath));
      } else {
        closeTabImmediate(relPath);
      }
    },
    [closeTabImmediate, confirmLeaveIfDirty, openedFile?.relPath],
  );

  const handleSelectTab = useCallback(
    (relPath: string) => {
      setStageFolderRelDir(null);
      if (relPath === openedFile?.relPath) return;
      confirmLeaveIfDirty(() => void openFileRelPath(relPath, false));
    },
    [confirmLeaveIfDirty, openFileRelPath, openedFile?.relPath],
  );

  const handleHistoryBack = useCallback(() => {
    confirmLeaveIfDirty(() => {
      void executeHistoryStepWithRollback({
        step: tabsCtrl.goBack,
        openFile: openFileRelPath,
        rollback: tabsCtrl.rollbackHistoryNavigation,
      });
    });
  }, [confirmLeaveIfDirty, openFileRelPath, tabsCtrl]);

  const handleHistoryForward = useCallback(() => {
    confirmLeaveIfDirty(() => {
      void executeHistoryStepWithRollback({
        step: tabsCtrl.goForward,
        openFile: openFileRelPath,
        rollback: tabsCtrl.rollbackHistoryNavigation,
      });
    });
  }, [confirmLeaveIfDirty, openFileRelPath, tabsCtrl]);

  const handleCloseActiveDoc = useCallback(() => {
    confirmLeaveIfDirty(() => {
      if (useWideSplit && openedFile) {
        closeTabImmediate(openedFile.relPath);
      } else {
        setOpenedFile(null);
      }
    });
  }, [closeTabImmediate, confirmLeaveIfDirty, openedFile, setOpenedFile, useWideSplit]);

  const handleCloseOtherTabs = useCallback(
    (keepRelPath: string) => {
      const next = tabsCtrl.closeOtherTabs(keepRelPath);
      if (next && next !== openedFile?.relPath) {
        confirmLeaveIfDirty(() => void openFileRelPath(next, false));
      }
    },
    [confirmLeaveIfDirty, openFileRelPath, openedFile?.relPath, tabsCtrl],
  );

  const handleCloseTabsToRight = useCallback(
    (anchorRelPath: string) => {
      const next = tabsCtrl.closeTabsToRight(anchorRelPath, openedFile?.relPath);
      if (next && next !== openedFile?.relPath) {
        confirmLeaveIfDirty(() => void openFileRelPath(next, false));
      }
    },
    [confirmLeaveIfDirty, openFileRelPath, openedFile?.relPath, tabsCtrl],
  );

  const handleCloseAllTabs = useCallback(() => {
    confirmLeaveIfDirty(() => {
      tabsCtrl.closeAllTabs();
      setOpenedFile(null);
    });
  }, [confirmLeaveIfDirty, setOpenedFile, tabsCtrl]);

  const handleReopenClosedTab = useCallback(() => {
    const target = tabsCtrl.reopenLastClosedTab();
    if (!target) return;
    confirmLeaveIfDirty(() => void openFileRelPath(target, false));
  }, [confirmLeaveIfDirty, openFileRelPath, tabsCtrl]);

  const handleOpenFolderView = useCallback(
    (dir: string) => {
      confirmLeaveIfDirty(() => {
        if (useWideSplit) {
          setStageFolderRelDir(dir);
        } else {
          setPhoneTab('files');
          setRelDir(dir);
          setOpenedFile(null);
        }
      });
    },
    [confirmLeaveIfDirty, setOpenedFile, setPhoneTab, setRelDir, useWideSplit],
  );

  const handleOpenEntryFolderView = useCallback(
    (entry: MobileProjectFileEntry) => {
      if (useWideSplit) {
        confirmLeaveIfDirty(() => setStageFolderRelDir(entry.relPath));
      } else {
        setPadRailTab('files');
        setRelDir(entry.relPath);
      }
    },
    [confirmLeaveIfDirty, setPadRailTab, setRelDir, useWideSplit],
  );

  const handleRevealInTree = useCallback(
    (relPath: string) => {
      setPadRailTab('files');
      setRelDir('');
      tree.revealPath(relPath);
    },
    [setPadRailTab, setRelDir, tree],
  );

  const handleCreateInDir = useCallback(
    (targetDir: string) => {
      setEntryDialog({ mode: 'create', targetDir, kind: 'md', value: 'note.md' });
    },
    [setEntryDialog],
  );

  const handleCreateInFolder = useCallback(
    (entry: MobileProjectFileEntry) => {
      setEntryDialog({ mode: 'create', targetDir: entry.relPath, kind: 'md', value: 'note.md' });
    },
    [setEntryDialog],
  );

  const handleRenameCurrentFile = useCallback(() => {
    if (!openedFile) return;
    setEntryDialog({
      mode: 'rename',
      entry: {
        name: openedFile.name,
        relPath: openedFile.relPath,
        kind: 'file',
        ext: openedFile.ext,
        size: openedFile.size,
        mtimeMs: openedFile.mtimeMs,
        tier: openedFile.capability.tier,
        editable: openedFile.capability.editable,
        aiReadOnly: openedFile.capability.aiReadOnly,
      },
      value: openedFile.name,
    });
  }, [openedFile, setEntryDialog]);

  const handleDirtyChange = useCallback(
    (dirty: boolean) => {
      setEditorDirty(dirty);
      if (openedFile) {
        tabsCtrl.setTabDirty(openedFile.relPath, dirty);
      }
    },
    [openedFile, setEditorDirty, tabsCtrl],
  );

  const handleEntryRelocated = useCallback(
    (oldRelPath: string, newRelPath: string) => {
      remapMobilePinnedProjectDirsOnMove(pinScopeKey, oldRelPath, newRelPath);
      tabsCtrl.remapPath(oldRelPath, newRelPath);
      tree.refreshOpenBranches();
      if (openedFile?.relPath === oldRelPath) {
        void openFileRelPath(newRelPath, false);
      } else if (openedFile?.relPath.startsWith(`${oldRelPath}/`)) {
        const mapped = `${newRelPath}${openedFile.relPath.slice(oldRelPath.length)}`;
        void openFileRelPath(mapped, false);
      }
    },
    [openFileRelPath, openedFile?.relPath, pinScopeKey, tabsCtrl, tree],
  );

  const handleEntryDeleted = useCallback(
    (deletedRelPath: string) => {
      removeMobilePinnedProjectDirPrefix(pinScopeKey, deletedRelPath);
      const fallbackRel = tabsCtrl.removePrefix(deletedRelPath, openedFile?.relPath);
      tree.refreshOpenBranches();
      if (
        openedFile &&
        (openedFile.relPath === deletedRelPath || openedFile.relPath.startsWith(`${deletedRelPath}/`))
      ) {
        if (fallbackRel) void openFileRelPath(fallbackRel, false);
        else setOpenedFile(null);
      }
    },
    [openFileRelPath, openedFile, pinScopeKey, setOpenedFile, tabsCtrl, tree],
  );

  const rootPinnedFiles: readonly MobileProjectFileEntry[] =
    (dirData?.relDir === '' ? dirData.pinnedEntries : rootDataSnapshot?.pinnedEntries) ?? [];

  const isEntryMenuTargetPinned = entryMenuTarget
    ? entryMenuTarget.kind === 'dir'
      ? isDirPinned(entryMenuTarget.relPath)
      : Boolean(entryMenuTarget.pinned)
    : false;

  const verifiedPinnedDirs = canLoadProject ? tree.verifiedPinnedDirs : pinnedDirs;

  const viewerNavProps = {
    scopeKey: pinScopeKey,
    tabs: tabsCtrl.tabs,
    closedTabs: tabsCtrl.closedTabs,
    secondaryRelPath: tabsCtrl.secondaryRelPath,
    canHistoryBack: tabsCtrl.canGoBack,
    canHistoryForward: tabsCtrl.canGoForward,
    historyBackName: tabsCtrl.backTargetName,
    historyForwardName: tabsCtrl.forwardTargetName,
    onHistoryBack: handleHistoryBack,
    onHistoryForward: handleHistoryForward,
    onSelectTab: handleSelectTab,
    onCloseTab: handleCloseTab,
    onOpenSecondary: tabsCtrl.setSecondaryRelPath,
    onCloseSecondary: () => tabsCtrl.setSecondaryRelPath(null),
    onCloseOtherTabs: handleCloseOtherTabs,
    onCloseTabsToRight: handleCloseTabsToRight,
    onCloseAllTabs: handleCloseAllTabs,
    onReopenClosedTab: handleReopenClosedTab,
    onOpenFolderView: handleOpenFolderView,
    onRevealInTree: handleRevealInTree,
    onCreateInDir: handleCreateInDir,
    onRenameCurrentFile: handleRenameCurrentFile,
  };

  return {
    pinScopeKey,
    pinnedDirs,
    verifiedPinnedDirs,
    rootPinnedFiles,
    viewerNavProps,
    stageFolderRelDir,
    setStageFolderRelDir,
    isDirPinned,
    isEntryMenuTargetPinned,
    toggleDirPin,
    tree,
    tabsCtrl,
    refreshDirAndTree,
    handleSelectTab,
    handleCloseTab,
    handleCloseOtherTabs,
    handleCloseTabsToRight,
    handleCloseAllTabs,
    handleReopenClosedTab,
    handleCloseActiveDoc,
    handleHistoryBack,
    handleHistoryForward,
    handleOpenFolderView,
    handleOpenEntryFolderView,
    handleRevealInTree,
    handleCreateInDir,
    handleCreateInFolder,
    handleRenameCurrentFile,
    handleDirtyChange,
    handleEntryRelocated,
    handleEntryDeleted,
  };
}
