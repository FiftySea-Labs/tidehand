import { useCallback, useMemo, useRef, useState } from 'react';
import { Alert } from 'react-native';
import * as FileSystem from 'expo-file-system';
import { resolveProjectRelativeHref, toggleMarkdownTaskCheckboxAt } from '@tidehand/composer-kit';
import type { MobileResolvedLocalImage } from '../../../components/rich-content/MobileMarkdownImage';
import { mobileToast } from '../../../components/toast';
import { tMobile, type MobileLanguage } from '../../../i18n';
import { selectPhotoFromCamera, selectPhotosFromLibrary } from '../../media/pickerClient';
import type { MobileProjectDetail, MobileProjectFileReadResult } from '../projectClient';
import { getSharedProjectOfflineCache, type ProjectCacheSecurityFence } from '../projectOfflineCache';
import { joinProjectFrontmatter, splitProjectFrontmatter } from '../projectMarkdownHelpers';
import { deleteMobileProjectDraft, parseMobileDraftFrontmatter } from './mobileDraftStore';
import type { MobileProjectSaveResult } from './mobileEditorDomainHelpers';
import type { MobilePropertyFieldSchema } from './MobileFrontmatterEditor';

export const PROJECT_IMAGE_CACHE_SUBDIR = 'tidehand-project-images/';

export async function clearProjectImageDiskCache(hostId?: string): Promise<void> {
  if (!FileSystem.cacheDirectory) return;
  const base = `${FileSystem.cacheDirectory}${PROJECT_IMAGE_CACHE_SUBDIR}`;
  const cleanHost = typeof hostId === 'string' ? hostId.trim().replace(/[^a-zA-Z0-9_-]/g, '_') : '';
  const target = cleanHost ? `${base}${cleanHost}/` : base;
  try {
    const info = await FileSystem.getInfoAsync(target);
    if (info.exists) await FileSystem.deleteAsync(target, { idempotent: true });
  } catch {
    // Ignore best-effort cache wipe errors.
  }
}

function uint8ToBase64(bytes: Uint8Array): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  const chunks: string[] = [];
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i]!;
    const has1 = i + 1 < bytes.length;
    const has2 = i + 2 < bytes.length;
    const b1 = has1 ? bytes[i + 1]! : 0;
    const b2 = has2 ? bytes[i + 2]! : 0;
    chunks.push(
      alphabet[b0 >> 2]!,
      alphabet[((b0 & 3) << 4) | (b1 >> 4)]!,
      has1 ? alphabet[((b1 & 15) << 2) | (b2 >> 6)]! : '=',
      has2 ? alphabet[b2 & 63]! : '=',
    );
  }
  return chunks.join('');
}

export interface MobileFileConflictState {
  relPath: string;
  diskContent: string;
  diskSha256: string;
  localContent: string;
}

