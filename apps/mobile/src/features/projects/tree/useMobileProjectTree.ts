import { normalizeProjectFolderRelDir } from '@tidehand/composer-kit';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { MobileProjectDirResponse, MobileProjectFileEntry } from '../projectClient';

export interface MobileProjectTreeBranch {
  loading: boolean;
  error: boolean;
  entries: MobileProjectFileEntry[];
  aiReadOnlyDir: boolean;
}

export interface UseMobileProjectTreeParams {
  enabled: boolean;
  verifyPinnedEnabled?: boolean;
  scopeKey: string;
  projectId?: string;
  filter: 'all' | 'md' | 'pdf' | 'media' | 'sheet';
  sort: 'name' | 'recent';
  rootData: MobileProjectDirResponse | null;
  pinnedDirs: readonly string[];
  listDir?: (params: {
    projectId: string;
    relDir?: string;
    filter?: 'all' | 'md' | 'pdf' | 'media' | 'sheet';
    sort?: 'name' | 'recent';
    includeFrontmatter?: boolean;
  }) => Promise<MobileProjectDirResponse>;
}

export interface MobileProjectTreeController {
  branches: Readonly<Record<string, MobileProjectTreeBranch>>;
  verifiedPinnedDirs: readonly string[];
  hasAnyMainExpanded: boolean;
  isMainExpanded: (relDir: string) => boolean;
  isPinnedExpanded: (relDir: string) => boolean;
  toggleMain: (relDir: string) => void;
  togglePinned: (relDir: string) => void;
  collapseAllMain: () => void;
  revealPath: (relPath: string) => void;
  refreshOpenBranches: () => void;
}

export function computeVerifiedPinnedDirs(params: {
  pinnedDirs: readonly string[];
  rootData: MobileProjectDirResponse | null;
  verifiedMap: Readonly<Record<string, boolean>>;
  branches: Readonly<Record<string, MobileProjectTreeBranch>>;
}): string[] {
  const hasRootSnapshot = params.rootData?.relDir === '';
  const rootDirs = new Set(
    (hasRootSnapshot ? params.rootData!.entries : [])
      .filter((e) => e.kind === 'dir')
      .map((e) => normalizeProjectFolderRelDir(e.relPath)),
  );
  const out: string[] = [];
  for (const dir of params.pinnedDirs) {
    const clean = normalizeProjectFolderRelDir(dir);
    if (!clean) continue;
    if (params.verifiedMap[clean] === false) continue;
    // Top-level directories are authoritatively present or absent in the root directory listing.
    if (!clean.includes('/') && hasRootSnapshot) {
      if (rootDirs.has(clean)) out.push(clean);
      continue;
    }
    if (rootDirs.has(clean) || params.verifiedMap[clean] === true) {
      out.push(clean);
      continue;
    }
    if (params.branches[clean] && !params.branches[clean]!.error) {
      out.push(clean);
    }
  }
  return out;
}

/**
 * Decoupled iPad and Phone file-tree & pinned-folder state controller:
 * - Separates cached directory listings (`branches`) from `mainExpanded` and `pinnedExpanded`
 *   so expanding a pinned folder never mutates the main tree, and `collapseAllMain()` never
 *   clears listings still displayed inside the Pinned section.
 * - Atomically resets all caches and verification flags whenever `scopeKey`
 *   (`host + principal + aclVersion + projectId`) changes.
 */
