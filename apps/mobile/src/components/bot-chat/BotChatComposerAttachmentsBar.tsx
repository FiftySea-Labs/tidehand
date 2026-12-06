import * as Haptics from 'expo-haptics';
import { Image as ExpoImage } from 'expo-image';
import { Pressable, Text, View } from 'react-native';
import { getFileVisualKind } from '@tidehand/composer-kit';
import type { MobileLocationSnapshot } from '@tidehand/remote-protocol';
import { botChatScreenStyles as styles, type ComposerAttachmentItem } from '../../features/bots/botChatScreenStyles';
import type { MobileLanguage } from '../../i18n';
import { tMobile, translateMobile } from '../../i18n';
import { useMobileTheme } from '../../theme/ThemeProvider';
import { Reicon } from '../Reicon';
import { fileVisualMobileColor, fileVisualToMobileIcon } from '../WebBrandIcon';

export interface BotChatComposerQuote {
  id: string;
  text: string;
  imageUri?: string;
  imageName?: string;
}

export interface BotChatComposerAttachmentsBarProps {
  language: MobileLanguage;
  quotedMessage: BotChatComposerQuote | null;
  editingMessageId: string | null;
  feedbackNotice: string | null;
  voiceListening: boolean;
  showScreenshotPill: boolean;
  attachedLocation: MobileLocationSnapshot | null;
  attachments: ComposerAttachmentItem[];
  onClearQuoteOrEdit: () => void;
  onToggleVoice: () => void;
  onAttachRecentScreenshot: () => void;
  onDismissScreenshotPill: () => void;
  onClearLocation: () => void;
  onInsertAttachmentRef: (att: { id: string; name: string; mimeType?: string; kind: 'image' | 'file' }) => void;
  onRetryAttachment: (localId: string) => void;
  onRemoveAttachment: (localId: string) => void;
}

