import { useCallback, useState } from 'react';
import { Alert } from 'react-native';
import { mobileToast } from '../../components/toast';
import { tMobile, type MobileLanguage } from '../../i18n';
import {
  readPickedFileBytes,
  selectDocumentFile,
  selectPhotoFromCamera,
  selectPhotosFromLibrary,
} from '../media/pickerClient';
import type { MobileProjectFileUploadParams, MobileProjectFileUploadResult } from '../media/transferClient';
import type { MobileProjectBatchImageOcrResult } from './projectMediaClient';
import type { ProjectCacheSecurityFence } from './projectOfflineCache';
import {
  getSharedProjectOfflineQueue,
  rollbackStagedOfflineEntryDir,
  stageOfflineShareFilesToDocumentDir,
} from './projectOfflineQueueRuntime';
import { scanAndImportProjectDocument } from './quick-capture/projectScannerService';
import { markQuickCaptureDoneToday } from './quick-capture/widgetSnapshotSync';

export type ProjectMediaDropSource = 'camera' | 'photos' | 'files' | 'scan';

export interface UseProjectMediaDropParams {
  projectId: string | undefined;
  projectName?: string;
  targetRelDir: string;
  canEdit: boolean;
  isOnline?: boolean;
  hostId?: string;
  cacheFence?: ProjectCacheSecurityFence | null;
  language: MobileLanguage;
  uploadProjectFile: (params: MobileProjectFileUploadParams) => Promise<MobileProjectFileUploadResult>;
  onBatchOcrImages?: (params: {
    relPaths: string[];
    outputMode: 'per_image' | 'merged_note';
    mergedNoteRelPath?: string;
    mergeStrategy?: 'replace_block' | 'append_block';
    startIndex?: number;
  }) => Promise<MobileProjectBatchImageOcrResult>;
  onUploaded: () => Promise<void>;
}

/**
 * Handles in-project Camera / Photos / Files / Document Scan picking and E2EE chunked
 * direct-drop uploads into the currently viewed project directory (or `inboxDir` / project root),
 * with durable encrypted offline staging via `projectOfflineQueue` when the host is offline.
 */
