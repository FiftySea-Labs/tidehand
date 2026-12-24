import { z } from 'zod';
import { HostError, type Data } from '../../../shared/host';
import type {
  SubagentContextMode,
  SubagentEffortTier,
  SubagentExecutionMode,
  SubagentIsolationMode,
  SubagentModelTier,
  SubagentPreset,
  SubagentToolProfile,
} from '../../../shared/subagents';
import type { ModelRuntimeKind } from '../../../shared/runtime-descriptors';
import { MAX_HANDOFF_FILES } from '../delegation-artifacts';
import { defineBuiltinTool, type BuiltinToolSpec } from '../tool-registry';
import { isReadOnlyToolProfile, resolveDefaultMaxSteps, SUBAGENT_PRESETS } from './presets';

export const MAX_SUBAGENT_BATCH = 6;
export const MAX_SUBAGENT_STEPS = 30;
export const DEFAULT_SUBAGENT_MAX_OUTPUT_CHARS = 4_000;
export const MAX_SUBAGENT_OUTPUT_CHARS = 16_000;
export const MAX_SUBAGENT_BATCH_OUTPUT_CHARS = 24_000;
export const DEFAULT_SYNC_TIMEOUT_SECONDS = 180;
export const DEFAULT_ASYNC_TIMEOUT_SECONDS = 600;
export const MAX_SUBAGENT_TIMEOUT_SECONDS = 1_800;

const trimmedText = (max: number, desc?: string) =>
  desc ? z.string().trim().min(1).max(max).describe(desc) : z.string().trim().min(1).max(max);

export const subagentPresetSchema = z.enum(['researcher', 'reviewer', 'planner', 'worker']);

export const subagentToolProfileSchema = z.enum([
  'none',
  'web_only',
  'workspace_read',
  'research',
  'workspace_write',
  'inherit',
]);

export const subagentContextModeSchema = z.enum(['fresh', 'parent_summary']);
export const subagentModelTierSchema = z.enum(['subagent_default', 'fast', 'inherit']);
export const subagentEffortSchema = z.enum(['low', 'medium', 'high']);
export const subagentHarnessSchema = z.enum(['pi', 'claude', 'codex', 'opencode', 'antigravity', 'acp-plugin']);
export const subagentIsolationSchema = z.enum(['auto', 'inherit', 'worktree']);

