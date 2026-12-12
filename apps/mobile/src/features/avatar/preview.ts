import { allocateAvatarPreset, type EntityAvatarConfig } from '@tidehand/avatar-kit';
import type { MobileBotSummary } from '../bots/botChatStore';
import type { MobileFlowSummary } from '../flows/flowStore';

/** Offline rosters can already contain archived BOTs. Count each ID once. */
export function previewNewBotAvatar(
  roster: readonly MobileBotSummary[],
  archived: readonly MobileBotSummary[],
  choice?: EntityAvatarConfig,
): EntityAvatarConfig {
  if (choice) return choice;
  const byId = new Map(roster.map((bot) => [bot.id, bot]));
  for (const bot of archived) byId.set(bot.id, bot);
  return allocateAvatarPreset('bot', Array.from(byId.values()));
}

/** Avatar-only changes arrive in the overview without advancing the definition version. */
export function flowWithOverviewAvatar(
  detail: MobileFlowSummary | null,
  overview: MobileFlowSummary | undefined,
): MobileFlowSummary | null {
  if (!detail || !overview?.avatar || overview.id !== detail.id || overview.version < detail.version) return detail;
  return { ...detail, avatar: overview.avatar };
}
