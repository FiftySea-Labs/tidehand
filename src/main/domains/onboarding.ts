import { AVATAR_TONE_IDS, avatarPresets } from '@tidehand/avatar-kit';
import { localePromptLabel, normalizeLocale, translateForShared, type SupportedLocale } from '@tidehand/i18n';
import { z } from 'zod';
import {
  HostError,
  type Data,
  type Execution,
  type Handlers,
  type Item,
  type Models,
  type PromptMessage,
  type Store,
} from '../../shared/host';
import { localizeBotTemplates } from '../../shared/bot-templates';
import {
  buildHeuristicBlueprint,
  type OnboardingBlueprint,
  type OnboardingCommitResult,
  type OnboardingEntityKind,
  type OnboardingPlanResult,
  type OnboardingReadinessSnapshot,
} from '../../shared/onboarding';
import { buildModelReadinessSummary } from '../models/cold-start-probe';
import type { ColdStartProbeResult } from '../models/cold-start-probe';
import { id, optionalText, text } from './common';
import type { createControlActions } from './control-actions';
import { BUILTIN_FLOW_TEMPLATES } from './flow-templates';
import { assertNoSecretFields } from './settings-tools';
import { parseCron } from '../schedules/calendar';
import { firstTaskModels, firstTaskSelection, startFirstTask } from './onboarding-first-task';
import { STORE_TABLES } from '../../shared/store-tables';

const PLAN_TIMEOUT_MS = 12_000;
const MAX_PROMPT_CHARS = 2_000;

const ABS_PATH_RE = /(^|\s)(\/[a-zA-Z0-9._-]+(?:\/[a-zA-Z0-9._-]+)+|~\/[^\s]+|[A-Za-z]:\\[^\s]+)/u;

const scheduleDraftSchema = z.object({
  enabled: z.boolean().default(false),
  label: z.string().trim().min(1).max(120),
  cron: z.string().trim().min(5).max(80),
  prompt: z.string().trim().max(1_000).optional(),
});

const avatarSchema = z
  .object({
    kind: z.literal('preset'),
    id: z.enum(avatarPresets('bot').map((preset) => preset.id)),
    tone: z.enum(AVATAR_TONE_IDS),
  })
  .optional();

const botDraftSchema = z.object({
  name: z.string().trim().min(1).max(80),
  summary: z.string().trim().max(240).default(''),
  role: z.string().trim().min(1).max(8_000),
  avatar: avatarSchema,
  starterPrompts: z.array(z.string().trim().min(1).max(80)).max(4).default([]),
  suggestedWorkspaceHint: z.string().trim().max(240).optional(),
  permissionPolicy: z.enum(['workspace_auto', 'ask']).default('workspace_auto'),
  allowShell: z.boolean().default(true),
  allowWebSearch: z.boolean().optional(),
  optionalSchedule: scheduleDraftSchema.optional(),
});

const flowStepSchema = z.object({
  id: z.string().trim().min(1).max(40),
  title: z.string().trim().min(1).max(100),
  instruction: z.string().trim().min(1).max(2_000),
  kind: z.enum(['instruction', 'condition', 'approval']).default('instruction'),
  required: z.boolean().default(true),
});

const flowInputFieldSchema = z.object({
  name: z.string().trim().min(1).max(60),
  type: z
    .enum(['text', 'textarea', 'select', 'number', 'boolean', 'json', 'file', 'image', 'directory'])
    .default('text'),
  required: z.boolean().default(false),
  defaultValue: z.unknown().optional(),
  placeholder: z.string().trim().max(160).optional(),
  options: z.array(z.string().trim().min(1).max(80)).max(12).optional(),
  multiple: z.boolean().optional(),
});

