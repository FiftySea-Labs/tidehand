import type { EntityAvatarConfig } from '@tidehand/avatar-kit';
import { isCnRegionLocale, translateForShared, type SupportedLocale } from '@tidehand/i18n';
import type { MobileFlowTemplate } from '../bots/controlAndInsightsStore';

export type MobileOnboardingEntityKind = 'bot' | 'flow';
export type MobileOnboardingPreferredKind = 'auto' | MobileOnboardingEntityKind;

export type MobileOnboardingFlowTemplate = MobileFlowTemplate;

export interface MobileOnboardingTemplateCatalog {
  bots: MobileBotTemplate[];
  flows: MobileOnboardingFlowTemplate[];
}

export interface MobileModelReadinessSummary {
  readyCount: number;
  defaultModelLabel?: string;
  defaultConnectionKind?: string;
  isFreeDefault: boolean;
  detectedLocalReadyCount: number;
  hostName?: string;
}

export interface MobileBotTemplate {
  id: string;
  category: string;
  name: string;
  summary: string;
  role: string;
  avatar: EntityAvatarConfig;
  avatarColor: string;
  starterPrompts: string[];
  allowWebSearch?: boolean;
}

export interface MobileOnboardingScheduleDraft {
  enabled: boolean;
  label: string;
  cron: string;
  prompt?: string;
}

export interface MobileOnboardingBlueprint {
  recommendedKind: MobileOnboardingEntityKind;
  kindReason: string;
  confidence: 'high' | 'medium' | 'fallback';
  source: 'llm' | 'template' | 'heuristic_fallback';
  bot: {
    name: string;
    summary: string;
    role: string;
    avatar?: EntityAvatarConfig;
    starterPrompts: string[];
    permissionPolicy: 'workspace_auto' | 'ask';
    allowShell?: boolean;
    allowWebSearch?: boolean;
    optionalSchedule?: MobileOnboardingScheduleDraft;
  };
  flow?: {
    name: string;
    goal: string;
    steps: Array<{
      id: string;
      title: string;
      instruction: string;
      kind: 'instruction' | 'condition' | 'approval';
      required: boolean;
    }>;
    edges?: Array<{ from: string; to: string; branch?: 'yes' | 'no' }>;
    inputFields?: Array<Record<string, unknown>>;
    output: string;
    outputMode: 'markdown' | 'json' | 'table';
    completion: string;
    silentWhenNoUpdate?: boolean;
    optionalSchedule?: MobileOnboardingScheduleDraft;
  };
  detectedInitialTask?: string;
}

export interface MobileOnboardingCommitResult {
  kind: MobileOnboardingEntityKind;
  id: string;
  name: string;
  targetRoute: string;
  scheduleId?: string;
  controlActionId?: string;
  initialPrompt?: string;
}

export interface MobileDeviceOAuthStatus {
  sessionId: string;
  presetId: string;
  flow: string;
  phase: 'pending' | 'device-code' | 'authorized' | 'cancelled' | 'failed';
  verificationUrl?: string;
  userCode?: string;
  expiresAt?: number;
  accountLabel?: string;
  hasExistingPoolPeers?: boolean;
  existingPoolName?: string;
  error?: string;
}

export interface MobileDeviceOAuthProvider {
  presetId: 'moonshot-kimi-code' | 'minimax-cn' | 'github-copilot' | 'minimax-global' | 'nous';
  name: string;
  subtitleKey:
    | 'mobile.onboarding.providerKimiSub'
    | 'mobile.onboarding.providerMinimaxCnSub'
    | 'mobile.onboarding.providerCopilotSub'
    | 'mobile.onboarding.providerMinimaxGlobalSub'
    | 'mobile.onboarding.providerNousSub';
}

