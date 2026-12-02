/**
 * Built-in deferred presentation tool (`offer_mobile_actions`, Phase 2 P1-1).
 *
 * Emits a validated `MobileActionCardBlock` (`kind: 'mobile_actions'`) onto the
 * current BOT assistant turn so the user can trigger safe on-device actions
 * (Maps navigation, write-only calendar event, offline local reminder, or OS share)
 * with one deliberate tap.
 */

import {
  MAX_MOBILE_ACTIONS_PER_CARD,
  MAX_REMINDER_DELAY_MINUTES,
  normalizeMobileActionCard,
  resolveReminderTriggerDate,
  type MobileActionCardBlock,
} from '@tidehand/remote-protocol';
import { z } from 'zod';
import { HostError, type Data, type Execution } from '../../shared/host';
import { id } from './common';
import { defineBuiltinTool, parseToolArguments, type BuiltinToolSpec } from './tool-registry';

const mapsActionSchema = z.strictObject({
  id: z.string().trim().min(1).max(64).optional(),
  kind: z.literal('open_maps'),
  label: z.string().trim().min(1).max(80).describe('Short button label (e.g. "Navigate to cafe").'),
  query: z.string().trim().min(1).max(200).describe('Destination name or address.'),
  latitude: z.number().min(-90).max(90).optional(),
  longitude: z.number().min(-180).max(180).optional(),
});

const calendarActionSchema = z.strictObject({
  id: z.string().trim().min(1).max(64).optional(),
  kind: z.literal('add_calendar_event'),
  label: z.string().trim().min(1).max(80).describe('Short button label (e.g. "Add to Calendar").'),
  title: z.string().trim().min(1).max(140).describe('Calendar event title.'),
  startAt: z.string().trim().min(1).max(64).describe('Event start time in ISO 8601 format.'),
  endAt: z.string().trim().min(1).max(64).describe('Event end time in ISO 8601 format (must be after startAt).'),
  location: z.string().trim().min(1).max(200).optional(),
  notes: z.string().trim().min(1).max(1000).optional(),
});

const reminderActionSchema = z.strictObject({
  id: z.string().trim().min(1).max(64).optional(),
  kind: z.literal('schedule_local_reminder'),
  label: z.string().trim().min(1).max(80).describe('Short button label (e.g. "Remind me in 20m").'),
  title: z.string().trim().min(1).max(140).describe('Reminder notification title.'),
  body: z.string().trim().min(1).max(400).optional(),
  triggerAt: z.string().trim().min(1).max(64).optional().describe('Future ISO 8601 trigger timestamp.'),
  delayMinutes: z
    .number()
    .int()
    .min(1)
    .max(MAX_REMINDER_DELAY_MINUTES)
    .optional()
    .describe('Minutes from now to fire the local phone reminder (1..43200).'),
});

const shareTextActionSchema = z.strictObject({
  id: z.string().trim().min(1).max(64).optional(),
  kind: z.literal('share_text'),
  label: z.string().trim().min(1).max(80).describe('Short button label (e.g. "Share summary").'),
  title: z.string().trim().min(1).max(140).optional(),
  text: z.string().trim().min(1).max(2000).describe('Plain text to share via the system share sheet.'),
});

export const offerMobileActionsSchema = z.strictObject({
  title: z.string().trim().min(1).max(120).describe('Short heading for the action card.'),
  description: z.string().trim().min(1).max(400).optional(),
  actions: z
    .array(
      z.discriminatedUnion('kind', [
        mapsActionSchema,
        calendarActionSchema,
        reminderActionSchema,
        shareTextActionSchema,
      ]),
    )
    .min(1)
    .max(MAX_MOBILE_ACTIONS_PER_CARD)
    .describe('1 to 4 safe user-initiated native actions.'),
});

export const OFFER_MOBILE_ACTIONS_SPEC: BuiltinToolSpec = defineBuiltinTool({
  name: 'offer_mobile_actions',
  domain: 'presentation',
  description:
    'Attach a card with 1-4 one-tap device actions (open Maps navigation, write Calendar event, set offline phone reminder, or share text).',
  guidance:
    'Use offer_mobile_actions when your reply recommends a place to navigate to, proposes a calendar event, suggests a timed phone reminder, or produces copy the user wants to share. Actions only run when the user taps them.',
  searchAlias: 'offer_mobile_actions maps navigation calendar event reminder notification share handoff',
  schema: offerMobileActionsSchema,
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  approvalTier: 'L0_auto',
  exposure: 'deferred',
});

export function compileMobileActionsCard(input: Data, nowMs = Date.now()): MobileActionCardBlock {
  const parsed = parseToolArguments(
    OFFER_MOBILE_ACTIONS_SPEC.name,
    offerMobileActionsSchema,
    input,
    OFFER_MOBILE_ACTIONS_SPEC.inputSchema,
  );
  const block = normalizeMobileActionCard({
    id: `mobile-actions:${id()}`,
    kind: 'mobile_actions',
    title: parsed.title,
    ...(parsed.description ? { description: parsed.description } : {}),
    actions: parsed.actions,
  });
  if (!block) {
    throw new HostError('INVALID_FIELD', {
      field: 'actions',
      reason: 'Each action must include valid coordinates, endAt > startAt, or a valid reminder trigger.',
    });
  }
  for (const action of block.actions) {
    if (action.kind === 'schedule_local_reminder' && !resolveReminderTriggerDate(action, nowMs)) {
      throw new HostError('INVALID_FIELD', {
        field: 'actions',
        reason: 'Reminder triggerAt must be in the future and within 30 days.',
      });
    }
  }
  return block;
}

export function executeOfferMobileActions(deps: { execution: Execution; input: Data; intent: () => void }): Data {
  const { execution, input, intent } = deps;
  if (
    execution.run.request.executor.kind !== 'bot' ||
    execution.run.request.trigger !== 'bot_message' ||
    execution.run.request.origin?.kind === 'channel'
  ) {
    throw new HostError('TOOL_NOT_AVAILABLE', {
      toolName: OFFER_MOBILE_ACTIONS_SPEC.name,
      reason: 'offer_mobile_actions is only available in interactive TideHand Desktop/Mobile BOT conversations.',
    });
  }
  const block = compileMobileActionsCard(input);
  intent();
  execution.recordUiBlock?.(block);
  return {
    ok: true,
    rendered: true,
    blockId: block.id,
    title: block.title,
    actionCount: block.actions.length,
  };
}
