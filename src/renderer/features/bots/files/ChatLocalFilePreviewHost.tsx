import { parseLocalFileTarget } from '@tidehand/composer-kit';
import { createSignal, For, Show } from 'solid-js';
import { invoke } from '../../../app/host';
import { useRemoteContext } from '../../../app/remote-context';
import { usePreferences } from '../../../i18n/preferences';
import { Action, Modal } from '../../../ui/components';
import { Icon } from '../../../ui/icons';
import { toast } from '../../../ui/toast';
import type { WorkspaceTreeEntry } from './file-format';
import { WorkspaceFilePreviewModal } from './WorkspaceFilePreviewModal';

export interface WorkspaceResolveResponse {
  found: boolean;
  entryKind?: 'file' | 'directory';
  ambiguous?: boolean;
  candidates?: Array<{ displayPath: string; relativePath: string }>;
  fileToken?: string;
  path?: string;
  relativePath?: string;
  displayPath?: string;
  name?: string;
  bytes?: number;
  mtimeMs?: number;
  isExternal?: boolean;
  lineStart?: number;
  lineEnd?: number;
  reason?: string;
}

export interface ActiveChatFilePreview {
  botId: string;
  sessionId?: string;
  entry: WorkspaceTreeEntry;
  fileToken?: string;
  isExternal?: boolean;
  lineStart?: number;
  lineEnd?: number;
}

interface AmbiguousFileSelection {
  botId: string;
  sessionId?: string;
  queryName: string;
  candidates: Array<{ displayPath: string; relativePath: string }>;
  lineStart?: number;
  lineEnd?: number;
}

/**
 * Reusable controller for opening clicked chat local file links and `@file` chips
 * inside 1:1 BOT chats, Multi-BOT Group Chats, Side Questions, and Project outside-project fallbacks.
 */
