import { type EntityAvatarConfig, resolveBotAvatar } from '@tidehand/avatar-kit';
import type { MobileBotSummary } from '../../features/bots/botChatStore';
import { defaultMobileBotFallbackRole } from '../../features/onboarding/onboardingTypes';
import type { MobileLanguage } from '../../i18n';
import type { MobilePermissionPolicy } from '../PermissionPolicyPicker';

export const MAX_BOT_STARTER_PROMPTS = 4;

export interface BotEditorDraft {
  name: string;
  role: string;
  summary: string;
  groupId: string;
  starterPrompts: string[];
  permissionPolicy: MobilePermissionPolicy;
  avatarChoice?: EntityAvatarConfig;
}

export interface BotEditorCreatePayload {
  name: string;
  role: string;
  summary?: string;
  avatar?: EntityAvatarConfig;
  starterPrompts?: string[];
  groupId?: string;
  permissionPolicy?: MobilePermissionPolicy;
  confirmedHighRisk?: boolean;
}

export interface BotEditorUpdatePatch {
  name?: string;
  role?: string;
  summary?: string;
  avatar?: EntityAvatarConfig;
  starterPrompts?: string[];
  groupId?: string | null;
  permissionPolicy?: MobilePermissionPolicy;
  confirmedHighRisk?: boolean;
}

function policyRank(policy?: string): number {
  return policy === 'trusted' ? 2 : policy === 'workspace_auto' ? 1 : 0;
}

/**
 * Returns whether selecting `candidate` requires privilege elevation beyond `baselinePolicy`.
 * Selecting `trusted` when the BOT is already `trusted` is NOT an elevation.
 */
export function isBotPermissionElevation(
  candidate: MobilePermissionPolicy,
  baselinePolicy: MobilePermissionPolicy,
): boolean {
  return (
    policyRank(candidate) > policyRank(baselinePolicy) || (candidate === 'trusted' && baselinePolicy !== 'trusted')
  );
}

/**
 * Returns whether a permission option should be blocked for the current user and host capabilities.
 */
export function isBotPermissionOptionBlocked(options: {
  candidate: MobilePermissionPolicy;
  baselinePolicy: MobilePermissionPolicy;
  ownerAccess: boolean;
  canElevate: boolean;
}): boolean {
  if (!options.ownerAccess) {
    return policyRank(options.candidate) > policyRank(options.baselinePolicy);
  }
  return !options.canElevate && isBotPermissionElevation(options.candidate, options.baselinePolicy);
}

/**
 * Normalizes editable starter prompts into trimmed non-empty strings capped at `MAX_BOT_STARTER_PROMPTS`.
 */
export function normalizeStarterPrompts(items: readonly string[] | undefined): string[] {
  if (!items || items.length === 0) return [];
  return items
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(0, MAX_BOT_STARTER_PROMPTS);
}

/**
 * Compares two `EntityAvatarConfig` instances by semantic fields so reverting an avatar back to
 * its original preset, emoji, image asset, or initials accurately clears the dirty state.
 */
export function areAvatarConfigsEqual(a: EntityAvatarConfig | undefined, b: EntityAvatarConfig | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  if (a.kind !== b.kind || a.tone !== b.tone) return false;
  if (a.kind === 'preset' && b.kind === 'preset') {
    return a.id === b.id;
  }
  if (a.kind === 'emoji' && b.kind === 'emoji') {
    return a.emoji === b.emoji;
  }
  if (a.kind === 'image' && b.kind === 'image') {
    return a.assetId === b.assetId && a.mimeType === b.mimeType;
  }
  return a.kind === 'initials' && b.kind === 'initials';
}

function areStringArraysEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/**
 * Hydrates initial editor form state for either Create or Edit mode.
 */
export function buildInitialBotEditorDraft(options: {
  isEdit: boolean;
  bot?: MobileBotSummary;
  ownerAccess: boolean;
}): BotEditorDraft {
  if (options.isEdit && options.bot) {
    return {
      name: options.bot.name,
      role: options.bot.role ?? '',
      summary: options.bot.summary ?? '',
      groupId: options.bot.groupId ?? '',
      starterPrompts: normalizeStarterPrompts(options.bot.starterPrompts),
      permissionPolicy: options.bot.permissionPolicy ?? 'workspace_auto',
      avatarChoice: undefined,
    };
  }
  return {
    name: '',
    role: '',
    summary: '',
    groupId: '',
    starterPrompts: [],
    permissionPolicy: options.ownerAccess ? 'workspace_auto' : 'ask',
    avatarChoice: undefined,
  };
}

/**
 * Determines whether the user has unsaved edits compared against the initial baseline.
 */
