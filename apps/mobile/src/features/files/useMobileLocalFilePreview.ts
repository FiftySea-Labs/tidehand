import { parseLocalFileTarget } from '@tidehand/composer-kit';
import { WORKSPACE_PREVIEW_CAPABILITY } from '@tidehand/remote-protocol';
import * as Clipboard from 'expo-clipboard';
import * as Haptics from 'expo-haptics';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Platform } from 'react-native';
import type { MobileArtifactPreviewPayload } from '../../components/ArtifactPreviewModal';
import type { MobileAmbiguousFileCandidate, MobileAmbiguousFileState } from '../../components/MobileAmbiguousFileSheet';
import { mobileToast } from '../../components/toast';
import { useRemoteActions } from '../../context/RemoteAppContext';
import type { RemoteAppActionsValue } from '../../context/RemoteAppContext';
import { tMobile, type MobileLanguage } from '../../i18n';
import { classifyArtifactPreviewKind } from '../media/binaryUtils';
import { shareFileSafely } from '../media/safeSharing';
import { formatRemoteErrorMessage } from '../security/aclPermissions';
import type { MobileWorkspacePreviewFileResult, MobileWorkspaceResolveFileResult } from './diffAndFilesStore';

const AUTO_DOWNLOAD_MAX_BYTES = 10 * 1024 * 1024;
const MOBILE_TRANSFER_MAX_BYTES = 50 * 1024 * 1024;

