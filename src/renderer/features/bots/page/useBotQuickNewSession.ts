import type { Accessor, Setter } from 'solid-js';
import type { ImageAnnotationItem } from '../../../../shared/image-annotation';
import { invoke, refreshHostScopes } from '../../../app/host';
import { go } from '../../../app/navigation';
import { formatShortcutDisplay, resolveShortcutChord } from '../../../app/shortcuts';
import { clearDraftCropRegion } from '../../../shared/execution/annotation-crop-store';
import { toast, type ToastTone } from '../../../ui/toast';
import type { DesktopTranslate } from '@tidehand/i18n/desktop';
import type { AttachmentMeta, Conversation, ConversationMessage } from '../live-types';

export interface BotSessionDraftSnapshot {
  draft: string;
  attachments: AttachmentMeta[];
  annotations: Record<string, ImageAnnotationItem[]>;
  replyTo?: ConversationMessage;
}

export interface CreateBotQuickNewSessionOptions {
  botId: () => string;
  hostKey: () => string;
  canCreate: () => boolean;
  selectedSessionId: () => string | undefined;
  session: () => Conversation | undefined;
  inProgress: () => boolean;
  queuedCount: () => number;
  messagesLoaded: () => boolean;
  transcriptLength: () => number;
  draft: Accessor<string>;
  setDraft: Setter<string>;
  stagedAttachments: Accessor<AttachmentMeta[]>;
  setStagedAttachments: Setter<AttachmentMeta[]>;
  stagedAnnotations: Accessor<Record<string, ImageAnnotationItem[]>>;
  setStagedAnnotations: Setter<Record<string, ImageAnnotationItem[]>>;
  replyTo: Accessor<ConversationMessage | undefined>;
  setReplyTo: Setter<ConversationMessage | undefined>;
  focusInput: () => void;
  showNotice: (text: string, action?: { label: string; onClick: () => void }, tone?: ToastTone) => void;
  runAction: <T>(fn: () => Promise<T>, onSuccess?: (result: T) => void) => Promise<void> | void;
  t: DesktopTranslate;
}

/**
 * Encapsulates per-session draft isolation, empty-session deduplication guard,
 * one-click new conversation with gentle "Return" toast recovery, and queued-run splitting.
 */
