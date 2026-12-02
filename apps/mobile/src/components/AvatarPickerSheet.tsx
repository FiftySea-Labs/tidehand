import {
  AVATAR_TONE_IDS,
  type AvatarEntityKind,
  type AvatarImageMimeType,
  type AvatarToneId,
  type EntityAvatarConfig,
  FLOW_SYMBOL_IDS,
  type FlowSymbolId,
  isSingleGrapheme,
  PIXEL_SHAPE_IDS,
  type PixelShapeId,
  resolveDefaultBotAvatar,
  resolveDefaultFlowAvatar,
  TIDEKIN_SHAPE_IDS,
  type TidekinShapeId,
} from '@tidehand/avatar-kit';
import { useEffect, useState } from 'react';
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { pickMobileAvatarPhoto } from '../features/media/avatarCache';
import { tMobile, type MobileLanguage } from '../i18n';
import { useMobileTheme } from '../theme/ThemeProvider';
import { MobileEntityAvatar } from './EntityAvatar';
import { KeyboardAwareBottomSheet } from './KeyboardAwareBottomSheet';
import { Reicon } from './Reicon';

type SheetTab = 'tidekin' | 'pixel' | 'symbol' | 'emoji' | 'photo';

const CURATED_BOT_EMOJIS = [
  '🤖',
  '🦊',
  '🐙',
  '🦉',
  '🐝',
  '🐳',
  '🧠',
  '⚡',
  '🧭',
  '🔭',
  '🧪',
  '🛠️',
  '📚',
  '✍️',
  '🎯',
  '🌿',
  '🔥',
  '🌊',
] as const;

const CURATED_FLOW_EMOJIS = [
  '⚡',
  '🔁',
  '📥',
  '📤',
  '📊',
  '🧪',
  '🚀',
  '🛡️',
  '🔔',
  '🧹',
  '🔍',
  '📦',
  '🗂️',
  '🧾',
  '🌐',
  '⏱️',
  '🧠',
  '✅',
] as const;

function initialTabFor(entity: AvatarEntityKind, config: EntityAvatarConfig): SheetTab {
  if (config.kind === 'image') return 'photo';
  if (config.kind === 'emoji' || config.kind === 'initials') return 'emoji';
  if (entity === 'flow') return 'symbol';
  if (config.kind === 'pixel') return 'pixel';
  return 'tidekin';
}

function randomPick<T>(items: readonly T[], exclude?: T): T {
  const pool = exclude !== undefined && items.length > 1 ? items.filter((item) => item !== exclude) : items;
  return pool[Math.floor(Math.random() * pool.length)] ?? items[0]!;
}

/**
 * Unified Mobile BottomSheet for customizing BOT and Flow avatars:
 * Tidekin / Pixel / Flow Symbols, Emoji & Initials, 8 semantic tones, and JIT 1:1 photo upload.
 */