export function deviceOAuthProvidersForLocale(locale: SupportedLocale): MobileDeviceOAuthProvider[] {
  const kimi: MobileDeviceOAuthProvider = {
    presetId: 'moonshot-kimi-code',
    name: 'Kimi Code',
    subtitleKey: 'mobile.onboarding.providerKimiSub',
  };
  const minimaxCn: MobileDeviceOAuthProvider = {
    presetId: 'minimax-cn',
    name: 'MiniMax (CN)',
    subtitleKey: 'mobile.onboarding.providerMinimaxCnSub',
  };
  const copilot: MobileDeviceOAuthProvider = {
    presetId: 'github-copilot',
    name: 'GitHub Copilot',
    subtitleKey: 'mobile.onboarding.providerCopilotSub',
  };
  const minimaxGlobal: MobileDeviceOAuthProvider = {
    presetId: 'minimax-global',
    name: 'MiniMax Global',
    subtitleKey: 'mobile.onboarding.providerMinimaxGlobalSub',
  };
  const nous: MobileDeviceOAuthProvider = {
    presetId: 'nous',
    name: 'Nous Research',
    subtitleKey: 'mobile.onboarding.providerNousSub',
  };
  return isCnRegionLocale(locale)
    ? [kimi, minimaxCn, copilot, minimaxGlobal, nous]
    : [copilot, kimi, minimaxGlobal, nous, minimaxCn];
}

export function defaultMobileBotFallbackRole(language: SupportedLocale): string {
  return translateForShared(language)('onboarding.defaultBotFallbackRole');
}

export function fallbackMobileBotTemplates(language: SupportedLocale): MobileBotTemplate[] {
  const t = translateForShared(language);
  return [
    {
      id: 'general-partner',
      category: 'general',
      name: t('onboarding.tpl.generalPartner.name'),
      summary: t('onboarding.tpl.generalPartner.summary'),
      role: t('onboarding.tpl.generalPartner.role'),
      avatar: { kind: 'tidekin', shape: 'tide', tone: 'coral', expression: 'calm' },
      avatarColor: 'coral',
      starterPrompts: [
        t('onboarding.tpl.generalPartner.starter1'),
        t('onboarding.tpl.generalPartner.starter2'),
        t('onboarding.tpl.generalPartner.starter3'),
      ],
    },
    {
      id: 'code-craft',
      category: 'dev',
      name: t('onboarding.tpl.codeCraft.name'),
      summary: t('onboarding.tpl.codeCraft.summary'),
      role: t('onboarding.tpl.codeCraft.role'),
      avatar: { kind: 'tidekin', shape: 'pebble', tone: 'cobalt', expression: 'curious' },
      avatarColor: 'cobalt',
      starterPrompts: [
        t('onboarding.tpl.codeCraft.starter1'),
        t('onboarding.tpl.codeCraft.starter2'),
        t('onboarding.tpl.codeCraft.starter3'),
      ],
    },
    {
      id: 'research-writer',
      category: 'research',
      name: t('onboarding.tpl.researchWriter.name'),
      summary: t('onboarding.tpl.researchWriter.summary'),
      role: t('onboarding.tpl.researchWriter.role'),
      avatar: { kind: 'tidekin', shape: 'drop', tone: 'sage', expression: 'curious' },
      avatarColor: 'sage',
      allowWebSearch: true,
      starterPrompts: [
        t('onboarding.tpl.researchWriter.starter1'),
        t('onboarding.tpl.researchWriter.starter2'),
        t('onboarding.tpl.researchWriter.starter3'),
      ],
    },
    {
      id: 'docs-editor',
      category: 'office',
      name: t('onboarding.tpl.docsEditor.name'),
      summary: t('onboarding.tpl.docsEditor.summary'),
      role: t('onboarding.tpl.docsEditor.role'),
      avatar: { kind: 'tidekin', shape: 'owl', tone: 'amber', expression: 'calm' },
      avatarColor: 'amber',
      starterPrompts: [
        t('onboarding.tpl.docsEditor.starter1'),
        t('onboarding.tpl.docsEditor.starter2'),
        t('onboarding.tpl.docsEditor.starter3'),
      ],
    },
    {
      id: 'personal-organizer',
      category: 'personal',
      name: t('onboarding.tpl.personalOrganizer.name'),
      summary: t('onboarding.tpl.personalOrganizer.summary'),
      role: t('onboarding.tpl.personalOrganizer.role'),
      avatar: { kind: 'tidekin', shape: 'sprout', tone: 'teal', expression: 'happy' },
      avatarColor: 'teal',
      starterPrompts: [
        t('onboarding.tpl.personalOrganizer.starter1'),
        t('onboarding.tpl.personalOrganizer.starter2'),
        t('onboarding.tpl.personalOrganizer.starter3'),
      ],
    },
    {
      id: 'learning-coach',
      category: 'learning',
      name: t('onboarding.tpl.learningCoach.name'),
      summary: t('onboarding.tpl.learningCoach.summary'),
      role: t('onboarding.tpl.learningCoach.role'),
      avatar: { kind: 'tidekin', shape: 'star', tone: 'violet', expression: 'happy' },
      avatarColor: 'violet',
      starterPrompts: [
        t('onboarding.tpl.learningCoach.starter1'),
        t('onboarding.tpl.learningCoach.starter2'),
        t('onboarding.tpl.learningCoach.starter3'),
      ],
    },
  ];
}

