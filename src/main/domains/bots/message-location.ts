import { renderMentionDisplayText } from '@tidehand/composer-kit';
import {
  formatCardActionPromptContent,
  formatCardActionSingleLineSummary,
  normalizeMessageCardActionMeta,
  normalizeMobileClientContext,
  normalizeMobileLocationSnapshot,
  resolveUserMessageCardActionView,
  type MessageCardActionMeta,
  type MobileClientContext,
  type MobileLocationSnapshot,
} from '@tidehand/remote-protocol';
import { HostError, type Data, type Store } from '../../../shared/host';
import { STORE_TABLES } from '../../../shared/store-tables';
import { digest, MAX_CONVERSATION_MESSAGE_CHARS, optionalText, text } from '../common';
import { buildVoiceDictationTurnContextSection, type TurnContextSection } from '../../context/turn-context';
import { formatLocationTurnContextLine, formatMobileTurnContextLines } from '../device-location-tool';
import type { Message, Session } from './types';

export function buildTurnInputContextSections(params: {
  session: Pick<Session, 'visibility'>;
  ephemeralClientContext: MobileClientContext | undefined;
  ownMessage: Pick<Message, 'location' | 'voiceDictation'> | undefined;
  inputVoiceDictation: unknown;
  userText: string;
}): TurnContextSection[] {
  const sections: TurnContextSection[] = [];
  const mobile = buildMobileTurnContextSection(params);
  if (mobile) sections.push(mobile);
  const voice = buildVoiceDictationTurnContextSection(
    params.inputVoiceDictation === true || params.ownMessage?.voiceDictation === true,
    params.userText,
  );
  if (voice) sections.push(voice);
  return sections;
}

/**
 * Resolves the stored user message text for `conversations.send`, returning `''` for
 * location-only turns (payload non-emptiness is enforced once session visibility and
 * any retried message are resolved).
 */
export function resolveDefaultMessageText(
  rawText: string | undefined,
  hasAttachments: boolean,
  hasContextRefs: boolean,
): string {
  return (
    rawText ??
    (hasAttachments
      ? 'Please inspect the attached files.'
      : hasContextRefs
        ? 'Please inspect the referenced context.'
        : '')
  );
}

/**
 * Enforces that a `conversations.send` or `conversations.retry` turn still carries a
 * non-empty payload after shared-session location stripping and retried-message lookup.
 */
export function assertEffectiveSendPayload(params: {
  rawText: string | undefined;
  hasAttachments: boolean;
  hasContextRefs: boolean;
  persistedLocation: MobileLocationSnapshot | undefined;
  session: Pick<Session, 'visibility'>;
  retriedUserMessage: Pick<Message, 'location'> | undefined;
}): void {
  const hasRetriedLocation = params.session.visibility !== 'shared' && Boolean(params.retriedUserMessage?.location);
  if (
    !params.rawText &&
    !params.hasAttachments &&
    !params.hasContextRefs &&
    !params.persistedLocation &&
    !hasRetriedLocation
  ) {
    throw new HostError('INVALID_FIELD', { field: 'text' });
  }
}

/**
 * Resolves the effective user instruction for a BOT run, substituting a neutral English
 * prompt when a private turn carries only an attached or persisted location snapshot.
 */
export function resolveRunTurnInstruction(params: {
  instruction: unknown;
  input: Data;
  session: Pick<Session, 'visibility'>;
  ephemeralClientContext: MobileClientContext | undefined;
  store: Store;
}): string {
  if (typeof params.instruction !== 'string') {
    return JSON.stringify(params.input);
  }
  const normalized = optionalText(params.instruction, 'instruction', MAX_CONVERSATION_MESSAGE_CHARS);
  if (normalized) {
    const rendered = renderMentionDisplayText(normalized);
    const cardAction =
      normalizeMessageCardActionMeta(params.input.cardAction) ??
      (typeof params.input.messageId === 'string'
        ? normalizeMessageCardActionMeta(
            params.store.get<Message>(STORE_TABLES.messages, params.input.messageId)?.cardAction,
          )
        : null);
    return cardAction ? formatCardActionPromptContent(rendered, cardAction) : rendered;
  }
  const hasPrivateLocation =
    params.session.visibility !== 'shared' &&
    Boolean(
      params.ephemeralClientContext?.location ||
        (typeof params.input.messageId === 'string' &&
          params.store.get<Message>(STORE_TABLES.messages, params.input.messageId)?.location),
    );
  if (hasPrivateLocation) {
    return 'I shared my current location.';
  }
  return renderMentionDisplayText(text(params.instruction, 'instruction', MAX_CONVERSATION_MESSAGE_CHARS));
}

/**
 * Builds the `<turn-context>` mobile context section for a BOT run, reusing a private
 * message's persisted location on retries/edits while stripping location on shared sessions.
 */
