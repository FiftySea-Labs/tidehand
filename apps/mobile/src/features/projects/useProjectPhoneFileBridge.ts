import { useFocusEffect, useNavigation, usePreventRemove } from '@react-navigation/native';
import { useCallback, useEffect, useRef, useState } from 'react';
import { buildProjectFileHref, useGuardedPush } from '../navigation/safeNavigation';
import type {
  MobileProjectBacklinkEntry,
  MobileProjectConversationSummary,
  MobileProjectDetail,
  MobileProjectFileReadResult,
} from './projectClient';
import { useProjectStudioStore } from './projectStudioStore';

export function useProjectPhoneFileBridge(params: {
  scopeKey: string;
  projectId: string | undefined;
  useWideSplit: boolean;
  isFocused: boolean;
  detail: MobileProjectDetail | null;
  activeEntity: { kind: 'bot' | 'group'; id: string } | null;
  openedFile: MobileProjectFileReadResult | null;
  openedOffline: boolean;
  relatedConvs: MobileProjectConversationSummary[];
  backlinks: MobileProjectBacklinkEntry[];
  rawOpenFileRelPath: (relPath: string, createNotesIfMissing?: boolean, focusNewMarkdown?: boolean) => Promise<boolean>;
  setOpenedFile: (file: MobileProjectFileReadResult | null) => void;
  setOpenedOffline: (offline: boolean) => void;
  setRelatedConvs: (convs: MobileProjectConversationSummary[]) => void;
  setBacklinks: (links: MobileProjectBacklinkEntry[]) => void;
  setRelDir: (relDir: string) => void;
  setPhoneTab: (tab: 'chat' | 'files' | 'flows' | 'tasks') => void;
  onAskAiFromFile: (prompt: string) => void;
  onSelectConversationFromFile: (conv: MobileProjectConversationSummary) => void;
  onRefreshDirFromFile: () => Promise<void>;
  onEntryRelocatedFromFile: (oldRelPath: string, newRelPath: string) => void;
  onEntryDeletedFromFile: (relPath: string) => void;
}) {
  const {
    scopeKey,
    projectId,
    useWideSplit,
    isFocused,
    detail,
    activeEntity,
    openedFile,
    openedOffline,
    relatedConvs,
    backlinks,
    rawOpenFileRelPath,
    setOpenedFile,
    setOpenedOffline,
    setRelatedConvs,
    setBacklinks,
    setRelDir,
    setPhoneTab,
    onAskAiFromFile,
    onSelectConversationFromFile,
    onRefreshDirFromFile,
    onEntryRelocatedFromFile,
    onEntryDeletedFromFile,
  } = params;

  const guardedPush = useGuardedPush();
  const [phoneChatFocusRelPath, setPhoneChatFocusRelPath] = useState<string | undefined>(undefined);
  const acquireScope = useProjectStudioStore((s) => s.acquireScope);
  const releaseScope = useProjectStudioStore((s) => s.releaseScope);
  const setStoreDetail = useProjectStudioStore((s) => s.setDetail);
  const setStoreActiveEntity = useProjectStudioStore((s) => s.setActiveEntity);
  const setStoreActiveRelPath = useProjectStudioStore((s) => s.setActiveRelPath);
  const cachePreloadedFile = useProjectStudioStore((s) => s.cachePreloadedFile);
  const consumeIntent = useProjectStudioStore((s) => s.consumeIntent);
  const bucket = useProjectStudioStore((s) => s.buckets[scopeKey]);

  useEffect(() => {
    acquireScope(scopeKey);
    return () => releaseScope(scopeKey);
  }, [acquireScope, releaseScope, scopeKey]);

  useEffect(() => {
    setPhoneChatFocusRelPath(undefined);
  }, [scopeKey]);

  useEffect(() => {
    if (detail) setStoreDetail(scopeKey, detail);
  }, [detail, scopeKey, setStoreDetail]);

  useEffect(() => {
    setStoreActiveEntity(scopeKey, activeEntity);
  }, [activeEntity, scopeKey, setStoreActiveEntity]);

  const pushPhoneProjectFile = useCallback(
    (
      relPath: string,
      options?: {
        createNotes?: boolean;
        focusNew?: boolean;
        targetPage?: number;
        targetLine?: number;
        targetLineEnd?: number;
        preloaded?: {
          file: MobileProjectFileReadResult;
          offline?: boolean;
          relatedConvs?: MobileProjectConversationSummary[];
          backlinks?: MobileProjectBacklinkEntry[];
        };
      },
    ): boolean => {
      if (!projectId || !relPath) return false;
      if (options?.preloaded) {
        cachePreloadedFile(scopeKey, {
          file: options.preloaded.file,
          offline: Boolean(options.preloaded.offline),
          relatedConvs: options.preloaded.relatedConvs ?? [],
          backlinks: options.preloaded.backlinks ?? [],
        });
      }
      return guardedPush(
        buildProjectFileHref({
          projectId,
          relPath,
          createNotes: options?.createNotes,
          focusNew: options?.focusNew,
          targetPage: options?.targetPage,
          targetLine: options?.targetLine,
          targetLineEnd: options?.targetLineEnd,
          stackDepth: 1,
        }),
      );
    },
    [cachePreloadedFile, guardedPush, projectId, scopeKey],
  );

  const openFileForViewport = useCallback(
    async (relPath: string, createNotesIfMissing = false, focusNewMarkdown = false): Promise<boolean> => {
      if (!useWideSplit) {
        return pushPhoneProjectFile(relPath, {
          createNotes: createNotesIfMissing,
          focusNew: focusNewMarkdown,
        });
      }
      return rawOpenFileRelPath(relPath, createNotesIfMissing, focusNewMarkdown);
    },
    [pushPhoneProjectFile, rawOpenFileRelPath, useWideSplit],
  );

  // Consume handoff intents emitted by `/projects/[projectId]/file` when workbench regains focus.
  const lastRefreshSeqRef = useRef(bucket?.refreshDirSeq ?? 0);
  useEffect(() => {
    if (!isFocused || !bucket) return;
    if (bucket.refreshDirSeq !== lastRefreshSeqRef.current) {
      lastRefreshSeqRef.current = bucket.refreshDirSeq;
      void onRefreshDirFromFile();
    }
    const intent = bucket.pendingIntent;
    if (!intent) return;
    consumeIntent(scopeKey, intent.seq);
    if (intent.kind === 'ask_ai') {
      if (bucket.activeRelPath) setPhoneChatFocusRelPath(bucket.activeRelPath);
      onAskAiFromFile(intent.prompt);
    } else if (intent.kind === 'select_conversation') {
      onSelectConversationFromFile(intent.conv);
    } else if (intent.kind === 'open_folder') {
      setRelDir(intent.relDir);
      setPhoneTab('files');
    } else if (intent.kind === 'entry_relocated') {
      onEntryRelocatedFromFile(intent.oldRelPath, intent.newRelPath);
    } else if (intent.kind === 'entry_deleted') {
      onEntryDeletedFromFile(intent.relPath);
    }
  }, [
    bucket,
    consumeIntent,
    isFocused,
    onAskAiFromFile,
    onEntryDeletedFromFile,
    onEntryRelocatedFromFile,
    onRefreshDirFromFile,
    onSelectConversationFromFile,
    scopeKey,
    setPhoneTab,
    setRelDir,
  ]);

  // Preserve open document seamlessly across `wide <-> compact` window size transitions.
  const prevWideRef = useRef(useWideSplit);
  useEffect(() => {
    const wasWide = prevWideRef.current;
    prevWideRef.current = useWideSplit;
    if (wasWide && !useWideSplit && openedFile && isFocused) {
      const relPath = openedFile.relPath;
      const preloaded = { file: openedFile, offline: openedOffline, relatedConvs, backlinks };
      setOpenedFile(null);
      pushPhoneProjectFile(relPath, { preloaded });
    }
  }, [
    backlinks,
    isFocused,
    openedFile,
    openedOffline,
    pushPhoneProjectFile,
    relatedConvs,
    setOpenedFile,
    useWideSplit,
  ]);

  useEffect(() => {
    if (!useWideSplit || !isFocused || openedFile || !bucket?.activeRelPath) return;
    const targetRelPath = bucket.activeRelPath;
    setStoreActiveRelPath(scopeKey, null);
    const preloaded = useProjectStudioStore.getState().consumePreloadedFile(scopeKey, targetRelPath);
    const cached = preloaded ?? bucket.filesByRelPath[targetRelPath];
    if (cached) {
      setOpenedFile(cached.file);
      setOpenedOffline(cached.offline);
      setRelatedConvs(cached.relatedConvs);
      setBacklinks(cached.backlinks);
    }
    if (!preloaded || preloaded.offline) {
      void rawOpenFileRelPath(targetRelPath, false);
    }
  }, [
    bucket?.activeRelPath,
    bucket?.filesByRelPath,
    isFocused,
    openedFile,
    rawOpenFileRelPath,
    scopeKey,
    setBacklinks,
    setOpenedFile,
    setOpenedOffline,
    setRelatedConvs,
    setStoreActiveRelPath,
    useWideSplit,
  ]);

  return {
    pushPhoneProjectFile,
    openFileForViewport,
    phoneChatFocusRelPath,
    clearPhoneChatFocus: useCallback(() => setPhoneChatFocusRelPath(undefined), []),
  };
}

/**
 * Guards leaving the wide-split project workbench when an open document has unsaved edits.
 * Keeps `usePreventRemove`'s first argument strictly reactive while allowing synchronous
 * programmatic exits (after explicit confirmation or project archival/deletion) to bypass
 * via `bypassRef`.
 */
export function useWideProjectPreventRemove(params: {
  enabled: boolean;
  confirmLeaveIfDirty: (proceed: () => void) => void;
}) {
  const { enabled, confirmLeaveIfDirty } = params;
  const navigation = useNavigation();
  const bypassRef = useRef(false);

  useFocusEffect(
    useCallback(() => {
      bypassRef.current = false;
      return () => {};
    }, []),
  );

  useEffect(() => {
    if (!enabled) bypassRef.current = false;
  }, [enabled]);

  usePreventRemove(enabled, ({ data }) => {
    if (bypassRef.current) {
      bypassRef.current = false;
      navigation.dispatch(data.action);
      return;
    }
    confirmLeaveIfDirty(() => {
      navigation.dispatch(data.action);
    });
  });

  return useCallback(() => {
    bypassRef.current = true;
  }, []);
}