export function useMobileProjectTree(params: UseMobileProjectTreeParams): MobileProjectTreeController {
  const {
    enabled,
    verifyPinnedEnabled = enabled,
    scopeKey,
    projectId,
    filter,
    sort,
    rootData,
    pinnedDirs,
    listDir,
  } = params;

  const [branches, setBranches] = useState<Record<string, MobileProjectTreeBranch>>({});
  const [mainExpanded, setMainExpanded] = useState<Set<string>>(() => new Set());
  const [pinnedExpanded, setPinnedExpanded] = useState<Set<string>>(() => new Set());
  const [verifiedMap, setVerifiedMap] = useState<Record<string, boolean>>({});

  const branchesRef = useRef(branches);
  branchesRef.current = branches;
  const mainExpandedRef = useRef(mainExpanded);
  mainExpandedRef.current = mainExpanded;
  const pinnedExpandedRef = useRef(pinnedExpanded);
  pinnedExpandedRef.current = pinnedExpanded;

  const scopeRef = useRef(scopeKey);
  const queryEpochRef = useRef(0);
  const inflightRef = useRef<Set<string>>(new Set());

  if (scopeRef.current !== scopeKey) {
    scopeRef.current = scopeKey;
    queryEpochRef.current += 1;
    inflightRef.current.clear();
  }

  useEffect(() => {
    setBranches({});
    setMainExpanded(new Set());
    setPinnedExpanded(new Set());
    setVerifiedMap({});
    inflightRef.current.clear();
  }, [scopeKey]);

  // Seed root branch (`""`) from `rootData` and sync top-level directory verification flags.
  useEffect(() => {
    if (rootData?.relDir !== '') return;
    setBranches((prev) => ({
      ...prev,
      '': {
        loading: false,
        error: false,
        entries: rootData.entries,
        aiReadOnlyDir: Boolean(rootData.aiReadOnlyDir),
      },
    }));
    const rootDirs = new Set(
      rootData.entries.filter((e) => e.kind === 'dir').map((e) => normalizeProjectFolderRelDir(e.relPath)),
    );
    setVerifiedMap((prev) => {
      let mutated = false;
      const next = { ...prev };
      for (const rawDir of pinnedDirs) {
        const clean = normalizeProjectFolderRelDir(rawDir);
        if (!clean || clean.includes('/')) continue;
        const existsNow = rootDirs.has(clean);
        if (next[clean] !== existsNow) {
          next[clean] = existsNow;
          mutated = true;
        }
      }
      return mutated ? next : prev;
    });
  }, [pinnedDirs, rootData]);

  const fetchBranch = useCallback(
    (rawDir: string, force = false) => {
      const cleanDir = normalizeProjectFolderRelDir(rawDir);
      if ((!enabled && !verifyPinnedEnabled) || !projectId || !listDir) return;
      const inflightKey = `${scopeKey}::${filter}::${sort}::${cleanDir}`;
      if (!force && inflightRef.current.has(inflightKey)) return;
      inflightRef.current.add(inflightKey);
      const capturedScope = scopeKey;
      const capturedEpoch = queryEpochRef.current;

      setBranches((prev) => {
        const existing = prev[cleanDir];
        return {
          ...prev,
          [cleanDir]: {
            loading: true,
            error: false,
            entries: existing?.entries ?? [],
            aiReadOnlyDir: existing?.aiReadOnlyDir ?? false,
          },
        };
      });

      void listDir({
        projectId,
        relDir: cleanDir,
        filter,
        sort,
      })
        .then((res) => {
          inflightRef.current.delete(inflightKey);
          if (scopeRef.current !== capturedScope || queryEpochRef.current !== capturedEpoch) return;
          setBranches((prev) => ({
            ...prev,
            [cleanDir]: {
              loading: false,
              error: false,
              entries: res.entries,
              aiReadOnlyDir: Boolean(res.aiReadOnlyDir),
            },
          }));
          if (cleanDir) {
            setVerifiedMap((prev) => (prev[cleanDir] === true ? prev : { ...prev, [cleanDir]: true }));
          }
        })
        .catch(() => {
          inflightRef.current.delete(inflightKey);
          if (scopeRef.current !== capturedScope || queryEpochRef.current !== capturedEpoch) return;
          setBranches((prev) => {
            const existing = prev[cleanDir];
            return {
              ...prev,
              [cleanDir]: {
                loading: false,
                error: true,
                entries: existing?.entries ?? [],
                aiReadOnlyDir: existing?.aiReadOnlyDir ?? false,
              },
            };
          });
          if (cleanDir) {
            setVerifiedMap((prev) => ({ ...prev, [cleanDir]: false }));
          }
        });
    },
    [enabled, filter, listDir, projectId, scopeKey, sort, verifyPinnedEnabled],
  );

  // Evict stale collapsed branches and re-fetch active branches whenever filter or sort changes.
  const prevQueryKeyRef = useRef(`${filter}::${sort}`);
  useEffect(() => {
    const qk = `${filter}::${sort}`;
    if (prevQueryKeyRef.current === qk) return;
    prevQueryKeyRef.current = qk;
    queryEpochRef.current += 1;
    inflightRef.current.clear();
    const activeDirs = new Set<string>([...mainExpandedRef.current, ...pinnedExpandedRef.current]);
    setBranches((prev) => {
      const next: Record<string, MobileProjectTreeBranch> = {};
      if (prev['']) next[''] = prev[''];
      for (const dir of activeDirs) {
        if (prev[dir]) next[dir] = prev[dir]!;
      }
      return next;
    });
    if (!enabled) return;
    for (const dir of activeDirs) {
      if (dir) fetchBranch(dir, true);
    }
  }, [enabled, fetchBranch, filter, sort]);

  // Verify pinned directories on both iPad and Phone so deleted or ACL-revoked folders never linger.
  useEffect(() => {
    if (!verifyPinnedEnabled || !projectId || !listDir || pinnedDirs.length === 0) return;
    const hasRoot = rootData?.relDir === '';
    const rootDirs = new Set(
      (hasRoot ? rootData.entries : [])
        .filter((e) => e.kind === 'dir')
        .map((e) => normalizeProjectFolderRelDir(e.relPath)),
    );
    for (const rawDir of pinnedDirs) {
      const clean = normalizeProjectFolderRelDir(rawDir);
      if (!clean) continue;
      if (!clean.includes('/') && hasRoot) {
        const existsInRoot = rootDirs.has(clean);
        if (verifiedMap[clean] !== existsInRoot) {
          setVerifiedMap((prev) => ({ ...prev, [clean]: existsInRoot }));
        }
        continue;
      }
      if (verifiedMap[clean] !== undefined) continue;
      fetchBranch(clean, false);
    }
  }, [fetchBranch, listDir, pinnedDirs, projectId, rootData, verifiedMap, verifyPinnedEnabled]);

  const verifiedPinnedDirs = useMemo(
    () =>
      computeVerifiedPinnedDirs({
        pinnedDirs,
        rootData,
        verifiedMap,
        branches,
      }),
    [branches, pinnedDirs, rootData, verifiedMap],
  );

  const isMainExpanded = useCallback(
    (relDir: string) => mainExpanded.has(normalizeProjectFolderRelDir(relDir)),
    [mainExpanded],
  );
  const isPinnedExpanded = useCallback(
    (relDir: string) => pinnedExpanded.has(normalizeProjectFolderRelDir(relDir)),
    [pinnedExpanded],
  );

  const toggleMain = useCallback(
    (rawDir: string) => {
      const clean = normalizeProjectFolderRelDir(rawDir);
      if (!clean) return;
      const willExpand = !mainExpandedRef.current.has(clean);
      setMainExpanded((prev) => {
        const next = new Set(prev);
        if (next.has(clean)) next.delete(clean);
        else next.add(clean);
        return next;
      });
      if (willExpand) {
        const cached = branchesRef.current[clean];
        if (!cached || cached.error) {
          fetchBranch(clean, true);
        }
      }
    },
    [fetchBranch],
  );

  const togglePinned = useCallback(
    (rawDir: string) => {
      const clean = normalizeProjectFolderRelDir(rawDir);
      if (!clean) return;
      const willExpand = !pinnedExpandedRef.current.has(clean);
      setPinnedExpanded((prev) => {
        const next = new Set(prev);
        if (next.has(clean)) next.delete(clean);
        else next.add(clean);
        return next;
      });
      if (willExpand) {
        const cached = branchesRef.current[clean];
        if (!cached || cached.error) {
          fetchBranch(clean, true);
        }
      }
    },
    [fetchBranch],
  );

  const collapseAllMain = useCallback(() => {
    setMainExpanded(new Set());
  }, []);

  const revealPath = useCallback(
    (rawPath: string) => {
      const clean = normalizeProjectFolderRelDir(rawPath);
      if (!clean?.includes('/')) return;
      const parts = clean.split('/').filter(Boolean);
      const ancestors: string[] = [];
      let acc = '';
      for (let i = 0; i < parts.length - 1; i++) {
        acc = acc ? `${acc}/${parts[i]}` : parts[i]!;
        ancestors.push(acc);
      }
      if (ancestors.length === 0) return;
      setMainExpanded((prev) => {
        const next = new Set(prev);
        for (const dir of ancestors) next.add(dir);
        return next;
      });
      for (const dir of ancestors) {
        const cached = branchesRef.current[dir];
        if (!cached || cached.error) {
          fetchBranch(dir, true);
        }
      }
    },
    [fetchBranch],
  );

  const refreshOpenBranches = useCallback(() => {
    if (!enabled && !verifyPinnedEnabled) return;
    const activeDirs = new Set<string>([
      ...(enabled ? mainExpandedRef.current : []),
      ...(enabled ? pinnedExpandedRef.current : []),
      ...pinnedDirs,
    ]);
    for (const dir of activeDirs) {
      const clean = normalizeProjectFolderRelDir(dir);
      if (clean) fetchBranch(clean, true);
    }
  }, [enabled, fetchBranch, pinnedDirs, verifyPinnedEnabled]);

  return {
    branches,
    verifiedPinnedDirs,
    hasAnyMainExpanded: mainExpanded.size > 0,
    isMainExpanded,
    isPinnedExpanded,
    toggleMain,
    togglePinned,
    collapseAllMain,
    revealPath,
    refreshOpenBranches,
  };
}