export const singleSubagentSpecSchema = z.strictObject({
  preset: subagentPresetSchema
    .optional()
    .describe('Optional built-in specialist preset (researcher, reviewer, planner, worker).'),
  role: trimmedText(48, 'Short display role name for this ephemeral specialist, e.g. "Security Auditor".').optional(),
  instructions: trimmedText(
    8_000,
    'Focused system instructions or persona for this ephemeral subagent (supplements or replaces preset guidance).',
  ).optional(),
  task: trimmedText(24_000, 'Self-contained task prompt and expected output format.'),
  toolProfile: subagentToolProfileSchema
    .optional()
    .describe(
      'Tool ceiling: none (no tools), web_only, workspace_read, research (default for ad-hoc), workspace_write, or inherit.',
    ),
  allowedTools: z
    .array(trimmedText(80))
    .min(1)
    .max(32)
    .optional()
    .describe('Optional tool allowlist intersecting toolProfile (cannot widen beyond parent or profile).'),
  disallowedTools: z
    .array(trimmedText(80))
    .min(1)
    .max(32)
    .optional()
    .describe('Optional tool denylist stripped after allowlist.'),
  contextMode: subagentContextModeSchema
    .optional()
    .describe('fresh (default clean context) or parent_summary (bounded sanitized excerpt of recent parent turns).'),
  includeWorkspaceDocs: z
    .boolean()
    .optional()
    .describe(
      'Include workspace AGENTS.md instructions (defaults to true for reviewer/planner/worker, false otherwise).',
    ),
  attachmentPaths: z
    .array(trimmedText(1024))
    .min(1)
    .max(MAX_HANDOFF_FILES)
    .optional()
    .describe('Optional workspace-relative or authorized file paths handed off read-only (max 10 files, <= 50 MiB).'),
  modelTier: subagentModelTierSchema
    .optional()
    .describe(
      'subagent_default (Settings Subagent slot, default), fast (Auxiliary lightweight slot), or inherit (parent model).',
    ),
  harness: subagentHarnessSchema
    .optional()
    .describe(
      'Optional explicit host runtime/harness for heterogeneous delegation (e.g. "claude", "codex", "antigravity", "pi").',
    ),
  model: trimmedText(
    160,
    'Optional explicit model ID or "connectionId:modelId" selector from available host targets.',
  ).optional(),
  routeId: trimmedText(80, 'Optional configured model route ID on this host.').optional(),
  isolation: subagentIsolationSchema
    .optional()
    .describe('Workspace isolation preference: auto (default), inherit (shared workspace), or worktree.'),
  baseRef: trimmedText(120, 'Optional Git base ref when worktree isolation is active (defaults to HEAD).').optional(),
  expectedDeliverables: z
    .array(trimmedText(260))
    .min(1)
    .max(12)
    .optional()
    .describe('Optional expected workspace file paths verified deterministically before settling.'),
  effort: subagentEffortSchema.optional().describe('Optional reasoning effort override (low, medium, high).'),
  maxSteps: z
    .number()
    .int()
    .min(1)
    .max(MAX_SUBAGENT_STEPS)
    .optional()
    .describe('Max tool-call steps before forcing wrap-up synthesis (default 2..16 by profile, max 30).'),
  maxOutputChars: z
    .number()
    .int()
    .min(500)
    .max(MAX_SUBAGENT_OUTPUT_CHARS)
    .optional()
    .describe('Max output characters returned for this subagent (default 4000, max 16000).'),
  timeoutSeconds: z
    .number()
    .int()
    .min(15)
    .max(MAX_SUBAGENT_TIMEOUT_SECONDS)
    .optional()
    .describe('Hard execution timeout in seconds (default 180 sync / 600 async, max 1800).'),
});

export const runSubagentSchema = z.strictObject({
  preset: subagentPresetSchema.optional(),
  role: trimmedText(48).optional(),
  instructions: trimmedText(8_000).optional(),
  task: trimmedText(24_000).optional(),
  toolProfile: subagentToolProfileSchema.optional(),
  allowedTools: z.array(trimmedText(80)).min(1).max(32).optional(),
  disallowedTools: z.array(trimmedText(80)).min(1).max(32).optional(),
  contextMode: subagentContextModeSchema.optional(),
  includeWorkspaceDocs: z.boolean().optional(),
  attachmentPaths: z.array(trimmedText(1024)).min(1).max(MAX_HANDOFF_FILES).optional(),
  modelTier: subagentModelTierSchema.optional(),
  harness: subagentHarnessSchema.optional(),
  model: trimmedText(160).optional(),
  routeId: trimmedText(80).optional(),
  isolation: subagentIsolationSchema.optional(),
  baseRef: trimmedText(120).optional(),
  expectedDeliverables: z.array(trimmedText(260)).min(1).max(12).optional(),
  effort: subagentEffortSchema.optional(),
  maxSteps: z.number().int().min(1).max(MAX_SUBAGENT_STEPS).optional(),
  maxOutputChars: z.number().int().min(500).max(MAX_SUBAGENT_OUTPUT_CHARS).optional(),
  timeoutSeconds: z.number().int().min(15).max(MAX_SUBAGENT_TIMEOUT_SECONDS).optional(),
  tasks: z
    .array(singleSubagentSpecSchema)
    .min(1)
    .max(MAX_SUBAGENT_BATCH)
    .optional()
    .describe(
      'Parallel fan-out list of 1..6 independent ephemeral subagents (mutually exclusive with top-level task).',
    ),
  mode: z
    .enum(['sync', 'async'])
    .optional()
    .describe('sync (default: wait and return aggregated results in this turn) or async (background with wakeup).'),
  notifyOnComplete: z
    .boolean()
    .optional()
    .describe('Async mode only: wake this conversation automatically when finished (default true).'),
});