/**
 * Offline / older-host fallback for the 4 built-in Flow templates, localized via shared i18n keys.
 */
export function fallbackMobileFlowTemplates(language: SupportedLocale): MobileOnboardingFlowTemplate[] {
  const t = translateForShared(language);
  return [
    {
      id: 'code-risk-audit',
      category: 'dev',
      name: t('presets.flowTemplate.codeRiskAudit.name'),
      nameKey: 'presets.flowTemplate.codeRiskAudit.name',
      description: t('presets.flowTemplate.codeRiskAudit.description'),
      descriptionKey: 'presets.flowTemplate.codeRiskAudit.description',
      goal: 'Inspect target code files and produce an evidence-backed risk review table ordered by severity.',
      steps: [
        {
          id: 's1',
          instruction: 'Read the target files and focus area specified in inputs.',
          required: true,
          kind: 'instruction',
        },
        {
          id: 's2',
          instruction: 'Identify correctness, security, data-loss, and compatibility risks with file/line evidence.',
          required: true,
          kind: 'instruction',
        },
        {
          id: 's3',
          instruction: 'Return a structured JSON array of findings with severity, location, issue, and fix.',
          required: true,
          kind: 'instruction',
        },
      ],
      inputFields: [
        { name: 'targetDir', type: 'directory', required: false, placeholder: 'Select folder to inspect' },
        {
          name: 'focus',
          type: 'select',
          required: true,
          defaultValue: 'all',
          options: ['all', 'security', 'performance', 'correctness'],
        },
        { name: 'notes', type: 'textarea', required: false, placeholder: 'Optional PR diff or context' },
      ],
      output: 'JSON array of findings: [{ severity, location, issue, recommendation }]',
      outputMode: 'table',
      completion: 'Every finding cites concrete file evidence and actionable remediation.',
      silentWhenNoUpdate: false,
      suggestedCron: '0 10 * * 1-5',
    },
    {
      id: 'weekly-workspace-digest',
      category: 'office',
      name: t('presets.flowTemplate.weeklyDigest.name'),
      nameKey: 'presets.flowTemplate.weeklyDigest.name',
      description: t('presets.flowTemplate.weeklyDigest.description'),
      descriptionKey: 'presets.flowTemplate.weeklyDigest.description',
      goal: 'Summarize concrete progress from workspace documents into a crisp, ready-to-share weekly report.',
      steps: [
        {
          id: 's1',
          instruction: 'Review provided materials or authorized workspace files.',
          required: true,
          kind: 'instruction',
        },
        {
          id: 's2',
          instruction: 'Group real progress into Completed, In Progress, Next Week, and Blockers.',
          required: true,
          kind: 'instruction',
        },
      ],
      inputFields: [
        {
          name: 'audience',
          type: 'select',
          required: true,
          defaultValue: 'team',
          options: ['team', 'leadership', 'partner'],
        },
        {
          name: 'highlights',
          type: 'textarea',
          required: false,
          placeholder: 'Optional extra milestones to emphasize',
        },
        { name: 'includeRisks', type: 'boolean', required: false, defaultValue: true },
      ],
      output: 'Concise Markdown weekly digest with cited source files',
      outputMode: 'markdown',
      completion: 'Contains structured sections backed by real evidence with placeholders where info is missing.',
      silentWhenNoUpdate: false,
      suggestedCron: '0 16 * * 5',
    },
    {
      id: 'docs-freshness-audit',
      category: 'office',
      name: t('presets.flowTemplate.docsFreshness.name'),
      nameKey: 'presets.flowTemplate.docsFreshness.name',
      description: t('presets.flowTemplate.docsFreshness.description'),
      descriptionKey: 'presets.flowTemplate.docsFreshness.description',
      goal: 'Audit documentation files and flag outdated or contradictory sections with suggested edits.',
      steps: [
        {
          id: 's1',
          instruction: 'Inspect documentation files in the workspace or target directory.',
          required: true,
          kind: 'instruction',
        },
        {
          id: 's2',
          instruction: 'List stale or conflicting entries categorized as Update, Merge, or Archive.',
          required: true,
          kind: 'instruction',
        },
      ],
      inputFields: [
        { name: 'docsDir', type: 'directory', required: false },
        { name: 'maxItems', type: 'number', required: false, defaultValue: 20 },
      ],
      output: 'JSON array of documentation issues: [{ file, action, reason }]',
      outputMode: 'table',
      completion: 'All flagged items include file path, category, and rationale; report no-update if clean.',
      silentWhenNoUpdate: true,
      suggestedCron: '0 10 1 * *',
    },
    {
      id: 'topic-intelligence-radar',
      category: 'radar',
      name: t('presets.flowTemplate.topicRadar.name'),
      nameKey: 'presets.flowTemplate.topicRadar.name',
      description: t('presets.flowTemplate.topicRadar.description'),
      descriptionKey: 'presets.flowTemplate.topicRadar.description',
      goal: 'Collect substantive recent developments on the configured topic and explain why each matters.',
      steps: [
        {
          id: 's1',
          instruction: 'Gather substantive updates on the given topic from provided sources or authorized tools.',
          required: true,
          kind: 'instruction',
        },
        {
          id: 's2',
          instruction: 'Filter out noise and summarize each update with source and impact.',
          required: true,
          kind: 'instruction',
        },
      ],
      inputFields: [
        { name: 'topic', type: 'text', required: true, placeholder: 'e.g. SolidJS, Electron, AI Agents' },
        { name: 'depth', type: 'select', required: false, defaultValue: 'brief', options: ['brief', 'detailed'] },
        { name: 'referenceFile', type: 'file', required: false },
      ],
      output: 'Structured digest with title, source, and why-it-matters commentary',
      outputMode: 'markdown',
      completion: 'Each item is grounded with a source; calls flow_report_no_update if nothing substantive changed.',
      silentWhenNoUpdate: true,
      suggestedCron: '0 9 * * 1-5',
    },
  ];
}

