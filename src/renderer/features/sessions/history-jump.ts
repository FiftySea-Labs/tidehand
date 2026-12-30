import { createEffect, createMemo, createSignal } from 'solid-js';
import { invoke } from '../../app/host';
import { useRemoteContext } from '../../app/remote-context';
import { usePreferences } from '../../i18n/preferences';
import { tryActiveChatJump } from '../../shared/execution/chat-virtual-jump';
import { toast } from '../../ui/toast';

type Target = { access: string; kind: 'bot' | 'group'; entityId: string; sessionId: string; messageId: string };
const [target, setTarget] = createSignal<Target>();
export const historyAccess = (hostId: string, acl: unknown) => JSON.stringify([hostId, acl]);

export function scheduleHistoryJump(next: Target) {
  setTarget(next);
  setTimeout(() => {
    if (target() === next) setTarget(undefined);
  }, 60000);
}

export function useHistoryJump<T extends { id: string; seq: number }>(params: {
  kind: Target['kind'];
  entityId: () => string;
  sessionId: () => string | undefined;
  items: () => readonly T[];
  cursor: () => number | undefined;
  loading: () => boolean;
  prepend: (items: T[], cursor?: number) => void;
}) {
  const { t, formatError } = usePreferences();
  const remote = useRemoteContext();
  const current = createMemo(() => {
    const pending = target();
    if (
      !pending ||
      pending.kind !== params.kind ||
      pending.entityId !== params.entityId() ||
      pending.sessionId !== params.sessionId() ||
      pending.access !== historyAccess(remote.activeHost()?.hostId ?? 'local', remote.activeHost()?.effectiveAcl)
    )
      return;
    return pending;
  });
  createEffect(
    () => (params.loading() ? undefined : current()),
    (pending) => {
      if (!pending) return;
      let cancelled = false;
      const valid = () => !cancelled && current() === pending;
      const run = async () => {
        const { kind, entityId, sessionId, messageId } = pending;
        let before = params.cursor();
        let found = params.items().some((item) => item.id === messageId);
        const pages: T[][] = [];
        while (valid() && !found && before !== undefined) {
          const page = await invoke<{ items: T[]; nextBeforeSeq?: number }>(
            kind === 'bot' ? 'conversations.page' : 'groupChats.messages.page',
            {
              ...(kind === 'bot'
                ? { botId: entityId, sessionId }
                : { groupChatId: entityId, groupSessionId: sessionId }),
              beforeSeq: before,
              limit: 100,
            },
          );
          if (!valid()) return;
          found = page.items.some((item) => item.id === messageId);
          pages.push(page.items);
          if (page.nextBeforeSeq !== undefined && page.nextBeforeSeq >= before) break;
          before = page.nextBeforeSeq;
        }
        if (!valid()) return;
        if (found && pages.length) params.prepend(pages.reverse().flat(), before);
        requestAnimationFrame(() => {
          if (!valid()) return;
          if (!found || !tryActiveChatJump(messageId, { highlight: true }))
            toast.warning(t('desktop.projects.historyEmpty'));
          setTarget(undefined);
        });
      };
      void run().catch((error) => {
        if (valid()) {
          toast.error(formatError(error).message);
          setTarget(undefined);
        }
      });
      return () => {
        cancelled = true;
      };
    },
  );
}