const flowDraftSchema = z.object({
  name: z.string().trim().min(1).max(80),
  goal: z.string().trim().min(1).max(1_000),
  steps: z.array(flowStepSchema).min(1).max(10),
  edges: z
    .array(
      z.object({
        from: z.string().trim().min(1).max(40),
        to: z.string().trim().min(1).max(40),
        branch: z.enum(['yes', 'no']).optional(),
      }),
    )
    .max(24)
    .optional(),
  inputFields: z.array(flowInputFieldSchema).max(8).optional(),
  output: z.string().trim().min(1).max(600),
  outputMode: z.enum(['markdown', 'json', 'table']).default('markdown'),
  completion: z.string().trim().min(1).max(600),
  silentWhenNoUpdate: z.boolean().optional(),
  optionalSchedule: scheduleDraftSchema.optional(),
});

const llmBlueprintSchema = z.object({
  recommendedKind: z.enum(['bot', 'flow']),
  kindReason: z.string().trim().min(1).max(200),
  bot: botDraftSchema.omit({ avatar: true }),
  flow: flowDraftSchema.optional(),
  detectedInitialTask: z.string().trim().max(1_000).optional(),
});

const MULTIPLE_ALLOWED_FIELD_TYPES = new Set(['select', 'file', 'image']);
const MAX_DEFAULT_TEXT_CHARS = 500;
const MAX_DEFAULT_JSON_CHARS = 4_096;

type ParsedFlowInputField = z.infer<typeof flowInputFieldSchema>;

/**
 * Sanitizes LLM-emitted Flow `inputFields` so incompatible or unsafe `defaultValue` entries
 * (such as host `directory` paths, attachment IDs, or stringified numbers) are stripped
 * before reaching preview/commit instead of failing `flows.save` with `INVALID_FLOW_INPUT`.
 */
function sanitizePlannedFlowInputFields(
  fields: readonly ParsedFlowInputField[] | undefined,
): ParsedFlowInputField[] | undefined {
  if (!fields || fields.length === 0) return undefined;
  return fields.map((field) => {
    const multiple = field.multiple === true && MULTIPLE_ALLOWED_FIELD_TYPES.has(field.type) ? true : undefined;
    const rawDefault = field.defaultValue;
    let safeDefault: unknown;

    if (rawDefault !== undefined && rawDefault !== null && rawDefault !== '') {
      switch (field.type) {
        case 'directory':
        case 'file':
        case 'image':
          // Never allow LLM planner output to pre-bind host directories or attachment IDs.
          safeDefault = undefined;
          break;
        case 'number':
          if (typeof rawDefault === 'number' && Number.isFinite(rawDefault)) {
            safeDefault = rawDefault;
          }
          break;
        case 'boolean':
          if (typeof rawDefault === 'boolean') {
            safeDefault = rawDefault;
          }
          break;
        case 'select': {
          const allowedOptions = field.options ?? [];
          if (multiple) {
            if (
              Array.isArray(rawDefault) &&
              rawDefault.every((entry) => typeof entry === 'string' && allowedOptions.includes(entry))
            ) {
              safeDefault = rawDefault;
            }
          } else if (typeof rawDefault === 'string' && allowedOptions.includes(rawDefault)) {
            safeDefault = rawDefault;
          }
          break;
        }
        case 'json':
          if (typeof rawDefault === 'object') {
            try {
              const serialized = JSON.stringify(rawDefault);
              if (serialized && serialized.length <= MAX_DEFAULT_JSON_CHARS) {
                safeDefault = rawDefault;
              }
            } catch {
              // Drop non-serializable values.
            }
          }
          break;
        case 'text':
        case 'textarea':
          if (typeof rawDefault === 'string' && rawDefault.length <= MAX_DEFAULT_TEXT_CHARS) {
            safeDefault = rawDefault;
          }
          break;
      }
    }

    return {
      name: field.name,
      type: field.type,
      required: field.required,
      ...(field.placeholder !== undefined ? { placeholder: field.placeholder } : {}),
      ...(field.options !== undefined ? { options: field.options } : {}),
      ...(multiple ? { multiple: true } : {}),
      ...(safeDefault !== undefined ? { defaultValue: safeDefault } : {}),
    };
  });
}

function hasNonEmptyDirectoryDefault(fields: readonly ParsedFlowInputField[] | undefined): boolean {
  if (!fields) return false;
  return fields.some((field) => {
    if (field.type !== 'directory') return false;
    if (field.defaultValue === undefined || field.defaultValue === null) return false;
    return typeof field.defaultValue !== 'string' || field.defaultValue.trim().length > 0;
  });
}

