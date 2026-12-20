import {
  type AvatarEntityKind,
  type AvatarImageMimeType,
  type AvatarStyleId,
  avatarPresetStyle,
  type EntityAvatarConfig,
  isSingleGrapheme,
  shufflePreset,
  resolveDefaultBotAvatar,
  resolveDefaultFlowAvatar,
} from '@tidehand/avatar-kit';
import { PresetGrid } from './avatar/PresetGrid';
import { useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { pickMobileAvatarPhoto } from '../features/media/avatarCache';
import { tMobile, type MobileLanguage } from '../i18n';
import { CENTERED_MODAL_MIN_WIDTH } from '../theme/adaptiveLayout';
import { useMobileTheme } from '../theme/ThemeProvider';
import { MobileEntityAvatar } from './EntityAvatar';
import { KeyboardAwareBottomSheet, useKeyboardHeight } from './KeyboardAwareBottomSheet';
import { Reicon } from './Reicon';
import { useReliableWindowDimensions } from './ResponsiveLayout';

type SheetTab = 'presets' | 'emoji' | 'photo';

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

function initialTabFor(config: EntityAvatarConfig): SheetTab {
  if (config.kind === 'image') return 'photo';
  if (config.kind === 'emoji' || config.kind === 'initials') return 'emoji';
  return 'presets';
}

export interface AvatarPickerContentProps {
  active: boolean;
  language: MobileLanguage;
  entity: AvatarEntityKind;
  entityId: string;
  name?: string;
  value: EntityAvatarConfig;
  onUploadPhoto?: (dataBase64: string, mimeType?: string) => Promise<{ assetId: string; mimeType: string }>;
  onChange: (next: EntityAvatarConfig) => void;
  onUploadingChange?: (uploading: boolean) => void;
  fillHeight?: boolean;
  cutoutColor?: string;
}

/**
 * Reusable Avatar picker body supporting Preset packs, Emoji/Initials, and Custom Photo upload.
 * Embedded directly inside full-height sheets (such as `BotEditorModal`) to avoid nested `<Modal>` stacks,
 * and wrapped by `AvatarPickerSheet` for standalone callers.
 */
export function AvatarPickerContent(props: AvatarPickerContentProps) {
  const { theme } = useMobileTheme();
  const { width: windowWidth } = useReliableWindowDimensions();
  const isAndroidPhoneFullScreen =
    Boolean(props.fillHeight) && Platform.OS === 'android' && windowWidth < CENTERED_MODAL_MIN_WIDTH;
  const androidKeyboardLift = useKeyboardHeight(isAndroidPhoneFullScreen);
  const [tab, setTab] = useState<SheetTab>(() => initialTabFor(props.value));
  const [style, setStyle] = useState<AvatarStyleId>(() => avatarPresetStyle(props.value));
  const [emojiText, setEmojiText] = useState(props.value.kind === 'emoji' ? props.value.emoji : '');
  const [uploading, setUploading] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);
  const mountedRef = useRef(true);
  const onUploadingChangeRef = useRef(props.onUploadingChange);
  onUploadingChangeRef.current = props.onUploadingChange;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      onUploadingChangeRef.current?.(false);
    };
  }, []);

  useEffect(() => {
    onUploadingChangeRef.current?.(uploading);
  }, [uploading]);

  useEffect(() => {
    if (!props.active) return;
    setTab(initialTabFor(props.value));
    setStyle(avatarPresetStyle(props.value));
    setEmojiText(props.value.kind === 'emoji' ? props.value.emoji : '');
    setErrorText(null);
  }, [props.active, props.entity]);

  const selectedPresetId = props.value.kind === 'preset' ? props.value.id : undefined;

  useEffect(() => {
    if (selectedPresetId) {
      setStyle(avatarPresetStyle(selectedPresetId));
    }
  }, [selectedPresetId]);

  const tabs: Array<{ id: SheetTab; label: string }> = [
    { id: 'presets', label: tMobile(props.language, 'common.avatar.tab.presets') },
    { id: 'emoji', label: tMobile(props.language, 'common.avatar.tab.emoji') },
    { id: 'photo', label: tMobile(props.language, 'common.avatar.tab.photo') },
  ];

  const curatedEmojis = props.entity === 'bot' ? CURATED_BOT_EMOJIS : CURATED_FLOW_EMOJIS;

  function handleShuffle() {
    setTab('presets');
    props.onChange(shufflePreset(props.entity, props.value, style));
  }

  function handleReset() {
    const fallback =
      props.entity === 'flow' ? resolveDefaultFlowAvatar(props.entityId) : resolveDefaultBotAvatar(props.entityId);
    setTab(initialTabFor(fallback));
    setStyle(avatarPresetStyle(fallback));
    props.onChange(fallback);
  }

  async function handlePickPhoto() {
    if (uploading || !props.onUploadPhoto) return;
    setUploading(true);
    setErrorText(null);
    try {
      const picked = await pickMobileAvatarPhoto();
      if (!picked || !mountedRef.current) return;
      const uploaded = await props.onUploadPhoto(picked.dataBase64, picked.mimeType);
      if (!mountedRef.current) return;
      const mimeType: AvatarImageMimeType =
        uploaded.mimeType === 'image/png' || uploaded.mimeType === 'image/jpeg' ? uploaded.mimeType : 'image/webp';
      props.onChange({
        kind: 'image',
        version: 2,
        assetId: uploaded.assetId,
        mimeType,
        tone: props.value.tone,
      });
    } catch (err) {
      if (!mountedRef.current) return;
      const code = err instanceof Error ? err.message : '';
      if (code === 'PHOTO_PERMISSION_DENIED') {
        setErrorText(tMobile(props.language, 'common.avatar.photoPermissionDenied'));
      } else if (code === 'AVATAR_TOO_LARGE') {
        setErrorText(tMobile(props.language, 'common.avatar.photoTooLarge'));
      } else {
        setErrorText(tMobile(props.language, 'common.avatar.photoLoadFailed'));
      }
    } finally {
      if (mountedRef.current) {
        setUploading(false);
      }
    }
  }

  return (
    <View style={[styles.body, props.fillHeight ? styles.bodyFill : null]}>
      <View
        style={[
          styles.previewRow,
          props.fillHeight
            ? [styles.previewCard, { backgroundColor: theme.colors.surface, borderColor: theme.colors.border }]
            : null,
        ]}
      >
        <MobileEntityAvatar
          entity={props.entity}
          config={props.value}
          name={props.name}
          size={60}
          seed={props.entityId || props.name}
          hero={props.active}
          pokeable={props.active}
          cutoutColor={props.cutoutColor ?? theme.colors.surface}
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
              accessibilityRole="tab"
              accessibilityState={{ selected: active }}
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

      {tab === 'presets' ? (
        <PresetGrid
          entity={props.entity}
          style={style}
          onStyleChange={setStyle}
          language={props.language}
          value={props.value}
          onSelect={props.onChange}
          fillHeight={props.fillHeight}
        />
      ) : (
        <ScrollView
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode="interactive"
          automaticallyAdjustKeyboardInsets
          contentContainerStyle={androidKeyboardLift > 0 ? { paddingBottom: 16 + androidKeyboardLift } : undefined}
          style={props.fillHeight ? styles.scrollFill : styles.scrollBounded}
        >
          {tab === 'emoji' ? (
            <View style={{ gap: 12 }}>
              <View style={styles.emojiInputRow}>
                <TextInput
                  value={emojiText}
                  onChangeText={(raw) => {
                    setEmojiText(raw);
                    const trimmed = raw.trim();
                    if (isSingleGrapheme(trimmed)) {
                      props.onChange({ kind: 'emoji', version: 2, emoji: trimmed, tone: props.value.tone });
                    }
                  }}
                  placeholder={tMobile(props.language, 'common.avatar.emojiPlaceholder')}
                  placeholderTextColor={theme.colors.muted}
                  style={[
                    styles.emojiInput,
                    {
                      backgroundColor: props.fillHeight ? theme.colors.surface : theme.colors.background,
                      borderColor: theme.colors.border,
                      color: theme.colors.text,
                    },
                  ]}
                />
                <Pressable
                  onPress={() => props.onChange({ kind: 'initials', version: 2, tone: props.value.tone })}
                  style={[
                    styles.pillBtn,
                    {
                      backgroundColor: props.value.kind === 'initials' ? theme.colors.ctaNeutral : theme.colors.quiet,
                      borderColor: props.value.kind === 'initials' ? 'transparent' : theme.colors.border,
                    },
                  ]}
                >
                  <Text
                    style={{
                      color: props.value.kind === 'initials' ? theme.colors.onCtaNeutral : theme.colors.text,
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
                      accessibilityRole="button"
                      accessibilityState={{ selected }}
                      onPress={() => {
                        setEmojiText(emoji);
                        props.onChange({ kind: 'emoji', version: 2, emoji, tone: props.value.tone });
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
                      backgroundColor: theme.colors.ctaNeutral,
                      borderColor: 'transparent',
                      opacity: uploading || !props.onUploadPhoto ? 0.6 : 1,
                    },
                  ]}
                >
                  {uploading ? (
                    <ActivityIndicator size="small" color={theme.colors.onCtaNeutral} />
                  ) : (
                    <Reicon name="image" color={theme.colors.onCtaNeutral} size={15} boxSize={18} />
                  )}
                  <Text style={{ color: theme.colors.onCtaNeutral, fontSize: 13.5, fontWeight: '600' }}>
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
        </ScrollView>
      )}
    </View>
  );
}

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

  return (
    <KeyboardAwareBottomSheet visible={props.visible} onClose={props.onClose} maxHeightRatio={0.86}>
      <View style={[styles.head, { borderBottomColor: theme.colors.border }]}>
        <Text style={{ color: theme.colors.text, fontSize: 16, fontWeight: '700', flex: 1 }}>
          {tMobile(props.language, 'common.avatar.edit')}
        </Text>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={tMobile(props.language, 'common.action.close')}
          onPress={props.onClose}
          hitSlop={8}
        >
          <Reicon name="x" color={theme.colors.muted} size={17} />
        </Pressable>
      </View>

      <AvatarPickerContent
        active={props.visible}
        language={props.language}
        entity={props.entity}
        entityId={props.entityId}
        name={props.name}
        value={props.value}
        onUploadPhoto={props.onUploadPhoto}
        onChange={props.onChange}
      />

      <View style={[styles.foot, { borderTopColor: theme.colors.border }]}>
        <Pressable onPress={props.onClose} style={[styles.doneBtn, { backgroundColor: theme.colors.ctaNeutral }]}>
          <Text style={{ color: theme.colors.onCtaNeutral, fontSize: 15, fontWeight: '600' }}>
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
    flexShrink: 1,
    padding: 16,
    gap: 16,
  },
  bodyFill: {
    flex: 1,
  },
  previewCard: {
    paddingHorizontal: 14,
    paddingVertical: 12,
    borderRadius: 14,
    borderCurve: 'continuous',
    borderWidth: StyleSheet.hairlineWidth,
  },
  scrollBounded: {
    maxHeight: 324,
    flexShrink: 1,
  },
  scrollFill: {
    flex: 1,
  },
  previewRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
  },
  previewActions: {
    flexShrink: 1,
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