export function buildMobileBotTemplateBlueprint(
  tpl: MobileBotTemplate,
  language: SupportedLocale,
): MobileOnboardingBlueprint {
  const t = translateForShared(language);
  return {
    recommendedKind: 'bot',
    kindReason: t('onboarding.heuristic.botKindReason'),
    confidence: 'high',
    source: 'template',
    bot: {
      name: tpl.name,
      summary: tpl.summary,
      role: tpl.role,
      avatar: tpl.avatar,
      starterPrompts: [...tpl.starterPrompts],
      permissionPolicy: 'workspace_auto',
      allowWebSearch: tpl.allowWebSearch,
    },
  };
}

export function buildMobileFlowTemplateBlueprint(
  tpl: MobileOnboardingFlowTemplate,
  language: SupportedLocale,
): MobileOnboardingBlueprint {
  const t = translateForShared(language);
  const steps = (tpl.steps?.length ? tpl.steps : [{ id: 's1', instruction: tpl.goal, required: true }]).map(
    (s, idx) => ({
      id: s.id?.trim() || `s${idx + 1}`,
      title: s.title?.trim() || t('onboarding.heuristic.stepLabel', { index: idx + 1 }),
      instruction: s.instruction,
      kind: s.kind === 'condition' || s.kind === 'approval' ? s.kind : ('instruction' as const),
      required: s.required !== false,
    }),
  );
  const edges =
    steps.length > 1 ? steps.slice(0, -1).map((step, idx) => ({ from: step.id, to: steps[idx + 1]!.id })) : undefined;

  return {
    recommendedKind: 'flow',
    kindReason: t('onboarding.heuristic.flowKindReason'),
    confidence: 'high',
    source: 'template',
    bot: {
      name: tpl.name,
      summary: tpl.description || tpl.goal.slice(0, 140),
      role: tpl.goal,
      starterPrompts: [],
      permissionPolicy: 'workspace_auto',
    },
    flow: {
      name: tpl.name,
      goal: tpl.goal,
      steps,
      ...(edges ? { edges } : {}),
      ...(tpl.inputFields?.length ? { inputFields: tpl.inputFields.map((field) => ({ ...field })) } : {}),
      output: tpl.output?.trim() || t('onboarding.heuristic.output'),
      outputMode: tpl.outputMode ?? 'markdown',
      completion: tpl.completion?.trim() || t('onboarding.heuristic.completion'),
      silentWhenNoUpdate: tpl.silentWhenNoUpdate === true,
      ...(tpl.suggestedCron
        ? {
            optionalSchedule: {
              enabled: false,
              label: tpl.suggestedCron,
              cron: tpl.suggestedCron,
            },
          }
        : {}),
    },
  };
}

