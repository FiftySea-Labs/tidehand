import { useSessionsPrefsStore } from '../sessions/sessionsPrefsStore';
import { useHostSessionStore } from '../../stores/remoteStores';
import { readLocalPage, loadProjectFolder, type DirectoryState } from './projectFolderLoad';
import { getSharedProjectOfflineQueue } from './projectOfflineQueueRuntime';
import { canWriteOffline } from './projectWriteAccess';
import * as FileSystem from 'expo-file-system';
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from 'react';
import { Alert } from 'react-native';
import { mobileToast } from '../../components/toast';
import { tMobile, type MobileLanguage } from '../../i18n';
import { cachePinnedProjectFile } from './offlineCache';
import type {
  MobileProjectBacklinkEntry,
  MobileProjectChangeSummary,
  MobileProjectConversationSummary,
  MobileProjectDetail,
  MobileProjectDirResponse,
  MobileProjectFileReadResult,
  MobileProjectFrontmatterValue,
  MobileProjectSchedulesSummary,
  MobileProjectSearchResult,
} from './projectClient';
import type { MobileProjectPropertiesSummary } from './projectGovernanceClient';
import {
  getSharedProjectOfflineCache,
  readFencedOfflineProjectFile,
  resolveProjectFileReadError,
  type ProjectCacheSecurityFence,
} from './projectOfflineCache';

