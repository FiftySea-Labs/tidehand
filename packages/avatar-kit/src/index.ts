export {
  avatarPresetStyle,
  avatarStylePacks,
  groupedAvatarPresets,
  shufflePreset,
  avatarPreset,
  avatarPresets,
  type AvatarPreset,
  type AvatarStyleId,
  type AvatarStylePack,
  type PresetSection,
  isAvatarPreset,
  presetAvatar,
} from './presets';
export { avatarFrame, type AvatarFrameOptions } from './artwork/frame';
export {
  AVATAR_AMBIENT_BREATH_MS,
  AVATAR_IDLE_CYCLE_SECONDS,
  AVATAR_PINNED_AMBIENT_LIMIT,
  AVATAR_POKE_DURATION_SECONDS,
  avatarAmbientDelayMs,
  avatarPhaseOffset,
  sampleIdleBlink,
} from './motion';
export type { AvatarLayer } from './artwork/vector';
export {
  allocateAvatarPreset,
  type AvatarEntityKind,
  type AvatarImageMimeType,
  type EntityAvatarConfig,
  entityInitial,
  type FlowAvatarHints,
  fnv1aHash,
  isSingleGrapheme,
  normalizeEntityAvatarConfig,
  resolveBotAvatar,
  resolveDefaultBotAvatar,
  resolveDefaultFlowAvatar,
  resolveFlowAvatar,
} from './schema';
export {
  AVATAR_LIVE_STATES,
  AVATAR_STATE_PRIORITY,
  aggregateAvatarStates,
  type AvatarLiveState,
  type AvatarRunSnapshot,
  isAnimatedAvatarState,
  type ResolveAvatarStateInput,
  resolveEntityAvatarState,
} from './state';
export {
  AVATAR_TONE_IDS,
  AVATAR_TONE_PALETTES,
  type AvatarToneId,
  type AvatarTonePalette,
  isAvatarToneId,
  normalizeAvatarTone,
} from './tones';
