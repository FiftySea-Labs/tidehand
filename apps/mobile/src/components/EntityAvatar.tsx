import {
  type AvatarEntityKind,
  type AvatarLiveState,
  type EntityAvatarConfig,
  entityInitial,
  resolveBotAvatar,
  resolveFlowAvatar,
} from '@tidehand/avatar-kit';
import * as Haptics from 'expo-haptics';
import { Image as ExpoImage } from 'expo-image';
import { memo, useState } from 'react';
import { Platform, Pressable, StyleSheet, Text, View } from 'react-native';
import { isAvatarBusy } from '../features/avatar/motion';
import { useMobileAvatarImageUri } from '../features/media/avatarCache';
import { useMobileTheme } from '../theme/ThemeProvider';
import { AmbientBreathView } from './avatar/AmbientBreathView';
import { AvatarArt, useAvatarState } from './avatar/AvatarArt';

type AvatarProps = {
  size?: number;
  state?: AvatarLiveState;
  cutoutColor?: string;
  hero?: boolean;
  /** Stable entity ID used to stagger concurrent idle breathing and blink phases. */
  seed?: string;
  /** Enable zero-repaint UI-thread ambient breathing on idle pinned BOT/Flow tiles. */
  ambientBreath?: boolean;
  /** Allow tap-to-poke bounce feedback on non-navigation focused BOT/Flow avatars. */
  pokeable?: boolean;
};

type BotIdentity = { id: string; name?: string; avatarColor?: string; avatar?: EntityAvatarConfig };
type FlowIdentity = { id: string; name?: string; avatar?: EntityAvatarConfig };

function AvatarBadge({
  state,
  size,
  cutoutColor,
  showActivity,
}: {
  state: AvatarLiveState;
  size: number;
  cutoutColor?: string;
  showActivity: boolean;
}) {
  const { theme } = useMobileTheme();
  if (state === 'idle' || state === 'offline' || (isAvatarBusy(state) && !showActivity)) return null;
  const { colors } = theme;
  const backgroundColor =
    state === 'waiting'
      ? colors.warning
      : state === 'error'
        ? colors.danger
        : state === 'done'
          ? colors.success
          : state === 'thinking'
            ? colors.info
            : colors.action;
  const diameter = Math.max(9, Math.round(size * 0.19) + 4);
  const height = state === 'working' ? Math.round(diameter * 0.67) : diameter;
  return (
    <View
      pointerEvents="none"
      style={{
        position: 'absolute',
        bottom: Math.round(size * 0.13 - height / 2),
        right: Math.round(size * 0.11 - diameter / 2),
        width: diameter,
        height,
        backgroundColor,
        borderWidth: 2,
        borderColor: cutoutColor ?? colors.surface,
        borderRadius: state === 'error' ? 3 : diameter / 2,
        transform: state === 'error' ? [{ rotate: '45deg' }] : undefined,
      }}
    />
  );
}

function CustomImage({ assetId, size, fallback }: { assetId: string; size: number; fallback: React.ReactElement }) {
  const imageUri = useMobileAvatarImageUri(assetId);
  const [failed, setFailed] = useState(false);
  if (!imageUri || failed) return fallback;
  return (
    <ExpoImage
      source={{ uri: imageUri }}
      style={{ width: size, height: size, borderRadius: Math.round(size * 0.28) }}
      contentFit="cover"
      cachePolicy="memory-disk"
      onError={() => setFailed(true)}
    />
  );
}

