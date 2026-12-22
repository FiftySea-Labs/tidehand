import { DEFAULT_SESSION_TITLE, type SessionTitleSource } from '@tidehand/remote-protocol';
import type { AttachmentMeta, Data, Store } from '../../../shared/host';
import { STORE_TABLES } from '../../../shared/store-tables';
import type { MessageCardActionMeta, MobileLocationSnapshot } from '@tidehand/remote-protocol';
import type { Session } from '../bots/types';
import type { GroupChat, GroupSession } from '../group-chat-types';
import { derivePlaceholderTitle } from './heuristics';
import type { SessionTitleService } from './service';

export function resolveExplicitCreateTitle(
  input: Data,
  entityNameToTreatAsDefault?: string,
): {
  title: string;
  titleSource: SessionTitleSource;
} {
  const raw = typeof input.title === 'string' ? input.title.trim().slice(0, 120) : '';
  const isDefault =
    !raw ||
    raw === DEFAULT_SESSION_TITLE ||
    Boolean(entityNameToTreatAsDefault && raw.toLowerCase() === entityNameToTreatAsDefault.toLowerCase());
  const requestedSource =
    input.titleSource === 'placeholder' || input.titleSource === 'system_sync' || input.titleSource === 'user'
      ? (input.titleSource as SessionTitleSource)
      : undefined;
  return {
    title: isDefault ? (entityNameToTreatAsDefault ? '' : DEFAULT_SESSION_TITLE) : raw,
    titleSource: isDefault ? 'default' : (requestedSource ?? 'user'),
  };
}

export function resolveAttachmentNames(store: Store, attachmentIds: readonly string[]): string[] {
  if (!attachmentIds.length) return [];
  return attachmentIds
    .map((attId) => store.get<AttachmentMeta>(STORE_TABLES.attachments, attId)?.name)
    .filter((name): name is string => typeof name === 'string' && name.trim().length > 0);
}

export function resolveBotSubmitTitleState(params: {
  store: Store;
  explicitSessionTitle?: string;
  headingText: string;
  rawAttachments: readonly string[];
  cardAction?: MessageCardActionMeta;
  headingLocation?: MobileLocationSnapshot;
  contextRefs: ReadonlyArray<{ label: string }>;
}): { title: string; titleSource: SessionTitleSource; attachmentNames: string[] } {
  const attachmentNames = resolveAttachmentNames(params.store, params.rawAttachments);
  const derived = derivePlaceholderTitle({
    text: params.headingText,
    attachmentNames,
    cardLabel: params.cardAction?.actionLabel || params.cardAction?.cardTitle,
    locationLabel: params.headingLocation?.label,
    referencedFileNames: params.contextRefs.map((ref) => ref.label),
    fallback: DEFAULT_SESSION_TITLE,
  });
  const title = params.explicitSessionTitle ?? derived.title;
  const titleSource: SessionTitleSource = params.explicitSessionTitle
    ? 'placeholder'
    : title === DEFAULT_SESSION_TITLE
      ? 'default'
      : 'placeholder';
  return { title, titleSource, attachmentNames };
}

export function applyBotPreCreatedSessionPlaceholder(params: {
  titleService?: SessionTitleService;
  session: Session;
  headingText: string;
  attachmentNames: readonly string[];
  cardAction?: MessageCardActionMeta;
  headingLocation?: MobileLocationSnapshot;
  contextRefs: ReadonlyArray<{ label: string }>;
}): Session {
  if (!params.titleService) return params.session;
  return params.titleService.applyFirstMessagePlaceholderForBot(params.session, {
    text: params.headingText,
    attachmentNames: params.attachmentNames,
    cardLabel: params.cardAction?.actionLabel || params.cardAction?.cardTitle,
    locationLabel: params.headingLocation?.label,
    referencedFileNames: params.contextRefs.map((ref) => ref.label),
    fallback: DEFAULT_SESSION_TITLE,
  });
}

export function applyGroupSendSessionTitle(params: {
  store: Store;
  titleService?: SessionTitleService;
  groupChat: GroupChat;
  existingSession?: GroupSession;
  rawText: string;
  attachmentIds: readonly string[];
  cardAction?: MessageCardActionMeta;
}): { nextTitle: string; nextTitleSource: SessionTitleSource; updatedExisting?: GroupSession } {
  const attachmentNames = resolveAttachmentNames(params.store, params.attachmentIds);
  const derived = derivePlaceholderTitle({
    text: params.rawText,
    attachmentNames,
    cardLabel: params.cardAction?.actionLabel || params.cardAction?.cardTitle,
    stripLeadingMentions: true,
    fallback: '',
  });
  const updatedExisting =
    params.existingSession && params.titleService
      ? params.titleService.applyFirstMessagePlaceholderForGroup(params.existingSession, params.groupChat, {
          text: params.rawText,
          attachmentNames,
          cardLabel: params.cardAction?.actionLabel || params.cardAction?.cardTitle,
          stripLeadingMentions: true,
          fallback: '',
        })
      : params.existingSession;
  return {
    nextTitle: derived.title,
    nextTitleSource: derived.title ? 'placeholder' : 'default',
    updatedExisting,
  };
}
