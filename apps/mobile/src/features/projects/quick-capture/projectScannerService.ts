import {
  cleanupScanCache,
  scanDocument,
  type DocScannerEngine,
  type DocScannerOutputFormat,
  type DocScannerResult,
  type ScanDocumentDeps,
} from '../../../../modules/tidehand-doc-scanner';
import type { MobileProjectFileUploadParams, MobileProjectFileUploadResult } from '../../media/transferClient';
import type { ProjectCacheSecurityFence } from '../projectOfflineCache';
import type { ProjectOfflineQueueStore, ProjectOfflineStagedFile } from '../projectOfflineQueue';

type StageFilesFn = (params: {
  hostId: string;
  entryKey: string;
  files: ReadonlyArray<{ id: string; name: string; mimeType: string; uri: string; size?: number }>;
}) => Promise<ProjectOfflineStagedFile[]>;

type RollbackStagedDirFn = (hostId: string, entryKey: string) => Promise<void>;

function loadRuntimeQueueHelpers(): {
  getSharedProjectOfflineQueue: () => ProjectOfflineQueueStore | null;
  stageOfflineShareFilesToDocumentDir: StageFilesFn;
  rollbackStagedOfflineEntryDir: RollbackStagedDirFn;
} {
  return require('../projectOfflineQueueRuntime') as {
    getSharedProjectOfflineQueue: () => ProjectOfflineQueueStore | null;
    stageOfflineShareFilesToDocumentDir: StageFilesFn;
    rollbackStagedOfflineEntryDir: RollbackStagedDirFn;
  };
}

function loadNativeReadFileBytes(): (uri: string) => Promise<Uint8Array> {
  return (require('../../media/nativeFileIo') as { readLocalFileBytes: (uri: string) => Promise<Uint8Array> })
    .readLocalFileBytes;
}

export interface ScanImportFileItem {
  id: string;
  name: string;
  mimeType: string;
  uri: string;
  size?: number;
}

export function buildScanFilesForImport(
  result: DocScannerResult,
  stamp: string,
  outputFormat: DocScannerOutputFormat,
): ScanImportFileItem[] {
  if (result.cancelled) return [];
  if (outputFormat === 'pdf' && result.pdfUri) {
    return [
      {
        id: 'scan-pdf-0',
        name: `scan-${stamp}.pdf`,
        mimeType: 'application/pdf',
        uri: result.pdfUri,
      },
    ];
  }
  return result.pages.map((page, index) => ({
    id: `scan-page-${index}`,
    name: `scan-${stamp}-p${String(index + 1).padStart(2, '0')}.jpg`,
    mimeType: page.mimeType || 'image/jpeg',
    uri: page.uri,
    ...(typeof page.size === 'number' ? { size: page.size } : {}),
  }));
}

export interface ImportScannedDocumentParams {
  projectId: string;
  projectName?: string;
  targetRelDir: string;
  isOnline: boolean;
  hostId?: string;
  cacheFence?: ProjectCacheSecurityFence | null;
  outputFormat?: DocScannerOutputFormat;
  maxPages?: number;
  uploadProjectFile?: (params: MobileProjectFileUploadParams) => Promise<MobileProjectFileUploadResult>;
  onProgress?: (progress: { fileName: string; percent: number }) => void;
  /** Optional dependency overrides for headless unit testing. */
  deps?: {
    scannerDeps?: ScanDocumentDeps;
    readFileBytes?: (uri: string) => Promise<Uint8Array>;
    stageFiles?: StageFilesFn;
    rollbackStagedDir?: RollbackStagedDirFn;
    queue?: ProjectOfflineQueueStore | null;
    cleanup?: () => Promise<void>;
    now?: () => Date;
  };
}

export interface ImportScannedDocumentOutcome {
  cancelled: boolean;
  queuedOffline: boolean;
  engine: DocScannerEngine;
  uploadedRelPaths: string[];
  fileCount: number;
}

/**
 * Runs native document scanning (iOS VisionKit / Android ML Kit with automatic zero-GMS
 * camera fallback) and commits the resulting pages/PDF either via live E2EE upload or
 * via the durable encrypted `projectOfflineQueue` (`share_drop`).
 */