export function AvatarPickerSheet(props: {
  visible: boolean;
  language: MobileLanguage;
  entity: AvatarEntityKind;
  entityId: string;
  name?: string;
  value: EntityAvatarConfig;
  onUploadPhoto?: (dataBase64: string, mimeType?: string) => Promise<{ assetId: string; mimeType: string }>;
  onChange: (next: EntityAvatarConfig) => void;
  onClose: () => void;
}) {
  const { theme } = useMobileTheme();
  const [tab, setTab] = useState<SheetTab>(() => initialTabFor(props.entity, props.value));
  const [emojiText, setEmojiText] = useState(props.value.kind === 'emoji' ? props.value.emoji : '');
  const [uploading, setUploading] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);

  useEffect(() => {
    if (!props.visible) return;
    setTab(initialTabFor(props.entity, props.value));
    setEmojiText(props.value.kind === 'emoji' ? props.value.emoji : '');
    setErrorText(null);
  }, [props.visible, props.entity]);

  const tabs: Array<{ id: SheetTab; label: string }> =
    props.entity === 'bot'
      ? [
          { id: 'tidekin', label: tMobile(props.language, 'common.avatar.tab.tidekin') },
          { id: 'pixel', label: tMobile(props.language, 'common.avatar.tab.pixel') },
          { id: 'emoji', label: tMobile(props.language, 'common.avatar.tab.emoji') },
          { id: 'photo', label: tMobile(props.language, 'common.avatar.tab.photo') },
        ]
      : [
          { id: 'symbol', label: tMobile(props.language, 'common.avatar.tab.symbol') },
          { id: 'emoji', label: tMobile(props.language, 'common.avatar.tab.emoji') },
          { id: 'photo', label: tMobile(props.language, 'common.avatar.tab.photo') },
        ];

  const curatedEmojis = props.entity === 'bot' ? CURATED_BOT_EMOJIS : CURATED_FLOW_EMOJIS;

  function setTone(tone: AvatarToneId) {
    props.onChange({ ...props.value, tone });
  }

  function handleShuffle() {
    const nextTone = randomPick(AVATAR_TONE_IDS, props.value.tone);
    if (props.entity === 'flow') {
      const nextSymbol = randomPick(FLOW_SYMBOL_IDS, props.value.kind === 'symbol' ? props.value.symbol : undefined);
      setTab('symbol');
      props.onChange({ kind: 'symbol', symbol: nextSymbol, tone: nextTone });
      return;
    }
    if (tab === 'pixel') {
      const nextPixel = randomPick(PIXEL_SHAPE_IDS, props.value.kind === 'pixel' ? props.value.shape : undefined);
      props.onChange({ kind: 'pixel', shape: nextPixel, tone: nextTone });
      return;
    }
    const nextShape = randomPick(TIDEKIN_SHAPE_IDS, props.value.kind === 'tidekin' ? props.value.shape : undefined);
    setTab('tidekin');
    props.onChange({ kind: 'tidekin', shape: nextShape, tone: nextTone });
  }

  function handleReset() {
    const fallback =
      props.entity === 'flow' ? resolveDefaultFlowAvatar(props.entityId) : resolveDefaultBotAvatar(props.entityId);
    setTab(initialTabFor(props.entity, fallback));
    props.onChange(fallback);
  }

  async function handlePickPhoto() {
    if (uploading || !props.onUploadPhoto) return;
    setUploading(true);
    setErrorText(null);
    try {
      const picked = await pickMobileAvatarPhoto();
      if (!picked) return;
      const uploaded = await props.onUploadPhoto(picked.dataBase64, picked.mimeType);
      const mimeType: AvatarImageMimeType =
        uploaded.mimeType === 'image/png' || uploaded.mimeType === 'image/jpeg' ? uploaded.mimeType : 'image/webp';
      props.onChange({
        kind: 'image',
        assetId: uploaded.assetId,
        mimeType,
        tone: props.value.tone,
      });
    } catch (err) {
      const code = err instanceof Error ? err.message : '';
      if (code === 'PHOTO_PERMISSION_DENIED') {
        setErrorText(tMobile(props.language, 'common.avatar.photoPermissionDenied'));
      } else if (code === 'AVATAR_TOO_LARGE') {
        setErrorText(tMobile(props.language, 'common.avatar.photoTooLarge'));
      } else {
        setErrorText(tMobile(props.language, 'common.avatar.photoLoadFailed'));
      }
    } finally {
      setUploading(false);
    }
  }

  return (
    <KeyboardAwareBottomSheet visible={props.visible} onClose={props.onClose} maxHeightRatio={0.86}>
      <View style={[styles.head, { borderBottomColor: theme.colors.border }]}>
        <Text style={{ color: theme.colors.text, fontSize: 16, fontWeight: '700', flex: 1 }}>
          {tMobile(props.language, 'common.avatar.edit')}
        </Text>
        <Pressable onPress={props.onClose} hitSlop={8}>
          <Reicon name="x" color={theme.colors.muted} size={17} />
        </Pressable>
      </View>

      <ScrollView contentContainerStyle={styles.body} style={{ maxHeight: 520 }}>
        <View style={styles.previewRow}>
          <MobileEntityAvatar
            entity={props.entity}
            config={props.value}
            name={props.name}
            size={60}
            cutoutColor={theme.colors.surface}
          />
          <View style={styles.previewActions}>
            <Pressable
              onPress={handleShuffle}
              style={[styles.pillBtn, { borderColor: theme.colors.border, backgroundColor: theme.colors.quiet }]}
            >
              <Text style={{ color: theme.colors.text, fontSize: 13, fontWeight: '600' }}>
                {tMobile(props.language, 'common.avatar.shuffle')}
              </Text>
            </Pressable>
            <Pressable
              onPress={handleReset}
              style={[styles.pillBtn, { borderColor: theme.colors.border, backgroundColor: theme.colors.quiet }]}
            >
              <Text style={{ color: theme.colors.textSecondary, fontSize: 13, fontWeight: '500' }}>
                {tMobile(props.language, 'common.avatar.reset')}
              </Text>
            </Pressable>
          </View>
        </View>

        <View style={[styles.tabBar, { backgroundColor: theme.colors.quiet }]}>
          {tabs.map((item) => {
            const active = tab === item.id;
            return (
              <Pressable
                key={item.id}
                onPress={() => setTab(item.id)}
                style={[styles.tabItem, active ? { backgroundColor: theme.colors.surface } : null]}
              >
                <Text
                  style={{
                    color: active ? theme.colors.text : theme.colors.muted,
                    fontSize: 13,
                    fontWeight: active ? '600' : '500',
                  }}
                >
                  {item.label}
                </Text>
              </Pressable>
            );
          })}
        </View>

        {tab === 'tidekin' ? (
          <View style={styles.grid4}>
            {TIDEKIN_SHAPE_IDS.map((shape: TidekinShapeId) => {
              const selected = props.value.kind === 'tidekin' && props.value.shape === shape;
              return (
                <Pressable
                  key={shape}
                  onPress={() => props.onChange({ kind: 'tidekin', shape, tone: props.value.tone })}
                  style={[
                    styles.cell,
                    {
                      backgroundColor: selected ? theme.colors.selected : 'transparent',
                      borderColor: selected ? theme.colors.action : 'transparent',
                    },
                  ]}
                >
                  <MobileEntityAvatar
                    entity="bot"
                    config={{ kind: 'tidekin', shape, tone: props.value.tone }}
                    size={44}
                    cutoutColor={theme.colors.surface}
                  />
                </Pressable>
              );
            })}
          </View>
        ) : null}

        {tab === 'pixel' ? (
          <View style={styles.grid3}>
            {PIXEL_SHAPE_IDS.map((shape: PixelShapeId) => {
              const selected = props.value.kind === 'pixel' && props.value.shape === shape;
              return (
                <Pressable
                  key={shape}
                  onPress={() => props.onChange({ kind: 'pixel', shape, tone: props.value.tone })}
                  style={[
                    styles.cell,
                    {
                      backgroundColor: selected ? theme.colors.selected : 'transparent',
                      borderColor: selected ? theme.colors.action : 'transparent',
                    },
                  ]}
                >
                  <MobileEntityAvatar
                    entity="bot"
                    config={{ kind: 'pixel', shape, tone: props.value.tone }}
                    size={44}
                    cutoutColor={theme.colors.surface}
                  />
                </Pressable>
              );
            })}
          </View>
        ) : null}

        {tab === 'symbol' ? (
          <View style={styles.grid4}>
            {FLOW_SYMBOL_IDS.map((symbol: FlowSymbolId) => {
              const selected = props.value.kind === 'symbol' && props.value.symbol === symbol;
              return (
                <Pressable
                  key={symbol}
                  onPress={() => props.onChange({ kind: 'symbol', symbol, tone: props.value.tone })}
                  style={[
                    styles.cell,
                    {
                      backgroundColor: selected ? theme.colors.selected : 'transparent',
                      borderColor: selected ? theme.colors.action : 'transparent',
                    },
                  ]}
                >
                  <MobileEntityAvatar
                    entity="flow"
                    config={{ kind: 'symbol', symbol, tone: props.value.tone }}
                    size={44}
                    cutoutColor={theme.colors.surface}
                  />
                </Pressable>
              );
            })}
          </View>
        ) : null}

        {tab === 'emoji' ? (
          <View style={{ gap: 12 }}>
            <View style={styles.emojiInputRow}>
              <TextInput
                value={emojiText}
                onChangeText={(raw) => {
                  setEmojiText(raw);
                  const trimmed = raw.trim();
                  if (isSingleGrapheme(trimmed)) {
                    props.onChange({ kind: 'emoji', emoji: trimmed, tone: props.value.tone });
                  }
                }}
                placeholder={tMobile(props.language, 'common.avatar.emojiPlaceholder')}
                placeholderTextColor={theme.colors.muted}
                style={[
                  styles.emojiInput,
                  {
                    backgroundColor: theme.colors.background,
                    borderColor: theme.colors.border,
                    color: theme.colors.text,
                  },
                ]}
              />
              <Pressable
                onPress={() => props.onChange({ kind: 'initials', tone: props.value.tone })}
                style={[
                  styles.pillBtn,
                  {
                    backgroundColor: props.value.kind === 'initials' ? theme.colors.action : theme.colors.quiet,
                    borderColor: props.value.kind === 'initials' ? 'transparent' : theme.colors.border,
                  },
                ]}
              >
                <Text
                  style={{
                    color: props.value.kind === 'initials' ? theme.colors.onAction : theme.colors.text,
                    fontSize: 12.5,
                    fontWeight: '600',
                  }}
                >
                  {tMobile(props.language, 'common.avatar.initials')}
                </Text>
              </Pressable>
            </View>
            <View style={styles.emojiGrid}>
              {curatedEmojis.map((emoji) => {
                const selected = props.value.kind === 'emoji' && props.value.emoji === emoji;
                return (
                  <Pressable
                    key={emoji}
                    onPress={() => {
                      setEmojiText(emoji);
                      props.onChange({ kind: 'emoji', emoji, tone: props.value.tone });
                    }}
                    style={[
                      styles.emojiBtn,
                      {
                        backgroundColor: selected ? theme.colors.selected : 'transparent',
                        borderColor: selected ? theme.colors.action : 'transparent',
                      },
                    ]}
                  >
                    <Text style={{ fontSize: 22 }}>{emoji}</Text>
                  </Pressable>
                );
              })}
            </View>
          </View>
        ) : null}

        {tab === 'photo' ? (
          <View style={styles.photoBox}>
            <View style={styles.previewActions}>
              <Pressable
                disabled={uploading || !props.onUploadPhoto}
                onPress={() => void handlePickPhoto()}
                style={[
                  styles.pillBtn,
                  {
                    backgroundColor: theme.colors.action,
                    borderColor: 'transparent',
                    opacity: uploading || !props.onUploadPhoto ? 0.6 : 1,
                  },
                ]}
              >
                {uploading ? (
                  <ActivityIndicator size="small" color={theme.colors.onAction} />
                ) : (
                  <Reicon name="image" color={theme.colors.onAction} size={15} boxSize={18} />
                )}
                <Text style={{ color: theme.colors.onAction, fontSize: 13.5, fontWeight: '600' }}>
                  {uploading
                    ? tMobile(props.language, 'common.avatar.uploading')
                    : props.value.kind === 'image'
                      ? tMobile(props.language, 'common.avatar.replacePhoto')
                      : tMobile(props.language, 'common.avatar.uploadPhoto')}
                </Text>
              </Pressable>
              {props.value.kind === 'image' ? (
                <Pressable
                  onPress={handleReset}
                  style={[styles.pillBtn, { borderColor: theme.colors.border, backgroundColor: theme.colors.quiet }]}
                >
                  <Text style={{ color: theme.colors.textSecondary, fontSize: 13, fontWeight: '500' }}>
                    {tMobile(props.language, 'common.avatar.removePhoto')}
                  </Text>
                </Pressable>
              ) : null}
            </View>
            <Text style={{ color: theme.colors.muted, fontSize: 12 }}>
              {tMobile(props.language, 'common.avatar.photoHint')}
            </Text>
            {errorText ? (
              <Text style={{ color: theme.colors.dangerFg, fontSize: 12.5, textAlign: 'center' }}>{errorText}</Text>
            ) : null}
          </View>
        ) : null}

        <View style={[styles.toneSection, { borderTopColor: theme.colors.border }]}>
          <View style={styles.toneHeader}>
            <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '600' }}>
              {tMobile(props.language, 'common.avatar.color')}
            </Text>
            {(() => {
              const activePalette = theme.avatarTones[props.value.tone] ?? theme.avatarTones.coral;
              return (
                <View style={[styles.toneBadge, { backgroundColor: activePalette.bg }]}>
                  <View style={[styles.toneBadgeDot, { backgroundColor: activePalette.fg }]} />
                  <Text style={{ color: activePalette.fg, fontSize: 11.5, fontWeight: '600' }}>
                    {tMobile(props.language, `mobile.avatarColor.${props.value.tone}`)}
                  </Text>
                </View>
              );
            })()}
          </View>
          <View style={styles.toneBar}>
            {AVATAR_TONE_IDS.map((tone) => {
              const active = props.value.tone === tone;
              const palette = theme.avatarTones[tone] ?? theme.avatarTones.coral;
              const outerRadius = props.entity === 'flow' ? 9 : 15;
              const innerRadius = props.entity === 'flow' ? 4 : 7;
              return (
                <Pressable
                  key={tone}
                  onPress={() => setTone(tone)}
                  style={[
                    styles.swatchOuter,
                    {
                      borderRadius: outerRadius,
                      borderColor: active ? palette.fg : theme.colors.border,
                      borderWidth: active ? 2 : StyleSheet.hairlineWidth,
                      backgroundColor: active ? theme.colors.surface : palette.bg,
                    },
                  ]}
                >
                  <View
                    style={[
                      styles.swatchInner,
                      {
                        width: active ? 22 : 14,
                        height: active ? 22 : 14,
                        borderRadius: active ? outerRadius - 3 : innerRadius,
                        backgroundColor: palette.fg,
                      },
                    ]}
                  >
                    {active ? (
                      <Reicon name="check" color={palette.bg} size={12} strokeWidth={2.2} boxSize={14} />
                    ) : null}
                  </View>
                </Pressable>
              );
            })}
          </View>
        </View>
      </ScrollView>

      <View style={[styles.foot, { borderTopColor: theme.colors.border }]}>
        <Pressable onPress={props.onClose} style={[styles.doneBtn, { backgroundColor: theme.colors.action }]}>
          <Text style={{ color: theme.colors.onAction, fontSize: 15, fontWeight: '600' }}>
            {tMobile(props.language, 'common.action.done')}
          </Text>
        </Pressable>
      </View>
    </KeyboardAwareBottomSheet>
  );
}