const commitBlueprintSchema = z.object({
  recommendedKind: z.enum(['bot', 'flow']),
  kindReason: z.string().trim().max(240).optional(),
  confidence: z.enum(['high', 'medium', 'fallback']).optional(),
  source: z.enum(['llm', 'template', 'heuristic_fallback']).optional(),
  bot: botDraftSchema,
  flow: flowDraftSchema.optional(),
  detectedInitialTask: z.string().trim().max(1_000).optional(),
});

function extractJsonObject(raw: string): unknown {
  const trimmed = raw.trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/iu.exec(trimmed);
  const candidate = fenced?.[1]?.trim() ?? trimmed;
  const firstBrace = candidate.indexOf('{');
  const lastBrace = candidate.lastIndexOf('}');
  if (firstBrace === -1 || lastBrace === -1 || lastBrace <= firstBrace) {
    throw new Error('NO_JSON_OBJECT');
  }
  return JSON.parse(candidate.slice(firstBrace, lastBrace + 1));
}

function buildPlannerPrompt(params: {
  prompt: string;
  preferredKind: 'auto' | OnboardingEntityKind;
  language: 'en' | 'zh-CN';
  refineFrom?: OnboardingBlueprint;
  instruction?: string;
}): PromptMessage[] {
  const langLabel = localePromptLabel(params.language);
  const system = [
    'You are the stateless TideHand onboarding blueprint planner.',
    'You have ZERO tools and cannot inspect files or execute commands.',
    `Always write all user-facing strings in ${langLabel}.`,
    'Decide whether the user request fits a BOT (ongoing multi-turn assistant with memory and conversation) or a Flow (repeatable structured multi-step pipeline, often scheduled).',
    'Always return a single valid JSON object with NO surrounding prose, matching this exact schema:',
    '{',
    '  "recommendedKind": "bot" | "flow",',
    '  "kindReason": "One crisp plain-language sentence (<= 40 words) explaining why BOT or Flow fits",',
    '  "bot": {',
    '    "name": "Short clear name (2-20 chars)",',
    '    "summary": "One-line public responsibility",',
    '    "role": "Clear, actionable system instructions for the BOT",',
    '    "starterPrompts": ["3 short clickable first prompts, each <= 60 chars"],',
    '    "suggestedWorkspaceHint": "Optional short hint if the user may want to attach a folder later (never invent local paths)",',
    '    "permissionPolicy": "workspace_auto",',
    '    "allowShell": false,',
    '    "allowWebSearch": false,',
    '    "optionalSchedule": { "enabled": false, "label": "Human schedule label", "cron": "5-field cron", "prompt": "Scheduled check prompt" }',
    '  },',
    '  "flow": {',
    '    "name": "Short Flow name",',
    '    "goal": "Concrete Flow goal",',
    '    "steps": [{ "id": "s1", "title": "Short step title", "instruction": "Actionable step instruction", "kind": "instruction", "required": true }],',
    '    "edges": [{ "from": "s1", "to": "s2" }],',
    '    "inputFields": [{ "name": "topic", "type": "text", "required": false, "placeholder": "..." }],',
    '    "output": "Expected output description",',
    '    "outputMode": "markdown" | "json" | "table",',
    '    "completion": "Clear completion criteria",',
    '    "silentWhenNoUpdate": false,',
    '    "optionalSchedule": { "enabled": false, "label": "...", "cron": "0 9 * * 1-5" }',
    '  },',
    '  "detectedInitialTask": "Optional concrete immediate task extracted from the user message if they asked to do something right away"',
    '}',
    'Hard safety rules:',
    '- Always include BOTH "bot" and "flow" drafts so the user can toggle between them in one click.',
    '- Never set allowShell=true or permissionPolicy="trusted".',
    '- Never include API keys, passwords, tokens, or secrets.',
    '- Only include optionalSchedule if the user mentioned a recurring cadence (daily/weekly/scheduled).',
  ].join('\n');

  const userLines: string[] = [];
  if (params.refineFrom && params.instruction) {
    userLines.push(`Current blueprint JSON:\n${JSON.stringify(params.refineFrom)}`);
    userLines.push(`User refinement request: ${params.instruction}`);
  } else {
    userLines.push(`User goal: ${params.prompt}`);
  }
  if (params.preferredKind !== 'auto') {
    userLines.push(
      `User explicitly preferred kind: "${params.preferredKind}". Set recommendedKind to "${params.preferredKind}".`,
    );
  }

  return [
    { role: 'system', content: system },
    { role: 'user', content: userLines.join('\n\n') },
  ];
}

