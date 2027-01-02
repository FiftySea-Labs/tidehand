import { ACTIVE_RUN_STATUSES } from '@tidehand/remote-protocol';
import {
  createEffect,
  createMemo,
  createSignal,
  For,
  lazy,
  Loading as SolidLoading,
  onCleanup,
  Show,
  untrack,
} from 'solid-js';
import type { Run } from '../../../shared/host';
import { isSubImageCrop, type ImageAnnotationItem, type ImageCropRegion } from '../../../shared/image-annotation';
import type { MiniDockIntakePayload, OverlayActionableItem, OverlayStateSnapshot } from '../../../shared/overlay';
import { desktopBridge, invoke } from '../../app/host';
import { usePreferences } from '../../i18n/preferences';
import { resolveAttachmentsWithBurnIn } from '../../shared/execution/attachment-burn-in';
import { Icon } from '../../ui/icons';
import { SelectMenu } from '../../ui/SelectMenu';
import { OPTIMISTIC_ACK_TTL_MS } from '../bots/page/optimistic-send';
import './overlay.css';

const ImageAnnotator = lazy(() => import('../../shared/execution/ImageAnnotator'), { export: 'ImageAnnotator' });

interface MiniDockBot {
  id: string;
  name: string;
  archived?: boolean;
}

interface MiniDockSession {
  id: string;
  title?: string;
  updatedAt?: number;
}

interface MiniDockMessage {
  id: string;
  role?: string;
  text?: string;
  runId?: string;
  createdAt?: number;
}

interface MiniDockOptimisticMessage {
  localId: string;
  botId: string;
  sessionId?: string;
  serverMessageId?: string;
  serverRunId?: string;
  text: string;
  createdAt: number;
  acceptedAt?: number;
}

interface StagedPasteAttachment {
  id: string;
  ownerBotId: string;
  name: string;
  mimeType?: string;
  base64?: string;
  dataUrl?: string;
  annotations?: ImageAnnotationItem[];
  cropRegion?: ImageCropRegion;
}

function extractInlineImagePayload(att: StagedPasteAttachment): { mimeType: string; base64: string } | undefined {
  if (att.base64) {
    return { mimeType: att.mimeType || 'image/png', base64: att.base64 };
  }
  if (!att.dataUrl) return undefined;
  const match = /^data:([^;]+);base64,(.+)$/.exec(att.dataUrl);
  if (!match) return undefined;
  return { mimeType: match[1]!, base64: match[2]! };
}

const LAST_BOT_STORAGE_KEY = 'tidehand:overlay:lastBotId';
const MAX_VISIBLE_MESSAGES = 20;

function readRememberedBotId(): string {
  try {
    return window.localStorage.getItem(LAST_BOT_STORAGE_KEY) ?? '';
  } catch {
    return '';
  }
}

function rememberBotId(botId: string): void {
  try {
    window.localStorage.setItem(LAST_BOT_STORAGE_KEY, botId);
  } catch {
    // Ignore storage quota or sandbox errors.
  }
}

function readBlobAsBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      const commaIdx = result.indexOf(',');
      resolve(commaIdx >= 0 ? result.slice(commaIdx + 1) : result);
    };
    reader.onerror = () => reject(reader.error ?? new Error('Failed to read pasted image'));
    reader.readAsDataURL(blob);
  });
}

export interface OverlayMiniDockProps {
  state: OverlayStateSnapshot;
}

/**
 * Floating Mini Dock (`#overlay/mini-dock`):
 * Compact 480x520 quick-summon BOT chat window with BOT picker, last-20-messages
 * streaming transcript, inline approvals, clipboard image paste, "Open in main window",
 * and `Esc` to dismiss.
 */