export const RUN_SUBAGENT_SPEC: BuiltinToolSpec = defineBuiltinTool({
  name: 'run_subagent',
  domain: 'flow_bot',
  exposure: 'deferred',
  description:
    'Run one or more ephemeral specialist subagents with custom role, focused instructions, optional heterogeneous host harness/model routing, and narrowed tool subset. Runs in isolated context without creating persistent BOTs or chat sessions, returning verified results in this turn (mode="sync", default) or in the background (mode="async").',
  guidance:
    'Handle single tightly coupled tasks directly in this conversation to avoid delegation overhead. Use run_subagent when you need parallel independent work, heterogeneous model/harness strengths (specify harness/model from available host targets only when configured), or temporary specialist perspectives with tight tool boundaries. Clarify ambiguous high-impact goals before fanning out multiple write subagents. Prefer tasks[] for parallel independent angles. Use start_side_task instead only when you want a resumable background copy of yourself, and delegate_to_bot / create_bot for persistent specialist BOTs.',
  searchAlias:
    'run_subagent spawn_subagent subagent ephemeral agent specialist parallel fanout reviewer researcher planner worker',
  schema: runSubagentSchema,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  approvalTier: 'L0_auto',
  maxInputChars: 96_000,
});

export interface NormalizedSubagentTask {
  readonly index: number;
  readonly preset?: SubagentPreset;
  readonly role: string;
  readonly instructions?: string;
  readonly task: string;
  readonly toolProfile: SubagentToolProfile;
  readonly allowedTools?: string[];
  readonly disallowedTools?: string[];
  readonly contextMode: SubagentContextMode;
  readonly includeWorkspaceDocs: boolean;
  readonly attachmentPaths?: string[];
  readonly modelTier: SubagentModelTier;
  readonly harness?: ModelRuntimeKind;
  readonly model?: string;
  readonly routeId?: string;
  readonly isolation: SubagentIsolationMode;
  readonly baseRef?: string;
  readonly expectedDeliverables?: string[];
  readonly effort?: SubagentEffortTier;
  readonly maxSteps: number;
  readonly maxOutputChars: number;
  readonly timeoutSeconds: number;
}

export interface NormalizedRunSubagentRequest {
  readonly mode: SubagentExecutionMode;
  readonly notifyOnComplete: boolean;
  readonly tasks: NormalizedSubagentTask[];
}

function normalizeSingleSpec(
  raw: z.infer<typeof singleSubagentSpecSchema>,
  index: number,
  mode: SubagentExecutionMode,
): NormalizedSubagentTask {
  const presetDef = raw.preset ? SUBAGENT_PRESETS[raw.preset] : undefined;
  const role = raw.role?.trim() || presetDef?.defaultRole;
  if (!role) {
    throw new HostError('INVALID_FIELD', {
      field: 'role',
      reason: 'Provide either preset or role for each subagent.',
    });
  }
  const toolProfile: SubagentToolProfile = raw.toolProfile ?? presetDef?.defaultToolProfile ?? 'research';
  const includeWorkspaceDocs = raw.includeWorkspaceDocs ?? presetDef?.defaultIncludeWorkspaceDocs ?? false;
  const maxSteps = raw.maxSteps ?? resolveDefaultMaxSteps(toolProfile, raw.preset);
  const maxOutputChars = raw.maxOutputChars ?? DEFAULT_SUBAGENT_MAX_OUTPUT_CHARS;
  const defaultTimeout = mode === 'async' ? DEFAULT_ASYNC_TIMEOUT_SECONDS : DEFAULT_SYNC_TIMEOUT_SECONDS;
  const timeoutSeconds = raw.timeoutSeconds ?? defaultTimeout;
  const dedupeList = (items?: string[]) =>
    items?.length ? [...new Set(items.map((v) => v.trim()).filter(Boolean))] : undefined;
  return {
    index,
    ...(raw.preset ? { preset: raw.preset } : {}),
    role,
    ...(raw.instructions ? { instructions: raw.instructions } : {}),
    task: raw.task,
    toolProfile,
    ...(dedupeList(raw.allowedTools) ? { allowedTools: dedupeList(raw.allowedTools) } : {}),
    ...(dedupeList(raw.disallowedTools) ? { disallowedTools: dedupeList(raw.disallowedTools) } : {}),
    contextMode: raw.contextMode ?? 'fresh',
    includeWorkspaceDocs,
    ...(raw.attachmentPaths?.length ? { attachmentPaths: raw.attachmentPaths } : {}),
    modelTier: raw.modelTier ?? 'subagent_default',
    ...(raw.harness ? { harness: raw.harness } : {}),
    ...(raw.model ? { model: raw.model } : {}),
    ...(raw.routeId ? { routeId: raw.routeId } : {}),
    isolation: raw.isolation ?? 'auto',
    ...(raw.baseRef ? { baseRef: raw.baseRef } : {}),
    ...(dedupeList(raw.expectedDeliverables) ? { expectedDeliverables: dedupeList(raw.expectedDeliverables) } : {}),
    ...(raw.effort ? { effort: raw.effort } : {}),
    maxSteps,
    maxOutputChars,
    timeoutSeconds,
  };
}

