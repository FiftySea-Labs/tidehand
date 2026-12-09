import type { EntityAvatarConfig } from '@tidehand/avatar-kit';
import { isCnRegionLocale, translateForShared, type SupportedLocale } from '@tidehand/i18n';

export type MobileOnboardingEntityKind = 'bot' | 'flow';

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
    output: string;
    outputMode: 'markdown' | 'json' | 'table';
    completion: string;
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