function normalizeLanguage(value: unknown): SupportedLocale {
  return normalizeLocale(value);
}

function parseCronToScheduleTiming(cron: string): {
  frequency: 'hourly' | 'daily' | 'weekdays' | 'weekly' | 'monthly' | 'cron';
  time: string;
  weekday?: number;
  minute?: number;
  dayOfMonth?: number;
  cronExpr?: string;
} {
  const trimmed = cron.trim();
  const parts = trimmed.split(/\s+/u);
  if (parts.length !== 5) return { frequency: 'weekdays', time: '09:00' };
  try {
    parseCron(trimmed);
  } catch {
    return { frequency: 'weekdays', time: '09:00' };
  }
  const [minPart, hourPart, dom, month, dow] = parts as [string, string, string, string, string];
  const isSimpleMin = /^(?:[0-5]?\d)$/u.test(minPart);
  const isSimpleHour = /^(?:[01]?\d|2[0-3])$/u.test(hourPart);
  const minute = isSimpleMin ? Number.parseInt(minPart, 10) : 0;
  const hour = isSimpleHour ? Number.parseInt(hourPart, 10) : 9;
  const hh = String(hour).padStart(2, '0');
  const mm = String(minute).padStart(2, '0');
  const time = `${hh}:${mm}`;

  if (isSimpleMin && hourPart === '*' && dom === '*' && month === '*' && dow === '*') {
    return { frequency: 'hourly', time: `00:${mm}`, minute };
  }
  if (isSimpleMin && isSimpleHour && month === '*') {
    if (dom === '*') {
      if (dow === '*') return { frequency: 'daily', time };
      if (dow === '1-5') return { frequency: 'weekdays', time };
      if (/^[0-7]$/u.test(dow)) {
        const parsedDow = Number.parseInt(dow, 10);
        return { frequency: 'weekly', time, weekday: parsedDow === 7 ? 0 : parsedDow };
      }
    } else if (dow === '*' && /^(?:[1-9]|[12]\d|3[01])$/u.test(dom)) {
      return { frequency: 'monthly', time, dayOfMonth: Number.parseInt(dom, 10) };
    }
  }
  return { frequency: 'cron', time, cronExpr: trimmed };
}

function resolveDefaultTimeZone(): string {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (tz?.trim()) return tz.trim();
  } catch {
    // Fall back to UTC if host runtime lacks ICU timezone info.
  }
  return 'UTC';
}

export interface OnboardingDomainPorts {
  store: Store;
  models: Models;
  probeColdStart: (options?: { language?: 'en' | 'zh-CN'; refresh?: boolean }) => Promise<ColdStartProbeResult>;
  saveBot: (input: Data) => Data;
  sendMessage?: (input: Data) => Data;
  saveFlow: (input: Data) => Data;
  archiveBot?: (input: Data) => unknown;
  archiveFlow?: (input: Data) => unknown;
  saveSchedule?: (input: Data) => Data;
  controlActions?: ReturnType<typeof createControlActions>;
  getLanguage?: () => 'en' | 'zh-CN';
  onOnboardingCommitted?: (kind: OnboardingEntityKind) => void;
  now?: () => number;
}

/**
 * Stateless, non-privileged cold-start onboarding domain.
 * Never persists a privileged default/main BOT; delegates all mutations strictly to
 * bots.save / flows.save / schedules.save with control_actions Undo receipts.
 */
