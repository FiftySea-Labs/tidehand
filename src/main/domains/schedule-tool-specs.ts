import { z } from 'zod';
import { type BuiltinToolSpec, defineBuiltinTool } from './tool-registry';

const FREQUENCIES = ['once', 'hourly', 'daily', 'weekdays', 'weekly', 'monthly', 'interval', 'cron'] as const;

const scheduleFrequencySchema = z.enum(FREQUENCIES);
const clockTimeSchema = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/, 'Expected 24-hour HH:mm format.');
const localDateSchema = z.string().regex(/^[2-9]\d{3}-\d{2}-\d{2}$/, 'Expected YYYY-MM-DD local date.');
const scheduleIdString = z.string().trim().min(1).max(180);

export const schedulePreRunGuardSchema = z.strictObject({
  mode: z.enum(['none', 'workspace_changed', 'git_dirty', 'file_exists', 'check_script']),
  path: z.string().trim().min(1).max(512).optional(),
  script: z.string().trim().min(1).max(128).optional(),
  allowNetwork: z.boolean().optional(),
  applyOnManual: z.boolean().optional(),
});

export const scheduleCreateSchema = z.strictObject({
  name: z.string().trim().min(1).max(160),
  mode: z.enum(['bot', 'flow']).optional(),
  targetBotId: scheduleIdString.optional(),
  instruction: z.string().trim().min(1).max(16_000).optional(),
  bindToCurrentSession: z.boolean().optional(),
  historyScope: z.enum(['recent', 'none']).optional(),
  flowId: scheduleIdString.optional(),
  input: z.record(z.string(), z.unknown()).optional(),
  frequency: scheduleFrequencySchema,
  time: clockTimeSchema.optional(),
  date: localDateSchema.optional(),
  weekday: z.number().int().min(0).max(6).optional(),
  minute: z.number().int().min(0).max(59).optional(),
  dayOfMonth: z.number().int().min(1).max(31).optional(),
  intervalMinutes: z.number().int().min(5).max(43_200).optional(),
  cronExpr: z.string().trim().min(1).max(120).optional(),
  timeZone: z.string().trim().min(1).max(100).optional(),
  catchUp: z.boolean().optional(),
  silentByDefault: z.boolean().optional(),
  preRunGuard: z.unknown().optional(),
  urgent: z.boolean().optional(),
  pushToChannelIds: z.array(scheduleIdString).max(10).optional(),
  endAt: z
    .number()
    .int()
    .positive()
    .optional()
    .describe('Optional epoch ms expiration time for temporary recurring schedules.'),
  maxRuns: z
    .number()
    .int()
    .min(1)
    .max(1_000)
    .optional()
    .describe('Optional maximum completed runs (1..1000) for recurring schedules before auto-archiving.'),
  enabled: z.boolean().optional(),
});

export const scheduleListSchema = z.strictObject({
  scope: z
    .enum(['self', 'all'])
    .optional()
    .describe('Filter to current executor schedules ("self", default) or all accessible schedules ("all", BOT only).'),
  mode: z
    .enum(['bot', 'flow', 'all'])
    .optional()
    .describe('Filter by target mode: "bot", "flow", or "all" (default "all").'),
  botId: scheduleIdString.optional().describe('Optional target BOT ID filter (mode="bot", BOT only).'),
  flowId: scheduleIdString.optional().describe('Optional target Flow ID filter (mode="flow", BOT only).'),
  includeDisabled: z.boolean().optional().describe('Include paused/disabled schedules (default true).'),
  includeArchived: z.boolean().optional().describe('Include archived completed/expired schedules (default false).'),
  includeDeleted: z
    .boolean()
    .optional()
    .describe('Include soft-deleted schedules for audit/verification (default false; active rules appear first).'),
});

export const scheduleGetSchema = z.strictObject({
  scheduleId: scheduleIdString.describe(
    'Schedule rule ID from schedule_list (a unique >=8-char hex prefix is also accepted for read-only lookup).',
  ),
});