/**
 * Ensures a blueprint has a valid `flow` draft when switching to or enforcing Flow kind
 * (matching Desktop BlueprintPreviewCard's seamless BOT <-> Flow conversion).
 */
export function ensureMobileBlueprintFlow(
  blueprint: MobileOnboardingBlueprint,
  language: SupportedLocale,
): MobileOnboardingBlueprint {
  const t = translateForShared(language);
  if (blueprint.flow) {
    return {
      ...blueprint,
      recommendedKind: 'flow',
      ...(blueprint.recommendedKind !== 'flow' ? { kindReason: t('onboarding.heuristic.flowKindReason') } : {}),
    };
  }
  const fallbackName = blueprint.bot.name.trim() || t('onboarding.heuristic.defaultFlowName');
  const fallbackGoal = (blueprint.bot.summary || blueprint.bot.role).trim().slice(0, 400) || fallbackName;
  return {
    ...blueprint,
    recommendedKind: 'flow',
    kindReason: t('onboarding.heuristic.flowKindReason'),
    flow: {
      name: fallbackName,
      goal: fallbackGoal,
      steps: [
        {
          id: 's1',
          title: t('onboarding.heuristic.stepLabel', { index: 1 }),
          instruction: blueprint.bot.role.trim().slice(0, 800) || fallbackGoal,
          kind: 'instruction',
          required: true,
        },
      ],
      output: t('onboarding.heuristic.output'),
      outputMode: 'markdown',
      completion: t('onboarding.heuristic.completion'),
    },
  };
}

/**
 * Ensures `recommendedKind` and `kindReason` stay aligned when switching back to or enforcing BOT kind.
 */
export function ensureMobileBlueprintBot(
  blueprint: MobileOnboardingBlueprint,
  language: SupportedLocale,
): MobileOnboardingBlueprint {
  const t = translateForShared(language);
  return {
    ...blueprint,
    recommendedKind: 'bot',
    ...(blueprint.recommendedKind !== 'bot' ? { kindReason: t('onboarding.heuristic.botKindReason') } : {}),
  };
}
