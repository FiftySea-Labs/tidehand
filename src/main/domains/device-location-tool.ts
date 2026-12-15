/**
 * Interactive device location request tool (`request_user_location`) and
 * ephemeral per-run mobile client context store.
 *
 * Security & privacy invariants:
 * - Only available in interactive 1:1 private BOT conversations. Never allowed
 *   in group chats, external IM channels, shared sessions, or schedules.
 * - City-level snapshots physically strip GPS coordinates before leaving the
 *   phone and on the gateway.
 * - Interactive `request_user_location` attention cards remain `ephemeralPrivacy`
 *   and `requesterOnly` so answers are redacted in `attention_responses` and
 *   audit logs never store raw coordinates or place names.
 * - User-attached locations on private 1:1 messages may be persisted on the
 *   user message for cross-device history attribution and tap-to-open Maps
 *   navigation, while shared sessions strip location unconditionally.
 * - If the current turn already includes an attached mobile location that meets
 *   the requested precision, the tool short-circuits without prompting again.
 */

import {
  decodeLocationAttentionAnswer,
  DEVICE_LOCATION_REQUEST_TYPE,
  locationPrecisionSatisfies,
  normalizeMobileLocationSnapshot,
  type MobileClientContext,
  type MobileLocationPrecision,
  type MobileLocationSnapshot,
} from '@tidehand/remote-protocol';
import { z } from 'zod';
import { HostError, type Data, type Execution, type Item, type Store } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { defineBuiltinTool, parseToolArguments, type BuiltinToolSpec } from './tool-registry';

const MAX_EPHEMERAL_CONTEXTS = 512;

export const LOCATION_PRIVACY_NOTE =
  'Use this location only for the current turn. Do not repeat raw coordinates unless the user asks, and never write them to memory, files, or external messages.';

const ephemeralRunClientContexts = new Map<string, MobileClientContext>();

export function setEphemeralRunClientContext(runId: string, context: MobileClientContext): void {
  if (ephemeralRunClientContexts.size >= MAX_EPHEMERAL_CONTEXTS) {
    const oldest = ephemeralRunClientContexts.keys().next().value;
    if (oldest) ephemeralRunClientContexts.delete(oldest);
  }
  ephemeralRunClientContexts.set(runId, context);
}

export function getEphemeralRunClientContext(runId: string): MobileClientContext | undefined {
  return ephemeralRunClientContexts.get(runId);
}

export function clearEphemeralRunClientContext(runId: string): void {
  ephemeralRunClientContexts.delete(runId);
}

/**
 * Formats a single `<turn-context>` line describing a user-attached location.
 */
export function formatLocationTurnContextLine(loc: MobileLocationSnapshot): string {
  if (loc.precision === 'precise' && loc.latitude !== undefined && loc.longitude !== undefined) {
    const accuracyPart = typeof loc.accuracyMeters === 'number' ? `, accuracyMeters=${loc.accuracyMeters}` : '';
    return `User-attached location (precise): label="${loc.label}", latitude=${loc.latitude}, longitude=${loc.longitude}${accuracyPart}, capturedAt=${loc.capturedAt}. ${LOCATION_PRIVACY_NOTE}`;
  }
  return `User-attached location (city-level): label="${loc.label}", capturedAt=${loc.capturedAt}. ${LOCATION_PRIVACY_NOTE}`;
}

/**
 * Formats a concise structured annotation appended when a user answers a pending
 * `ask_user` prompt while attaching a mobile location.
 */
export function formatLocationDirectReplyAnnotation(loc: MobileLocationSnapshot): string {
  if (loc.precision === 'precise' && loc.latitude !== undefined && loc.longitude !== undefined) {
    const accuracyPart = typeof loc.accuracyMeters === 'number' ? `, accuracyMeters=${loc.accuracyMeters}` : '';
    return `[User-attached location (precise): label="${loc.label}", latitude=${loc.latitude}, longitude=${loc.longitude}${accuracyPart}, capturedAt=${loc.capturedAt}. ${LOCATION_PRIVACY_NOTE}]`;
  }
  return `[User-attached location (city-level): label="${loc.label}", capturedAt=${loc.capturedAt}. ${LOCATION_PRIVACY_NOTE}]`;
}

/**
 * Formats an ephemeral `<turn-context>` snippet describing mobile client
 * environment metadata and any user-attached location for the active turn.
 */
export function formatMobileTurnContextLines(context: MobileClientContext): string[] {
  const lines: string[] = [
    `Mobile client context (current turn only): platform=${context.platform}, timezone=${context.timezone}, locale=${context.locale}.`,
  ];
  if (context.location) {
    lines.push(formatLocationTurnContextLine(context.location));
  } else {
    lines.push(
      'If answering requires where the user physically is (nearby places, local weather, transit), use request_user_location.',
    );
  }
  lines.push(
    'When recommending places, calendar events, timed phone reminders, or shareable copy, you may call offer_mobile_actions for one-tap device actions.',
  );
  return lines;
}

export const requestUserLocationSchema = z.strictObject({
  reason: z
    .string()
    .trim()
    .min(1)
    .max(160)
    .describe('Concise user-facing explanation of why their location is needed for this request.'),
  preferredPrecision: z
    .enum(['city', 'precise'])
    .optional()
    .describe(
      'Preferred granularity: "city" (default, privacy-preserving) or "precise" (walking distance/navigation).',
    ),
});

