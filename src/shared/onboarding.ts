import type { EntityAvatarConfig } from '@tidehand/avatar-kit';
import { translateForShared, type SupportedLocale } from '@tidehand/i18n';
import type { LocalizedBotTemplate } from './bot-templates';

export type OnboardingEntityKind = 'bot' | 'flow';

export interface OnboardingScheduleDraft {
  enabled: boolean;
  label: string;
  cron: string;
  prompt?: string;
}

export interface OnboardingBotDraft {
  name: string;
  summary: string;
  role: string;
  avatar?: EntityAvatarConfig;
  starterPrompts: string[];
  suggestedWorkspaceHint?: string;
  permissionPolicy: 'workspace_auto' | 'ask';
  allowShell: boolean;
  allowWebSearch?: boolean;
  optionalSchedule?: OnboardingScheduleDraft;
}

export interface OnboardingFlowStepDraft {
  id: string;
  title: string;
  instruction: string;
  kind: 'instruction' | 'condition' | 'approval';
  required: boolean;
}

export type OnboardingFlowInputFieldType =
  | 'text'
  | 'textarea'
  | 'select'
  | 'number'
  | 'boolean'
  | 'json'
  | 'file'
  | 'image'
  | 'directory';

export interface OnboardingFlowInputFieldDraft {
  name: string;
  type: OnboardingFlowInputFieldType;
  required: boolean;
  defaultValue?: unknown;
  placeholder?: string;
  options?: string[];
  multiple?: boolean;
}

export interface LocalizedFlowTemplate {
  id: string;
  category: string;
  name: string;
  description: string;
  goal: string;
  steps: Array<{
    id?: string;
    title?: string;
    instruction: string;
    required?: boolean;
    kind?: 'instruction' | 'condition' | 'approval';
  }>;
  inputFields?: OnboardingFlowInputFieldDraft[];
  output: string;
  outputMode: 'markdown' | 'json' | 'table';
  completion: string;
  silentWhenNoUpdate?: boolean;
  suggestedCron?: string;
}

export interface OnboardingFlowDraft {
  name: string;
  goal: string;
  steps: OnboardingFlowStepDraft[];
  edges?: Array<{ from: string; to: string; branch?: 'yes' | 'no' }>;
  inputFields?: OnboardingFlowInputFieldDraft[];
  output: string;
  outputMode: 'markdown' | 'json' | 'table';
  completion: string;
  silentWhenNoUpdate?: boolean;
  optionalSchedule?: OnboardingScheduleDraft;
}

export interface OnboardingBlueprint {
  recommendedKind: OnboardingEntityKind;
  kindReason: string;
  confidence: 'high' | 'medium' | 'fallback';
  source: 'llm' | 'template' | 'heuristic_fallback';
  bot: OnboardingBotDraft;
  flow?: OnboardingFlowDraft;
  detectedInitialTask?: string;
}

export interface OnboardingPlanResult {
  blueprint: OnboardingBlueprint;
  fallbackReason?: 'no_model' | 'timeout' | 'parse_failed' | 'model_error';
  durationMs: number;
}

export interface OnboardingCommitResult {
  kind: OnboardingEntityKind;
  id: string;
  name: string;
  targetRoute: string;
  scheduleId?: string;
  controlActionId?: string;
  initialPrompt?: string;
}

export type ColdStartModelTier = 'ready_local' | 'direct_signin' | 'free_trial' | 'import_available';

export type ColdStartModelCandidateKind =
  | 'local_cli_reuse'
  | 'local_server'
  | 'chatgpt_siwc'
  | 'oauth_provider'
  | 'opencode_free'
  | 'local_config_import'
  | 'env_api_key';

export interface ColdStartModelCandidate {
  id: string;
  tier: ColdStartModelTier;
  kind: ColdStartModelCandidateKind;
  label: string;
  subtitle?: string;
  badge?: string;
  presetId?: string;
  runtimeKind?: 'codex' | 'claude' | 'antigravity' | 'opencode' | 'deepseek-harness';
  serverId?: 'magpie' | 'ollama' | 'lmstudio' | 'vllm' | 'llamacpp';
  actionType:
    | 'one_click_connect'
    | 'start_oauth'
    | 'start_chatgpt_siwc'
    | 'import_env_key'
    | 'open_import_preview'
    | 'open_wizard';
  detail?: Record<string, unknown>;
}

export interface ModelReadinessSummary {
  readyCount: number;
  defaultModelLabel?: string;
  defaultConnectionKind?: string;
  isFreeDefault: boolean;
  detectedLocalReadyCount: number;
  hostName?: string;
}

export interface OnboardingReadinessSnapshot {
  workspaceEmpty: boolean;
  activeBotCount: number;
  activeFlowCount: number;
  activeGroupChatCount: number;
  modelReadiness: ModelReadinessSummary;
  candidates: ColdStartModelCandidate[];
  localImportCount: number;
  localImportSources: string[];
  probedAt: number;
}