export function normalizeRunSubagentInput(parsed: z.infer<typeof runSubagentSchema>): NormalizedRunSubagentRequest {
  const mode: SubagentExecutionMode = parsed.mode ?? 'sync';
  const notifyOnComplete = parsed.notifyOnComplete !== false;
  const hasBatch = Array.isArray(parsed.tasks) && parsed.tasks.length > 0;
  const hasSingle = typeof parsed.task === 'string' && parsed.task.length > 0;

  if (hasBatch && hasSingle) {
    throw new HostError('INVALID_FIELD', {
      field: 'tasks',
      reason: 'Specify either top-level task or tasks[], not both.',
    });
  }
  if (!hasBatch && !hasSingle) {
    throw new HostError('INVALID_FIELD', {
      field: 'task',
      reason: 'Provide task (for a single subagent) or tasks[] (for parallel fan-out).',
    });
  }
  const rawList = hasBatch
    ? parsed.tasks!
    : [
        {
          preset: parsed.preset,
          role: parsed.role,
          instructions: parsed.instructions,
          task: parsed.task!,
          toolProfile: parsed.toolProfile,
          allowedTools: parsed.allowedTools,
          disallowedTools: parsed.disallowedTools,
          contextMode: parsed.contextMode,
          includeWorkspaceDocs: parsed.includeWorkspaceDocs,
          attachmentPaths: parsed.attachmentPaths,
          modelTier: parsed.modelTier,
          harness: parsed.harness,
          model: parsed.model,
          routeId: parsed.routeId,
          isolation: parsed.isolation,
          baseRef: parsed.baseRef,
          expectedDeliverables: parsed.expectedDeliverables,
          effort: parsed.effort,
          maxSteps: parsed.maxSteps,
          maxOutputChars: parsed.maxOutputChars,
          timeoutSeconds: parsed.timeoutSeconds,
        },
      ];
  return {
    mode,
    notifyOnComplete,
    tasks: rawList.map((item, idx) => normalizeSingleSpec(item, idx, mode)),
  };
}

/**
 * Checks whether a raw `run_subagent` tool payload requests strictly read-only
 * subagents (safe to execute while the parent conversation is in Plan Mode).
 */
export function isRunSubagentPayloadReadOnly(input: Data | undefined): boolean {
  if (!input || typeof input !== 'object') return false;
  const checkEntry = (entry: unknown): boolean => {
    if (!entry || typeof entry !== 'object') return false;
    const rec = entry as Record<string, unknown>;
    const rawProfile = typeof rec.toolProfile === 'string' ? rec.toolProfile : undefined;
    const rawPreset = typeof rec.preset === 'string' ? rec.preset : undefined;
    if (rawProfile) {
      return isReadOnlyToolProfile(rawProfile as SubagentToolProfile);
    }
    if (rawPreset && rawPreset in SUBAGENT_PRESETS) {
      return isReadOnlyToolProfile(SUBAGENT_PRESETS[rawPreset as SubagentPreset].defaultToolProfile);
    }
    // Ad-hoc without explicit toolProfile defaults to 'research' (read-only).
    return true;
  };
  if (Array.isArray(input.tasks) && input.tasks.length > 0) {
    return input.tasks.every(checkEntry);
  }
  return checkEntry(input);
}