export function useProjectMediaDrop(params: UseProjectMediaDropParams) {
  const {
    projectId,
    projectName,
    targetRelDir,
    canEdit,
    isOnline = true,
    hostId,
    cacheFence,
    language,
    uploadProjectFile,
    onBatchOcrImages,
    onUploaded,
  } = params;
  const [uploadingProgress, setUploadingProgress] = useState<{ fileName: string; percent: number } | null>(null);

  const handleAddProjectFiles = useCallback(
    async (source: ProjectMediaDropSource) => {
      if (!projectId || !canEdit || uploadingProgress) return;
      try {
        if (source === 'scan') {
          setUploadingProgress({ fileName: tMobile(language, 'mobile.projects.scanSaving'), percent: 0 });
          const outcome = await scanAndImportProjectDocument({
            projectId,
            projectName,
            targetRelDir,
            isOnline,
            hostId,
            cacheFence,
            outputFormat: 'images',
            uploadProjectFile,
            onProgress: setUploadingProgress,
          });
          if (outcome.cancelled) return;
          markQuickCaptureDoneToday();
          if (outcome.queuedOffline) {
            mobileToast.success(tMobile(language, 'mobile.projects.scanQueuedOffline'));
            return;
          }
          await onUploaded();
          if (onBatchOcrImages && outcome.uploadedRelPaths.length > 0) {
            const relPaths = outcome.uploadedRelPaths;
            Alert.alert(
              tMobile(language, 'mobile.projects.scanOcrAfterImportTitle'),
              tMobile(language, 'mobile.projects.scanOcrAfterImportDesc', { count: relPaths.length }),
              [
                { text: tMobile(language, 'mobile.projects.scanSkipOcr'), style: 'cancel' },
                {
                  text: tMobile(language, 'mobile.projects.scanOcrNow'),
                  onPress: () => {
                    mobileToast.info(tMobile(language, 'mobile.projects.scanSavedAndOcr', { count: relPaths.length }));
                    void onBatchOcrImages({ relPaths, outputMode: 'merged_note' }).then(
                      (res) => {
                        if (res?.createdNoteRelPath) {
                          mobileToast.success(
                            tMobile(language, 'mobile.projects.galleryBatchOcrMergedToast', {
                              file: res.createdNoteRelPath,
                            }),
                          );
                        } else {
                          mobileToast.success(
                            tMobile(language, 'mobile.projects.galleryBatchOcrDoneToast', { count: relPaths.length }),
                          );
                        }
                      },
                      (err) => {
                        mobileToast.error(err instanceof Error ? err.message : String(err));
                      },
                    );
                  },
                },
              ],
            );
          } else {
            mobileToast.success(
              tMobile(language, 'mobile.projects.savedToProject', {
                name: projectName ?? tMobile(language, 'mobile.projects.title'),
              }),
            );
          }
          return;
        }

        const picked =
          source === 'camera'
            ? [await selectPhotoFromCamera()].filter((item): item is NonNullable<typeof item> => Boolean(item))
            : source === 'photos'
              ? await selectPhotosFromLibrary(4, { allowVideos: false })
              : [await selectDocumentFile()].filter((item): item is NonNullable<typeof item> => Boolean(item));
        if (picked.length === 0) return;

        if (!isOnline) {
          const queue = getSharedProjectOfflineQueue();
          const targetHostId = cacheFence?.hostId || hostId?.trim() || '';
          if (!queue || !cacheFence?.principalId || !targetHostId) {
            mobileToast.info(tMobile(language, 'mobile.projects.shareOfflineHint'));
            return;
          }
          const entryKey = `drop-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
          const staged = await stageOfflineShareFilesToDocumentDir({
            hostId: targetHostId,
            entryKey,
            files: picked.map((item, idx) => ({
              id: `drop-${idx}`,
              name: item.name,
              mimeType: item.mimeType,
              uri: item.uri,
              ...(typeof item.fileSize === 'number' ? { size: item.fileSize } : {}),
            })),
          });
          try {
            await queue.enqueue({
              hostId: targetHostId,
              principalId: cacheFence.principalId,
              aclVersion: cacheFence.aclVersion,
              projectId,
              projectName,
              kind: 'share_drop',
              parentRelDir: targetRelDir,
              files: staged,
            });
          } catch (err) {
            await rollbackStagedOfflineEntryDir(targetHostId, entryKey);
            throw err;
          }
          markQuickCaptureDoneToday();
          mobileToast.success(tMobile(language, 'mobile.projects.shareQueuedOffline'));
          return;
        }

        for (const item of picked) {
          setUploadingProgress({ fileName: item.name, percent: 0 });
          const bytes = await readPickedFileBytes(item.uri);
          await uploadProjectFile({
            projectId,
            name: item.name,
            mimeType: item.mimeType,
            bytes,
            targetRelDir,
            onProgress: ({ percent }) => {
              setUploadingProgress({ fileName: item.name, percent });
            },
          });
        }
        await onUploaded();
        markQuickCaptureDoneToday();
        mobileToast.success(
          tMobile(language, 'mobile.projects.savedToProject', {
            name: projectName ?? tMobile(language, 'mobile.projects.title'),
          }),
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg !== 'DOCUMENT_PICKER_BUSY' && msg !== 'TRANSFER_CANCELLED') {
          mobileToast.error(msg);
        }
      } finally {
        setUploadingProgress(null);
      }
    },
    [
      cacheFence,
      canEdit,
      hostId,
      isOnline,
      language,
      onBatchOcrImages,
      onUploaded,
      projectId,
      projectName,
      targetRelDir,
      uploadProjectFile,
      uploadingProgress,
    ],
  );

  return { uploadingProgress, handleAddProjectFiles };
}