function formatCompactMb(bytes: number): string {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export interface UseMobileLocalFilePreviewParams {
  botId?: string;
  sessionId?: string;
  fallbackBotIds?: readonly string[];
  language: MobileLanguage;
  hostCapabilities: ReadonlySet<string>;
  isOutsideProject?: boolean;
  setArtifactPreview: (payload: MobileArtifactPreviewPayload | null) => void;
  onOpenDirectory?: (relDir: string) => void;
  resolveWorkspaceFile: RemoteAppActionsValue['resolveWorkspaceFile'];
  previewWorkspaceFile: RemoteAppActionsValue['previewWorkspaceFile'];
  downloadWorkspaceFile: RemoteAppActionsValue['downloadWorkspaceFile'];
  readWorkspaceFile: RemoteAppActionsValue['readWorkspaceFile'];
  readWorkspaceImage: RemoteAppActionsValue['readWorkspaceImage'];
}

/**
 * Unified mobile local-file click & workspace preview controller shared by 1:1 BOT chats,
 * Multi-BOT Group Chats, WorkspaceFilesModal, and Project outside-project fallbacks.
 */
export function useMobileLocalFilePreview(params: UseMobileLocalFilePreviewParams) {
  const {
    botId,
    sessionId,
    fallbackBotIds,
    language,
    hostCapabilities,
    isOutsideProject,
    setArtifactPreview,
    onOpenDirectory,
    resolveWorkspaceFile,
    previewWorkspaceFile,
    downloadWorkspaceFile,
    readWorkspaceFile,
    readWorkspaceImage,
  } = params;

  const [ambiguousState, setAmbiguousState] = useState<MobileAmbiguousFileState | null>(null);
  const activeAbortRef = useRef<AbortController | null>(null);
  const seqRef = useRef(0);

  useEffect(() => {
    return () => {
      activeAbortRef.current?.abort();
      activeAbortRef.current = null;
    };
  }, []);

  const copyPath = useCallback(
    (text: string) => {
      if (!text) return;
      void Clipboard.setStringAsync(text).then(() => {
        if (Platform.OS === 'ios') void Haptics.selectionAsync().catch(() => {});
        mobileToast.success(tMobile(language, 'common.action.copied'));
      });
    },
    [language],
  );

  const downloadAndOpenBinary = useCallback(
    async (opts: {
      targetBotId: string;
      relativePath?: string;
      fileToken?: string;
      displayPath: string;
      name: string;
      mimeType: string;
      bytes?: number;
      mtimeMs?: number;
      kind: 'image' | 'video' | 'audio' | 'pdf' | 'binary';
      sourceTag?: string;
      shareImmediately?: boolean;
      skipSizeConfirm?: boolean;
    }) => {
      const size = opts.bytes ?? 0;
      if (size > MOBILE_TRANSFER_MAX_BYTES) {
        setArtifactPreview({
          name: opts.name,
          mimeType: opts.mimeType,
          kind: 'binary',
          displayPath: opts.displayPath,
          sourceTag: opts.sourceTag,
          tooLargeNotice: tMobile(language, 'mobile.workspace.fileTooLargeMobile', { size: formatCompactMb(size) }),
          onCopyPath: () => copyPath(opts.displayPath),
        });
        return;
      }

      if (!opts.skipSizeConfirm && !opts.shareImmediately && size > AUTO_DOWNLOAD_MAX_BYTES) {
        // Check host-isolated disk cache first so already-cached files open immediately without re-prompting.
        const cachedProbe = await downloadWorkspaceFile({
          botId: opts.targetBotId,
          relativePath: opts.relativePath,
          fileToken: opts.fileToken,
          sessionId,
          nameHint: opts.name,
          mimeHint: opts.mimeType,
          mtimeMs: opts.mtimeMs,
          variant: opts.kind === 'video' && Platform.OS === 'ios' ? 'playable_mp4' : undefined,
          cacheOnly: true,
        }).catch(() => null);
        if (cachedProbe?.cached && cachedProbe.localUri) {
          setArtifactPreview({
            name: cachedProbe.name,
            mimeType: cachedProbe.mimeType,
            kind: opts.kind,
            displayPath: opts.displayPath,
            sourceTag: opts.sourceTag,
            localUri: cachedProbe.localUri,
            isTranscoded: cachedProbe.transcoded,
            originalBytes: cachedProbe.originalBytes,
            onCopyPath: () => copyPath(opts.displayPath),
          });
          return;
        }
        setArtifactPreview({
          name: opts.name,
          mimeType: opts.mimeType,
          kind: 'binary',
          displayPath: opts.displayPath,
          sourceTag: opts.sourceTag,
          confirmDownload: {
            bytes: size,
            onConfirm: () => void downloadAndOpenBinary({ ...opts, skipSizeConfirm: true }),
          },
          onCopyPath: () => copyPath(opts.displayPath),
        });
        return;
      }

      activeAbortRef.current?.abort();
      const abort = new AbortController();
      activeAbortRef.current = abort;
      const mySeq = ++seqRef.current;

      setArtifactPreview({
        name: opts.name,
        mimeType: opts.mimeType,
        kind: opts.kind === 'image' ? 'binary' : opts.kind,
        displayPath: opts.displayPath,
        sourceTag: opts.sourceTag,
        loading: true,
        downloadPhase: 'preparing',
        totalBytes: size > 0 ? size : undefined,
        onCancel: () => abort.abort(),
      });

      try {
        const downloaded = await downloadWorkspaceFile({
          botId: opts.targetBotId,
          relativePath: opts.relativePath,
          fileToken: opts.fileToken,
          sessionId,
          nameHint: opts.name,
          mimeHint: opts.mimeType,
          mtimeMs: opts.mtimeMs,
          variant: opts.kind === 'video' && Platform.OS === 'ios' ? 'playable_mp4' : undefined,
          signal: abort.signal,
          onDetailedProgress: (details) => {
            if (seqRef.current !== mySeq || abort.signal.aborted) return;
            setArtifactPreview({
              name: opts.name,
              mimeType: opts.mimeType,
              kind: opts.kind === 'image' ? 'binary' : opts.kind,
              displayPath: opts.displayPath,
              sourceTag: opts.sourceTag,
              loading: true,
              downloadPhase: 'downloading',
              downloadPercent: details.percent,
              downloadedBytes: details.downloadedBytes,
              totalBytes: details.totalBytes,
              onCancel: () => abort.abort(),
            });
          },
        });
        if (seqRef.current !== mySeq || abort.signal.aborted) return;

        if (opts.shareImmediately) {
          setArtifactPreview(null);
          const shareRes = await shareFileSafely(downloaded.localUri, {
            mimeType: downloaded.mimeType,
            dialogTitle: downloaded.name,
          });
          if (!shareRes.ok && shareRes.reason !== 'busy') {
            mobileToast.error(tMobile(language, 'mobile.workspace.couldNotOpenShareSheet'));
          }
          return;
        }

        setArtifactPreview({
          name: downloaded.name,
          mimeType: downloaded.mimeType,
          kind: opts.kind,
          displayPath: opts.displayPath,
          sourceTag: opts.sourceTag,
          localUri: downloaded.localUri,
          isTranscoded: downloaded.transcoded,
          originalBytes: downloaded.originalBytes,
          onCopyPath: () => copyPath(opts.displayPath),
        });
      } catch (err) {
        if (abort.signal.aborted || seqRef.current !== mySeq) return;
        setArtifactPreview({
          name: opts.name,
          mimeType: opts.mimeType,
          kind: 'binary',
          displayPath: opts.displayPath,
          sourceTag: opts.sourceTag,
          errorText: formatRemoteErrorMessage(err, language),
          onCopyPath: () => copyPath(opts.displayPath),
          onRetry: () => void downloadAndOpenBinary({ ...opts, skipSizeConfirm: true }),
        });
      }
    },
    [copyPath, downloadWorkspaceFile, language, sessionId, setArtifactPreview],
  );

  const openResolvedWorkspaceFile = useCallback(
    async (opts: {
      targetBotId: string;
      relativePath?: string;
      fileToken?: string;
      displayPath: string;
      name: string;
      isExternal?: boolean;
      previewKindHint?: string;
      lineStart?: number;
      lineEnd?: number;
      sheet?: string;
      chapter?: number;
    }) => {
      const sourceTag = isOutsideProject
        ? tMobile(language, 'mobile.workspace.fileOutsideProject')
        : opts.isExternal
          ? tMobile(language, 'mobile.workspace.fileOutsideWorkspace')
          : undefined;
      const mySeq = ++seqRef.current;

      // Avoid opening `AdaptiveSheetModal` eagerly for inline images (which hand off directly to
      // `MobileImageLightbox`), preventing iOS UIKit mid-presentation dual-Modal transition collisions.
      // For other formats, defer the loading modal slightly so fast LAN/Relay loads open without flicker.
      let loadingTimer: ReturnType<typeof setTimeout> | null = null;
      if (opts.previewKindHint !== 'image') {
        loadingTimer = setTimeout(() => {
          if (seqRef.current !== mySeq) return;
          setArtifactPreview({
            name: opts.name,
            mimeType: 'application/octet-stream',
            kind: 'binary',
            displayPath: opts.displayPath,
            sourceTag,
            loading: true,
            downloadPhase: 'preparing',
          });
        }, 160);
      }

      try {
        const res: MobileWorkspacePreviewFileResult = await previewWorkspaceFile({
          botId: opts.targetBotId,
          relativePath: opts.relativePath,
          fileToken: opts.fileToken,
          sessionId,
          sheet: opts.sheet,
          chapter: opts.chapter,
        });
        if (loadingTimer) {
          clearTimeout(loadingTimer);
          loadingTimer = null;
        }
        if (seqRef.current !== mySeq) return;

        const mime = res.mimeType || 'application/octet-stream';
        const effectiveDisplay = res.displayPath || opts.displayPath;
        const refresh = () => void openResolvedWorkspaceFile(opts);
        const downloadShare = () =>
          void downloadAndOpenBinary({
            targetBotId: opts.targetBotId,
            relativePath: res.relativePath ?? opts.relativePath,
            fileToken: res.fileToken ?? opts.fileToken,
            displayPath: effectiveDisplay,
            name: res.name || opts.name,
            mimeType: mime,
            bytes: res.bytes,
            mtimeMs: res.mtimeMs,
            kind: 'binary',
            sourceTag,
            shareImmediately: true,
            skipSizeConfirm: true,
          });

        if (res.previewKind === 'video' || res.previewKind === 'audio' || res.previewKind === 'pdf') {
          await downloadAndOpenBinary({
            targetBotId: opts.targetBotId,
            relativePath: res.relativePath ?? opts.relativePath,
            fileToken: res.fileToken ?? opts.fileToken,
            displayPath: effectiveDisplay,
            name: res.name || opts.name,
            mimeType: mime,
            bytes: res.bytes,
            mtimeMs: res.mtimeMs,
            kind: res.previewKind,
            sourceTag,
          });
          return;
        }

        if (res.previewKind === 'image') {
          if (res.reason === 'TRANSFER_REQUIRED' || !res.dataUrl) {
            await downloadAndOpenBinary({
              targetBotId: opts.targetBotId,
              relativePath: res.relativePath ?? opts.relativePath,
              fileToken: res.fileToken ?? opts.fileToken,
              displayPath: effectiveDisplay,
              name: res.name || opts.name,
              mimeType: mime,
              bytes: res.bytes,
              mtimeMs: res.mtimeMs,
              kind: 'image',
              sourceTag,
            });
            return;
          }
          setArtifactPreview({
            name: res.name || opts.name,
            mimeType: mime,
            kind: 'image',
            displayPath: effectiveDisplay,
            sourceTag,
            localUri: res.dataUrl,
            text: res.text,
            originalBytes: res.bytes,
            resolveOriginalUri: async () => {
              const dl = await downloadWorkspaceFile({
                botId: opts.targetBotId,
                relativePath: res.relativePath ?? opts.relativePath,
                fileToken: res.fileToken ?? opts.fileToken,
                sessionId,
                nameHint: res.name || opts.name,
                mimeHint: mime,
                mtimeMs: res.mtimeMs,
              }).catch(() => null);
              return dl?.localUri || undefined;
            },
            onCopyPath: () => copyPath(effectiveDisplay),
            onRefresh: refresh,
            onDownloadAndShare: downloadShare,
          });
          return;
        }

        if (res.previewKind === 'html') {
          const deferred = res.deferredAssets ?? [];
          setArtifactPreview({
            name: res.name || opts.name,
            mimeType: 'text/html',
            kind: 'html',
            displayPath: effectiveDisplay,
            sourceTag,
            text: res.text ?? '',
            renderedHtml: res.renderedHtml,
            truncated: res.truncated,
            scopeKey: `${opts.targetBotId}:${sessionId ?? ''}`,
            deferredAssets: deferred.length > 0 ? deferred : undefined,
            skippedAssets: res.skippedAssets && res.skippedAssets.length > 0 ? res.skippedAssets : undefined,
            optimizedAssetCount: res.optimizedAssetCount,
            onDownloadDeferredAsset:
              deferred.length > 0
                ? async (
                    assetRelPath: string,
                    _onProgress: (percent: number) => void,
                    cacheHint?: { sha256?: string; fileName?: string; signal?: AbortSignal },
                  ) => {
                    const dl = await downloadWorkspaceFile({
                      botId: opts.targetBotId,
                      relativePath: assetRelPath,
                      sessionId,
                      nameHint: cacheHint?.fileName || assetRelPath.split('/').pop() || 'asset',
                      signal: cacheHint?.signal,
                    });
                    return { localUri: dl.localUri };
                  }
                : undefined,
            onCopyPath: () => copyPath(effectiveDisplay),
            onRefresh: refresh,
            onDownloadAndShare: downloadShare,
          });
          return;
        }

        if (res.previewKind === 'markdown' || res.previewKind === 'text') {
          setArtifactPreview({
            name: res.name || opts.name,
            mimeType: res.previewKind === 'markdown' ? 'text/markdown' : mime,
            kind: 'text',
            displayPath: effectiveDisplay,
            sourceTag,
            text: res.text ?? '',
            truncated: res.truncated,
            lineStart: opts.lineStart,
            lineEnd: opts.lineEnd,
            onCopyPath: () => copyPath(effectiveDisplay),
            onRefresh: refresh,
            onDownloadAndShare: downloadShare,
          });
          return;
        }

        if (res.previewKind === 'sheet' && res.sheet) {
          setArtifactPreview({
            name: res.name || opts.name,
            mimeType: mime,
            kind: 'sheet',
            displayPath: effectiveDisplay,
            sourceTag,
            sheet: res.sheet,
            onSelectSheet: (nextSheet) => void openResolvedWorkspaceFile({ ...opts, sheet: nextSheet }),
            onCopyPath: () => copyPath(effectiveDisplay),
            onRefresh: refresh,
            onDownloadAndShare: downloadShare,
          });
          return;
        }

        if (res.previewKind === 'docx' && res.docx) {
          setArtifactPreview({
            name: res.name || opts.name,
            mimeType: mime,
            kind: 'docx',
            displayPath: effectiveDisplay,
            sourceTag,
            docx: res.docx,
            onCopyPath: () => copyPath(effectiveDisplay),
            onRefresh: refresh,
            onDownloadAndShare: downloadShare,
          });
          return;
        }

        if (res.previewKind === 'pptx' && res.pptx) {
          setArtifactPreview({
            name: res.name || opts.name,
            mimeType: mime,
            kind: 'pptx',
            displayPath: effectiveDisplay,
            sourceTag,
            pptx: res.pptx,
            onCopyPath: () => copyPath(effectiveDisplay),
            onRefresh: refresh,
            onDownloadAndShare: downloadShare,
          });
          return;
        }

        if (res.previewKind === 'epub' && res.epub) {
          setArtifactPreview({
            name: res.name || opts.name,
            mimeType: mime,
            kind: 'epub',
            displayPath: effectiveDisplay,
            sourceTag,
            epub: res.epub,
            onSelectChapter: (nextChapter) => void openResolvedWorkspaceFile({ ...opts, chapter: nextChapter }),
            onCopyPath: () => copyPath(effectiveDisplay),
            onRefresh: refresh,
            onDownloadAndShare: downloadShare,
          });
          return;
        }

        // Unsupported / binary fallback with one-tap Download & Share
        if (res.reason === 'FILE_TOO_LARGE_FOR_PREVIEW' && res.bytes > MOBILE_TRANSFER_MAX_BYTES) {
          setArtifactPreview({
            name: res.name || opts.name,
            mimeType: mime,
            kind: 'binary',
            displayPath: effectiveDisplay,
            sourceTag,
            tooLargeNotice: tMobile(language, 'mobile.workspace.fileTooLargeMobile', {
              size: formatCompactMb(res.bytes),
            }),
            onCopyPath: () => copyPath(effectiveDisplay),
          });
          return;
        }

        setArtifactPreview({
          name: res.name || opts.name,
          mimeType: mime,
          kind: 'binary',
          displayPath: effectiveDisplay,
          sourceTag,
          onCopyPath: () => copyPath(effectiveDisplay),
          onDownloadAndShare: downloadShare,
        });
      } catch (err) {
        if (loadingTimer) {
          clearTimeout(loadingTimer);
          loadingTimer = null;
        }
        if (seqRef.current !== mySeq) return;
        setArtifactPreview({
          name: opts.name,
          mimeType: 'application/octet-stream',
          kind: 'binary',
          displayPath: opts.displayPath,
          sourceTag,
          errorText: formatRemoteErrorMessage(err, language),
          onCopyPath: () => copyPath(opts.displayPath),
          onRetry: () => void openResolvedWorkspaceFile(opts),
        });
      }
    },
    [copyPath, downloadAndOpenBinary, isOutsideProject, language, previewWorkspaceFile, sessionId, setArtifactPreview],
  );

  const openLocalPath = useCallback(
    async (rawPath: string, overrideBotId?: string): Promise<boolean> => {
      const trimmed = rawPath.trim();
      if (!trimmed) return false;
      const parsed = parseLocalFileTarget(trimmed);
      const displayName = parsed?.cleanPath.split('/').filter(Boolean).pop() ?? trimmed;

      const candidateBots: string[] = [];
      const pushBot = (id?: string) => {
        if (id && !candidateBots.includes(id)) candidateBots.push(id);
      };
      pushBot(overrideBotId);
      pushBot(botId);
      for (const id of fallbackBotIds ?? []) pushBot(id);
      if (candidateBots.length === 0) return false;

      // Graceful downgrade for older Hosts that do not advertise `workspace-preview-v1`.
      if (!hostCapabilities.has(WORKSPACE_PREVIEW_CAPABILITY)) {
        const cleanRel = parsed && !parsed.isAbsolute && !parsed.isHomeRelative ? parsed.cleanPath : undefined;
        if (!cleanRel) {
          mobileToast.info(tMobile(language, 'mobile.workspace.hostUpgradeForPreview'));
          return true;
        }
        const targetBotId = candidateBots[0]!;
        const kind = classifyArtifactPreviewKind(displayName);
        if (kind === 'image') {
          try {
            const img = await readWorkspaceImage(targetBotId, cleanRel);
            setArtifactPreview({
              name: img.name || displayName,
              mimeType: img.mimeType,
              kind: 'image',
              displayPath: img.relativePath,
              localUri: `data:${img.mimeType};base64,${img.base64}`,
              onCopyPath: () => copyPath(img.relativePath),
            });
            return true;
          } catch {
            mobileToast.info(tMobile(language, 'mobile.workspace.fileNotFound'));
            return true;
          }
        }
        try {
          const textRes = await readWorkspaceFile(targetBotId, cleanRel);
          setArtifactPreview({
            name: displayName,
            mimeType: /\.html?$/i.test(displayName)
              ? 'text/html'
              : /\.(md|markdown)$/i.test(displayName)
                ? 'text/markdown'
                : 'text/plain',
            kind: /\.html?$/i.test(displayName) ? 'html' : 'text',
            displayPath: textRes.relativePath,
            text: textRes.text,
            truncated: textRes.truncated,
            lineStart: parsed?.lineStart,
            lineEnd: parsed?.lineEnd,
            onCopyPath: () => copyPath(textRes.relativePath),
          });
          return true;
        } catch (err) {
          const msg = err instanceof Error ? err.message : '';
          if (msg.includes('BINARY_FILE_UNSUPPORTED')) {
            mobileToast.info(tMobile(language, 'mobile.workspace.hostUpgradeForPreview'));
          } else {
            mobileToast.info(tMobile(language, 'mobile.workspace.fileNotFound'));
          }
          return true;
        }
      }

      let lastRes: { targetBotId: string; res: MobileWorkspaceResolveFileResult } | undefined;
      for (const targetBotId of candidateBots) {
        try {
          const res = await resolveWorkspaceFile({ botId: targetBotId, query: trimmed, sessionId });
          if (res.found || res.ambiguous) {
            lastRes = { targetBotId, res };
            break;
          }
          lastRes = { targetBotId, res };
        } catch {
          // Try next fallback bot.
        }
      }

      if (!lastRes) {
        mobileToast.info(tMobile(language, 'mobile.workspace.fileNotFound'));
        return true;
      }

      const { targetBotId, res } = lastRes;
      if (res.ambiguous && res.candidates && res.candidates.length > 0) {
        setAmbiguousState({
          botId: targetBotId,
          queryName: displayName,
          candidates: res.candidates,
          lineStart: res.lineStart ?? parsed?.lineStart,
          lineEnd: res.lineEnd ?? parsed?.lineEnd,
        });
        return true;
      }

      if (!res.found) {
        mobileToast.info(
          res.reason === 'SENSITIVE_BLOCKED'
            ? tMobile(language, 'mobile.workspace.fileSensitiveBlocked')
            : tMobile(language, 'mobile.workspace.fileNotFound'),
        );
        return true;
      }

      if (res.entryKind === 'directory') {
        if (onOpenDirectory) {
          onOpenDirectory(res.displayPath ?? res.relativePath ?? '');
        } else {
          copyPath(res.displayPath ?? trimmed);
        }
        return true;
      }

      await openResolvedWorkspaceFile({
        targetBotId,
        relativePath: res.displayPath ?? res.relativePath,
        fileToken: res.fileToken,
        displayPath: res.displayPath ?? res.relativePath ?? displayName,
        name: res.name ?? displayName,
        isExternal: res.isExternal,
        previewKindHint: res.previewKind,
        lineStart: res.lineStart ?? parsed?.lineStart,
        lineEnd: res.lineEnd ?? parsed?.lineEnd,
      });
      return true;
    },
    [
      botId,
      copyPath,
      fallbackBotIds,
      hostCapabilities,
      language,
      onOpenDirectory,
      openResolvedWorkspaceFile,
      readWorkspaceFile,
      readWorkspaceImage,
      resolveWorkspaceFile,
      sessionId,
      setArtifactPreview,
    ],
  );

  const ambiguousTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clearAmbiguousTimer = useCallback(() => {
    if (ambiguousTimerRef.current) {
      clearTimeout(ambiguousTimerRef.current);
      ambiguousTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    clearAmbiguousTimer();
    return clearAmbiguousTimer;
  }, [botId, clearAmbiguousTimer, sessionId]);

  const handleSelectAmbiguousCandidate = useCallback(
    (candidate: MobileAmbiguousFileCandidate, state: MobileAmbiguousFileState) => {
      clearAmbiguousTimer();
      setAmbiguousState(null);
      const targetBotId = state.botId ?? botId;
      if (!targetBotId) return;
      const name = candidate.displayPath.split('/').filter(Boolean).pop() ?? candidate.displayPath;
      const open = () => {
        void openResolvedWorkspaceFile({
          targetBotId,
          relativePath: candidate.displayPath || candidate.relativePath,
          displayPath: candidate.displayPath,
          name,
          lineStart: state.lineStart,
          lineEnd: state.lineEnd,
        });
      };
      // Wait for iOS UIKit modal dismissal transition before presenting ArtifactPreviewModal
      // to avoid simultaneous dual-Modal presentation collisions.
      if (Platform.OS === 'ios') {
        ambiguousTimerRef.current = setTimeout(() => {
          ambiguousTimerRef.current = null;
          open();
        }, 380);
      } else {
        open();
      }
    },
    [botId, clearAmbiguousTimer, openResolvedWorkspaceFile],
  );

  const closeAmbiguous = useCallback(() => {
    clearAmbiguousTimer();
    setAmbiguousState(null);
  }, [clearAmbiguousTimer]);

  return {
    openLocalPath,
    openResolvedWorkspaceFile,
    ambiguousState,
    closeAmbiguous,
    handleSelectAmbiguousCandidate,
  };
}

/**
 * Convenience wrapper for 1:1 BOT chat screens that automatically pulls workspace
 * preview actions from `useRemoteActions()` and preserves any parent `onOpenLocalPath`.
 */
export function useMobileBotChatLocalFilePreview(params: {
  botId?: string;
  sessionId?: string;
  language: MobileLanguage;
  hostCapabilities: ReadonlySet<string>;
  parentOnOpenLocalPath?: (path: string) => Promise<boolean> | boolean;
  setArtifactPreview: (payload: MobileArtifactPreviewPayload | null) => void;
  onOpenDirectory?: (relDir: string) => void;
}) {
  const { resolveWorkspaceFile, previewWorkspaceFile, downloadWorkspaceFile, readWorkspaceFile, readWorkspaceImage } =
    useRemoteActions();
  const preview = useMobileLocalFilePreview({
    botId: params.botId,
    sessionId: params.sessionId,
    language: params.language,
    hostCapabilities: params.hostCapabilities,
    setArtifactPreview: params.setArtifactPreview,
    onOpenDirectory: params.onOpenDirectory,
    resolveWorkspaceFile,
    previewWorkspaceFile,
    downloadWorkspaceFile,
    readWorkspaceFile,
    readWorkspaceImage,
  });
  const handleOpenLocalPath = useCallback(
    (rawPath: string) =>
      params.parentOnOpenLocalPath ? params.parentOnOpenLocalPath(rawPath) : preview.openLocalPath(rawPath),
    [params.parentOnOpenLocalPath, preview],
  );
  const handlePreviewWorkspaceFile = useCallback(
    (entry: { displayPath: string }) => {
      void preview.openLocalPath(entry.displayPath);
    },
    [preview],
  );
  return { ...preview, handleOpenLocalPath, handlePreviewWorkspaceFile };
}