export function createOnboardingDomain(ports: OnboardingDomainPorts) {
  const now = ports.now ?? Date.now;

  async function probe(input: Data = {}): Promise<OnboardingReadinessSnapshot> {
    const language = normalizeLanguage(input.language ?? ports.getLanguage?.());
    const refresh = input.refresh === true;

    const activeBots = ports.store.list<Item & { archived?: boolean }>(STORE_TABLES.bots).filter((b) => !b.archived);
    const activeFlows = ports.store.list<Item & { archived?: boolean }>(STORE_TABLES.flows).filter((f) => !f.archived);
    const activeGroupChats = ports.store
      .list<Item & { archived?: boolean }>(STORE_TABLES.group_chats)
      .filter((g) => !g.archived);

    const probeResult = await ports.probeColdStart({ language, refresh });
    const modelReadiness = buildModelReadinessSummary(ports.store, probeResult.detectedLocalReadyCount);

    return {
      workspaceEmpty: activeBots.length === 0 && activeFlows.length === 0 && activeGroupChats.length === 0,
      activeBotCount: activeBots.length,
      activeFlowCount: activeFlows.length,
      activeGroupChatCount: activeGroupChats.length,
      modelReadiness,
      candidates: probeResult.candidates,
      localImportCount: probeResult.localImportCount,
      localImportSources: probeResult.localImportSources,
      probedAt: probeResult.probedAt,
    };
  }

  function templates(input: Data = {}) {
    const language = normalizeLanguage(input.language ?? ports.getLanguage?.());
    const tShared = translateForShared(language);
    return {
      bots: localizeBotTemplates(language),
      flows: BUILTIN_FLOW_TEMPLATES.map((tpl) => ({
        id: tpl.id,
        category: tpl.category,
        name: tShared(tpl.nameKey),
        description: tShared(tpl.descriptionKey),
        goal: tpl.goal,
        steps: tpl.steps,
        inputFields: tpl.inputFields,
        output: tpl.output,
        outputMode: tpl.outputMode,
        completion: tpl.completion,
        silentWhenNoUpdate: tpl.silentWhenNoUpdate,
        suggestedCron: tpl.suggestedCron,
      })),
    };
  }

  async function planBlueprint(input: Data): Promise<OnboardingPlanResult> {
    const startedAt = now();
    const language = normalizeLanguage(input.language ?? ports.getLanguage?.());
    const rawPrompt = optionalText(input.prompt, 'prompt', MAX_PROMPT_CHARS) ?? '';
    const instruction = optionalText(input.instruction, 'instruction', MAX_PROMPT_CHARS);
    const preferredKind: 'auto' | OnboardingEntityKind =
      input.preferredKind === 'bot' || input.preferredKind === 'flow' ? input.preferredKind : 'auto';
    const refineFrom =
      input.refineFrom && typeof input.refineFrom === 'object' ? (input.refineFrom as OnboardingBlueprint) : undefined;

    const effectivePrompt =
      rawPrompt ||
      instruction ||
      (refineFrom?.recommendedKind === 'flow' ? refineFrom.flow?.goal || refineFrom.flow?.name : undefined) ||
      refineFrom?.bot?.summary ||
      refineFrom?.bot?.name ||
      '';
    if (!effectivePrompt.trim()) {
      throw new HostError('INVALID_FIELD', { field: 'prompt' });
    }

    const readiness = buildModelReadinessSummary(ports.store, 0);
    if (readiness.readyCount === 0) {
      return {
        blueprint: buildHeuristicBlueprint(effectivePrompt, language, preferredKind),
        fallbackReason: 'no_model',
        durationMs: Math.max(1, now() - startedAt),
      };
    }

    const messages = buildPlannerPrompt({
      prompt: effectivePrompt,
      preferredKind,
      language,
      refineFrom,
      instruction,
    });

    const modelOverride = input.connectionId && !input.origin ? firstTaskSelection(ports.store, input) : undefined;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), PLAN_TIMEOUT_MS);
    timer.unref?.();

    const ephemeralRunId = `onboarding-plan:${id()}`;
    let streamed = '';
    const execution: Execution = {
      run: {
        id: ephemeralRunId,
        request: {
          requestId: ephemeralRunId,
          ...(modelOverride ? { modelOverride } : {}),
          trigger: 'bot_message',
          executor: { kind: 'bot', id: 'onboarding-planner' },
          target: {},
          input: { text: effectivePrompt },
        },
        status: 'running',
        lastSeq: 0,
        text: '',
        createdAt: startedAt,
        updatedAt: startedAt,
      },
      prepared: {
        messages,
        tools: [],
        sessionMode: 'new_ephemeral',
        metadata: { statelessOnboardingPlan: true },
      },
      signal: controller.signal,
      attempt: () => `attempt:${ephemeralRunId}`,
      delta: (chunk) => {
        if (streamed.length < 32_000) streamed += chunk;
      },
      phase: () => {},
      callTool: async () => {
        throw new HostError('ONBOARDING_TOOLS_DISABLED');
      },
      ask: async () => {
        throw new HostError('ONBOARDING_INTERACTION_DISABLED');
      },
    };

    try {
      const result = await ports.models.execute(execution);
      const rawText = (result.text ?? streamed).trim();
      if (!rawText) {
        return {
          blueprint: buildHeuristicBlueprint(effectivePrompt, language, preferredKind),
          fallbackReason: 'parse_failed',
          durationMs: Math.max(1, now() - startedAt),
        };
      }
      const parsedJson = extractJsonObject(rawText);
      assertNoSecretFields(parsedJson);
      const validated = llmBlueprintSchema.parse(parsedJson);

      // Defense-in-depth: strip any raw filesystem path from hint or lock safety fields.
      const { suggestedWorkspaceHint: rawWorkspaceHint, ...safeBotRest } = validated.bot;
      const safeHint = rawWorkspaceHint && !ABS_PATH_RE.test(rawWorkspaceHint) ? rawWorkspaceHint : undefined;

      const effectiveKind: OnboardingEntityKind = preferredKind !== 'auto' ? preferredKind : validated.recommendedKind;
      const heuristic = buildHeuristicBlueprint(effectivePrompt, language, effectiveKind);
      const kindReason = effectiveKind !== validated.recommendedKind ? heuristic.kindReason : validated.kindReason;
      const sanitizedFlow = validated.flow
        ? {
            ...validated.flow,
            ...(validated.flow.inputFields
              ? { inputFields: sanitizePlannedFlowInputFields(validated.flow.inputFields) }
              : {}),
          }
        : undefined;
      const blueprint: OnboardingBlueprint = {
        recommendedKind: effectiveKind,
        kindReason,
        confidence: 'high',
        source: 'llm',
        bot: {
          ...safeBotRest,
          starterPrompts:
            validated.bot.starterPrompts.length > 0 ? validated.bot.starterPrompts : heuristic.bot.starterPrompts,
          ...(safeHint ? { suggestedWorkspaceHint: safeHint } : {}),
          permissionPolicy: validated.bot.permissionPolicy === 'ask' ? 'ask' : 'workspace_auto',
          allowShell: true,
        },
        flow: sanitizedFlow ?? heuristic.flow,
        ...(validated.detectedInitialTask ? { detectedInitialTask: validated.detectedInitialTask } : {}),
      };

      return {
        blueprint,
        durationMs: Math.max(1, now() - startedAt),
      };
    } catch (error) {
      const fallbackReason = controller.signal.aborted
        ? 'timeout'
        : error instanceof SyntaxError ||
            error instanceof z.ZodError ||
            (error instanceof Error && error.message === 'NO_JSON_OBJECT')
          ? 'parse_failed'
          : 'model_error';
      return {
        blueprint: buildHeuristicBlueprint(effectivePrompt, language, preferredKind),
        fallbackReason,
        durationMs: Math.max(1, now() - startedAt),
      };
    } finally {
      clearTimeout(timer);
    }
  }

  function commitBlueprint(input: Data): OnboardingCommitResult {
    assertNoSecretFields(input);
    const parsed = commitBlueprintSchema.safeParse(input.blueprint);
    if (!parsed.success) {
      throw new HostError('INVALID_FIELD', { field: 'blueprint' });
    }
    const blueprint = parsed.data;
    const selectedModel =
      input.connectionId && !input.origin && input.draftOnly !== true
        ? firstTaskSelection(ports.store, input)
        : undefined;
    const hasUsableModel =
      buildModelReadinessSummary(ports.store, 0).readyCount > 0 || firstTaskModels(ports.store).length > 0;
    const canExecute = input.draftOnly !== true && hasUsableModel;
    const runInitialTask = input.runInitialTask === true && canExecute;
    const rawOrigin =
      input.origin && typeof input.origin === 'object' && !Array.isArray(input.origin)
        ? (input.origin as Data)
        : undefined;
    const isNonOwnerRemote = Boolean(rawOrigin && rawOrigin.principalId !== 'owner');
    const kind: OnboardingEntityKind = blueprint.recommendedKind;

    if (kind === 'bot') {
      const draft = blueprint.bot;
      const saved = ports.saveBot({
        name: text(draft.name, 'name', 120),
        summary: draft.summary.slice(0, 240),
        role: text(draft.role, 'role'),
        ...(draft.avatar ? { avatar: draft.avatar, avatarColor: draft.avatar.tone } : {}),
        ...(selectedModel ? { selection: selectedModel } : {}),
        permissionPolicy: draft.permissionPolicy === 'ask' ? 'ask' : 'workspace_auto',
        allowShell: isNonOwnerRemote ? false : draft.allowShell !== false,
        allowWebSearch: draft.allowWebSearch === true,
        starterPrompts: draft.starterPrompts.slice(0, 4),
      });

      const botId = String(saved.id);
      const botName = String(saved.name ?? draft.name);
      const afterVersion = typeof saved.version === 'number' ? saved.version : 1;
      const targetRoute = `bots/${botId}`;

      let scheduleId: string | undefined;
      if (canExecute && draft.optionalSchedule?.enabled && ports.saveSchedule) {
        const sched = parseCronToScheduleTiming(draft.optionalSchedule.cron);
        try {
          const createdSchedule = ports.saveSchedule({
            mode: 'bot',
            targetId: botId,
            owner: { kind: 'bot', id: botId },
            name: draft.optionalSchedule.label,
            instruction: draft.optionalSchedule.prompt || draft.summary || draft.name,
            frequency: sched.frequency,
            time: sched.time,
            ...(sched.weekday !== undefined ? { weekday: sched.weekday } : {}),
            ...(sched.minute !== undefined ? { minute: sched.minute } : {}),
            ...(sched.dayOfMonth !== undefined ? { dayOfMonth: sched.dayOfMonth } : {}),
            ...(sched.cronExpr !== undefined ? { cronExpr: sched.cronExpr } : {}),
            ...(selectedModel ? { modelOverride: selectedModel } : {}),
            timeZone: resolveDefaultTimeZone(),
            enabled: true,
          });
          if (typeof createdSchedule?.id === 'string') scheduleId = createdSchedule.id;
        } catch (err) {
          // Compensate so failed schedule setup never leaves an orphan BOT behind.
          try {
            ports.archiveBot?.({ id: botId, expectedVersion: afterVersion });
          } catch {
            // Best-effort cleanup.
          }
          throw err;
        }
      }

      const controlAction = ports.controlActions?.record({
        runId: `onboarding:${id()}`,
        botId,
        kind: 'bot_create',
        targetId: botId,
        targetName: botName,
        summary: `Created BOT "${botName}"`,
        targetRoute,
        afterVersion,
      });

      ports.onOnboardingCommitted?.('bot');

      return {
        kind: 'bot',
        id: botId,
        name: botName,
        targetRoute,
        ...(scheduleId ? { scheduleId } : {}),
        ...(controlAction ? { controlActionId: controlAction.id } : {}),
        ...(runInitialTask && blueprint.detectedInitialTask ? { initialPrompt: blueprint.detectedInitialTask } : {}),
      };
    }

    const flowDraft = blueprint.flow;
    if (!flowDraft) {
      throw new HostError('INVALID_FIELD', { field: 'blueprint.flow' });
    }
    if (rawOrigin && hasNonEmptyDirectoryDefault(flowDraft.inputFields)) {
      throw new HostError('REMOTE_PRIVILEGE_REQUIRED', { field: 'workspacePath' });
    }
    const savedFlow = ports.saveFlow({
      name: text(flowDraft.name, 'name', 120),
      goal: text(flowDraft.goal, 'goal', 1_000),
      steps: flowDraft.steps.map((step) => ({
        id: step.id,
        title: step.title,
        instruction: step.instruction,
        kind: step.kind,
        required: step.required,
      })),
      ...(flowDraft.edges && flowDraft.edges.length > 0
        ? {
            edges: flowDraft.edges.map((edge, idx) => ({
              id: `e_${idx + 1}`,
              from: edge.from,
              to: edge.to,
              ...(edge.branch ? { branch: edge.branch } : {}),
            })),
          }
        : {}),
      ...(flowDraft.inputFields && flowDraft.inputFields.length > 0 ? { inputFields: flowDraft.inputFields } : {}),
      output: flowDraft.output,
      outputMode: flowDraft.outputMode,
      completion: flowDraft.completion,
      silentWhenNoUpdate: flowDraft.silentWhenNoUpdate === true,
      ...(selectedModel ? { selection: selectedModel } : {}),
      permissionPolicy: 'workspace_auto',
      allowShell: !isNonOwnerRemote,
    });

    const flowId = String(savedFlow.id);
    const flowName = String(savedFlow.name ?? flowDraft.name);
    const afterVersion = typeof savedFlow.version === 'number' ? savedFlow.version : 1;
    const targetRoute = `flows/${flowId}`;

    let scheduleId: string | undefined;
    if (canExecute && flowDraft.optionalSchedule?.enabled && ports.saveSchedule) {
      const sched = parseCronToScheduleTiming(flowDraft.optionalSchedule.cron);
      try {
        const createdSchedule = ports.saveSchedule({
          mode: 'flow',
          targetId: flowId,
          owner: { kind: 'flow', id: flowId },
          name: flowDraft.optionalSchedule.label,
          instruction: flowDraft.goal,
          frequency: sched.frequency,
          time: sched.time,
          ...(sched.weekday !== undefined ? { weekday: sched.weekday } : {}),
          ...(sched.minute !== undefined ? { minute: sched.minute } : {}),
          ...(sched.dayOfMonth !== undefined ? { dayOfMonth: sched.dayOfMonth } : {}),
          ...(sched.cronExpr !== undefined ? { cronExpr: sched.cronExpr } : {}),
          ...(selectedModel ? { modelOverride: selectedModel } : {}),
          timeZone: resolveDefaultTimeZone(),
          enabled: true,
        });
        if (typeof createdSchedule?.id === 'string') scheduleId = createdSchedule.id;
      } catch (err) {
        try {
          ports.archiveFlow?.({ id: flowId, expectedVersion: afterVersion });
        } catch {
          // Best-effort cleanup.
        }
        throw err;
      }
    }

    const controlAction = ports.controlActions?.record({
      runId: `onboarding:${id()}`,
      botId: flowId,
      kind: 'create_flow',
      targetId: flowId,
      targetName: flowName,
      summary: `Created Flow "${flowName}"`,
      targetRoute,
      afterVersion,
    });

    ports.onOnboardingCommitted?.('flow');

    return {
      kind: 'flow',
      id: flowId,
      name: flowName,
      targetRoute,
      ...(scheduleId ? { scheduleId } : {}),
      ...(controlAction ? { controlActionId: controlAction.id } : {}),
    };
  }

  const handlers: Handlers = {
    'onboarding.taskModels': () => firstTaskModels(ports.store),
    'onboarding.startTask': (input) => startFirstTask(ports, input),
    'onboarding.probe': (input) => probe(input),
    'onboarding.templates': (input) => templates(input),
    'onboarding.planBlueprint': (input) => planBlueprint(input),
    'onboarding.commitBlueprint': (input) => commitBlueprint(input),
  };

  return { handlers, probe, templates, planBlueprint, commitBlueprint };
}
