import type { createFirstSessionQueue } from './first-session';
import { createContext, createSignal, useContext, type Setter, type Accessor } from 'solid-js';
import type { TrackedDraftMention, TrayContextRef } from '@tidehand/composer-kit';
import type { AttachmentMeta } from '../../../shared/host';
import type { ImageAnnotationItem } from '../../../shared/image-annotation';
import type { ConversationMessage } from '../../features/bots/live-types';
import type { CollapsedPaste } from '../../features/bots/composer/ComposerHelpAndPasteModals';
import type { GroupMessage } from '../../features/groups/live-types';
import type { ProjectActiveSelection } from '../../features/projects/live-types';

/** The project visit owns these signals. Child composers may unmount at any time. */
export function createProjectChatDraft(
  partition: string,
  sessionId?: string,
  firstSession?: { start: () => void; bind: (id: string) => void; queue: ReturnType<typeof createFirstSessionQueue> },
) {
  let revision = 0;
  function field<T>([read, write]: [Accessor<T>, Setter<T>]): [Accessor<T>, Setter<T>] {
    const update = (value: Parameters<Setter<T>>[0]) => {
      revision++;
      return write(value);
    };
    return [read, update as Setter<T>];
  }

  const text = field(createSignal(''));
  const attachments = field(createSignal<AttachmentMeta[]>([]));
  const annotations = field(createSignal<Record<string, ImageAnnotationItem[]>>({}));
  const reply = field(createSignal<ConversationMessage>());
  const groupReply = field(createSignal<GroupMessage>());
  const pastes = field(createSignal<CollapsedPaste[]>([]));
  const mentions = field(createSignal<TrackedDraftMention[]>([]));
  const tray = field(createSignal<TrayContextRef[]>([]));
  const files = field(createSignal<Array<ProjectActiveSelection & { label: string }>>([]));
  const dismissedFile = createSignal<string>();
  // Only the submission that cleared the editor may roll back. A new edit followed
  // by an intentional erase is different from an untouched empty draft.
  function clearForSend(clearTransient?: () => void) {
    const before = {
      text: text[0](),
      attachments: attachments[0](),
      annotations: annotations[0](),
      reply: reply[0](),
      groupReply: groupReply[0](),
      pastes: pastes[0](),
      mentions: mentions[0](),
      tray: tray[0](),
      files: files[0](),
    };
    text[1]('');
    attachments[1]([]);
    annotations[1]({});
    reply[1](undefined);
    groupReply[1](undefined);
    pastes[1]([]);
    mentions[1]([]);
    tray[1]([]);
    files[1]([]);
    clearTransient?.();
    const cleared = revision;
    return () => {
      if (cleared !== revision) return;
      text[1](before.text);
      attachments[1](before.attachments);
      annotations[1](before.annotations);
      reply[1](before.reply);
      groupReply[1](before.groupReply);
      pastes[1](before.pastes);
      mentions[1](before.mentions);
      tray[1](before.tray);
      files[1](before.files);
    };
  }
  return {
    partition,
    sessionId,
    text,
    attachments,
    annotations,
    reply,
    groupReply,
    pastes,
    mentions,
    tray,
    files,
    dismissedFile,
    clearForSend,
    firstSession,
    version: () => revision,
    hasContent: () =>
      Boolean(
        text[0]() ||
          attachments[0]().length ||
          reply[0]() ||
          groupReply[0]() ||
          pastes[0]().length ||
          mentions[0]().length ||
          tray[0]().length ||
          files[0]().length,
      ),
  };
}
export type ProjectChatDraft = ReturnType<typeof createProjectChatDraft>;
export const ProjectDraftContext = createContext<ProjectChatDraft | null>(null);
export const useProjectChatDraft = () => useContext(ProjectDraftContext);

export function appendPrompt(draft: string, text: string) {
  return draft ? draft + '\n\n' + text : text;
}