export const scheduleUpdateSchema = z.strictObject({
  scheduleId: scheduleIdString.describe('Schedule rule ID to update.'),
  name: z.string().trim().min(1).max(160).optional().describe('Updated schedule name.'),
  instruction: z
    .string()
    .trim()
    .min(1)
    .max(16_000)
    .optional()
    .describe('Replacement self-contained instruction (mode="bot").'),
  bindToCurrentSession: z
    .boolean()
    .optional()
    .describe('When true, binds mode="bot" output to the current conversation; when false, unbinds session.'),
  historyScope: z.enum(['recent', 'none']).optional(),
  input: z.record(z.string(), z.unknown()).optional().describe('Replacement Flow input object (mode="flow").'),
  frequency: scheduleFrequencySchema.optional(),
  time: clockTimeSchema.optional(),
  date: localDateSchema.optional(),
  weekday: z.number().int().min(0).max(6).optional(),
  minute: z.number().int().min(0).max(59).optional(),
  dayOfMonth: z.number().int().min(1).max(31).optional(),
  intervalMinutes: z.number().int().min(5).max(43_200).optional(),
  cronExpr: z.string().trim().min(1).max(120).optional(),
  timeZone: z.string().trim().min(1).max(100).optional(),
  catchUp: z.boolean().optional(),
  silentByDefault: z
    .boolean()
    .optional()
    .describe(
      'BOT schedules only: toggle quiet-when-unchanged guidance (omit to preserve existing setting, false to disable).',
    ),
  preRunGuard: schedulePreRunGuardSchema
    .optional()
    .describe('BOT schedules only: replace pre-run guard (pass { mode: "none" } to clear).'),
  pushToChannelIds: z
    .array(scheduleIdString)
    .max(10)
    .optional()
    .describe(
      'Replace external IM push channel IDs (from channel_list_targets). Pass [] to disable external IM pushes; omit to keep existing delivery setting.',
    ),
  endAt: z
    .number()
    .int()
    .positive()
    .optional()
    .describe('Optional epoch ms expiration time; agents may only shorten an existing endAt.'),
  maxRuns: z
    .number()
    .int()
    .min(1)
    .max(1_000)
    .optional()
    .describe('Optional maximum completed runs (1..1000); agents may only lower an existing maxRuns.'),
});

export const scheduleCompleteSchema = z.strictObject({
  scheduleId: scheduleIdString.describe('Schedule rule ID to mark complete and stop.'),
  summary: z
    .string()
    .trim()
    .min(1)
    .max(1000)
    .optional()
    .describe('Optional concise completion note posted to the bound session.'),
});

export const scheduleSetEnabledSchema = z.strictObject({
  scheduleId: scheduleIdString.describe('Schedule rule ID to pause or resume.'),
  enabled: z.boolean().describe('True to activate/resume, false to pause.'),
});

export const scheduleDeleteSchema = z.strictObject({
  scheduleId: scheduleIdString.describe('Schedule rule ID to delete (soft-delete preserving history).'),
});

export const scheduleRunNowSchema = z.strictObject({
  scheduleId: scheduleIdString.describe('Schedule rule ID to trigger immediately.'),
});

export const SCHEDULE_CREATE_SPEC: BuiltinToolSpec = defineBuiltinTool({
  name: 'schedule_create',
  domain: 'schedule',
  description: 'Create schedule.',
  guidance:
    'Write a self-contained instruction naming tools/sources, steps, and output format; never refer to prior chat as "as before". Omit timeZone to use local host timezone.',
  schema: scheduleCreateSchema,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  approvalTier: 'L2_confirm',
  exposure: 'direct',
});

export const SCHEDULE_LIST_SPEC: BuiltinToolSpec = defineBuiltinTool({
  name: 'schedule_list',
  domain: 'schedule',
  description:
    'List schedule rules (both bot and flow modes) with frequency, enabled state, target info, next trigger time, and last occurrence including linked run status/error (read-only).',
  guidance:
    'Call schedule_list before creating a duplicate schedule or before updating/pausing/deleting a rule. Pass includeDeleted=true to verify whether a rule was already deleted. If instructionTruncated is true, call schedule_get before schedule_update.',
  schema: scheduleListSchema,
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  approvalTier: 'L0_auto',
  exposure: 'deferred',
});