export function useProjectSearchAndTags(params: {
  projectId?: string;
  supportsV2: boolean;
  isOnline: boolean;
  searchQuery: string;
  accessKey: string;
  searchProject: (input: { projectId: string; query: string; limit?: number }) => Promise<MobileProjectSearchResult>;
  getProjectPropertiesSummary: (projectId: string) => Promise<MobileProjectPropertiesSummary>;
}) {
  const { projectId, supportsV2, isOnline, searchQuery, searchProject, getProjectPropertiesSummary } = params;
  const query = searchQuery.trim();
  const scope = JSON.stringify([params.accessKey, projectId, supportsV2, isOnline]);
  const key = JSON.stringify([scope, query]);
  const [results, setResults] = useState<{ key: string; data?: MobileProjectSearchResult }>();
  const [tags, setTags] = useState<{ scope: string; items: Array<{ tag: string; count: number }> }>();

  useEffect(() => {
    setResults(undefined);
    if (!projectId || !supportsV2 || !isOnline || !query) return;
    let cancelled = false;
    const timer = setTimeout(() => {
      void searchProject({ projectId, query, limit: 25 })
        .then((data) => {
          if (!cancelled) setResults({ key, data });
        })
        .catch(() => {
          if (!cancelled) setResults({ key });
        });
    }, 150);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [isOnline, projectId, searchProject, key, query, supportsV2]);

  useEffect(() => {
    if (!projectId || !supportsV2 || !isOnline) {
      setTags(undefined);
      return;
    }
    let cancelled = false;
    void getProjectPropertiesSummary(projectId)
      .then((res) => {
        if (!cancelled) setTags({ scope, items: res.tags ?? [] });
      })
      .catch(() => {
        if (!cancelled) setTags(undefined);
      });
    return () => {
      cancelled = true;
    };
  }, [getProjectPropertiesSummary, isOnline, projectId, supportsV2, scope]);

  const result = results?.key === key ? results : undefined;
  const searchState = !isOnline ? 'offline' : !result ? 'pending' : result.data ? 'ready' : 'failed';
  return {
    searchHits: result?.data?.files ?? [],
    searchConversations: result?.data?.conversations ?? [],
    topTags: tags?.scope === scope ? tags.items : [],
    searchState,
  } as const;
}

export function useProjectStudioLoaders(params: {
  projectId?: string;
  cacheFence: ProjectCacheSecurityFence | null;
  isOnline: boolean;
  relDir: string;
  fileFilter: 'all' | 'md' | 'pdf' | 'media' | 'sheet';
  fileSort: 'name' | 'recent';
  metaSeqRef: MutableRefObject<number>;
  dirSeqRef: MutableRefObject<number>;
  getProject: (projectId: string) => Promise<MobileProjectDetail>;
  listProjectDir: (input: {
    projectId: string;
    relDir?: string;
    filter?: 'all' | 'md' | 'pdf' | 'media' | 'sheet';
    sort?: 'name' | 'recent';
    includeFrontmatter?: boolean;
  }) => Promise<MobileProjectDirResponse>;
  listProjectConversations: (input: {
    projectId: string;
    limit?: number;
    includeArchived?: boolean;
  }) => Promise<MobileProjectConversationSummary[]>;
  listProjectSchedules: (projectId: string) => Promise<MobileProjectSchedulesSummary>;
  listProjectChanges: (projectId: string, limit?: number) => Promise<MobileProjectChangeSummary[]>;
  setDetail: Dispatch<SetStateAction<MobileProjectDetail | null>>;
  setAllConvs: Dispatch<SetStateAction<MobileProjectConversationSummary[]>>;
  setSchedules: Dispatch<SetStateAction<MobileProjectSchedulesSummary | null>>;
  setChanges: Dispatch<SetStateAction<MobileProjectChangeSummary[]>>;
  setDirData: Dispatch<SetStateAction<MobileProjectDirResponse | null>>;
  setActiveEntity: Dispatch<SetStateAction<{ kind: 'bot' | 'group'; id: string } | null>>;
  setLoading: Dispatch<SetStateAction<boolean>>;
}) {
  const {
    projectId,
    cacheFence,
    isOnline,
    relDir,
    fileFilter,
    fileSort,
    metaSeqRef,
    dirSeqRef,
    getProject,
    listProjectDir,
    listProjectConversations,
    listProjectSchedules,
    listProjectChanges,
    setDetail,
    setAllConvs,
    setSchedules,
    setChanges,
    setDirData,
    setActiveEntity,
    setLoading,
  } = params;

  const conversationVersion = useRef(0);
  const refreshMetadata = useCallback(async () => {
    if (!projectId) return;
    const seq = ++metaSeqRef.current;
    const conversationTicket = ++conversationVersion.current;
    const cache = getSharedProjectOfflineCache();
    if (!isOnline && cache && cacheFence) {
      const cachedDetail = await readLocalPage(cache.readDetail(cacheFence, projectId));
      if (seq !== metaSeqRef.current) return;
      if (cachedDetail) {
        setDetail((prev) => prev ?? cachedDetail);
        setActiveEntity((prev) => prev ?? { kind: 'bot', id: cachedDetail.project.leadBotId });
        setLoading(false);
      }
    }
    if (!isOnline) {
      if (seq === metaSeqRef.current) setLoading(false);
      return;
    }
    try {
      const [det, convs, sched, chgs] = await Promise.all([
        getProject(projectId),
        listProjectConversations({ projectId, limit: 100, includeArchived: true }),
        listProjectSchedules(projectId),
        listProjectChanges(projectId, 20).catch(() => [] as MobileProjectChangeSummary[]),
      ]);
      if (seq !== metaSeqRef.current) return;
      setDetail(det);
      if (conversationVersion.current === conversationTicket) setAllConvs(convs);
      setSchedules(sched);
      setChanges(chgs);
      setActiveEntity((prev) => prev ?? { kind: 'bot', id: det.project.leadBotId });
      if (cache && cacheFence) void cache.saveDetail(cacheFence, projectId, det).catch(() => {});
    } catch {
      // Keep cached/existing state on transient offline error.
    } finally {
      if (seq === metaSeqRef.current) setLoading(false);
    }
  }, [
    cacheFence,
    getProject,
    isOnline,
    listProjectChanges,
    listProjectConversations,
    listProjectSchedules,
    metaSeqRef,
    projectId,
    setActiveEntity,
    setAllConvs,
    setChanges,
    setDetail,
    setLoading,
    setSchedules,
  ]);

  const [directoryState, setDirectoryState] = useState<DirectoryState>('loading');
  const lastSeen = useRef<{ scope: string; dir: MobileProjectDirResponse } | undefined>(undefined);
  const folderScope = JSON.stringify([
    cacheFence?.hostId,
    cacheFence?.principalId,
    cacheFence?.aclVersion,
    projectId,
    relDir,
    fileFilter,
    fileSort,
  ]);
  const directoryScope = JSON.stringify([
    cacheFence?.hostId,
    cacheFence?.principalId,
    cacheFence?.aclVersion,
    projectId,
    relDir,
    fileFilter,
    fileSort,
    isOnline,
  ]);
  if (lastSeen.current?.scope !== folderScope) lastSeen.current = undefined;
  const scopeRef = useRef(directoryScope);
  scopeRef.current = directoryScope;
  useEffect(
    () => () => {
      dirSeqRef.current += 1;
    },
    [dirSeqRef, directoryScope],
  );
  const refreshDir = useCallback(async () => {
    if (!projectId || scopeRef.current !== directoryScope) return;
    const seq = ++dirSeqRef.current;
    const cache = fileFilter === 'all' && fileSort === 'name' ? getSharedProjectOfflineCache() : null;
    await loadProjectFolder({
      lastSeen: cacheFence && lastSeen.current?.scope === folderScope ? lastSeen.current.dir : undefined,
      online: isOnline,
      relDir,
      current: () => seq === dirSeqRef.current && scopeRef.current === directoryScope,
      network: () =>
        listProjectDir({ projectId, relDir, filter: fileFilter, sort: fileSort, includeFrontmatter: true }),
      cache: cache && cacheFence ? () => cache.readDir(cacheFence, projectId, relDir) : undefined,
      remember: (dir) => {
        if (cache && cacheFence) void cache.saveDir(cacheFence, projectId, relDir, dir).catch(() => {});
      },
      publish: (dir, state) => {
        if (dir && cacheFence) lastSeen.current = { scope: folderScope, dir };
        else if (state === 'failed') lastSeen.current = undefined;
        setDirData(dir);
        setDirectoryState(state);
      },
    });
  }, [
    cacheFence,
    directoryScope,
    folderScope,
    dirSeqRef,
    fileFilter,
    fileSort,
    isOnline,
    listProjectDir,
    projectId,
    relDir,
    setDirData,
  ]);
  useEffect(() => void refreshMetadata(), [refreshMetadata]);
  useEffect(() => {
    if (!isOnline || !projectId) {
      if (!useHostSessionStore.getState().effectiveAcl?.isOwner) setAllConvs([]);
      return;
    }
    // Refresh only the affected surface, without resetting file navigation.
    let seq = 0;
    const unsubscribe = useSessionsPrefsStore.subscribe((state, previous) => {
      if (state.refreshNonce === previous.refreshNonce) return;
      const ticket = ++seq;
      const conversationTicket = ++conversationVersion.current;
      const host = useHostSessionStore.getState();
      void listProjectConversations({ projectId, limit: 100, includeArchived: true })
        .then((rows) => {
          const current = useHostSessionStore.getState();
          if (
            ticket === seq &&
            conversationTicket === conversationVersion.current &&
            host.activeHost === current.activeHost &&
            host.effectiveAcl === current.effectiveAcl &&
            current.connectionState.kind === 'online'
          )
            setAllConvs(rows);
        })
        .catch(() => {});
    });
    return () => {
      seq++;
      unsubscribe();
    };
  }, [isOnline, projectId, listProjectConversations, setAllConvs]);
  useEffect(() => void refreshDir(), [refreshDir]);
  return { refreshMetadata, refreshDir, directoryState };
}

export function useProjectViewerFrontmatterPatch(params: {
  projectId?: string;
  openedFile: MobileProjectFileReadResult | null;
  supportsV2: boolean;
  cacheFence: ProjectCacheSecurityFence | null;
  language: MobileLanguage;
  updateProjectFrontmatter: (input: {
    projectId: string;
    relPath: string;
    patch: Record<string, MobileProjectFrontmatterValue | null>;
    expectedSha256?: string;
  }) => Promise<unknown>;
  patchProjectFrontmatter: (input: {
    projectId: string;
    relPath: string;
    patch: Record<string, MobileProjectFrontmatterValue | null>;
    expectedSha256?: string;
  }) => Promise<unknown>;
  readProjectFile: (projectId: string, relPath: string) => Promise<MobileProjectFileReadResult>;
  setOpenedFile: Dispatch<SetStateAction<MobileProjectFileReadResult | null>>;
}) {
  const {
    projectId,
    openedFile,
    supportsV2,
    cacheFence,
    language,
    updateProjectFrontmatter,
    patchProjectFrontmatter,
    readProjectFile,
    setOpenedFile,
  } = params;

  const openedFileRef = useRef(openedFile);
  openedFileRef.current = openedFile;

  return useCallback(
    async (patch: Record<string, MobileProjectFrontmatterValue | null>, targetRelPath?: string): Promise<boolean> => {
      const current = openedFileRef.current;
      if (!projectId || !current) return false;
      if (targetRelPath && current.relPath !== targetRelPath) return false;
      const expectedRelPath = current.relPath;
      try {
        const input = {
          projectId,
          relPath: expectedRelPath,
          patch,
          expectedSha256: current.sha256,
        };
        if (supportsV2) await updateProjectFrontmatter(input);
        else await patchProjectFrontmatter(input);
        const reloaded = await readProjectFile(projectId, expectedRelPath);
        if (openedFileRef.current?.relPath === expectedRelPath) {
          openedFileRef.current = reloaded;
          setOpenedFile(reloaded);
        }
        const cache = getSharedProjectOfflineCache();
        if (cache && cacheFence) void cache.saveFile(cacheFence, projectId, reloaded).catch(() => {});
        return true;
      } catch (err) {
        Alert.alert(tMobile(language, 'mobile.projects.title'), err instanceof Error ? err.message : String(err));
        return false;
      }
    },
    [
      cacheFence,
      language,
      patchProjectFrontmatter,
      projectId,
      readProjectFile,
      setOpenedFile,
      supportsV2,
      updateProjectFrontmatter,
    ],
  );
}

export function useProjectFileOpener(params: {
  projectId?: string;
  activeHostId: string;
  cacheFence: ProjectCacheSecurityFence | null;
  detail: MobileProjectDetail | null;
  isOnline: boolean;
  supportsV2: boolean;
  language: MobileLanguage;
  readProjectFile: (projectId: string, relPath: string) => Promise<MobileProjectFileReadResult>;
  writeProjectFile: (input: {
    projectId: string;
    relPath: string;
    content: string;
    expectedSha256?: string;
  }) => Promise<unknown>;
  listProjectConversations: (input: {
    projectId: string;
    relPath?: string;
  }) => Promise<MobileProjectConversationSummary[]>;
  listProjectBacklinks: (projectId: string, relPath: string) => Promise<MobileProjectBacklinkEntry[]>;
  refreshDir: () => Promise<void>;
  setOpenedFile: (file: MobileProjectFileReadResult | null) => void;
  setOpenedOffline: (offline: boolean) => void;
  setRelatedConvs: (convs: MobileProjectConversationSummary[]) => void;
  setBacklinks: (links: MobileProjectBacklinkEntry[]) => void;
}) {
  const {
    projectId,
    activeHostId,
    cacheFence,
    detail,
    isOnline,
    supportsV2,
    language,
    readProjectFile,
    writeProjectFile,
    listProjectConversations,
    listProjectBacklinks,
    refreshDir,
    setOpenedFile,
    setOpenedOffline,
    setRelatedConvs,
    setBacklinks,
  } = params;

  return useCallback(
    async (relPath: string, createNotesIfMissing = false, focusNewMarkdown = false): Promise<boolean> => {
      if (!projectId) return false;
      const cache = getSharedProjectOfflineCache();
      if (!isOnline) {
        let cachedFile = createNotesIfMissing
          ? null
          : await readLocalPage(readFencedOfflineProjectFile({ cache, fence: cacheFence, projectId, relPath }));
        if (!cachedFile && !createNotesIfMissing && cache && cacheFence && relPath.toLowerCase().endsWith('.pdf')) {
          const pdfMeta = await readLocalPage(cache.readPdfMeta(cacheFence, projectId, relPath));
          if (pdfMeta) {
            const diskInfo = await FileSystem.getInfoAsync(pdfMeta.localUri).catch(() => ({ exists: false }));
            if (diskInfo.exists) {
              cachedFile = pdfMeta.file;
            } else {
              await cache.removePdfMeta(cacheFence, projectId, relPath).catch(() => {});
            }
          }
        }
        if (cachedFile) {
          setOpenedFile(cachedFile);
          setOpenedOffline(true);
          setRelatedConvs([]);
          setBacklinks([]);
          return true;
        }
        mobileToast.info(tMobile(language, 'mobile.projects.offlineUnavailable'));
        return false;
      }
      try {
        if (createNotesIfMissing) {
          const base =
            relPath
              .split('/')
              .pop()
              ?.replace(/\.notes\.md$/i, '') ?? 'Notes';
          await writeProjectFile({ projectId, relPath, content: `# ${base}\n\n- [p.1] `, expectedSha256: '' });
          await refreshDir();
        }
        const [f, rel, bl] = await Promise.all([
          readProjectFile(projectId, relPath),
          listProjectConversations({ projectId, relPath }),
          supportsV2
            ? listProjectBacklinks(projectId, relPath).catch(() => [] as MobileProjectBacklinkEntry[])
            : Promise.resolve([] as MobileProjectBacklinkEntry[]),
        ]);
        if (cacheFence && canWriteOffline(cacheFence, projectId)) {
          void getSharedProjectOfflineQueue()
            ?.history(cacheFence, projectId, { record: { relPath: f.relPath, sha256: f.sha256 } }, () =>
              canWriteOffline(cacheFence, projectId),
            )
            .catch(() => {});
        }
        setOpenedFile(focusNewMarkdown && f.relPath === relPath ? { ...f, focusNewMarkdown: true } : f);
        setOpenedOffline(false);
        setRelatedConvs(rel);
        setBacklinks(bl);
        if (cache && cacheFence) {
          void cache.saveFile(cacheFence, projectId, f).catch(() => {});
          if (detail?.manifest?.pinnedFiles?.includes(relPath)) cachePinnedProjectFile(cacheFence.hostId, projectId, f);
        }
        return true;
      } catch (err) {
        const outcome = await resolveProjectFileReadError({
          err,
          allowCacheFallback: !createNotesIfMissing,
          cache,
          fence: cacheFence,
          hostId: activeHostId,
          projectId,
          relPath,
          verifyPdfDiskExists: async (localUri) => {
            const info = await FileSystem.getInfoAsync(localUri).catch(() => ({ exists: false }));
            return info.exists;
          },
        });
        if (outcome.action === 'fallback') {
          setOpenedFile(outcome.file);
          setOpenedOffline(true);
          setRelatedConvs([]);
          setBacklinks([]);
          return true;
        }
        if (outcome.action === 'clear_and_alert') {
          setOpenedFile(null);
          setOpenedOffline(false);
          setRelatedConvs([]);
          setBacklinks([]);
        }
        Alert.alert(tMobile(language, 'mobile.projects.title'), err instanceof Error ? err.message : String(err));
        return false;
      }
    },
    [
      activeHostId,
      cacheFence,
      detail?.manifest?.pinnedFiles,
      isOnline,
      language,
      listProjectBacklinks,
      listProjectConversations,
      projectId,
      readProjectFile,
      refreshDir,
      setBacklinks,
      setOpenedFile,
      setOpenedOffline,
      setRelatedConvs,
      supportsV2,
      writeProjectFile,
    ],
  );
}