export function OverlayMiniDock(props: OverlayMiniDockProps) {
  const { t } = usePreferences();
  const [bots, setBots] = createSignal<MiniDockBot[]>([]);
  const [selectedBotId, setSelectedBotId] = createSignal<string>(readRememberedBotId());
  const [sessionId, setSessionId] = createSignal<string>('');
  const [persistedMessages, setPersistedMessages] = createSignal<MiniDockMessage[]>([]);
  const [optimisticMessages, setOptimisticMessages] = createSignal<MiniDockOptimisticMessage[]>([]);
  const [draft, setDraft] = createSignal('');
  const [attachments, setAttachments] = createSignal<StagedPasteAttachment[]>([]);
  const [annotatingId, setAnnotatingId] = createSignal<string>();
  const [pendingScreenAsk, setPendingScreenAsk] =
    createSignal<Extract<MiniDockIntakePayload, { kind: 'screen_ask' }>>();
  const [sending, setSending] = createSignal(false);
  const [errorText, setErrorText] = createSignal('');
  const [queuedNotice, setQueuedNotice] = createSignal('');
  let lastIntakeSeq = 0;

  const annotatingAttachment = createMemo(() => {
    const id = annotatingId();
    return id ? attachments().find((att) => att.id === id) : undefined;
  });

  let inputRef: HTMLTextAreaElement | undefined;
  let transcriptRef: HTMLDivElement | undefined;
  let botsLoadSeq = 0;
  let conversationLoadSeq = 0;
  let disposed = false;
  const activeTimers = new Set<ReturnType<typeof setTimeout>>();

  onCleanup(() => {
    disposed = true;
    for (const timer of activeTimers) clearTimeout(timer);
    activeTimers.clear();
  });

  function isMiniDockOptimisticPersisted(
    entry: MiniDockOptimisticMessage,
    persisted: readonly MiniDockMessage[],
  ): boolean {
    if (entry.serverMessageId && persisted.some((msg) => msg.id === entry.serverMessageId)) return true;
    if (entry.serverRunId && persisted.some((msg) => msg.role === 'user' && msg.runId === entry.serverRunId)) {
      return true;
    }
    return false;
  }

  const messages = createMemo<MiniDockMessage[]>(() => {
    const persisted = persistedMessages();
    const botId = selectedBotId();
    const sid = sessionId();
    const now = Date.now();
    const pending: MiniDockMessage[] = [];
    for (const entry of optimisticMessages()) {
      if (entry.botId !== botId) continue;
      if (entry.sessionId && sid && entry.sessionId !== sid) continue;
      if (entry.acceptedAt !== undefined && now - entry.acceptedAt > OPTIMISTIC_ACK_TTL_MS) continue;
      if (isMiniDockOptimisticPersisted(entry, persisted)) continue;
      pending.push({
        id: entry.localId,
        role: 'user',
        text: entry.text,
        createdAt: entry.createdAt,
      });
    }
    if (pending.length === 0) return persisted;
    return [...persisted, ...pending].slice(-MAX_VISIBLE_MESSAGES);
  });

  createEffect(
    () => persistedMessages(),
    (persisted) => {
      const current = untrack(optimisticMessages);
      if (current.length === 0) return;
      const next = current.filter((entry) => !isMiniDockOptimisticPersisted(entry, persisted));
      if (next.length !== current.length) setOptimisticMessages(next);
    },
  );

  const selectedBot = createMemo(() => bots().find((b) => b.id === selectedBotId()) ?? bots()[0]);

  async function loadBots() {
    const seq = ++botsLoadSeq;
    try {
      const list = await invoke<MiniDockBot[]>('bots.list', {});
      if (seq !== botsLoadSeq) return;
      const active = (Array.isArray(list) ? list : []).filter((b) => !b.archived);
      setBots(active);
      const current = selectedBotId();
      if (!current || !active.some((b) => b.id === current)) {
        const nextId = active[0]?.id ?? '';
        setSelectedBotId(nextId);
        if (nextId) rememberBotId(nextId);
      } else if (current) {
        void loadConversation(current);
      }
    } catch {
      if (seq !== botsLoadSeq) return;
      setBots([]);
    }
  }

  const [draftNewMode, setDraftNewMode] = createSignal(false);

  async function loadConversation(botId: string, force = false) {
    if (untrack(draftNewMode) && !force) return;
    const seq = ++conversationLoadSeq;
    if (!botId) {
      setSessionId('');
      setPersistedMessages([]);
      return;
    }
    try {
      const sessions = await invoke<MiniDockSession[]>('conversations.list', { botId });
      if (seq !== conversationLoadSeq || disposed) return;
      const activeSession = Array.isArray(sessions) && sessions.length > 0 ? sessions[0] : undefined;
      if (!activeSession) {
        setSessionId('');
        setPersistedMessages([]);
        return;
      }
      setSessionId(activeSession.id);
      const [page, liveRuns] = await Promise.all([
        invoke<{ items?: MiniDockMessage[] }>('conversations.page', {
          botId,
          sessionId: activeSession.id,
          limit: MAX_VISIBLE_MESSAGES,
        }),
        invoke<Run[]>('runs.list', {
          botId,
          sessionId: activeSession.id,
          limit: 20,
          projection: 'chat',
        }).catch(() => [] as Run[]),
      ]);
      if (seq !== conversationLoadSeq || disposed) return;
      const baseItems = Array.isArray(page?.items) ? page.items : [];
      const existingAssistantRunIds = new Set(
        baseItems
          .filter((m) => m.role === 'assistant' && typeof m.runId === 'string' && m.runId.length > 0)
          .map((m) => m.runId!),
      );
      const streamingEntries: MiniDockMessage[] = (Array.isArray(liveRuns) ? liveRuns : [])
        .filter(
          (run) =>
            run &&
            ACTIVE_RUN_STATUSES.has(run.status) &&
            run.request?.executor?.kind === 'bot' &&
            run.request?.executor?.id === botId &&
            run.request?.target?.sessionId === activeSession.id &&
            typeof run.text === 'string' &&
            run.text.trim().length > 0 &&
            !existingAssistantRunIds.has(run.id),
        )
        .sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0))
        .map((run) => ({
          id: `run:${run.id}`,
          role: 'assistant',
          text: run.text,
          createdAt: run.createdAt,
        }));
      const merged = [...baseItems, ...streamingEntries].slice(-MAX_VISIBLE_MESSAGES);
      setPersistedMessages(merged);
      queueMicrotask(() => {
        if (transcriptRef) transcriptRef.scrollTop = transcriptRef.scrollHeight;
      });
    } catch {
      if (seq !== conversationLoadSeq || disposed) return;
      setPersistedMessages([]);
    }
  }

  async function stageScreenAskForBot(botId: string, intake: Extract<MiniDockIntakePayload, { kind: 'screen_ask' }>) {
    try {
      const staged = await invoke<{ id: string; name?: string }>('attachments.stageFromData', {
        botId,
        name: intake.name,
        mimeType: intake.mimeType,
        base64: intake.base64,
      });
      if (disposed || !staged?.id) return;
      const dataUrl = `data:${intake.mimeType};base64,${intake.base64}`;
      setAttachments((prev) => [
        ...prev,
        {
          id: staged.id,
          ownerBotId: botId,
          name: staged.name ?? intake.name,
          mimeType: intake.mimeType,
          base64: intake.base64,
          dataUrl,
        },
      ]);
      setErrorText('');
      queueMicrotask(() => inputRef?.focus());
    } catch {
      if (!disposed) setErrorText(t('desktop.overlay.screenAskFailed'));
    }
  }

  async function pullPendingIntake() {
    try {
      const intake = await invoke<MiniDockIntakePayload | null>('overlay.consumeMiniDockIntake', {});
      if (disposed || !intake) return;
      if (intake.kind === 'screen_ask') {
        const bot = selectedBot();
        if (bot) {
          await stageScreenAskForBot(bot.id, intake);
        } else {
          setPendingScreenAsk(intake);
        }
        return;
      }
      if (intake.kind === 'ask_prefill') {
        if (intake.botId && bots().some((b) => b.id === intake.botId)) {
          setSelectedBotId(intake.botId);
          rememberBotId(intake.botId);
        }
        if (typeof intake.prompt === 'string' && intake.prompt.trim()) {
          setDraft(intake.prompt);
        }
        setErrorText('');
        queueMicrotask(() => inputRef?.focus());
        return;
      }
      if (intake.kind === 'notice') {
        setErrorText(
          intake.noticeCode === 'screen_ask_unsupported'
            ? t('desktop.overlay.screenAskUnsupported')
            : t('desktop.overlay.screenAskFailed'),
        );
      }
    } catch {
      // Ignore intake polling errors in degraded/test environments.
    }
  }

  createEffect(
    () => props.state.miniDockIntakeSeq ?? 0,
    (seq) => {
      if (seq > 0 && seq !== lastIntakeSeq) {
        lastIntakeSeq = seq;
        void pullPendingIntake();
      }
    },
  );

  createEffect(
    () => ({ bot: selectedBot(), pending: pendingScreenAsk() }),
    ({ bot, pending }) => {
      if (!bot || !pending) return;
      setPendingScreenAsk(undefined);
      void stageScreenAskForBot(bot.id, pending);
    },
  );

  createEffect(
    () => true,
    () => {
      inputRef?.focus();
      void pullPendingIntake();
      const unsub = desktopBridge()?.subscribe((event) => {
        if (event.hostContextChanged) {
          void loadBots();
          return;
        }
        const scopes = event.scopes ?? [];
        if (
          scopes.length === 0 ||
          scopes.includes('messages') ||
          scopes.includes('runs') ||
          scopes.includes('bot_sessions')
        ) {
          const botId = selectedBotId();
          if (botId) void loadConversation(botId);
        }
      });
      const onGlobalKey = (e: KeyboardEvent) => {
        if (e.key === 'Escape') {
          e.preventDefault();
          if (annotatingId()) {
            setAnnotatingId(undefined);
            return;
          }
          dismiss();
        }
      };
      const onWindowFocus = () => {
        if (!annotatingId()) inputRef?.focus();
      };
      window.addEventListener('keydown', onGlobalKey);
      window.addEventListener('focus', onWindowFocus);
      return () => {
        unsub?.();
        window.removeEventListener('keydown', onGlobalKey);
        window.removeEventListener('focus', onWindowFocus);
      };
    },
  );

  createEffect(
    () => props.state.activeHostId,
    () => {
      setAttachments([]);
      setErrorText('');
      void loadBots();
    },
  );

  createEffect(
    () => ({ botId: selectedBotId(), hostId: props.state.activeHostId }),
    ({ botId }) => {
      if (botId) {
        void loadConversation(botId);
      } else {
        setSessionId('');
        setPersistedMessages([]);
      }
    },
  );

  function dismiss() {
    void invoke('overlay.dismiss', { kind: 'mini-dock' }).catch(() => {
      // Ignore dismiss IPC errors in test environments.
    });
  }

  function openInMainWindow() {
    const botId = selectedBot()?.id;
    const sid = sessionId();
    const route = botId ? (sid ? `bots/${botId}/${sid}` : `bots/${botId}`) : 'home';
    void invoke('overlay.focusMain', { route }).catch(() => {
      // Ignore focusMain IPC errors in test environments.
    });
  }

  async function handleSend() {
    const bot = selectedBot();
    const rawDraft = draft();
    const text = rawDraft.trim();
    const staged = attachments();
    if (!bot || (!text && staged.length === 0) || sending()) return;

    const reqId =
      typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? `mini-dock-${crypto.randomUUID()}`
        : `mini-dock-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    const optimisticId = `optimistic:${reqId}`;
    const displayText = text || t('desktop.overlay.pasteAttachment');

    const botIdAtSend = bot.id;
    const sessionIdAtSend = sessionId() || undefined;
    const optimisticEntry: MiniDockOptimisticMessage = {
      localId: optimisticId,
      botId: botIdAtSend,
      sessionId: sessionIdAtSend,
      text: displayText,
      createdAt: Date.now(),
    };

    setSending(true);
    setErrorText('');
    setQueuedNotice('');
    setDraft('');
    setAttachments([]);
    setOptimisticMessages((prev) => [...prev, optimisticEntry]);
    queueMicrotask(() => {
      if (transcriptRef) transcriptRef.scrollTop = transcriptRef.scrollHeight;
    });

    let migratedStaged = staged;
    try {
      const preparedStaged: StagedPasteAttachment[] = [];
      for (const att of staged) {
        if (att.ownerBotId && att.ownerBotId !== botIdAtSend) {
          const inline = extractInlineImagePayload(att);
          if (!inline) {
            throw new Error('ATTACHMENT_NOT_FOUND');
          }
          const restaged = await invoke<{ id: string; name?: string }>('attachments.stageFromData', {
            botId: botIdAtSend,
            name: att.name,
            mimeType: inline.mimeType,
            base64: inline.base64,
          });
          if (!restaged?.id) {
            throw new Error('ATTACHMENT_NOT_FOUND');
          }
          preparedStaged.push({
            ...att,
            id: restaged.id,
            ownerBotId: botIdAtSend,
            name: restaged.name ?? att.name,
          });
        } else {
          preparedStaged.push(att);
        }
      }
      migratedStaged = preparedStaged;

      const annotationsByAttachmentId: Record<string, ImageAnnotationItem[]> = {};
      const cropRegionsByAttachmentId: Record<string, ImageCropRegion | undefined> = {};
      for (const att of preparedStaged) {
        if (att.annotations?.length) annotationsByAttachmentId[att.id] = att.annotations;
        if (isSubImageCrop(att.cropRegion)) cropRegionsByAttachmentId[att.id] = att.cropRegion;
      }
      const finalAttachmentIds =
        preparedStaged.length > 0
          ? await resolveAttachmentsWithBurnIn({
              botId: botIdAtSend,
              attachmentIds: preparedStaged.map((a) => a.id),
              annotationsByAttachmentId,
              cropRegionsByAttachmentId,
              invoke,
            })
          : [];

      let targetSessionId = sessionIdAtSend ?? '';
      if (!targetSessionId) {
        const created = await invoke<{ id: string }>('conversations.create', { botId: botIdAtSend });
        targetSessionId = created.id;
        setOptimisticMessages((prev) =>
          prev.map((entry) => (entry.localId === optimisticId ? { ...entry, sessionId: targetSessionId } : entry)),
        );
        if (!disposed && selectedBotId() === botIdAtSend) {
          setSessionId(targetSessionId);
        }
      }
      const res = await invoke<{ sessionId?: string; messageId?: string; runId?: string; queued?: boolean }>(
        'conversations.send',
        {
          botId: botIdAtSend,
          sessionId: targetSessionId,
          requestId: reqId,
          text: displayText,
          ...(finalAttachmentIds.length > 0 ? { attachmentIds: finalAttachmentIds } : {}),
        },
      );
      if (!disposed) {
        if (res?.queued === true) {
          setOptimisticMessages((prev) => prev.filter((entry) => entry.localId !== optimisticId));
          setQueuedNotice(t('desktop.bots.queuedFirstForNextTurn'));
          const noticeTimer = setTimeout(() => {
            activeTimers.delete(noticeTimer);
            if (!disposed) setQueuedNotice('');
          }, 3500);
          activeTimers.add(noticeTimer);
          if (selectedBotId() === botIdAtSend) {
            await loadConversation(botIdAtSend);
          }
          return;
        }
        const resolvedSid = res?.sessionId || targetSessionId;
        setDraftNewMode(false);
        const persistedNow = untrack(persistedMessages);
        setOptimisticMessages((prev) =>
          prev
            .map((entry) =>
              entry.localId === optimisticId
                ? {
                    ...entry,
                    sessionId: resolvedSid,
                    acceptedAt: Date.now(),
                    ...(res?.messageId ? { serverMessageId: res.messageId } : {}),
                    ...(res?.runId ? { serverRunId: res.runId } : {}),
                  }
                : entry,
            )
            .filter((entry) => !isMiniDockOptimisticPersisted(entry, persistedNow)),
        );
        const timer = setTimeout(() => {
          activeTimers.delete(timer);
          if (!disposed) setOptimisticMessages((prev) => prev.filter((entry) => entry.localId !== optimisticId));
        }, OPTIMISTIC_ACK_TTL_MS + 50);
        activeTimers.add(timer);
        if (selectedBotId() === botIdAtSend) {
          await loadConversation(botIdAtSend, true);
        }
      }
    } catch (err) {
      if (!disposed) {
        setOptimisticMessages((prev) => prev.filter((entry) => entry.localId !== optimisticId));
        if (selectedBot()?.id === botIdAtSend && !draft().trim() && attachments().length === 0) {
          setDraft(rawDraft);
          if (migratedStaged.length > 0) setAttachments(migratedStaged);
        }
        setErrorText(err instanceof Error ? err.message : 'Send failed');
      }
    } finally {
      if (!disposed) {
        setSending(false);
        inputRef?.focus();
      }
    }
  }

  async function handlePaste(event: ClipboardEvent) {
    const items = event.clipboardData?.items;
    if (!items) return;
    const imageFiles: File[] = [];
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i];
      if (item && item.kind === 'file' && item.type.startsWith('image/')) {
        const file = item.getAsFile();
        if (file) imageFiles.push(file);
      }
    }
    if (imageFiles.length === 0) return;
    event.preventDefault();
    const bot = selectedBot();
    if (!bot) return;
    for (const file of imageFiles) {
      try {
        const base64 = await readBlobAsBase64(file);
        const staged = await invoke<{ id: string; name?: string }>('attachments.stageFromData', {
          botId: bot.id,
          name: file.name || `pasted-${Date.now()}.png`,
          mimeType: file.type || 'image/png',
          base64,
        });
        if (staged?.id) {
          const mime = file.type || 'image/png';
          setAttachments((prev) => [
            ...prev,
            {
              id: staged.id,
              ownerBotId: bot.id,
              name: staged.name ?? file.name ?? t('desktop.overlay.pasteAttachment'),
              mimeType: mime,
              base64,
              dataUrl: `data:${mime};base64,${base64}`,
            },
          ]);
        }
      } catch {
        setErrorText(t('desktop.overlay.pasteAttachment'));
      }
    }
  }

  const sessionApprovals = createMemo<OverlayActionableItem[]>(() => {
    const botId = selectedBot()?.id;
    if (!botId) return [];
    return props.state.actionableItems.filter((item) => item.botId === botId);
  });

  async function decideInline(item: OverlayActionableItem, decision: 'allow' | 'deny') {
    if (item.riskLevel === 'high' || item.kind !== 'attention_approval' || !item.approvalId) {
      void invoke('overlay.focusMain', { route: item.route }).catch(() => {
        // Ignore IPC errors in tests.
      });
      return;
    }
    try {
      await invoke('overlay.quickDecide', {
        approvalId: item.approvalId,
        expectedVersion: item.expectedVersion,
        decision,
        hostId: props.state.activeHostId,
      });
    } catch {
      void invoke('overlay.focusMain', { route: item.route }).catch(() => {
        // Ignore IPC errors in tests.
      });
    }
  }

  return (
    <div class="overlay-stage overlay-stage--dock" data-overlay-mini-dock="true">
      <div class="mini-dock-shell">
        <header class="mini-dock-header">
          <div class="mini-dock-bot-picker">
            <SelectMenu
              variant="compact"
              class="mini-dock-bot-select"
              ariaLabel={t('desktop.overlay.selectBot')}
              placeholder={t('desktop.overlay.noBotsAvailable')}
              disabled={bots().length === 0}
              value={selectedBot()?.id ?? ''}
              options={bots().map((bot) => ({ value: bot.id, label: bot.name }))}
              onChange={(nextId) => {
                setDraftNewMode(false);
                setSelectedBotId(nextId);
                rememberBotId(nextId);
              }}
            />
          </div>
          <Show when={props.state.activeHostId !== 'local'}>
            <span class="island-host-tag">
              {t('desktop.overlay.remoteHostTag', { name: props.state.activeHostName ?? props.state.activeHostId })}
            </span>
          </Show>
          <div class="mini-dock-spacer" />
          <div class="mini-dock-header-actions">
            <Show when={selectedBot() && !sending()}>
              <button
                type="button"
                class="overlay-icon-btn"
                data-testid="mini-dock-new-conversation"
                aria-label={t('desktop.base.newConversation')}
                title={t('desktop.base.newConversation')}
                onClick={() => {
                  setDraftNewMode(true);
                  setSessionId('');
                  setPersistedMessages([]);
                  setOptimisticMessages([]);
                  setErrorText('');
                  setQueuedNotice('');
                }}
              >
                <Icon name="squarePen" size="sm" />
              </button>
            </Show>
            <button type="button" class="overlay-btn" onClick={openInMainWindow}>
              {t('desktop.overlay.openInMain')}
            </button>
            <button
              type="button"
              class="overlay-icon-btn"
              aria-label={t('desktop.overlay.close')}
              title={t('desktop.overlay.close')}
              onClick={dismiss}
            >
              ×
            </button>
          </div>
        </header>

        <div class="mini-dock-transcript" ref={transcriptRef} data-mini-dock-transcript="true">
          <Show
            when={messages().length > 0}
            fallback={<p class="mini-dock-empty">{t('desktop.overlay.emptyTranscript')}</p>}
          >
            <For each={messages()}>
              {(msg) => (
                <div
                  class={`mini-dock-msg ${msg.role === 'user' ? 'mini-dock-msg--user' : 'mini-dock-msg--assistant'}`}
                  data-mini-dock-message-id={msg.id}
                >
                  {msg.text ?? ''}
                </div>
              )}
            </For>
          </Show>

          <For each={sessionApprovals()}>
            {(item) => {
              const isHigh = () => item.riskLevel === 'high' || item.kind !== 'attention_approval';
              return (
                <div
                  class={`mini-dock-approval${isHigh() ? ' mini-dock-approval--high' : ''}`}
                  data-mini-dock-approval-id={item.id}
                >
                  <div class="island-row-main">
                    <span class="island-row-title">{item.title}</span>
                    <Show when={item.subtitle}>
                      <span class="island-row-sub">{item.subtitle}</span>
                    </Show>
                  </div>
                  <div class="island-row-actions">
                    <Show
                      when={!isHigh()}
                      fallback={
                        <button
                          type="button"
                          class="overlay-btn overlay-btn--cta"
                          onClick={() => void invoke('overlay.focusMain', { route: item.route })}
                        >
                          {t('desktop.overlay.reviewInMain')}
                        </button>
                      }
                    >
                      <button type="button" class="overlay-btn" onClick={() => void decideInline(item, 'deny')}>
                        {t('desktop.overlay.deny')}
                      </button>
                      <button
                        type="button"
                        class="overlay-btn overlay-btn--cta"
                        onClick={() => void decideInline(item, 'allow')}
                      >
                        {t('desktop.overlay.approve')}
                      </button>
                    </Show>
                  </div>
                </div>
              );
            }}
          </For>
        </div>

        <div class="mini-dock-composer">
          <Show when={attachments().length > 0}>
            <div class="mini-dock-attachments">
              <For each={attachments()}>
                {(att) => {
                  const markCount = () => att.annotations?.length ?? 0;
                  const cropped = () => isSubImageCrop(att.cropRegion);
                  return (
                    <span class="mini-dock-attachment-chip" data-mini-dock-attachment={att.id}>
                      <span>{att.name}</span>
                      <Show when={markCount() > 0}>
                        <span class="mini-dock-attachment-badge">{t('desktop.bots.marks', { p0: markCount() })}</span>
                      </Show>
                      <Show when={cropped()}>
                        <span class="mini-dock-attachment-badge">{t('desktop.execution.croppedBadge')}</span>
                      </Show>
                      <Show when={att.dataUrl}>
                        <button
                          type="button"
                          class="mini-dock-attachment-action"
                          data-testid="mini-dock-annotate-btn"
                          title={t('desktop.bots.annotateImage')}
                          aria-label={t('desktop.bots.annotateImage')}
                          onClick={() => setAnnotatingId(att.id)}
                        >
                          <Icon name="edit" size="xs" />
                        </button>
                      </Show>
                      <button
                        type="button"
                        aria-label={t('desktop.overlay.removeAttachment')}
                        onClick={() => setAttachments((prev) => prev.filter((item) => item.id !== att.id))}
                      >
                        ×
                      </button>
                    </span>
                  );
                }}
              </For>
            </div>
          </Show>
          <Show when={errorText()}>
            <div class="mini-dock-error" role="alert">
              {errorText()}
            </div>
          </Show>
          <Show when={!errorText() && queuedNotice()}>
            <div class="mini-dock-notice" role="status">
              {queuedNotice()}
            </div>
          </Show>
          <div class="mini-dock-input-row">
            <textarea
              ref={inputRef}
              class="mini-dock-textarea"
              rows={1}
              placeholder={t('desktop.overlay.inputPlaceholder', {
                name: selectedBot()?.name ?? 'BOT',
              })}
              value={draft()}
              disabled={sending() || !selectedBot()}
              onInput={(e) => setDraft(e.currentTarget.value)}
              onPaste={(e) => void handlePaste(e)}
              onKeyDown={(e) => {
                if (e.key === 'Escape') {
                  e.preventDefault();
                  dismiss();
                  return;
                }
                if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
                  e.preventDefault();
                  void handleSend();
                }
              }}
            />
            <button
              type="button"
              class="overlay-btn overlay-btn--accent"
              disabled={sending() || !selectedBot() || (!draft().trim() && attachments().length === 0)}
              onClick={() => void handleSend()}
            >
              {sending() ? t('desktop.overlay.sending') : t('desktop.overlay.send')}
            </button>
          </div>
        </div>
      </div>
      <Show when={annotatingAttachment()}>
        {(target) => (
          <div class="mini-dock-annotator-overlay" role="dialog" aria-label={t('desktop.bots.annotateImage')}>
            <SolidLoading>
              <ImageAnnotator
                dataUrl={target().dataUrl!}
                alt={target().name}
                initialItems={target().annotations}
                initialCropRegion={target().cropRegion}
                commitLabel={t('common.action.done')}
                onCommit={(nextItems, nextCrop) => {
                  setAttachments((prev) =>
                    prev.map((item) =>
                      item.id === target().id
                        ? {
                            ...item,
                            annotations: nextItems,
                            cropRegion: isSubImageCrop(nextCrop) ? nextCrop : undefined,
                          }
                        : item,
                    ),
                  );
                  setAnnotatingId(undefined);
                  queueMicrotask(() => inputRef?.focus());
                }}
                onCancel={() => {
                  setAnnotatingId(undefined);
                  queueMicrotask(() => inputRef?.focus());
                }}
              />
            </SolidLoading>
          </div>
        )}
      </Show>
    </div>
  );
}