export function buildMobileTurnContextSection(params: {
  session: Pick<Session, 'visibility'>;
  ephemeralClientContext: MobileClientContext | undefined;
  ownMessage: Pick<Message, 'location'> | undefined;
}): { kind: 'mobile_context'; lines: string[] } | null {
  const persistedLocation = params.session.visibility !== 'shared' ? params.ownMessage?.location : undefined;
  if (params.ephemeralClientContext) {
    const effectiveContext =
      params.session.visibility === 'shared' && params.ephemeralClientContext.location
        ? { ...params.ephemeralClientContext, location: undefined }
        : !params.ephemeralClientContext.location && persistedLocation
          ? { ...params.ephemeralClientContext, location: persistedLocation }
          : params.ephemeralClientContext;
    return { kind: 'mobile_context', lines: formatMobileTurnContextLines(effectiveContext) };
  }
  if (persistedLocation) {
    return { kind: 'mobile_context', lines: [formatLocationTurnContextLine(persistedLocation)] };
  }
  return null;
}

/**
 * Formats a concise reply preview string from a quoted message, falling back to its
 * attached location label when quoting a location-only message.
 */
export function buildMessageReplyPreview(
  target: Pick<Message, 'text' | 'location' | 'cardAction'>,
): string | undefined {
  const cardAction = resolveUserMessageCardActionView(target);
  if (cardAction) {
    const summary = formatCardActionSingleLineSummary(cardAction, { includeCardTitle: true })
      .replace(/\s+/g, ' ')
      .trim();
    if (summary) return summary.slice(0, 180);
  }
  const previewSource = renderMentionDisplayText(target.text).replace(/\s+/g, ' ').trim();
  return (previewSource || target.location?.label || '').slice(0, 180) || undefined;
}

export interface ResolvedSendMobileLocation {
  /** Normalized client context to store in ephemeral per-run memory (location stripped on shared sessions). */
  effectiveClientContext: MobileClientContext | null;
  /** Validated location snapshot eligible for persistence on private 1:1 user messages. */
  persistedLocation?: MobileLocationSnapshot;
}

/**
 * Parses untrusted mobile `clientContext` on `conversations.send` when coming from
 * a non-retry mobile origin, extracting the validated location snapshot.
 */
export function parseIncomingCardAction(input: Data, retryInput: Data | undefined): MessageCardActionMeta | undefined {
  return normalizeMessageCardActionMeta(retryInput ? retryInput.cardAction : input.cardAction) ?? undefined;
}

export function parseIncomingMobileClientContext(
  input: Data,
  explicitOrigin: Data | undefined,
  isRetry: boolean,
): MobileClientContext | null {
  if (isRetry || explicitOrigin?.kind !== 'remote_mobile' || !Object.hasOwn(input, 'clientContext')) {
    return null;
  }
  return normalizeMobileClientContext(input.clientContext);
}

/**
 * Produces a stable, privacy-safe digest payload for idempotent request fingerprinting
 * when a message carries an attached mobile location.
 */
export function buildLocationFingerprintMeta(
  location: MobileLocationSnapshot | undefined,
): { precision: MobileLocationSnapshot['precision']; label: string; capturedAt: string } | undefined {
  if (!location) return undefined;
  return {
    precision: location.precision,
    label: location.label,
    capturedAt: location.capturedAt,
  };
}

/**
 * Resolves the fallback text source for auto-titling a new session when a message
 * carries only an attached location without text.
 */
export function resolveSessionHeadingSource(messageText: string, location: MobileLocationSnapshot | undefined): string {
  return renderMentionDisplayText(messageText) || (location?.label ?? '');
}

/**
 * Computes the idempotent request fingerprint for `conversations.send`,
 * incorporating normalized mobile location metadata when attached.
 */
export function buildConversationSendFingerprint(params: {
  requestedSession?: string;
  messageText: string;
  retryId?: string;
  modelOverride?: unknown;
  sessionModelOverride?: unknown;
  rawAttachments: readonly string[];
  contextRefs: readonly unknown[];
  attachedLocation?: MobileLocationSnapshot;
  cardAction?: MessageCardActionMeta;
  replyToMessageId?: string;
}): string {
  const locationFingerprint = buildLocationFingerprintMeta(params.attachedLocation);
  return digest({
    requestedSession: params.requestedSession,
    messageText: params.messageText,
    retry: params.retryId,
    modelOverride: params.modelOverride,
    ...(params.sessionModelOverride ? { sessionModelOverride: params.sessionModelOverride } : {}),
    rawAttachments: params.rawAttachments,
    ...(params.contextRefs.length ? { contextRefs: params.contextRefs } : {}),
    ...(locationFingerprint ? { location: locationFingerprint } : {}),
    ...(params.cardAction
      ? {
          cardAction: {
            surfaceId: params.cardAction.surfaceId,
            sourceComponentId: params.cardAction.sourceComponentId,
            actionName: params.cardAction.actionName,
            context: params.cardAction.context,
          },
        }
      : {}),
    replyToMessageId: params.replyToMessageId,
  });
}

