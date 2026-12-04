import type { AvatarToneId, EntityAvatarConfig } from '@tidehand/avatar-kit';
import { translateForShared, type SharedStaticKey, type SupportedLocale } from '@tidehand/i18n';

export type BotTemplateCategory = 'general' | 'dev' | 'research' | 'office' | 'personal' | 'learning';

export interface BuiltinBotTemplate {
  id: string;
  category: BotTemplateCategory;
  avatar: EntityAvatarConfig;
  avatarColor: AvatarToneId;
  permissionPolicy: 'workspace_auto';
  allowShell: false;
  allowWebSearch?: boolean;
  nameKey: SharedStaticKey;
  summaryKey: SharedStaticKey;
  roleKey: SharedStaticKey;
  starterKeys: readonly [SharedStaticKey, SharedStaticKey, SharedStaticKey];
}

export interface LocalizedBotTemplate {
  id: string;
  category: BotTemplateCategory;
  name: string;
  summary: string;
  role: string;
  avatar: EntityAvatarConfig;
  avatarColor: AvatarToneId;
  permissionPolicy: 'workspace_auto';
  allowShell: false;
  allowWebSearch?: boolean;
  starterPrompts: string[];
}

/**
 * Neutral default role instructions used when a user creates a BOT with only a name.
 */
export function defaultBotFallbackRole(language: SupportedLocale): string {
  return translateForShared(language)('onboarding.defaultBotFallbackRole');
}

/**
 * Curated zero-token local-first built-in BOT starter templates.
 */
export const BUILTIN_BOT_TEMPLATES: readonly BuiltinBotTemplate[] = [
  {
    id: 'general-partner',
    category: 'general',
    avatar: { kind: 'tidekin', shape: 'tide', tone: 'coral', expression: 'calm' },
    avatarColor: 'coral',
    permissionPolicy: 'workspace_auto',
    allowShell: false,
    nameKey: 'onboarding.tpl.generalPartner.name',
    summaryKey: 'onboarding.tpl.generalPartner.summary',
    roleKey: 'onboarding.tpl.generalPartner.role',
    starterKeys: [
      'onboarding.tpl.generalPartner.starter1',
      'onboarding.tpl.generalPartner.starter2',
      'onboarding.tpl.generalPartner.starter3',
    ],
  },
  {
    id: 'code-craft',
    category: 'dev',
    avatar: { kind: 'tidekin', shape: 'pebble', tone: 'cobalt', expression: 'curious' },
    avatarColor: 'cobalt',
    permissionPolicy: 'workspace_auto',
    allowShell: false,
    nameKey: 'onboarding.tpl.codeCraft.name',
    summaryKey: 'onboarding.tpl.codeCraft.summary',
    roleKey: 'onboarding.tpl.codeCraft.role',
    starterKeys: [
      'onboarding.tpl.codeCraft.starter1',
      'onboarding.tpl.codeCraft.starter2',
      'onboarding.tpl.codeCraft.starter3',
    ],
  },
  {
    id: 'research-writer',
    category: 'research',
    avatar: { kind: 'tidekin', shape: 'drop', tone: 'sage', expression: 'curious' },
    avatarColor: 'sage',
    permissionPolicy: 'workspace_auto',
    allowShell: false,
    allowWebSearch: true,
    nameKey: 'onboarding.tpl.researchWriter.name',
    summaryKey: 'onboarding.tpl.researchWriter.summary',
    roleKey: 'onboarding.tpl.researchWriter.role',
    starterKeys: [
      'onboarding.tpl.researchWriter.starter1',
      'onboarding.tpl.researchWriter.starter2',
      'onboarding.tpl.researchWriter.starter3',
    ],
  },
  {
    id: 'docs-editor',
    category: 'office',
    avatar: { kind: 'tidekin', shape: 'owl', tone: 'amber', expression: 'calm' },
    avatarColor: 'amber',
    permissionPolicy: 'workspace_auto',
    allowShell: false,
    nameKey: 'onboarding.tpl.docsEditor.name',
    summaryKey: 'onboarding.tpl.docsEditor.summary',
    roleKey: 'onboarding.tpl.docsEditor.role',
    starterKeys: [
      'onboarding.tpl.docsEditor.starter1',
      'onboarding.tpl.docsEditor.starter2',
      'onboarding.tpl.docsEditor.starter3',
    ],
  },
  {
    id: 'personal-organizer',
    category: 'personal',
    avatar: { kind: 'tidekin', shape: 'sprout', tone: 'teal', expression: 'happy' },
    avatarColor: 'teal',
    permissionPolicy: 'workspace_auto',
    allowShell: false,
    nameKey: 'onboarding.tpl.personalOrganizer.name',
    summaryKey: 'onboarding.tpl.personalOrganizer.summary',
    roleKey: 'onboarding.tpl.personalOrganizer.role',
    starterKeys: [
      'onboarding.tpl.personalOrganizer.starter1',
      'onboarding.tpl.personalOrganizer.starter2',
      'onboarding.tpl.personalOrganizer.starter3',
    ],
  },
  {
    id: 'learning-coach',
    category: 'learning',
    avatar: { kind: 'tidekin', shape: 'star', tone: 'violet', expression: 'happy' },
    avatarColor: 'violet',
    permissionPolicy: 'workspace_auto',
    allowShell: false,
    nameKey: 'onboarding.tpl.learningCoach.name',
    summaryKey: 'onboarding.tpl.learningCoach.summary',
    roleKey: 'onboarding.tpl.learningCoach.role',
    starterKeys: [
      'onboarding.tpl.learningCoach.starter1',
      'onboarding.tpl.learningCoach.starter2',
      'onboarding.tpl.learningCoach.starter3',
    ],
  },
];

export function localizeBotTemplates(language: SupportedLocale): LocalizedBotTemplate[] {
  const t = translateForShared(language);
  return BUILTIN_BOT_TEMPLATES.map((tpl) => ({
    id: tpl.id,
    category: tpl.category,
    name: t(tpl.nameKey),
    summary: t(tpl.summaryKey),
    role: t(tpl.roleKey),
    avatar: { ...tpl.avatar },
    avatarColor: tpl.avatarColor,
    permissionPolicy: tpl.permissionPolicy,
    allowShell: tpl.allowShell,
    ...(tpl.allowWebSearch ? { allowWebSearch: true } : {}),
    starterPrompts: tpl.starterKeys.map((k) => t(k)),
  }));
}

export function findBotTemplate(id: string, language: SupportedLocale): LocalizedBotTemplate | undefined {
  return localizeBotTemplates(language).find((item) => item.id === id);
}