export async function scanAndImportProjectDocument(
  params: ImportScannedDocumentParams,
): Promise<ImportScannedDocumentOutcome> {
  if (!params.isOnline && params.cacheFence?.hostId) {
    const queue =
      params.deps?.queue !== undefined ? params.deps.queue : loadRuntimeQueueHelpers().getSharedProjectOfflineQueue();
    await queue?.ensureCapacity(params.cacheFence.hostId);
  }
  const outputFormat: DocScannerOutputFormat = params.outputFormat === 'pdf' ? 'pdf' : 'images';
  const scanResult = await scanDocument({ maxPages: params.maxPages ?? 24, outputFormat }, params.deps?.scannerDeps);
  if (scanResult.cancelled) {
    return {
      cancelled: true,
      queuedOffline: false,
      engine: scanResult.engine,
      uploadedRelPaths: [],
      fileCount: 0,
    };
  }

  const nowDate = params.deps?.now ? params.deps.now() : new Date();
  const stamp = nowDate.toISOString().replace(/[:.]/g, '-').slice(0, 16);
  const files = buildScanFilesForImport(scanResult, stamp, outputFormat);
  if (files.length === 0) {
    return {
      cancelled: true,
      queuedOffline: false,
      engine: scanResult.engine,
      uploadedRelPaths: [],
      fileCount: 0,
    };
  }

  const cleanup = params.deps?.cleanup ?? (() => cleanupScanCache(params.deps?.scannerDeps?.nativeModule));

  let keepSource = false;
  try {
    if (params.isOnline && params.uploadProjectFile) {
      const readBytes = params.deps?.readFileBytes ?? loadNativeReadFileBytes();
      const uploadedRelPaths: string[] = [];
      for (const item of files) {
        params.onProgress?.({ fileName: item.name, percent: 0 });
        const bytes = await readBytes(item.uri);
        const uploaded = await params.uploadProjectFile({
          projectId: params.projectId,
          name: item.name,
          mimeType: item.mimeType,
          bytes,
          targetRelDir: params.targetRelDir,
          onProgress: ({ percent }) => {
            params.onProgress?.({ fileName: item.name, percent });
          },
        });
        if (uploaded?.relPath) {
          uploadedRelPaths.push(uploaded.relPath);
        }
      }
      return {
        cancelled: false,
        queuedOffline: false,
        engine: scanResult.engine,
        uploadedRelPaths,
        fileCount: files.length,
      };
    }

    keepSource = true;
    // Offline path: durably copy scanned files to OS-persistent documentDirectory and enqueue share_drop.
    const queue =
      params.deps?.queue !== undefined ? params.deps.queue : loadRuntimeQueueHelpers().getSharedProjectOfflineQueue();
    const fence = params.cacheFence;
    const hostId = fence?.hostId || params.hostId?.trim() || '';
    if (!queue || !fence?.principalId || !hostId) {
      throw new Error('Offline queue is unavailable until a paired host session is initialized.');
    }

    const stageFn = params.deps?.stageFiles ?? loadRuntimeQueueHelpers().stageOfflineShareFilesToDocumentDir;
    const entryKey = `scan-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const staged = await stageFn({
      hostId,
      entryKey,
      files,
    });
    try {
      await queue.enqueue({
        hostId,
        principalId: fence.principalId,
        aclVersion: fence.aclVersion,
        projectId: params.projectId,
        projectName: params.projectName,
        kind: 'share_drop',
        parentRelDir: params.targetRelDir,
        files: staged,
      });
    } catch (err) {
      const rollbackFn = params.deps?.rollbackStagedDir ?? loadRuntimeQueueHelpers().rollbackStagedOfflineEntryDir;
      await rollbackFn(hostId, entryKey);
      throw err;
    }

    keepSource = false;
    return {
      cancelled: false,
      queuedOffline: true,
      engine: scanResult.engine,
      uploadedRelPaths: [],
      fileCount: staged.length,
    };
  } finally {
    if (!keepSource) await cleanup().catch(() => {});
  }
}