const styles = StyleSheet.create({
  head: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 18,
    paddingVertical: 14,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  body: {
    padding: 18,
    gap: 16,
  },
  previewRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
  },
  previewActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    flexWrap: 'wrap',
  },
  pillBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 14,
    height: 36,
    borderRadius: 18,
    borderWidth: StyleSheet.hairlineWidth,
  },
  tabBar: {
    flexDirection: 'row',
    padding: 4,
    borderRadius: 12,
    gap: 4,
  },
  tabItem: {
    flex: 1,
    height: 32,
    borderRadius: 9,
    alignItems: 'center',
    justifyContent: 'center',
  },
  grid4: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
  },
  grid3: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 10,
  },
  cell: {
    width: '22.5%',
    aspectRatio: 1,
    borderRadius: 14,
    borderWidth: 1.5,
    alignItems: 'center',
    justifyContent: 'center',
  },
  emojiInputRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  emojiInput: {
    flex: 1,
    height: 38,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 12,
    fontSize: 15,
  },
  emojiGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6,
  },
  emojiBtn: {
    width: '15%',
    aspectRatio: 1,
    borderRadius: 10,
    borderWidth: 1.5,
    alignItems: 'center',
    justifyContent: 'center',
  },
  photoBox: {
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 20,
    gap: 12,
  },
  toneSection: {
    gap: 10,
    paddingTop: 14,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  toneHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  toneBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 9,
    height: 22,
    borderRadius: 11,
  },
  toneBadgeDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
  },
  toneBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  swatchOuter: {
    width: 30,
    height: 30,
    alignItems: 'center',
    justifyContent: 'center',
  },
  swatchInner: {
    alignItems: 'center',
    justifyContent: 'center',
  },
  foot: {
    paddingHorizontal: 18,
    paddingVertical: 12,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  doneBtn: {
    height: 44,
    borderRadius: 12,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