export function createChatLocalFilePreview(options: {
  botId: () => string | undefined;
  sessionId?: () => string | undefined;
  fallbackBotIds?: () => string[];
  archived?: () => boolean;
  isOutsideProject?: boolean;
  onLocateInSidebar?: (dirOrFilePath?: string) => void;
}) {
  const { t } = usePreferences();
  const remote = useRemoteContext();
  const [active, setActive] = createSignal<ActiveChatFilePreview | undefined>();
  const [ambiguous, setAmbiguous] = createSignal<AmbiguousFileSelection | undefined>();

  async function copyPathText(text: string) {
    if (!text) return;
    try {
      await navigator.clipboard?.writeText(text);
      toast.success(t('desktop.bots.filesPathCopied'));
    } catch {
      toast.error(t('desktop.bots.filesCopyFailed'));
    }
  }

  function openEntry(params: {
    botId: string;
    sessionId?: string;
    path: string;
    displayPath: string;
    name?: string;
    size?: number;
    mtimeMs?: number;
    fileToken?: string;
    isExternal?: boolean;
    lineStart?: number;
    lineEnd?: number;
  }) {
    const cleanName = params.name || params.displayPath.split('/').filter(Boolean).pop() || params.displayPath;
    setActive({
      botId: params.botId,
      sessionId: params.sessionId,
      entry: {
        path: params.path,
        displayPath: params.displayPath,
        name: cleanName,
        rootLabel: '',
        size: params.size ?? 0,
        mtimeMs: params.mtimeMs,
        kind: 'file',
      },
      fileToken: params.fileToken,
      isExternal: params.isExternal,
      lineStart: params.lineStart,
      lineEnd: params.lineEnd,
    });
  }

  async function resolveAcrossBots(
    rawPath: string,
    overrideBotId?: string,
  ): Promise<{ botId: string; res: WorkspaceResolveResponse } | undefined> {
    const candidates: string[] = [];
    const pushBot = (id: string | undefined) => {
      if (id && !candidates.includes(id)) candidates.push(id);
    };
    pushBot(overrideBotId);
    pushBot(options.botId());
    for (const id of options.fallbackBotIds?.() ?? []) pushBot(id);

    let lastMiss: { botId: string; res: WorkspaceResolveResponse } | undefined;
    const sessionId = options.sessionId?.();

    for (const botId of candidates) {
      try {
        const res = await invoke<WorkspaceResolveResponse>('workspace.resolveFile', {
          botId,
          ...(sessionId ? { sessionId } : {}),
          query: rawPath,
        });
        if (res.found || res.ambiguous) {
          return { botId, res };
        }
        lastMiss = { botId, res };
      } catch {
        // Legacy remote host fallback when `workspace.resolveFile` is unavailable.
        if (remote.isRemote()) {
          const parsed = parseLocalFileTarget(rawPath);
          if (parsed && !parsed.isAbsolute && !parsed.isHomeRelative && !parsed.isExplicitDir) {
            return {
              botId,
              res: {
                found: true,
                entryKind: 'file',
                relativePath: parsed.cleanPath,
                displayPath: parsed.cleanPath,
                name: parsed.cleanPath.split('/').pop() ?? parsed.cleanPath,
                lineStart: parsed.lineStart,
                lineEnd: parsed.lineEnd,
              },
            };
          }
        }
      }
    }
    return lastMiss;
  }

  async function openLocalPath(rawPath: string, overrideBotId?: string): Promise<boolean> {
    const trimmed = rawPath.trim();
    if (!trimmed) return false;
    const parsed = parseLocalFileTarget(trimmed);
    const displayName = parsed?.cleanPath.split('/').filter(Boolean).pop() ?? trimmed;

    const outcome = await resolveAcrossBots(trimmed, overrideBotId);
    const sessionId = options.sessionId?.();

    if (!outcome) {
      toast.neutral(t('desktop.bots.filesNotFound', { name: displayName }), {
        action: { label: t('desktop.settingsGeneral.copyPath'), onClick: () => void copyPathText(trimmed) },
      });
      return true;
    }

    const { botId, res } = outcome;
    if (res.ambiguous && res.candidates && res.candidates.length > 0) {
      setAmbiguous({
        botId,
        sessionId,
        queryName: displayName,
        candidates: res.candidates,
        lineStart: res.lineStart ?? parsed?.lineStart,
        lineEnd: res.lineEnd ?? parsed?.lineEnd,
      });
      return true;
    }

    if (!res.found) {
      const msg =
        res.reason === 'SENSITIVE_BLOCKED'
          ? t('desktop.bots.filesSensitiveBlocked')
          : t('desktop.bots.filesNotFound', { name: displayName });
      toast.warning(msg, {
        action: { label: t('desktop.settingsGeneral.copyPath'), onClick: () => void copyPathText(trimmed) },
      });
      return true;
    }

    if (res.entryKind === 'directory') {
      if (!remote.isRemote() && !res.isExternal && options.onLocateInSidebar) {
        options.onLocateInSidebar(res.displayPath ?? res.relativePath);
        return true;
      }
      if (!remote.isRemote() && (res.fileToken || res.path || res.displayPath || res.relativePath)) {
        void invoke('workspace.revealOrOpen', {
          botId,
          ...(sessionId ? { sessionId } : {}),
          ...(res.fileToken ? { fileToken: res.fileToken } : { path: res.path ?? res.displayPath ?? res.relativePath }),
          mode: 'reveal',
        }).catch(() => void copyPathText(res.displayPath ?? trimmed));
        return true;
      }
      void copyPathText(res.displayPath ?? trimmed);
      return true;
    }

    openEntry({
      botId,
      sessionId,
      path: res.path ?? res.displayPath ?? res.relativePath ?? trimmed,
      displayPath: res.displayPath ?? res.relativePath ?? displayName,
      name: res.name,
      size: res.bytes,
      mtimeMs: res.mtimeMs,
      fileToken: res.fileToken,
      isExternal: res.isExternal,
      lineStart: res.lineStart ?? parsed?.lineStart,
      lineEnd: res.lineEnd ?? parsed?.lineEnd,
    });
    return true;
  }

  return {
    active,
    ambiguous,
    openLocalPath,
    openEntry,
    closePreview: () => setActive(undefined),
    closeAmbiguous: () => setAmbiguous(undefined),
    copyPathText,
    archived: () => Boolean(options.archived?.()),
    isOutsideProject: options.isOutsideProject,
    onLocateInSidebar: options.onLocateInSidebar,
  };
}