export function BotChatComposerAttachmentsBar(props: BotChatComposerAttachmentsBarProps) {
  const { theme } = useMobileTheme();
  const {
    language,
    quotedMessage,
    editingMessageId,
    feedbackNotice,
    voiceListening,
    showScreenshotPill,
    attachedLocation,
    attachments,
    onClearQuoteOrEdit,
    onToggleVoice,
    onAttachRecentScreenshot,
    onDismissScreenshotPill,
    onClearLocation,
    onInsertAttachmentRef,
    onRetryAttachment,
    onRemoveAttachment,
  } = props;

  return (
    <>
      {quotedMessage || editingMessageId ? (
        <View
          style={[
            styles.noticePill,
            {
              backgroundColor: theme.colors.surface,
              borderColor: theme.colors.border,
              flexDirection: 'row',
              alignItems: 'center',
              gap: 8,
            },
          ]}
        >
          {!editingMessageId && quotedMessage?.imageUri ? (
            <ExpoImage
              source={{ uri: quotedMessage.imageUri }}
              style={styles.quoteThumb}
              contentFit="cover"
              cachePolicy="memory-disk"
            />
          ) : null}
          <Text style={{ color: theme.colors.textSecondary, fontSize: 12, flex: 1 }} numberOfLines={1}>
            {editingMessageId
              ? tMobile(language, 'mobile.bots.editingMessageToResend')
              : `${tMobile(language, 'mobile.bots.quoting')}${
                  quotedMessage?.text.trim()
                    ? quotedMessage.text
                    : (quotedMessage?.imageName ?? tMobile(language, 'mobile.bots.image2'))
                }`}
          </Text>
          <Pressable onPress={onClearQuoteOrEdit} hitSlop={6}>
            <Reicon name="x" color={theme.colors.muted} size={13} boxSize={16} />
          </Pressable>
        </View>
      ) : null}

      {feedbackNotice ? (
        <View style={[styles.noticePill, { backgroundColor: theme.colors.surface, borderColor: theme.colors.border }]}>
          <Text style={{ color: theme.colors.textSecondary, fontSize: 12, fontWeight: '500' }}>{feedbackNotice}</Text>
        </View>
      ) : null}

      {attachments.length > 0 || attachedLocation || showScreenshotPill || voiceListening ? (
        <View style={styles.attachChipsRow}>
          {voiceListening ? (
            <Pressable
              onPress={onToggleVoice}
              style={[
                styles.attachChip,
                {
                  backgroundColor: theme.colors.selected,
                  borderColor: theme.colors.accent,
                },
              ]}
            >
              <Reicon name="mic" color={theme.colors.accent} size={13} boxSize={16} />
              <Text style={{ color: theme.colors.accent, fontSize: 12, fontWeight: '600' }}>
                {tMobile(language, 'mobile.bots.voiceListeningHint')}
              </Text>
            </Pressable>
          ) : null}

          {showScreenshotPill ? (
            <View
              style={[
                styles.attachChip,
                {
                  backgroundColor: theme.colors.selected,
                  borderColor: theme.colors.accent,
                },
              ]}
            >
              <Pressable
                onPress={onAttachRecentScreenshot}
                style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}
              >
                <Reicon name="image" color={theme.colors.accent} size={13} boxSize={16} />
                <Text style={{ color: theme.colors.accent, fontSize: 12, fontWeight: '600' }}>
                  {tMobile(language, 'mobile.bots.screenshotAttachPrompt')}
                </Text>
              </Pressable>
              <Pressable onPress={onDismissScreenshotPill} hitSlop={8}>
                <Reicon name="x" color={theme.colors.accent} size={12} boxSize={14} />
              </Pressable>
            </View>
          ) : null}

          {attachedLocation ? (
            <View
              style={[
                styles.attachChip,
                {
                  backgroundColor: theme.colors.selected,
                  borderColor: theme.colors.accent,
                },
              ]}
            >
              <Reicon name="mapPin" color={theme.colors.accent} size={13} boxSize={16} />
              <Text
                style={{
                  color: theme.colors.accent,
                  fontSize: 12,
                  fontWeight: '600',
                  maxWidth: 180,
                }}
                numberOfLines={1}
              >
                {tMobile(
                  language,
                  attachedLocation.precision === 'precise'
                    ? 'mobile.bots.locationAttachedPrecise'
                    : 'mobile.bots.locationAttachedCity',
                  { label: attachedLocation.label },
                )}
              </Text>
              <Pressable onPress={onClearLocation} hitSlop={8}>
                <Reicon name="x" color={theme.colors.accent} size={12} boxSize={14} />
              </Pressable>
            </View>
          ) : null}

          {attachments.map((att) => (
            <View
              key={att.localId}
              style={[
                styles.attachChip,
                {
                  backgroundColor: att.status === 'error' ? theme.colors.dangerBg : theme.colors.surface,
                  borderColor: att.status === 'error' ? theme.colors.danger : theme.colors.border,
                },
              ]}
            >
              {att.isImage && att.uri ? (
                <ExpoImage
                  source={{ uri: att.uri }}
                  style={styles.attachThumb}
                  contentFit="cover"
                  cachePolicy="memory-disk"
                />
              ) : (
                <Reicon
                  name={fileVisualToMobileIcon(
                    getFileVisualKind({ name: att.name, mimeType: att.sourceAsset?.mimeType }),
                  )}
                  color={fileVisualMobileColor(
                    getFileVisualKind({ name: att.name, mimeType: att.sourceAsset?.mimeType }),
                    theme,
                  )}
                  size={13}
                  boxSize={16}
                />
              )}
              <Text
                style={{
                  color: att.status === 'error' ? theme.colors.dangerFg : theme.colors.text,
                  fontSize: 12,
                  maxWidth: 132,
                }}
                numberOfLines={1}
              >
                {att.name}
              </Text>
              {att.status === 'ready' && att.attachmentId ? (
                <Pressable
                  accessibilityLabel={tMobile(language, 'common.composer.mention.insertRef')}
                  onPress={() => {
                    void Haptics.selectionAsync().catch(() => {});
                    onInsertAttachmentRef({
                      id: att.attachmentId!,
                      name: att.name,
                      mimeType: att.sourceAsset?.mimeType,
                      kind: att.isImage ? 'image' : 'file',
                    });
                  }}
                  hitSlop={6}
                >
                  <Text style={{ color: theme.colors.accent, fontSize: 12, fontWeight: '700' }}>@</Text>
                </Pressable>
              ) : null}
              {att.status === 'preparing' ? (
                <Text style={{ color: theme.colors.muted, fontSize: 11, fontWeight: '500' }}>
                  {translateMobile(language, 'chatPreparing')}
                </Text>
              ) : att.status === 'uploading' ? (
                <Text style={{ color: theme.colors.accent, fontSize: 11.5, fontWeight: '600' }}>{att.percent}%</Text>
              ) : att.status === 'ready' ? (
                <Reicon name="check" color={theme.colors.successFg} size={12} boxSize={14} />
              ) : (
                <Pressable onPress={() => onRetryAttachment(att.localId)} hitSlop={6}>
                  <Text style={{ color: theme.colors.dangerFg, fontSize: 11.5, fontWeight: '600' }}>
                    {translateMobile(language, 'chatRetry')}
                  </Text>
                </Pressable>
              )}
              <Pressable onPress={() => onRemoveAttachment(att.localId)} hitSlop={6}>
                <Reicon
                  name="x"
                  color={att.status === 'error' ? theme.colors.dangerFg : theme.colors.muted}
                  size={13}
                  boxSize={16}
                />
              </Pressable>
            </View>
          ))}
        </View>
      ) : null}
    </>
  );
}
