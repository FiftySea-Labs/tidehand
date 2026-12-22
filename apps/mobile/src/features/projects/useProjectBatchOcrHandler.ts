import { useMemo } from 'react';
import type { MobileProjectBatchImageOcrResult } from './projectMediaClient';

interface UseProjectBatchOcrHandlerParams {
  projectId: string | undefined;
  isOnline: boolean;
  supportsV7: boolean;
  canEdit: boolean;
  language: string;
  analyzeProjectImagesBatch: (params: {
    projectId: string;
    relPaths: string[];
    outputMode: 'per_image' | 'merged_note';
    mergedNoteRelPath?: string;
    mergeStrategy?: 'replace_block' | 'append_block';
    startIndex?: number;
    language: string;
  }) => Promise<MobileProjectBatchImageOcrResult>;
  refreshDir: () => Promise<void>;
}

/**
 * Memoizes the gallery multi-image batch OCR callback for Project detail screens.
 */
export function useProjectBatchOcrHandler(params: UseProjectBatchOcrHandlerParams) {
  const { projectId, isOnline, supportsV7, canEdit, language, analyzeProjectImagesBatch, refreshDir } = params;
  return useMemo(() => {
    if (!projectId || !isOnline || !supportsV7 || !canEdit) return undefined;
    return async (req: {
      relPaths: string[];
      outputMode: 'per_image' | 'merged_note';
      mergedNoteRelPath?: string;
      mergeStrategy?: 'replace_block' | 'append_block';
      startIndex?: number;
    }): Promise<MobileProjectBatchImageOcrResult> => {
      const res = await analyzeProjectImagesBatch({
        projectId,
        relPaths: req.relPaths,
        outputMode: req.outputMode,
        ...(req.mergedNoteRelPath ? { mergedNoteRelPath: req.mergedNoteRelPath } : {}),
        ...(req.mergeStrategy ? { mergeStrategy: req.mergeStrategy } : {}),
        ...(req.startIndex !== undefined ? { startIndex: req.startIndex } : {}),
        language,
      });
      await refreshDir();
      return res;
    };
  }, [projectId, isOnline, supportsV7, canEdit, language, analyzeProjectImagesBatch, refreshDir]);
}
