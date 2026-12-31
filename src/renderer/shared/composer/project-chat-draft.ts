import { createContext, createSignal, useContext } from 'solid-js';
import type { TrackedDraftMention, TrayContextRef } from '@tidehand/composer-kit';
import type { AttachmentMeta } from '../../../shared/host';
import type { ImageAnnotationItem } from '../../../shared/image-annotation';
import type { ConversationMessage } from '../../features/bots/live-types';
import type { CollapsedPaste } from '../../features/bots/composer/ComposerHelpAndPasteModals';
import type { GroupMessage } from '../../features/groups/live-types';
import type { ProjectActiveSelection } from '../../features/projects/live-types';

/** The project visit owns these signals. Child composers may unmount at any time. */
export function createProjectChatDraft(partition: string, sessionId?: string) {
  return {
    partition,
    sessionId,
    text: createSignal(''),
    attachments: createSignal<AttachmentMeta[]>([]),
    annotations: createSignal<Record<string, ImageAnnotationItem[]>>({}),
    reply: createSignal<ConversationMessage>(),
    groupReply: createSignal<GroupMessage>(),
    pastes: createSignal<CollapsedPaste[]>([]),
    mentions: createSignal<TrackedDraftMention[]>([]),
    tray: createSignal<TrayContextRef[]>([]),
    files: createSignal<Array<ProjectActiveSelection & { label: string }>>([]),
    dismissedFile: createSignal<string>(),
  };
}
export type ProjectChatDraft = ReturnType<typeof createProjectChatDraft>;
export const ProjectDraftContext = createContext<ProjectChatDraft | null>(null);
export const useProjectChatDraft = () => useContext(ProjectDraftContext);

export function appendPrompt(draft: string, text: string) {
  return draft ? draft + '\n\n' + text : text;
}