export function isBotEditorDirty(
  draft: BotEditorDraft,
  options: { isEdit: boolean; bot?: MobileBotSummary; ownerAccess: boolean },
): boolean {
  const normalizedStarters = normalizeStarterPrompts(draft.starterPrompts);
  if (options.isEdit && options.bot) {
    const baselinePolicy: MobilePermissionPolicy = options.bot.permissionPolicy ?? 'workspace_auto';
    const baselineAvatar = resolveBotAvatar(options.bot);
    const avatarChanged =
      draft.avatarChoice !== undefined && !areAvatarConfigsEqual(draft.avatarChoice, baselineAvatar);
    return (
      draft.name.trim() !== options.bot.name.trim() ||
      draft.role.trim() !== (options.bot.role ?? '').trim() ||
      draft.summary.trim() !== (options.bot.summary ?? '').trim() ||
      draft.groupId !== (options.bot.groupId ?? '') ||
      draft.permissionPolicy !== baselinePolicy ||
      !areStringArraysEqual(normalizedStarters, normalizeStarterPrompts(options.bot.starterPrompts)) ||
      avatarChanged
    );
  }

  const defaultPolicy: MobilePermissionPolicy = options.ownerAccess ? 'workspace_auto' : 'ask';
  return (
    draft.name.trim().length > 0 ||
    draft.role.trim().length > 0 ||
    draft.summary.trim().length > 0 ||
    draft.groupId.length > 0 ||
    normalizedStarters.length > 0 ||
    draft.avatarChoice !== undefined ||
    draft.permissionPolicy !== defaultPolicy
  );
}

/**
 * Builds the `remote.botCreate` payload while enforcing mobile ACL boundaries.
 */
export function buildBotCreatePayload(
  draft: BotEditorDraft,
  options: { language: MobileLanguage; ownerAccess: boolean },
): BotEditorCreatePayload {
  const effectiveRole = draft.role.trim() || defaultMobileBotFallbackRole(options.language);
  const starterPrompts = normalizeStarterPrompts(draft.starterPrompts);
  const nextPolicy: MobilePermissionPolicy = options.ownerAccess ? draft.permissionPolicy : 'ask';
  const isElevating = nextPolicy === 'trusted';
  return {
    name: draft.name.trim(),
    role: effectiveRole,
    summary: draft.summary.trim() || undefined,
    ...(draft.avatarChoice ? { avatar: draft.avatarChoice } : {}),
    starterPrompts: starterPrompts.length > 0 ? starterPrompts : undefined,
    groupId: options.ownerAccess && draft.groupId ? draft.groupId : undefined,
    permissionPolicy: nextPolicy,
    ...(isElevating ? { confirmedHighRisk: true } : {}),
  };
}

/**
 * Builds the `remote.botUpdate` patch while preserving monotonic tightening for non-owners
 * and tagging privilege elevation with `confirmedHighRisk`.
 */
export function buildBotUpdatePatch(
  draft: BotEditorDraft,
  bot: MobileBotSummary,
  options: { language: MobileLanguage; ownerAccess: boolean },
): BotEditorUpdatePatch {
  const effectiveRole = draft.role.trim() || defaultMobileBotFallbackRole(options.language);
  const starterPrompts = normalizeStarterPrompts(draft.starterPrompts);
  const baselinePolicy: MobilePermissionPolicy = bot.permissionPolicy ?? 'workspace_auto';
  const baselineAvatar = resolveBotAvatar(bot);
  const avatarChanged = draft.avatarChoice !== undefined && !areAvatarConfigsEqual(draft.avatarChoice, baselineAvatar);

  const patch: BotEditorUpdatePatch = {
    name: draft.name.trim(),
    role: effectiveRole,
    // Explicitly send empty string when cleared so JSON-RPC preserves the `summary` key and the host clears it.
    summary: draft.summary.trim(),
    ...(avatarChanged && draft.avatarChoice ? { avatar: draft.avatarChoice } : {}),
    starterPrompts,
  };

  let isElevating = false;
  if (options.ownerAccess) {
    patch.groupId = draft.groupId || null;
    if (draft.permissionPolicy !== baselinePolicy) {
      patch.permissionPolicy = draft.permissionPolicy;
      if (policyRank(draft.permissionPolicy) > policyRank(baselinePolicy)) {
        isElevating = true;
      }
    }
  } else if (draft.permissionPolicy === 'ask' && baselinePolicy !== 'ask') {
    patch.permissionPolicy = 'ask';
  }

  if (isElevating) {
    patch.confirmedHighRisk = true;
  }

  return patch;
}
