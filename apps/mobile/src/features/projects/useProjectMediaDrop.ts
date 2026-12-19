import { useCallback, useState } from 'react';
import { mobileToast } from '../../components/toast';
import { tMobile, type MobileLanguage } from '../../i18n';
import {
  readPickedFileBytes,
  selectDocumentFile,
  selectPhotoFromCamera,
  selectPhotosFromLibrary,
} from '../media/pickerClient';
import type { MobileProjectFileUploadParams, MobileProjectFileUploadResult } from '../media/transferClient';

export interface UseProjectMediaDropParams {
  projectId: string | undefined;
  projectName?: string;
  targetRelDir: string;
  canEdit: boolean;
  language: MobileLanguage;
  uploadProjectFile: (params: MobileProjectFileUploadParams) => Promise<MobileProjectFileUploadResult>;
  onUploaded: () => Promise<void>;
}

/**
 * Handles in-project Camera / Photos / Files picking and E2EE chunked direct-drop
 * uploads into the currently viewed project directory (or `inboxDir` / project root).
 */
export function useProjectMediaDrop(params: UseProjectMediaDropParams) {
  const { projectId, projectName, targetRelDir, canEdit, language, uploadProjectFile, onUploaded } = params;
  const [uploadingProgress, setUploadingProgress] = useState<{ fileName: string; percent: number } | null>(null);

  const handleAddProjectFiles = useCallback(
    async (source: 'camera' | 'photos' | 'files') => {
      if (!projectId || !canEdit || uploadingProgress) return;
      try {
        const picked =
          source === 'camera'
            ? [await selectPhotoFromCamera()].filter((item): item is NonNullable<typeof item> => Boolean(item))
            : source === 'photos'
              ? await selectPhotosFromLibrary(4, { allowVideos: false })
              : [await selectDocumentFile()].filter((item): item is NonNullable<typeof item> => Boolean(item));
        if (picked.length === 0) return;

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
    [canEdit, language, onUploaded, projectId, projectName, targetRelDir, uploadProjectFile, uploadingProgress],
  );

  return { uploadingProgress, handleAddProjectFiles };
}