// Unicode-escaped multilingual intent classifiers (Flow/schedule/immediate-task signals).
const FLOW_SIGNAL_RE =
  /(\u6bcf\u5929|\u6bcf\u65e5|\u6bcf\u5468|\u6bcf\u6708|\u5b9a\u65f6|\u5b9a\u671f|\u6c47\u603b|\u5468\u62a5|\u65e5\u62a5|\u5de1\u68c0|\u76d1\u63a7|\u96f7\u8fbe|\u6d41\u6c34\u7ebf|\u5de5\u4f5c\u6d41|\u6b65\u9aa4|\u6279\u91cf|\u81ea\u52a8\u6574\u7406|every\s+(day|week|morning|friday|monday)|daily|weekly|scheduled?|digest|report|audit|pipeline|workflow|automate|radar|batch)/iu;

const ACTIONABLE_TASK_RE =
  /(\u5148\u5e2e\u6211|\u5e2e\u6211\u770b\u770b|\u73b0\u5728|\u5206\u6790\u4e00\u4e0b|\u6574\u7406\u4e00\u4e0b|\u67e5\u4e00\u4e0b|\u5ba1\u67e5\u4e00\u4e0b|\u603b\u7ed3\u4e00\u4e0b|\u5199\u4e00\u4efd|\u751f\u6210\u4e00\u4efd|help me (check|review|summarize|draft|analyze|fix|write)|right now|first,?\s+)/iu;

const SCHEDULE_DAILY_RE = /(\u6bcf\u5929|\u6bcf\u65e5|daily|every\s+day|every\s+morning)/iu;
const SCHEDULE_WEEKLY_RE = /(\u6bcf\u5468|\u5468\u62a5|weekly|every\s+week|every\s+friday|every\s+monday)/iu;

const PROMPT_PREFIX_RE =
  /^(\u8bf7|\u5e2e\u6211|\u6211\u60f3|\u6211\u8981|\u80fd\u5426|\u80fd\u4e0d\u80fd|\u9ebb\u70e6)?(\u5efa\u4e00\u4e2a|\u521b\u5efa\u4e00\u4e2a|\u505a\u4e00\u4e2a|\u65b0\u5efa\u4e00\u4e2a|\u5efa\u4e2a|\u505a\u4e2a|\u521b\u5efa|\u65b0\u5efa)?/u;

const PROMPT_STOP_PUNCT_RE = /[\u3002\uff01\uff1f.!?\uff0c,;\uff1b:\uff1a].*$/u;

function compactNameFromPrompt(prompt: string, kind: OnboardingEntityKind, language: SupportedLocale): string {
  const t = translateForShared(language);
  const cleaned = prompt
    .replace(PROMPT_PREFIX_RE, '')
    .replace(/^(please\s+)?(help me\s+)?(create|build|make|set up)\s+(a|an|me a|my)?\s*/iu, '')
    .replace(PROMPT_STOP_PUNCT_RE, '')
    .trim();
  if (cleaned.length >= 2 && cleaned.length <= 24) {
    return cleaned;
  }
  if (cleaned.length > 24) {
    return `${cleaned.slice(0, 22).trim()}…`;
  }
  return kind === 'flow' ? t('onboarding.heuristic.defaultFlowName') : t('onboarding.heuristic.defaultBotName');
}

function detectOptionalSchedule(prompt: string, language: SupportedLocale): OnboardingScheduleDraft | undefined {
  const t = translateForShared(language);
  if (SCHEDULE_WEEKLY_RE.test(prompt)) {
    return {
      enabled: false,
      label: t('onboarding.heuristic.weeklyScheduleLabel'),
      cron: '0 16 * * 5',
      prompt: t('onboarding.heuristic.weeklySchedulePrompt'),
    };
  }
  if (SCHEDULE_DAILY_RE.test(prompt)) {
    return {
      enabled: false,
      label: t('onboarding.heuristic.dailyScheduleLabel'),
      cron: '0 9 * * 1-5',
      prompt: t('onboarding.heuristic.dailySchedulePrompt'),
    };
  }
  return undefined;
}

/**
 * Deterministic zero-model / timeout fallback blueprint builder.
 * Guarantees the guided onboarding flow never dead-ends even offline or on LLM errors.
 */
