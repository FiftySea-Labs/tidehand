import { useCallback, useRef, useState } from 'react';
import { Alert } from 'react-native';
import * as FileSystem from 'expo-file-system';
import type { KeyValueStorage } from '@tidehand/remote-protocol';
import { clearPdfBase64MemoryCache } from '../../components/rich-content/pdfBase64MemoryCache';
import { mobileToast } from '../../components/toast';
import { tMobile, type MobileLanguage } from '../../i18n';
import type { MobileProjectDirResponse, MobileProjectFileReadResult } from './projectClient';
import { bindMobileProjectDraftStorage, clearMobileProjectDrafts } from './editor/mobileDraftStore';
import { clearProjectImageDiskCache } from './editor/useMobileProjectFileEditing';
import { clearProjectMediaDiskCache } from './projectMediaClient';
import {
  bindSharedProjectOfflineCache,
  createProjectOfflineCache,
  getSharedProjectOfflineCache,
  isExplicitProjectAccessOrNotFoundError,
  readFencedOfflineProjectFile,
  type ProjectCacheSecurityFence,
  type ProjectOfflineCache,
} from './projectOfflineCache';
import { createMobileProjectOfflineQueue, getSharedProjectOfflineQueue } from './projectOfflineQueueRuntime';
import { clearQuickCaptureWidgetStateForHost } from './quick-capture/widgetSnapshotSync';

export function createMobileProjectOfflineCache(
  storage: KeyValueStorage,
  queueStorage: KeyValueStorage = storage,
): ProjectOfflineCache {
  bindMobileProjectDraftStorage(storage);
  // Eagerly initialize the offline mutation queue so cold-start offline captures work before any reconnect.
  createMobileProjectOfflineQueue(queueStorage);
  return bindSharedProjectOfflineCache(
    createProjectOfflineCache({
      storage,
      onRemovePdfFile: async (localUri) => {
        if (localUri?.includes(PROJECT_PDF_CACHE_SUBDIR)) {
          await FileSystem.deleteAsync(localUri, { idempotent: true }).catch(() => {});
        }
      },
      onWipeHost: async (hostId) => {
        await Promise.all([
          clearProjectPdfDiskCache(hostId),
          clearProjectImageDiskCache(hostId),
          clearProjectMediaDiskCache(hostId),
          clearMobileProjectDrafts(hostId),
          getSharedProjectOfflineQueue()?.clearHost(hostId),
          clearQuickCaptureWidgetStateForHost(hostId),
        ]);
      },
    }),
  );
}

export const PROJECT_PDF_CACHE_SUBDIR = 'tidehand-project-pdfs/';

/**
 * Deletes cached project PDFs on disk for a specific host (all principals under that host,
 * plus any legacy flat `.pdf` files directly inside `tidehand-project-pdfs/`), or removes
 * the entire project PDF cache directory when `hostId` is omitted.
 */
export async function clearProjectPdfDiskCache(hostId?: string): Promise<void> {
  clearPdfBase64MemoryCache();
  if (!FileSystem.cacheDirectory) return;
  const base = `${FileSystem.cacheDirectory}${PROJECT_PDF_CACHE_SUBDIR}`;
  const cleanHost = typeof hostId === 'string' ? hostId.trim() : '';
  if (!cleanHost) {
    await FileSystem.deleteAsync(base, { idempotent: true }).catch(() => {});
    return;
  }
  await FileSystem.deleteAsync(`${base}${encodeURIComponent(cleanHost)}`, { idempotent: true }).catch(() => {});
  // Also purge any legacy unfenced flat `.pdf` files from pre-fence versions.
  try {
    if (typeof FileSystem.readDirectoryAsync !== 'function') return;
    const entries = await FileSystem.readDirectoryAsync(base);
    await Promise.all(
      entries
        .filter((name) => name.toLowerCase().endsWith('.pdf'))
        .map((name) => FileSystem.deleteAsync(`${base}${name}`, { idempotent: true }).catch(() => {})),
    );
  } catch {
    // Ignore when cache directory does not exist yet.
  }
}