export function useMobileProjectFileEditing(params: {
  hostId: string;
  projectId: string | undefined;
  detail: MobileProjectDetail | null;
  openedFile: MobileProjectFileReadResult | null;
  setOpenedFile: (file: MobileProjectFileReadResult | null) => void;
  setSavingFile: (saving: boolean) => void;
  supportsV2: boolean;
  language: MobileLanguage;
  cacheFence: ProjectCacheSecurityFence | null;
  writeProjectFile: (input: {
    projectId: string;
    relPath: string;
    content: string;
    expectedSha256?: string;
    autoTouchFrontmatter?: boolean;
  }) => Promise<{ relPath: string; sha256: string; bytes: number; mtimeMs: number }>;
  readProjectFile: (projectId: string, relPath: string) => Promise<MobileProjectFileReadResult>;
  downloadProjectFile: (input: {
    projectId: string;
    relPath: string;
  }) => Promise<{ name: string; mimeType: string; bytes: Uint8Array; sha256: string }>;
  createProjectEntry: (input: {
    projectId: string;
    parentRelDir?: string;
    name: string;
    kind: 'md' | 'thesis' | 'csv' | 'folder';
    initialContent?: string;
    templateId?: string;
    templateVars?: Record<string, string>;
    onExists?: 'error' | 'open_or_append';
  }) => Promise<{ relPath: string; kind: 'file' | 'dir'; sha256?: string; existed?: boolean }>;
  saveProjectAsset: (input: {
    projectId: string;
    currentRelPath?: string;
    fileName?: string;
    dataBase64: string;
  }) => Promise<{ relPath: string; markdownRelPath: string; bytes: number }>;
  refreshDir: () => Promise<void>;
  openFileRelPath: (relPath: string, createNotesIfMissing?: boolean) => Promise<unknown>;
}) {
  const {
    hostId,
    projectId,
    detail,
    openedFile,
    setOpenedFile,
    setSavingFile,
    supportsV2,
    language,
    cacheFence,
    writeProjectFile,
    readProjectFile,
    downloadProjectFile,
    createProjectEntry,
    saveProjectAsset,
    refreshDir,
    openFileRelPath,
  } = params;

  const [uploadingEditorImage, setUploadingEditorImage] = useState(false);
  const [conflictModal, setConflictModal] = useState<MobileFileConflictState | null>(null);
  const [resetEditSeq, setResetEditSeq] = useState(0);
  const editorDirtyRef = useRef(false);
  const viewerLeaveGuardRef = useRef<((proceed: () => void) => void) | null>(null);

  const setEditorDirty = useCallback((next: boolean) => {
    editorDirtyRef.current = next;
  }, []);

  const registerViewerLeaveGuard = useCallback((guard: ((proceed: () => void) => void) | null) => {
    viewerLeaveGuardRef.current = guard;
  }, []);

  const confirmLeaveIfDirty = useCallback(
    (proceed: () => void) => {
      if (viewerLeaveGuardRef.current) {
        viewerLeaveGuardRef.current(proceed);
        return;
      }
      if (!editorDirtyRef.current) {
        proceed();
        return;
      }
      Alert.alert(tMobile(language, 'mobile.projects.unsavedTitle'), tMobile(language, 'mobile.projects.unsavedDesc'), [
        { text: tMobile(language, 'mobile.projects.unsavedStay'), style: 'cancel' },
        {
          text: tMobile(language, 'mobile.projects.unsavedDiscard'),
          style: 'destructive',
          onPress: () => {
            if (projectId && openedFile) {
              void deleteMobileProjectDraft(hostId, projectId, openedFile.relPath);
            }
            editorDirtyRef.current = false;
            proceed();
          },
        },
      ]);
    },
    [hostId, language, openedFile, projectId],
  );

  const activeFileSchemaFields = useMemo<MobilePropertyFieldSchema[] | undefined>(() => {
    const relPath = openedFile?.relPath;
    const schemas = detail?.manifest?.propertySchemas;
    if (!relPath || !schemas) return undefined;
    let bestLen = -1;
    let bestFields: MobilePropertyFieldSchema[] | undefined;
    for (const [dir, spec] of Object.entries(schemas)) {
      const cleanDir = dir.replace(/^\/+|\/+$/g, '');
      if (!cleanDir || relPath === cleanDir || relPath.startsWith(`${cleanDir}/`)) {
        if (cleanDir.length > bestLen) {
          bestLen = cleanDir.length;
          bestFields = spec?.fields;
        }
      }
    }
    return bestFields;
  }, [detail?.manifest?.propertySchemas, openedFile?.relPath]);

  const fileKey = JSON.stringify([
    hostId,
    cacheFence?.principalId,
    cacheFence?.aclVersion,
    projectId,
    openedFile?.relPath,
  ]);
  const keyRef = useRef(fileKey);
  keyRef.current = fileKey;
  const savingRef = useRef(false);
  const handleSaveFile = useCallback(
    async (nextContent: string, overrideSha256?: string): Promise<MobileProjectSaveResult> => {
      if (!projectId || !openedFile || savingRef.current || keyRef.current !== fileKey) return { ok: false };
      savingRef.current = true;
      setSavingFile(true);
      const isMd = openedFile.ext === '.md' || openedFile.ext === '.markdown';
      try {
        const result = await writeProjectFile({
          projectId,
          relPath: openedFile.relPath,
          content: nextContent,
          expectedSha256: overrideSha256 ?? openedFile.sha256,
          autoTouchFrontmatter: isMd,
        });
        if (keyRef.current !== fileKey || result.relPath !== openedFile.relPath || !result.sha256) {
          return { ok: false };
        }
        const content = isMd && 'content' in result && typeof result.content === 'string' ? result.content : undefined;
        const reloaded: MobileProjectFileReadResult =
          content === undefined
            ? await readProjectFile(projectId, openedFile.relPath)
            : {
                ...openedFile,
                content,
                frontmatter: parseMobileDraftFrontmatter(content),
                size: result.bytes,
                mtimeMs: result.mtimeMs,
                sha256: result.sha256,
                focusNewMarkdown: false,
              };
        if (keyRef.current !== fileKey || reloaded.relPath !== openedFile.relPath) return { ok: false };
        if (reloaded.sha256 !== result.sha256) {
          setConflictModal({
            relPath: openedFile.relPath,
            diskContent: reloaded.content ?? '',
            diskSha256: reloaded.sha256 ?? '',
            localContent: nextContent,
          });
          return { ok: false };
        }
        void deleteMobileProjectDraft(hostId, projectId, openedFile.relPath, nextContent);
        setOpenedFile(reloaded);
        setConflictModal(null);
        const cache = getSharedProjectOfflineCache();
        if (cache && cacheFence) {
          void cache.saveFile(cacheFence, projectId, reloaded).catch(() => {});
        }
        return {
          ok: true,
          content: reloaded.content ?? nextContent,
          sha256: reloaded.sha256 ?? result.sha256,
        };
      } catch (err) {
        if (keyRef.current !== fileKey) return { ok: false };
        const code = (err as { code?: string })?.code;
        if (code === 'FILE_CONFLICT') {
          try {
            const latest = await readProjectFile(projectId, openedFile.relPath);
            if (keyRef.current !== fileKey || latest.relPath !== openedFile.relPath) return { ok: false };
            setConflictModal({
              relPath: openedFile.relPath,
              diskContent: latest.content ?? '',
              diskSha256: latest.sha256 ?? '',
              localContent: nextContent,
            });
          } catch {
            Alert.alert(tMobile(language, 'mobile.projects.title'), tMobile(language, 'mobile.projects.fileConflict'));
          }
        } else {
          Alert.alert(tMobile(language, 'mobile.projects.title'), err instanceof Error ? err.message : String(err));
        }
        return { ok: false };
      } finally {
        savingRef.current = false;
        setSavingFile(false);
      }
    },
    [
      fileKey,
      cacheFence,
      hostId,
      language,
      openedFile,
      projectId,
      readProjectFile,
      setOpenedFile,
      setSavingFile,
      writeProjectFile,
    ],
  );

  const handleOpenDraftConflict = useCallback(
    (localDraft: string) => {
      if (!openedFile) return;
      setConflictModal({
        relPath: openedFile.relPath,
        diskContent: openedFile.content ?? '',
        diskSha256: openedFile.sha256 ?? '',
        localContent: localDraft,
      });
    },
    [openedFile],
  );

  const handleSaveConflictCopy = useCallback(async () => {
    if (!projectId || !openedFile || !conflictModal) return;
    const parent = openedFile.relPath.includes('/')
      ? openedFile.relPath.slice(0, openedFile.relPath.lastIndexOf('/'))
      : '';
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 16);
    const stem = openedFile.name.replace(/\.[^.]+$/, '');
    const copyName = `${stem}.conflict-${stamp}${openedFile.ext || '.md'}`;
    try {
      const created = await createProjectEntry({
        projectId,
        parentRelDir: parent,
        name: copyName,
        kind: openedFile.ext === '.csv' ? 'csv' : 'md',
        initialContent: conflictModal.localContent,
      });
      await deleteMobileProjectDraft(hostId, projectId, openedFile.relPath);
      editorDirtyRef.current = false;
      setConflictModal(null);
      await refreshDir();
      await openFileRelPath(created.relPath, false);
      mobileToast.success(tMobile(language, 'mobile.projects.saved'));
    } catch (err) {
      Alert.alert(tMobile(language, 'mobile.projects.title'), err instanceof Error ? err.message : String(err));
    }
  }, [conflictModal, createProjectEntry, hostId, language, openFileRelPath, openedFile, projectId, refreshDir]);

  const handlePickInsertMarkdownImage = useCallback(
    async (source: 'camera' | 'photos'): Promise<string | null> => {
      if (!projectId || !openedFile || !supportsV2 || uploadingEditorImage) return null;
      try {
        const picked =
          source === 'camera'
            ? await selectPhotoFromCamera()
            : ((await selectPhotosFromLibrary(1, { allowVideos: false }))[0] ?? null);
        if (!picked) return null;
        setUploadingEditorImage(true);
        const b64 = await FileSystem.readAsStringAsync(picked.uri, {
          encoding: FileSystem.EncodingType.Base64,
        });
        const mime = picked.mimeType || 'image/jpeg';
        const res = await saveProjectAsset({
          projectId,
          currentRelPath: openedFile.relPath,
          fileName: picked.name || `photo-${Date.now()}.jpg`,
          dataBase64: `data:${mime};base64,${b64}`,
        });
        const alt = (picked.name || 'image').replace(/\.[^.]+$/, '');
        mobileToast.success(tMobile(language, 'mobile.projects.assetSaved'));
        void refreshDir();
        return `![${alt}](${res.markdownRelPath})`;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg !== 'DOCUMENT_PICKER_BUSY') mobileToast.error(msg);
        return null;
      } finally {
        setUploadingEditorImage(false);
      }
    },
    [language, openedFile, projectId, refreshDir, saveProjectAsset, supportsV2, uploadingEditorImage],
  );

  const handleResolveLocalImage = useCallback(
    async (rawPath: string): Promise<MobileResolvedLocalImage | null> => {
      if (!projectId || !openedFile || !FileSystem.cacheDirectory) return null;
      const resolvedRel = resolveProjectRelativeHref(openedFile.relPath, rawPath);
      if (!resolvedRel) return null;
      try {
        const downloaded = await downloadProjectFile({ projectId, relPath: resolvedRel });
        const safeHost = (hostId || 'default').replace(/[^a-zA-Z0-9_-]/g, '_');
        const safePrincipal = (cacheFence?.principalId ?? 'owner').replace(/[^a-zA-Z0-9_-]/g, '_');
        const dir = `${FileSystem.cacheDirectory}${PROJECT_IMAGE_CACHE_SUBDIR}${safeHost}/${safePrincipal}/`;
        await FileSystem.makeDirectoryAsync(dir, { intermediates: true });
        const safeName = downloaded.name.replace(/[^a-zA-Z0-9._-]/g, '_').slice(-64);
        const localUri = `${dir}${downloaded.sha256.slice(0, 16)}-${safeName}`;
        const info = await FileSystem.getInfoAsync(localUri);
        if (!info.exists) {
          await FileSystem.writeAsStringAsync(localUri, uint8ToBase64(downloaded.bytes), {
            encoding: FileSystem.EncodingType.Base64,
          });
        }
        return { uri: localUri, mimeType: downloaded.mimeType || 'image/png', name: downloaded.name };
      } catch {
        return null;
      }
    },
    [cacheFence?.principalId, downloadProjectFile, hostId, openedFile, projectId],
  );

  const handleToggleReadCheckbox = useCallback(
    (taskIndex: number) => {
      if (!openedFile?.content) return;
      const isMd = openedFile.ext === '.md' || openedFile.ext === '.markdown';
      const { frontmatterBlock, body } = isMd
        ? splitProjectFrontmatter(openedFile.content)
        : { frontmatterBlock: '', body: openedFile.content };
      const nextBody = toggleMarkdownTaskCheckboxAt(body, taskIndex);
      if (!nextBody) return;
      void handleSaveFile(isMd ? joinProjectFrontmatter(frontmatterBlock, nextBody) : nextBody);
    },
    [handleSaveFile, openedFile],
  );

  const handleReloadConflictDisk = useCallback(() => {
    if (projectId && openedFile) {
      void deleteMobileProjectDraft(hostId, projectId, openedFile.relPath);
    }
    editorDirtyRef.current = false;
    if (conflictModal && openedFile) {
      setOpenedFile({ ...openedFile, content: conflictModal.diskContent, sha256: conflictModal.diskSha256 });
    }
    setConflictModal(null);
    setResetEditSeq((s) => s + 1);
  }, [conflictModal, hostId, openedFile, projectId, setOpenedFile]);

  const handleOverwriteConflictDisk = useCallback(() => {
    if (!conflictModal) return;
    void handleSaveFile(conflictModal.localContent, conflictModal.diskSha256).then((res) => {
      if (res.ok) {
        editorDirtyRef.current = false;
        setResetEditSeq((s) => s + 1);
      }
    });
  }, [conflictModal, handleSaveFile]);

  const conflictSheetProps = useMemo(
    () => ({
      visible: Boolean(conflictModal),
      relPath: conflictModal?.relPath ?? '',
      diskContent: conflictModal?.diskContent ?? '',
      localContent: conflictModal?.localContent ?? '',
      onReloadDisk: handleReloadConflictDisk,
      onSaveCopy: () => void handleSaveConflictCopy(),
      onOverwriteDisk: handleOverwriteConflictDisk,
      onClose: () => setConflictModal(null),
    }),
    [conflictModal, handleOverwriteConflictDisk, handleReloadConflictDisk, handleSaveConflictCopy],
  );

  return {
    activeFileSchemaFields,
    uploadingEditorImage,
    conflictSheetProps,
    resetEditSeq,
    setEditorDirty,
    registerViewerLeaveGuard,
    confirmLeaveIfDirty,
    handleSaveFile,
    handleOpenDraftConflict,
    handlePickInsertMarkdownImage,
    handleResolveLocalImage,
    handleToggleReadCheckbox,
  };
}