export const MobileEntityAvatar = memo(function MobileEntityAvatar(
  props: AvatarProps & {
    entity: AvatarEntityKind;
    config: EntityAvatarConfig;
    name?: string;
  },
) {
  const { theme } = useMobileTheme();
  const { size = 42, hero = false, ambientBreath = false, pokeable = false, seed, config, name, entity } = props;
  const state = useAvatarState(props.state ?? 'idle');
  const [pokeToken, setPokeToken] = useState(0);
  const canPoke = Boolean(pokeable && config.kind === 'preset' && !theme.reduceMotion);
  const mountAmbientWrapper = props.ambientBreath !== undefined;
  const ambientActive = Boolean(ambientBreath && !hero && state === 'idle' && !theme.reduceMotion);
  const initial = (
    <Text
      allowFontScaling={false}
      numberOfLines={1}
      style={{ color: theme.avatarTones[config.tone].fg, fontSize: Math.round(size * 0.64), fontWeight: '700' }}
    >
      {entityInitial(name, entity === 'bot' ? 'B' : 'F')}
    </Text>
  );
  const artwork =
    config.kind === 'preset' ? (
      <AvatarArt
        key={config.id}
        id={config.id}
        size={size}
        state={state}
        dark={theme.scheme === 'dark'}
        hero={hero}
        reduceMotion={theme.reduceMotion}
        seed={seed}
        pokeToken={pokeToken}
      />
    ) : config.kind === 'image' ? (
      <CustomImage key={config.assetId} assetId={config.assetId} size={size} fallback={initial} />
    ) : config.kind === 'emoji' ? (
      <Text
        allowFontScaling={false}
        numberOfLines={1}
        style={{ fontSize: Math.round(size * 0.74), lineHeight: size, color: theme.colors.text }}
      >
        {config.emoji}
      </Text>
    ) : (
      initial
    );
  const body = (
    <View style={[styles.root, { width: size, height: size, opacity: state === 'offline' ? 0.56 : 1 }]}>
      {mountAmbientWrapper ? (
        <AmbientBreathView active={ambientActive} seed={seed ?? name ?? entity}>
          {artwork}
        </AmbientBreathView>
      ) : (
        artwork
      )}
      <AvatarBadge
        state={state}
        size={size}
        cutoutColor={props.cutoutColor}
        showActivity={config.kind !== 'preset' || (entity === 'bot' && theme.reduceMotion)}
      />
    </View>
  );
  if (!canPoke) return body;
  return (
    <Pressable
      onPress={() => {
        if (state !== 'idle') return;
        if (Platform.OS === 'ios') {
          void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
        }
        setPokeToken((count) => count + 1);
      }}
      accessibilityRole="button"
    >
      {body}
    </Pressable>
  );
});

export function MobileBotAvatar({ bot, ...props }: AvatarProps & { bot: BotIdentity }) {
  return (
    <MobileEntityAvatar
      key={bot.id}
      {...props}
      seed={props.seed ?? bot.id}
      entity="bot"
      config={resolveBotAvatar(bot)}
      name={bot.name}
    />
  );
}

export function MobileFlowAvatar({
  flow,
  hasSchedule,
  ...props
}: AvatarProps & { flow: FlowIdentity; hasSchedule?: boolean }) {
  return (
    <MobileEntityAvatar
      key={flow.id}
      {...props}
      seed={props.seed ?? flow.id}
      entity="flow"
      config={resolveFlowAvatar(flow, { hasSchedule })}
      name={flow.name}
    />
  );
}

/** The mosaic has one live status. Each member retains their own static silhouette. */
export const MobileGroupAvatar = memo(function MobileGroupAvatar(
  props: AvatarProps & {
    members: readonly BotIdentity[];
    fallbackId: string;
    fallbackName: string;
  },
) {
  const { theme } = useMobileTheme();
  const { size = 42 } = props;
  const state = useAvatarState(props.state ?? 'idle');
  const items = props.members.length ? props.members.slice(0, 4) : [{ id: props.fallbackId, name: props.fallbackName }];
  const cellSize = Math.floor((size - 4) / 2);
  return (
    <View
      style={[
        styles.root,
        styles.mosaic,
        {
          width: size,
          height: size,
          opacity: state === 'offline' ? 0.56 : 1,
          borderRadius: Math.round(size * 0.28),
          backgroundColor: theme.colors.quiet,
        },
      ]}
    >
      {items.map((bot) => (
        <MobileBotAvatar key={bot.id} bot={bot} size={cellSize} />
      ))}
      <AvatarBadge state={state} size={size} cutoutColor={props.cutoutColor} showActivity />
    </View>
  );
});

const styles = StyleSheet.create({
  root: { position: 'relative', alignItems: 'center', justifyContent: 'center', flexShrink: 0 },
  mosaic: { flexDirection: 'row', flexWrap: 'wrap', padding: 2, alignContent: 'center' },
});
