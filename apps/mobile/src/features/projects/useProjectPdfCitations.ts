import { useCallback, useRef, useState } from 'react';
import { Alert } from 'react-native';
import * as FileSystem from 'expo-file-system';
import { mobileToast } from '../../components/toast';
import { tMobile, type MobileLanguage } from '../../i18n';
import type { MobileProjectDirResponse, MobileProjectFileReadResult } from './projectClient';

export function useProjectPdfCitations(params: {
  projectId: string | undefined;
  language: MobileLanguage;
  openedFile: MobileProjectFileReadResult | null;
  useWideSplit: boolean;
  onSwitchToFilesTab: () => void;
  openFileRelPath: (relPath: string, createNotesIfMissing?: boolean) => Promise<void>;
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
    language,
    openedFile,
    useWideSplit,
    onSwitchToFilesTab,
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
      const cacheRoot = `${FileSystem.cacheDirectory ?? ''}tidehand-project-pdfs/`;
      const existingSha = openedFile?.relPath === relPath ? openedFile.sha256 : undefined;
      if (existingSha && /^[0-9a-f]{64}$/i.test(existingSha)) {
        const candidateUri = `${cacheRoot}${existingSha.toLowerCase()}.pdf`;
        const info = await FileSystem.getInfoAsync(candidateUri).catch(() => ({ exists: false }));
        if (info.exists) {
          onProgress(100);
          return { localUri: candidateUri };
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
      return { localUri: targetUri };
    },
    [downloadProjectFile, openedFile?.relPath, openedFile?.sha256, projectId],
  );

  const handleReadCompanionNotes = useCallback(
    async (relPath: string): Promise<MobileProjectFileReadResult | null> => {
      if (!projectId) return null;
      try {
        return await readProjectFile(projectId, relPath);
      } catch {
        return null;
      }
    },
    [projectId, readProjectFile],
  );

  const handleSaveCompanionNotes = useCallback(
    async (relPath: string, content: string, expectedSha256?: string): Promise<boolean> => {
      if (!projectId) return false;
      try {
        await writeProjectFile({ projectId, relPath, content, expectedSha256: expectedSha256 ?? '' });
        await refreshDir();
        return true;
      } catch (err) {
        Alert.alert(tMobile(language, 'mobile.projects.title'), err instanceof Error ? err.message : String(err));
        return false;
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

      if (!useWideSplit) onSwitchToFilesTab();
      if (openedFile?.relPath !== targetRelPath) {
        await openFileRelPath(targetRelPath, false);
      }
      pdfJumpSeqRef.current += 1;
      setPdfJump({ page: cite.page, seq: pdfJumpSeqRef.current });
    },
    [
      language,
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