export const REQUEST_USER_LOCATION_SPEC: BuiltinToolSpec = defineBuiltinTool({
  name: 'request_user_location',
  domain: 'presentation',
  description:
    "Ask the user for their current location when answering requires where they are (e.g. nearby places, local weather, transit). The host computer's location is not theirs. Only in private 1:1 chats.",
  guidance:
    'Call request_user_location only when the user request actually depends on their physical location and no sufficient location was already attached to this turn. Prefer preferredPrecision="city" unless street-level or walking-distance proximity is required. Never persist returned coordinates to memory or files.',
  searchAlias: 'request_user_location geolocation gps nearby weather route local city address',
  schema: requestUserLocationSchema,
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  approvalTier: 'L0_auto',
  exposure: 'deferred',
});

export async function executeRequestUserLocation(deps: {
  store: Store;
  execution: Execution;
  input: Data;
  intent: () => void;
}): Promise<Data> {
  const { store, execution, input, intent } = deps;
  const run = execution.run;
  const isGroupChannel = run.request.origin?.kind === 'channel' && run.request.origin?.chatType === 'group';
  const isExternalChannel = run.request.origin?.kind === 'channel';
  const isNativeGroupChat = run.request.trigger === 'group_message' || run.request.origin?.isGroupChat === true;

  if (
    run.request.executor.kind !== 'bot' ||
    run.request.trigger !== 'bot_message' ||
    isExternalChannel ||
    isGroupChannel ||
    isNativeGroupChat
  ) {
    throw new HostError('TOOL_NOT_AVAILABLE', {
      toolName: REQUEST_USER_LOCATION_SPEC.name,
      reason: 'request_user_location is only available in interactive private 1:1 BOT conversations.',
    });
  }

  const sessionId = typeof run.request.target?.sessionId === 'string' ? run.request.target.sessionId : '';
  const session = sessionId
    ? store.get<Item & { visibility?: 'private' | 'shared' }>(STORE_TABLES.bot_sessions, sessionId)
    : undefined;
  if (session?.visibility === 'shared') {
    throw new HostError('TOOL_NOT_AVAILABLE', {
      toolName: REQUEST_USER_LOCATION_SPEC.name,
      reason: 'request_user_location is disabled in shared conversations to protect personal privacy.',
    });
  }

  const parsed = parseToolArguments(
    REQUEST_USER_LOCATION_SPEC.name,
    requestUserLocationSchema,
    input,
    REQUEST_USER_LOCATION_SPEC.inputSchema,
  );
  const preferredPrecision: MobileLocationPrecision = parsed.preferredPrecision ?? 'city';

  // Short-circuit when the current turn (or retried private user message) already attached a satisfying location.
  const messageId = typeof run.request.input?.messageId === 'string' ? run.request.input.messageId : '';
  const storedMessage = messageId
    ? store.get<Item & { botId?: unknown; sessionId?: unknown; location?: unknown }>(STORE_TABLES.messages, messageId)
    : undefined;
  const persistedMessageLocation =
    storedMessage && storedMessage.sessionId === sessionId && storedMessage.botId === run.request.executor.id
      ? normalizeMobileLocationSnapshot(storedMessage.location)
      : null;
  const attached = getEphemeralRunClientContext(run.id)?.location ?? persistedMessageLocation ?? undefined;
  if (attached && locationPrecisionSatisfies(attached.precision, preferredPrecision)) {
    return {
      status: 'shared',
      source: 'attached',
      ...attached,
      privacyNote: LOCATION_PRIVACY_NOTE,
    };
  }

  intent();
  const response = await execution.ask('input', {
    type: DEVICE_LOCATION_REQUEST_TYPE,
    toolName: REQUEST_USER_LOCATION_SPEC.name,
    toolLabel: 'Location requested',
    reason: parsed.reason,
    question: parsed.reason,
    preferredPrecision,
    ephemeralPrivacy: true,
    requesterOnly: true,
    ...(typeof run.request.executor.id === 'string' ? { botId: run.request.executor.id } : {}),
    ...(sessionId ? { sessionId } : {}),
  });

  if (response.decision !== 'allow') {
    return {
      status: 'declined',
      next: 'Do not ask for location again in this turn. Ask the user for a city or place in your reply if still needed.',
    };
  }

  const rawAnswer = typeof response.answer === 'string' ? response.answer.trim() : '';
  if (!rawAnswer) {
    return {
      status: 'declined',
      next: 'Do not ask for location again in this turn. Ask the user for a city or place in your reply if still needed.',
    };
  }

  const decoded = decodeLocationAttentionAnswer(rawAnswer);
  if (decoded) {
    return {
      status: 'shared',
      source: 'device',
      ...decoded,
      privacyNote: LOCATION_PRIVACY_NOTE,
    };
  }

  // Graceful Desktop / fallback text answer (e.g. user typed a city or district name).
  return {
    status: 'shared',
    source: 'manual',
    precision: 'city',
    label: rawAnswer.slice(0, 160),
    privacyNote: LOCATION_PRIVACY_NOTE,
  };
}