export type ChatLocalFilePreviewController = ReturnType<typeof createChatLocalFilePreview>;

/**
 * Mounts both the ambiguous-candidate chooser modal and the unified
 * `WorkspaceFilePreviewModal` for any chat surface.
 */
export function ChatLocalFilePreviewHost(props: { controller: ChatLocalFilePreviewController }) {
  const { t } = usePreferences();
  const remote = useRemoteContext();

  async function revealOrOpen(current: ActiveChatFilePreview, mode: 'reveal' | 'openSystem') {
    if (remote.isRemote()) return;
    try {
      await invoke('workspace.revealOrOpen', {
        botId: current.botId,
        ...(current.sessionId ? { sessionId: current.sessionId } : {}),
        ...(current.fileToken
          ? { fileToken: current.fileToken }
          : { path: current.entry.path, relativePath: current.entry.displayPath }),
        mode,
      });
    } catch {
      await props.controller.copyPathText(current.entry.displayPath);
    }
  }

  return (
    <>
      <Show when={props.controller.ambiguous()} keyed>
        {(pick) => (
          <Modal
            title={t('desktop.bots.filesChooseMatchTitle')}
            class="workspace-preview-candidates-modal"
            onClose={props.controller.closeAmbiguous}
          >
            <p class="muted">{t('desktop.bots.filesChooseMatchHint', { name: pick.queryName })}</p>
            <div class="workspace-preview-candidates-list">
              <For each={pick.candidates}>
                {(cand) => (
                  <button
                    type="button"
                    class="workspace-preview-candidate-btn"
                    onClick={() => {
                      props.controller.closeAmbiguous();
                      props.controller.openEntry({
                        botId: pick.botId,
                        sessionId: pick.sessionId,
                        path: cand.displayPath || cand.relativePath,
                        displayPath: cand.displayPath,
                        lineStart: pick.lineStart,
                        lineEnd: pick.lineEnd,
                      });
                    }}
                  >
                    <Icon name="fileGeneric" size="sm" />
                    <span>{cand.displayPath}</span>
                  </button>
                )}
              </For>
            </div>
            <div class="dialog-footer-actions">
              <Action onClick={props.controller.closeAmbiguous}>{t('desktop.base.close')}</Action>
            </div>
          </Modal>
        )}
      </Show>

      <Show when={props.controller.active()} keyed>
        {(current) => (
          <WorkspaceFilePreviewModal
            botId={current.botId}
            sessionId={current.sessionId}
            entry={current.entry}
            fileToken={current.fileToken}
            isExternal={current.isExternal}
            isOutsideProject={props.controller.isOutsideProject}
            initialLineStart={current.lineStart}
            initialLineEnd={current.lineEnd}
            archived={props.controller.archived()}
            canMention={false}
            onLocateInSidebar={
              !current.isExternal && props.controller.onLocateInSidebar
                ? () => props.controller.onLocateInSidebar?.(current.entry.displayPath)
                : undefined
            }
            onReveal={!remote.isRemote() ? () => void revealOrOpen(current, 'reveal') : undefined}
            onOpenExternal={!remote.isRemote() ? () => void revealOrOpen(current, 'openSystem') : undefined}
            onCopyPath={(item, mode) =>
              void props.controller.copyPathText(mode === 'absolute' ? item.path : item.displayPath)
            }
            onClose={props.controller.closePreview}
          />
        )}
      </Show>
    </>
  );
}