export function useProjectPdfCitations(params: {
  projectId: string | undefined;
  hostId?: string;
  cacheFence: ProjectCacheSecurityFence | null;
  language: MobileLanguage;
  openedFile: MobileProjectFileReadResult | null;
  useWideSplit: boolean;
  onSwitchToFilesTab: () => void;
  onOpenPhonePdf?: (relPath: string, page: number) => void;
  openFileRelPath: (relPath: string, createNotesIfMissing?: boolean) => Promise<unknown>;
  listProjectDir: (input: { projectId: string; relDir?: string }) => Promise<MobileProjectDirResponse>;
  readProjectFile: (projectId: string, relPath: string) => Promise<MobileProjectFileReadResult>;
  writeProjectFile: (input: {
    projectId: string;
    relPath: string;
    content: string;
    expectedSha256?: string;
  }) => Promise<unknown>;
  downloadProjectFile: (input: {
    projectId: string;
    relPath: string;
    onProgress?: (percent: number) => void;
  }) => Promise<{ name: string; mimeType: string; bytes: Uint8Array; sha256: string }>;
  refreshDir: () => Promise<void>;
}) {
  const {
    projectId,
    hostId,
    cacheFence,
    language,
    openedFile,
    useWideSplit,
    onSwitchToFilesTab,
    onOpenPhonePdf,
    openFileRelPath,
    listProjectDir,
    readProjectFile,
    writeProjectFile,
    downloadProjectFile,
    refreshDir,
  } = params;

  const [pdfJump, setPdfJump] = useState<{ page: number; seq: number } | null>(null);
  const pdfJumpSeqRef = useRef(0);

  const handleDownloadProjectPdf = useCallback(
    async (relPath: string, onProgress: (percent: number) => void): Promise<{ localUri: string }> => {
      if (!projectId) throw new Error('Missing projectId');
      const cache = getSharedProjectOfflineCache();
      const scopedHostId = cacheFence?.hostId ?? hostId?.trim() ?? 'default';
      const scopedPrincipalId = cacheFence?.principalId ?? '_ephemeral';
      const versionSeg = cacheFence ? `v${cacheFence.aclVersion}` : 'v0';
      const cacheRoot = `${FileSystem.cacheDirectory ?? ''}${PROJECT_PDF_CACHE_SUBDIR}${encodeURIComponent(scopedHostId)}/${encodeURIComponent(scopedPrincipalId)}/${versionSeg}/`;
      const existingSha = openedFile?.relPath === relPath ? openedFile.sha256 : undefined;
      // Only reuse a cached PDF on disk when an active ACL security fence is established.
      if (cacheFence && existingSha && /^[0-9a-f]{64}$/i.test(existingSha)) {
        const candidateUri = `${cacheRoot}${existingSha.toLowerCase()}.pdf`;
        const info = await FileSystem.getInfoAsync(candidateUri).catch(() => ({ exists: false }));
        if (info.exists) {
          onProgress(100);
          return { localUri: candidateUri };
        }
      }
      if (cache && cacheFence) {
        const fencedMeta = await cache.readPdfMeta(cacheFence, projectId, relPath).catch(() => null);
        if (fencedMeta && (!existingSha || fencedMeta.sha256 === existingSha.toLowerCase())) {
          const info = await FileSystem.getInfoAsync(fencedMeta.localUri).catch(() => ({ exists: false }));
          if (info.exists) {
            onProgress(100);
            return { localUri: fencedMeta.localUri };
          }
          await cache.removePdfMeta(cacheFence, projectId, relPath).catch(() => {});
        }
      }
      const downloaded = await downloadProjectFile({ projectId, relPath, onProgress });
      const dirInfo = await FileSystem.getInfoAsync(cacheRoot).catch(() => ({ exists: false }));
      if (!dirInfo.exists) {
        await FileSystem.makeDirectoryAsync(cacheRoot, { intermediates: true });
      }
      const targetUri = `${cacheRoot}${downloaded.sha256.toLowerCase()}.pdf`;
      let binary = '';
      const SLICE = 8_192;
      for (let i = 0; i < downloaded.bytes.length; i += SLICE) {
        binary += String.fromCharCode(...downloaded.bytes.subarray(i, Math.min(i + SLICE, downloaded.bytes.length)));
      }
      const b64 = typeof Buffer !== 'undefined' ? Buffer.from(downloaded.bytes).toString('base64') : btoa(binary);
      await FileSystem.writeAsStringAsync(targetUri, b64, { encoding: FileSystem.EncodingType.Base64 });
      if (cache && cacheFence && openedFile && openedFile.relPath === relPath) {
        void cache
          .savePdfMeta(cacheFence, projectId, {
            file: openedFile,
            sha256: downloaded.sha256.toLowerCase(),
            localUri: targetUri,
            bytes: downloaded.bytes.byteLength,
          })
          .catch(() => {});
      }
      return { localUri: targetUri };
    },
    [cacheFence, downloadProjectFile, hostId, openedFile, projectId],
  );

  const handleReadCompanionNotes = useCallback(
    async (relPath: string): Promise<MobileProjectFileReadResult | null> => {
      if (!projectId) return null;
      const cache = getSharedProjectOfflineCache();
      try {
        const res = await readProjectFile(projectId, relPath);
        if (cache && cacheFence && res) {
          void cache.saveFile(cacheFence, projectId, res).catch(() => {});
        }
        return res;
      } catch (err) {
        if (isExplicitProjectAccessOrNotFoundError(err)) {
          if (cache && cacheFence) {
            void cache.removeFile(cacheFence, projectId, relPath).catch(() => {});
          }
          return null;
        }
        return readFencedOfflineProjectFile({ cache, fence: cacheFence, projectId, relPath }).catch(() => null);
      }
    },
    [cacheFence, projectId, readProjectFile],
  );

  const handleSaveCompanionNotes = useCallback(
    async (
      relPath: string,
      content: string,
      expectedSha256?: string,
    ): Promise<{ ok: boolean; sha256?: string; content?: string }> => {
      if (!projectId) return { ok: false };
      try {
        const rawRes = (await writeProjectFile({
          projectId,
          relPath,
          content,
          expectedSha256: expectedSha256 ?? '',
        })) as { sha256?: string; content?: string } | undefined;
        await refreshDir();
        return {
          ok: true,
          sha256: typeof rawRes?.sha256 === 'string' ? rawRes.sha256 : undefined,
          content: typeof rawRes?.content === 'string' ? rawRes.content : content,
        };
      } catch (err) {
        Alert.alert(tMobile(language, 'mobile.projects.title'), err instanceof Error ? err.message : String(err));
        return { ok: false };
      }
    },
    [language, projectId, refreshDir, writeProjectFile],
  );

  const resolveProjectPdfRelPath = useCallback(
    async (fileName: string): Promise<string | undefined> => {
      if (!projectId) return undefined;
      const clean = fileName.replace(/\\/g, '/').replace(/^\/+/, '').trim();
      const targetLower = clean.toLowerCase();
      const targetBase = clean.split('/').pop()?.toLowerCase() ?? targetLower;
      if (openedFile?.ext.toLowerCase() === '.pdf') {
        if (openedFile.relPath.toLowerCase() === targetLower || openedFile.name.toLowerCase() === targetBase) {
          return openedFile.relPath;
        }
      }
      const queue: Array<{ dir: string; depth: number }> = [{ dir: '', depth: 0 }];
      const visited = new Set<string>();
      while (queue.length > 0) {
        const next = queue.shift()!;
        if (visited.has(next.dir)) continue;
        visited.add(next.dir);
        try {
          const listing = await listProjectDir({ projectId, relDir: next.dir });
          for (const entry of listing.entries ?? []) {
            if (entry.kind === 'file' && entry.ext.toLowerCase() === '.pdf') {
              if (entry.relPath.toLowerCase() === targetLower || entry.name.toLowerCase() === targetBase) {
                return entry.relPath;
              }
            } else if (entry.kind === 'dir' && next.depth < 3) {
              queue.push({ dir: entry.relPath, depth: next.depth + 1 });
            }
          }
        } catch {
          // Ignore unreadable or restricted subdirectories.
        }
      }
      return undefined;
    },
    [listProjectDir, openedFile?.ext, openedFile?.name, openedFile?.relPath, projectId],
  );

  const handleOpenPdfCitation = useCallback(
    async (cite: { fileName?: string; page: number; endPage?: number }) => {
      let targetRelPath: string | undefined;
      if (!cite.fileName) {
        if (openedFile?.ext.toLowerCase() === '.pdf') {
          targetRelPath = openedFile.relPath;
        } else if (openedFile?.relPath.toLowerCase().endsWith('.notes.md')) {
          targetRelPath = `${openedFile.relPath.slice(0, -'.notes.md'.length)}.pdf`;
        }
      } else {
        targetRelPath = await resolveProjectPdfRelPath(cite.fileName);
      }

      if (!targetRelPath) {
        if (cite.fileName) {
          mobileToast.info(tMobile(language, 'mobile.projects.pdfCitationNotFound', { file: cite.fileName }));
        }
        return;
      }

      if (!useWideSplit && onOpenPhonePdf && openedFile?.relPath !== targetRelPath) {
        onOpenPhonePdf(targetRelPath, cite.page);
        return;
      }
      if (!useWideSplit) onSwitchToFilesTab();
      if (openedFile?.relPath !== targetRelPath) {
        await openFileRelPath(targetRelPath, false);
      }
      pdfJumpSeqRef.current += 1;
      setPdfJump({ page: cite.page, seq: pdfJumpSeqRef.current });
    },
    [
      language,
      onOpenPhonePdf,
      onSwitchToFilesTab,
      openFileRelPath,
      openedFile?.ext,
      openedFile?.relPath,
      resolveProjectPdfRelPath,
      useWideSplit,
    ],
  );

  return {
    pdfJump,
    handleDownloadProjectPdf,
    handleReadCompanionNotes,
    handleSaveCompanionNotes,
    handleOpenPdfCitation,
  };
}