export function createBotQuickNewSessionController(opts: CreateBotQuickNewSessionOptions) {
  const sessionDrafts = new Map<string, BotSessionDraftSnapshot>();
  const draftKeyFor = (sid: string | undefined) => `${opts.hostKey()}:${opts.botId()}:${sid ?? 'new'}`;
  let activeDraftKey: string | undefined;
  let suspendedForResolve = false;

  function saveDraftByKey(key: string) {
    const hasContent = Boolean(opts.draft().trim() || opts.stagedAttachments().length > 0 || opts.replyTo());
    if (hasContent) {
      sessionDrafts.set(key, {
        draft: opts.draft(),
        attachments: opts.stagedAttachments(),
        annotations: opts.stagedAnnotations(),
        replyTo: opts.replyTo(),
      });
    } else {
      sessionDrafts.delete(key);
    }
  }

  function restoreDraftByKey(key: string) {
    const saved = sessionDrafts.get(key);
    if (saved) {
      opts.setDraft(saved.draft);
      opts.setStagedAttachments(saved.attachments);
      opts.setStagedAnnotations(saved.annotations);
      opts.setReplyTo(saved.replyTo);
    } else {
      opts.setDraft('');
      opts.setStagedAttachments([]);
      opts.setStagedAnnotations({});
      opts.setReplyTo(undefined);
    }
  }

  function saveDraft(sid: string | undefined) {
    saveDraftByKey(draftKeyFor(sid));
  }

  function restoreDraft(sid: string | undefined) {
    restoreDraftByKey(draftKeyFor(sid));
  }

  /**
   * Saves the outgoing BOT's draft and clears transient composer inputs while an uncached
   * target BOT is still resolving its default `sessionId`, preventing transient `botId:new`
   * keys from swallowing incoming staged drafts or handoffs.
   */
  function suspendForBotSwitch(): boolean {
    if (suspendedForResolve) return false;
    if (activeDraftKey !== undefined) {
      saveDraftByKey(activeDraftKey);
    }
    activeDraftKey = undefined;
    suspendedForResolve = true;
    opts.setDraft('');
    opts.setStagedAttachments([]);
    opts.setStagedAnnotations({});
    opts.setReplyTo(undefined);
    return true;
  }

  /**
   * Single authoritative draft save/restore transition point invoked when the active
   * `(hostKey, botId, resolvedSessionId)` scope changes. Prevents double-write races
   * where navigating via `startQuickNew()` or `selectSession()` would otherwise clear
   * or overwrite the previous session's saved draft.
   */
  function syncActiveSession(nextSid: string | undefined): boolean {
    const nextKey = draftKeyFor(nextSid);
    if (suspendedForResolve) {
      suspendedForResolve = false;
      restoreDraftByKey(nextKey);
      activeDraftKey = nextKey;
      return true;
    }
    if (activeDraftKey === undefined) {
      activeDraftKey = nextKey;
      return false;
    }
    if (activeDraftKey === nextKey) return false;
    saveDraftByKey(activeDraftKey);
    restoreDraftByKey(nextKey);
    activeDraftKey = nextKey;
    return true;
  }

  function isCurrentSessionEmpty(): boolean {
    const cur = opts.session();
    if (cur?.archived) return false;
    if (cur?.purpose && cur.purpose !== 'chat') return false;
    if (opts.inProgress() || opts.queuedCount() > 0) return false;
    if (!opts.selectedSessionId()) return true;
    return opts.messagesLoaded() && opts.transcriptLength() === 0;
  }

  function selectSession(id: string) {
    if (id === 'new') {
      startQuickNew();
      return;
    }
    go(`bots/${opts.botId()}/${id}`);
    queueMicrotask(opts.focusInput);
  }

  function startQuickNew() {
    if (!opts.canCreate()) return;
    if (isCurrentSessionEmpty()) {
      toast.info(opts.t('common.session.alreadyEmptyHint'), { id: 'empty-session-guard' });
      queueMicrotask(opts.focusInput);
      return;
    }
    const prevSessionId = opts.selectedSessionId();
    const hadActivityOrDraft = Boolean(
      prevSessionId && (opts.inProgress() || opts.draft().trim() || opts.stagedAttachments().length > 0),
    );
    go(`bots/${opts.botId()}/new`);
    queueMicrotask(opts.focusInput);
    if (hadActivityOrDraft && prevSessionId) {
      toast.show(opts.t('common.session.startedNewConversation'), {
        id: 'quick-new-return',
        duration: 4000,
        action: {
          label: opts.t('common.session.returnToPrevious'),
          onClick: () => {
            toast.dismiss('quick-new-return');
            selectSession(prevSessionId);
          },
        },
      });
    }
  }

  function splitQueuedToNewSession(runId: string) {
    if (!opts.canCreate()) return;
    void opts.runAction(
      () => invoke<{ sessionId?: string }>('runs.splitQueuedToNewSession', { runId }),
      (res) => {
        refreshHostScopes(['messages', 'bot_sessions', 'runs']);
        if (res?.sessionId) {
          go(`bots/${opts.botId()}/${res.sessionId}`);
          opts.showNotice(opts.t('common.session.splitQueuedDone'), undefined, 'success');
        }
      },
    );
  }

  function formatNewConvTooltip(): string {
    const chord = resolveShortcutChord('newConversation');
    return chord
      ? `${opts.t('desktop.base.newConversation')} (${formatShortcutDisplay(chord, opts.t)})`
      : opts.t('desktop.base.newConversation');
  }

  function removeStagedAttachment(attachmentId: string) {
    clearDraftCropRegion(attachmentId);
    opts.setStagedAttachments((list) => list.filter((item) => item.id !== attachmentId));
    opts.setStagedAnnotations((prev) => {
      if (!(attachmentId in prev)) return prev;
      const next = { ...prev };
      delete next[attachmentId];
      return next;
    });
  }

  function saveDraftAnnotations(attachmentId: string, items: ImageAnnotationItem[]) {
    opts.setStagedAnnotations((prev) => {
      const next = { ...prev };
      if (items.length) next[attachmentId] = items;
      else delete next[attachmentId];
      return next;
    });
  }

  return {
    saveDraft,
    restoreDraft,
    suspendForBotSwitch,
    syncActiveSession,
    selectSession,
    startQuickNew,
    splitQueuedToNewSession,
    formatNewConvTooltip,
    removeStagedAttachment,
    saveDraftAnnotations,
  };
}

export async function stageDroppedBotFiles(params: {
  botId: string;
  files: readonly File[];
  fileToBase64: (file: File) => Promise<string>;
  onStage: (meta: AttachmentMeta) => void;
}): Promise<void> {
  for (const file of params.files) {
    try {
      const base64 = await params.fileToBase64(file);
      const meta = await invoke<AttachmentMeta>('attachments.stageFromData', {
        botId: params.botId,
        name: file.name || `dropped-${Date.now()}`,
        mimeType: file.type || undefined,
        base64,
      });
      params.onStage(meta);
    } catch {
      // Ignore unreadable dropped items gracefully.
    }
  }
}