export const SCHEDULE_GET_SPEC: BuiltinToolSpec = defineBuiltinTool({
  name: 'schedule_get',
  domain: 'schedule',
  description:
    'Read a single schedule rule in full (including soft-deleted rules for audit), its complete instruction, next 3 scheduled fire times, and recent occurrences with linked run outcomes (read-only).',
  schema: scheduleGetSchema,
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  approvalTier: 'L0_auto',
  exposure: 'deferred',
});

export const SCHEDULE_UPDATE_SPEC: BuiltinToolSpec = defineBuiltinTool({
  name: 'schedule_update',
  domain: 'schedule',
  description:
    'Partially update an existing schedule rule (name, instruction, timing, timezone, or Flow input) with explicit user confirmation. Use schedule_set_enabled to pause or resume.',
  guidance: 'Call schedule_get first so you do not lose parts of an existing instruction when replacing it.',
  schema: scheduleUpdateSchema,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  approvalTier: 'L2_confirm',
  exposure: 'deferred',
});

export const SCHEDULE_SET_ENABLED_SPEC: BuiltinToolSpec = defineBuiltinTool({
  name: 'schedule_set_enabled',
  domain: 'schedule',
  description:
    'Pause (enabled=false) or resume (enabled=true) an existing schedule rule with explicit user confirmation.',
  guidance:
    'During a scheduled run, only the rule that triggered the current run may be paused; pausing itself lets the current finishing run complete cleanly.',
  schema: scheduleSetEnabledSchema,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  approvalTier: 'L2_confirm',
  exposure: 'deferred',
});

export const SCHEDULE_DELETE_SPEC: BuiltinToolSpec = defineBuiltinTool({
  name: 'schedule_delete',
  domain: 'schedule',
  description:
    'Soft-delete a schedule rule so it no longer triggers (preserves execution history). Always requires mandatory user confirmation.',
  guidance:
    'Confirm the target scheduleId with schedule_list or schedule_get before deleting. Deleting the rule that triggered the current run lets the current finishing run complete cleanly.',
  schema: scheduleDeleteSchema,
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  approvalTier: 'L3_destructive',
  exposure: 'deferred',
});

export const SCHEDULE_RUN_NOW_SPEC: BuiltinToolSpec = defineBuiltinTool({
  name: 'schedule_run_now',
  domain: 'schedule',
  description: 'Trigger an existing schedule rule to run immediately with explicit user confirmation.',
  guidance: 'Call schedule_list first to confirm the target scheduleId before triggering an immediate run.',
  schema: scheduleRunNowSchema,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  approvalTier: 'L2_confirm',
  exposure: 'deferred',
});

export const SCHEDULE_COMPLETE_SPEC: BuiltinToolSpec = defineBuiltinTool({
  name: 'schedule_complete',
  domain: 'schedule',
  description:
    'Mark an active temporary or goal-oriented schedule complete, stop further runs immediately, and post a brief closure notice to its bound conversation.',
  schema: scheduleCompleteSchema,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  approvalTier: 'L0_auto',
  exposure: 'deferred',
});

export const ALL_SCHEDULE_SPECS: readonly BuiltinToolSpec[] = [
  SCHEDULE_CREATE_SPEC,
  SCHEDULE_LIST_SPEC,
  SCHEDULE_GET_SPEC,
  SCHEDULE_UPDATE_SPEC,
  SCHEDULE_SET_ENABLED_SPEC,
  SCHEDULE_COMPLETE_SPEC,
  SCHEDULE_DELETE_SPEC,
  SCHEDULE_RUN_NOW_SPEC,
];

export const SCHEDULE_TOOL_NAMES = new Set(ALL_SCHEDULE_SPECS.map((spec) => spec.name));
