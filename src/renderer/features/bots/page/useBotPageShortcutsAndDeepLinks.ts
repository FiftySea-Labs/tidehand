import { createEffect, createMemo, createSignal, onCleanup } from 'solid-js';
import { go } from '../../../app/navigation';
import { matchesAppShortcut } from '../../../app/shortcuts';
import { consumeBotDraft, useBotDraftVersion } from '../../../shared/execution/run-detail/run-detail-utils';
import { createKeyedEffect } from '../../../ui/reactivity';
import { consumeComposerHandoff, OPEN_INSPECTOR_FILES_STORAGE_KEY } from '../../library/library-helpers';
import type { AttachmentMeta, Conversation, ConversationMessage } from '../live-types';
import { consumeJumpSessionIf, findBotTranscriptMatches } from './bot-page-actions';
import type { BotTranscriptVirtualHandle } from './BotTranscriptBody';

export interface UseBotPageShortcutsAndDeepLinksParams {
  botId: () => string;
  routeSessionId: () => string | undefined;
  selectedSessionId: () => string | undefined;
  /** True while switching to a BOT without an explicit route session and `conversations.list` is still loading. */
  resolvingDefaultSession?: () => boolean;
  hostScope: () => string;
  isRemote: () => boolean;
  canCreateSession: () => boolean;
  sessions: () => Conversation[] | undefined;
  transcript: () => readonly ConversationMessage[];
  language: () => 'en' | 'zh-CN';
  draft: () => string;
  setDraft: (updater: string | ((prev: string) => string)) => void;
  setStagedAttachments: (updater: (current: AttachmentMeta[]) => AttachmentMeta[]) => void;
  isPanelOpen: () => boolean;
  togglePanel: () => void;
  startQuickNew: () => void;
  focusInput: () => void;
  getScrollEl: () => HTMLDivElement | undefined;
  getVirtualHandle: () => BotTranscriptVirtualHandle | undefined;
}

/**
 * Manages `BotPage` in-chat find bar, terminal drawer toggle, global keyboard shortcuts,
 * Cmd+K session jumps, Library composer handoffs, inspector-files deep-links, and staged bot drafts.
 */
export function useBotPageShortcutsAndDeepLinks(params: UseBotPageShortcutsAndDeepLinksParams) {
  const [findOpen, setFindOpen] = createSignal(false);
  const [findQuery, setFindQuery] = createSignal('');
  const [findIndex, setFindIndex] = createSignal(0);
  const [terminalOpen, setTerminalOpen] = createSignal(false);
  let findInput: HTMLInputElement | undefined;

  const findMatches = createMemo(() => findBotTranscriptMatches(params.transcript(), findQuery(), params.language()));
  const findMatchSet = createMemo(() => new Set(findMatches()));
  const activeMatchId = () => findMatches()[findIndex()];

  const onGlobalKeyDown = (event: KeyboardEvent) => {
    if (document.body.dataset.shortcutRecording === 'true') return;
    if (
      matchesAppShortcut(event, 'newConversation') &&
      !document.querySelector('dialog[open]') &&
      params.canCreateSession()
    ) {
      event.preventDefault();
      params.startQuickNew();
      return;
    }
    if (matchesAppShortcut(event, 'toggleTerminal') && !document.querySelector('dialog[open]') && !params.isRemote()) {
      event.preventDefault();
      setTerminalOpen((v) => !v);
      return;
    }
    if (matchesAppShortcut(event, 'findInChat')) {
      event.preventDefault();
      setFindOpen(true);
      queueMicrotask(() => {
        findInput?.focus();
        findInput?.select();
      });
    } else if (findOpen() && event.key === 'Escape') {
      event.preventDefault();
      setFindOpen(false);
      setFindQuery('');
    }
  };
  document.addEventListener('keydown', onGlobalKeyDown);
  onCleanup(() => document.removeEventListener('keydown', onGlobalKeyDown));

  // Consume any staged draft (Run Detail diagnosis or prefill-only tidehand://ask) when opening or viewing this BOT.
  const botDraftVersion = useBotDraftVersion();
  createEffect(
    () =>
      [
        params.botId(),
        params.hostScope(),
        params.routeSessionId(),
        botDraftVersion(),
        Boolean(params.resolvingDefaultSession?.()),
      ] as const,
    ([botId, hostScope, , , resolving]) => {
      if (resolving) return;
      const staged = consumeBotDraft(botId, hostScope);
      if (staged) {
        params.setDraft((prev) => (prev.trim() ? `${prev}\n\n${staged}` : staged));
        queueMicrotask(() => params.focusInput());
      }
    },
  );

  // Honor session jump requests initiated by Cmd+K global FTS5 search results.
  createEffect(
    () => params.sessions(),
    (list) => {
      const jumpId = consumeJumpSessionIf(list);
      if (jumpId && params.selectedSessionId() !== jumpId) go(`bots/${params.botId()}/${jumpId}`);
    },
  );

  // Honor Library composer draft handoff (pre-attaches staged file without auto-sending).
  createEffect(
    () => ({
      botId: params.botId(),
      sessionId: params.selectedSessionId(),
      resolving: Boolean(params.resolvingDefaultSession?.()),
    }),
    ({ botId, sessionId, resolving }) => {
      if (resolving) return;
      const handoff = consumeComposerHandoff(botId, sessionId);
      if (!handoff) return;
      params.setStagedAttachments((current) =>
        current.some((item) => item.id === handoff.attachment.id) ? current : [...current, handoff.attachment],
      );
      if (handoff.note) {
        const note = handoff.note;
        params.setDraft((prev) => (prev.trim() ? prev : note));
      }
      queueMicrotask(() => params.focusInput());
    },
  );

  // Open inspector automatically when jumping to a BOT's isolated workspace document from Library.
  createKeyedEffect(
    () => params.botId(),
    (botId) => {
      try {
        if (sessionStorage.getItem(OPEN_INSPECTOR_FILES_STORAGE_KEY) === botId && !params.isPanelOpen()) {
          params.togglePanel();
        }
      } catch {
        // Ignore storage restrictions.
      }
    },
    { skipInitial: false },
  );

  createEffect(
    () => ({ q: findQuery(), total: findMatches().length }),
    () => {
      setFindIndex(0);
    },
  );

  createEffect(
    () => activeMatchId(),
    (targetId) => {
      if (targetId && params.getScrollEl()) {
        params.getVirtualHandle()?.jumpToMessage(targetId, { behavior: 'smooth' });
      }
    },
  );

  return {
    findOpen,
    setFindOpen,
    findQuery,
    setFindQuery,
    findIndex,
    setFindIndex,
    findMatches,
    findMatchSet,
    activeMatchId,
    terminalOpen,
    setTerminalOpen,
    setFindInput: (el: HTMLInputElement | undefined) => {
      findInput = el;
    },
  };
}