/**
 * Enforces shared-session privacy isolation for incoming mobile location context:
 * private 1:1 sessions keep the validated location for persistence and `<turn-context>`,
 * while shared sessions strip location unconditionally.
 */
export function scopeMobileContextForSession(
  clientContext: MobileClientContext | null,
  session: Pick<Session, 'visibility'>,
): ResolvedSendMobileLocation {
  const isSharedSession = session.visibility === 'shared';
  const attachedLocation = clientContext?.location;
  const persistedLocation = !isSharedSession ? attachedLocation : undefined;
  const effectiveClientContext =
    clientContext && isSharedSession && clientContext.location
      ? { ...clientContext, location: undefined }
      : clientContext;
  return { effectiveClientContext, persistedLocation };
}

/**
 * Validates and resolves pre-transaction message text and mobile location context for
 * `conversations.send`, rejecting empty payloads (including location-only turns targeting
 * a brand-new shared session) before any session or run is created.
 */
export function resolveSubmittedPayload(params: {
  rawText: string | undefined;
  hasAttachments: boolean;
  hasContextRefs: boolean;
  attachedLocation: MobileLocationSnapshot | undefined;
  isRetry: boolean;
  isNewSharedSession: boolean;
}): { messageText: string; headingLocation: MobileLocationSnapshot | undefined } {
  if (!params.isRetry && !params.rawText && !params.hasAttachments && !params.hasContextRefs) {
    if (!params.attachedLocation || params.isNewSharedSession) {
      throw new HostError('INVALID_FIELD', { field: 'text' });
    }
  }
  return {
    messageText: resolveDefaultMessageText(params.rawText, params.hasAttachments, params.hasContextRefs),
    headingLocation: params.isNewSharedSession ? undefined : params.attachedLocation,
  };
}

/**
 * Resolves shared-session location isolation, retry message verification, and effective
 * non-empty payload enforcement inside the `conversations.send` transaction.
 */
export function finalizeSessionMobileLocation(params: {
  clientContext: MobileClientContext | null;
  session: Pick<Session, 'visibility'>;
  rawText: string | undefined;
  hasAttachments: boolean;
  hasContextRefs: boolean;
  retryMessageId: unknown;
  retryDeferredInput?: Data;
  isRetry: boolean;
  existingMessages: () => Message[];
}): ResolvedSendMobileLocation {
  const scoped = scopeMobileContextForSession(params.clientContext, params.session);
  const retriedUserMessage = params.isRetry
    ? typeof params.retryMessageId === 'string'
      ? params.existingMessages().find((msg) => msg.id === params.retryMessageId && msg.role === 'user')
      : undefined
    : undefined;
  const isUnmaterializedDeferredRetry =
    params.isRetry && !retriedUserMessage && params.retryDeferredInput?.deferredUserMessage === true;
  if (params.isRetry && !retriedUserMessage && !isUnmaterializedDeferredRetry) {
    throw new HostError('MESSAGE_NOT_FOUND');
  }
  const deferredRetryLocation =
    isUnmaterializedDeferredRetry && params.session.visibility !== 'shared'
      ? (normalizeMobileLocationSnapshot(params.retryDeferredInput?.location) ?? undefined)
      : undefined;
  const effectivePersistedLocation = scoped.persistedLocation ?? deferredRetryLocation;
  assertEffectiveSendPayload({
    rawText: params.rawText,
    hasAttachments: params.hasAttachments,
    hasContextRefs: params.hasContextRefs,
    persistedLocation: effectivePersistedLocation,
    session: params.session,
    retriedUserMessage: retriedUserMessage ?? (deferredRetryLocation ? { location: deferredRetryLocation } : undefined),
  });
  return {
    effectiveClientContext: scoped.effectiveClientContext,
    persistedLocation: effectivePersistedLocation,
  };
}

/**
 * Defense-in-depth read filter stripping persisted `location` from a single shared-session message.
 */
export function stripSharedSessionLocation(session: Pick<Session, 'visibility'>, msg: Message): Message {
  if (session.visibility !== 'shared' || !msg.location) return msg;
  const { location: _stripped, ...rest } = msg;
  return rest;
}

/**
 * Defense-in-depth read filter stripping any persisted `location` from shared-session pages.
 */
export function stripSharedSessionLocations(session: Pick<Session, 'visibility'>, items: Message[]): Message[] {
  if (session.visibility !== 'shared') return items;
  return items.map((msg) => stripSharedSessionLocation(session, msg));
}