export function buildHeuristicBlueprint(
  rawPrompt: string,
  language: SupportedLocale,
  preferredKind: 'auto' | OnboardingEntityKind = 'auto',
): OnboardingBlueprint {
  const t = translateForShared(language);
  const prompt = rawPrompt.trim();
  const inferredKind: OnboardingEntityKind =
    preferredKind !== 'auto' ? preferredKind : FLOW_SIGNAL_RE.test(prompt) ? 'flow' : 'bot';
  const name = compactNameFromPrompt(prompt, inferredKind, language);
  const optionalSchedule = detectOptionalSchedule(prompt, language);
  const detectedInitialTask = ACTIONABLE_TASK_RE.test(prompt) ? prompt : undefined;

  const kindReason =
    inferredKind === 'flow' ? t('onboarding.heuristic.flowKindReason') : t('onboarding.heuristic.botKindReason');

  const bot: OnboardingBotDraft = {
    name,
    summary: prompt.slice(0, 140),
    role: t('onboarding.heuristic.botRole', { name, prompt }),
    avatar: {
      kind: 'tidekin',
      shape: inferredKind === 'flow' ? 'pebble' : 'tide',
      tone: inferredKind === 'flow' ? 'cobalt' : 'coral',
      expression: 'calm',
    },
    starterPrompts: [
      t('onboarding.heuristic.starter1'),
      t('onboarding.heuristic.starter2'),
      t('onboarding.heuristic.starter3'),
    ],
    permissionPolicy: 'workspace_auto',
    allowShell: true,
    ...(optionalSchedule ? { optionalSchedule } : {}),
  };

  const flow: OnboardingFlowDraft = {
    name,
    goal: prompt,
    steps: [
      {
        id: 's1',
        title: t('onboarding.heuristic.step1Title'),
        instruction: t('onboarding.heuristic.step1Instruction', { prompt }),
        kind: 'instruction',
        required: true,
      },
      {
        id: 's2',
        title: t('onboarding.heuristic.step2Title'),
        instruction: t('onboarding.heuristic.step2Instruction'),
        kind: 'instruction',
        required: true,
      },
      {
        id: 's3',
        title: t('onboarding.heuristic.step3Title'),
        instruction: t('onboarding.heuristic.step3Instruction'),
        kind: 'instruction',
        required: true,
      },
    ],
    edges: [
      { from: 's1', to: 's2' },
      { from: 's2', to: 's3' },
    ],
    inputFields: [
      {
        name: 'context',
        type: 'textarea',
        required: false,
        placeholder: t('onboarding.heuristic.contextPlaceholder'),
      },
    ],
    output: t('onboarding.heuristic.output'),
    outputMode: 'markdown',
    completion: t('onboarding.heuristic.completion'),
    silentWhenNoUpdate: false,
    ...(optionalSchedule ? { optionalSchedule } : {}),
  };

  return {
    recommendedKind: inferredKind,
    kindReason,
    confidence: 'fallback',
    source: 'heuristic_fallback',
    bot,
    flow,
    ...(detectedInitialTask ? { detectedInitialTask } : {}),
  };
}

/**
 * Converts a localized built-in BOT template into an editable OnboardingBlueprint (0 tokens).
 */
export function blueprintFromBotTemplate(
  template: LocalizedBotTemplate,
  language: SupportedLocale,
): OnboardingBlueprint {
  const t = translateForShared(language);
  return {
    recommendedKind: 'bot',
    kindReason: t('onboarding.heuristic.botKindReason'),
    confidence: 'high',
    source: 'template',
    bot: {
      name: template.name,
      summary: template.summary,
      role: template.role,
      avatar: template.avatar,
      starterPrompts: [...template.starterPrompts],
      permissionPolicy: template.permissionPolicy,
      allowShell: true,
      ...(template.allowWebSearch ? { allowWebSearch: true } : {}),
    },
  };
}

/**
 * Converts a localized built-in Flow template into an editable OnboardingBlueprint (0 tokens),
 * keeping a compatible fallback BOT draft so users can still toggle kinds in preview if needed.
 */
export function blueprintFromFlowTemplate(
  template: LocalizedFlowTemplate,
  language: SupportedLocale,
): OnboardingBlueprint {
  const t = translateForShared(language);
  const steps = (
    template.steps?.length ? template.steps : [{ id: 's1', instruction: template.goal, required: true }]
  ).map((step, idx) => ({
    id: step.id?.trim() || `s${idx + 1}`,
    title: step.title?.trim() || t('onboarding.heuristic.stepLabel', { index: idx + 1 }),
    instruction: step.instruction,
    kind: step.kind ?? ('instruction' as const),
    required: step.required !== false,
  }));
  const edges =
    steps.length > 1 ? steps.slice(0, -1).map((step, idx) => ({ from: step.id, to: steps[idx + 1]!.id })) : undefined;

  return {
    recommendedKind: 'flow',
    kindReason: t('onboarding.heuristic.flowKindReason'),
    confidence: 'high',
    source: 'template',
    bot: {
      name: template.name,
      summary: template.description || template.goal.slice(0, 140),
      role: template.goal,
      starterPrompts: [],
      permissionPolicy: 'workspace_auto',
      allowShell: true,
    },
    flow: {
      name: template.name,
      goal: template.goal,
      steps,
      ...(edges ? { edges } : {}),
      ...(template.inputFields?.length ? { inputFields: template.inputFields.map((field) => ({ ...field })) } : {}),
      output: template.output,
      outputMode: template.outputMode,
      completion: template.completion,
      silentWhenNoUpdate: template.silentWhenNoUpdate === true,
      ...(template.suggestedCron
        ? {
            optionalSchedule: {
              enabled: false,
              label: template.suggestedCron,
              cron: template.suggestedCron,
            },
          }
        : {}),
    },
  };
}
