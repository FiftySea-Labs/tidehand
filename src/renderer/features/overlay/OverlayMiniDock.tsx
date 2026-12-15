import { ACTIVE_RUN_STATUSES } from '@tidehand/remote-protocol';
import { createEffect, createMemo, createSignal, For, Show } from 'solid-js';
import type { Run } from '../../../shared/host';
import type { OverlayActionableItem, OverlayStateSnapshot } from '../../../shared/overlay';
import { desktopBridge, invoke } from '../../app/host';
import { usePreferences } from '../../i18n/preferences';
import { SelectMenu } from '../../ui/SelectMenu';
import './overlay.css';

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

interface StagedPasteAttachment {
  id: string;
  name: string;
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
  const [messages, setMessages] = createSignal<MiniDockMessage[]>([]);
  const [draft, setDraft] = createSignal('');
  const [attachments, setAttachments] = createSignal<StagedPasteAttachment[]>([]);
  const [sending, setSending] = createSignal(false);
  const [errorText, setErrorText] = createSignal('');

  let inputRef: HTMLTextAreaElement | undefined;
  let transcriptRef: HTMLDivElement | undefined;
  let botsLoadSeq = 0;
  let conversationLoadSeq = 0;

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

  async function loadConversation(botId: string) {
    const seq = ++conversationLoadSeq;
    if (!botId) {
      setSessionId('');
      setMessages([]);
      return;
    }
    try {
      const sessions = await invoke<MiniDockSession[]>('conversations.list', { botId });
      if (seq !== conversationLoadSeq) return;
      const activeSession = Array.isArray(sessions) && sessions.length > 0 ? sessions[0] : undefined;
      if (!activeSession) {
        setSessionId('');
        setMessages([]);
        return;
      }
      setSessionId(activeSession.id);
      const [page, liveRuns] = await Promise.all([
        invoke<{ items?: MiniDockMessage[] }>('conversations.page', {
          botId,
          sessionId: activeSession.id,
          limit: MAX_VISIBLE_MESSAGES,
        }),
        invoke<Run[]>('runs.list', { botId, limit: 20 }).catch(() => [] as Run[]),
      ]);
      if (seq !== conversationLoadSeq) return;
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
      setMessages(merged);
      queueMicrotask(() => {
        if (transcriptRef) transcriptRef.scrollTop = transcriptRef.scrollHeight;
      });
    } catch {
      if (seq !== conversationLoadSeq) return;
      setMessages([]);
    }
  }

  createEffect(
    () => true,
    () => {
      inputRef?.focus();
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
          dismiss();
        }
      };
      const onWindowFocus = () => {
        inputRef?.focus();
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
        setMessages([]);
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

    setSending(true);
    setErrorText('');
    setDraft('');
    setAttachments([]);
    setMessages((prev) => [
      ...prev.slice(-(MAX_VISIBLE_MESSAGES - 1)),
      { id: optimisticId, role: 'user', text: displayText, createdAt: Date.now() },
    ]);
    queueMicrotask(() => {
      if (transcriptRef) transcriptRef.scrollTop = transcriptRef.scrollHeight;
    });

    try {
      let targetSessionId = sessionId();
      if (!targetSessionId) {
        const created = await invoke<{ id: string }>('conversations.create', { botId: bot.id });
        targetSessionId = created.id;
        setSessionId(targetSessionId);
      }
      await invoke('conversations.send', {
        botId: bot.id,
        sessionId: targetSessionId,
        requestId: reqId,
        text: displayText,
        ...(staged.length > 0 ? { attachmentIds: staged.map((a) => a.id) } : {}),
      });
      await loadConversation(bot.id);
    } catch (err) {
      setMessages((prev) => prev.filter((item) => item.id !== optimisticId));
      if (selectedBot()?.id === bot.id && !draft().trim() && attachments().length === 0) {
        setDraft(rawDraft);
        if (staged.length > 0) setAttachments(staged);
      }
      setErrorText(err instanceof Error ? err.message : 'Send failed');
    } finally {
      setSending(false);
      inputRef?.focus();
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
          setAttachments((prev) => [
            ...prev,
            { id: staged.id, name: staged.name ?? file.name ?? t('desktop.overlay.pasteAttachment') },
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
                {(att) => (
                  <span class="mini-dock-attachment-chip">
                    <span>{att.name}</span>
                    <button
                      type="button"
                      aria-label={t('desktop.overlay.removeAttachment')}
                      onClick={() => setAttachments((prev) => prev.filter((item) => item.id !== att.id))}
                    >
                      ×
                    </button>
                  </span>
                )}
              </For>
            </div>
          </Show>
          <Show when={errorText()}>
            <div class="mini-dock-error" role="alert">
              {errorText()}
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
    </div>
  );
}
