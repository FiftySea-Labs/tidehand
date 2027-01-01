import React, { useEffect, useMemo, useState } from 'react';
import { Platform, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { getFileVisualKind } from '@tidehand/composer-kit';
import * as Haptics from 'expo-haptics';
import { Image as ExpoImage } from 'expo-image';
import { formatIncomingShareText, type IncomingShareBatch } from '../../features/share/incomingShareStore';
import { tMobile, type MobileLanguage } from '../../i18n';
import type { MobileTheme } from '../../theme/tokens';
import { Reicon } from '../Reicon';
import { fileVisualMobileColor, fileVisualToMobileIcon } from '../WebBrandIcon';

function extractHostLabel(rawUrl: string | undefined): string | null {
  if (!rawUrl?.trim()) return null;
  try {
    const parsed = new URL(rawUrl.trim());
    const host = parsed.hostname.replace(/^www\./i, '').trim();
    return host || null;
  } catch {
    // Fallback cleanly when OS share provides a non-standard URL string.
    return null;
  }
}

export const IncomingSharePreviewCard = React.memo(function IncomingSharePreviewCard(props: {
  batch: IncomingShareBatch;
  language: MobileLanguage;
  theme: MobileTheme;
  disabled?: boolean;
  onRemoveFile?: (fileId: string) => void;
}) {
  const { batch, language, theme, disabled = false, onRemoveFile } = props;
  const [expanded, setExpanded] = useState(false);

  const previewText = useMemo(() => formatIncomingShareText(batch), [batch]);
  const urlHost = useMemo(() => extractHostLabel(batch.url), [batch.url]);
  const [measuredLineCount, setMeasuredLineCount] = useState<number | null>(null);

  useEffect(() => {
    setExpanded(false);
    setMeasuredLineCount(null);
  }, [batch.id, previewText]);

  const hasCjk = /[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]/.test(previewText);
  const heuristicExpandable = previewText.length > (hasCjk ? 60 : 110) || previewText.split('\n').length >= 4;
  // Once native layout measures exact line count, trust it so wide screens (e.g. iPad) never show a no-op "Show more".
  const textExpandable = expanded || (measuredLineCount !== null ? measuredLineCount > 3 : heuristicExpandable);

  const summaryParts = useMemo(() => {
    const parts: string[] = [];
    let imageCount = 0;
    let otherFileCount = 0;
    for (const file of batch.files) {
      if (file.isImage) imageCount += 1;
      else otherFileCount += 1;
    }
    if (imageCount > 0) {
      parts.push(tMobile(language, 'mobile.workspace.shareSummaryImages', { count: imageCount }));
    }
    if (otherFileCount > 0) {
      parts.push(tMobile(language, 'mobile.workspace.shareSummaryFiles', { count: otherFileCount }));
    }
    const trimmedUrl = batch.url?.trim() ?? '';
    const trimmedText = batch.text?.trim() ?? '';
    if (trimmedUrl) {
      parts.push(tMobile(language, 'mobile.workspace.shareSummaryLink'));
      if (trimmedText && trimmedText !== trimmedUrl) {
        parts.push(tMobile(language, 'mobile.workspace.shareSummaryText'));
      }
    } else if (trimmedText && parts.length === 0) {
      parts.push(tMobile(language, 'mobile.workspace.shareSummaryText'));
    }
    return parts;
  }, [batch.files, batch.text, batch.url, language]);

  return (
    <View
      style={[
        styles.card,
        {
          backgroundColor: theme.colors.surfaceL2,
          borderColor: theme.colors.border,
        },
      ]}
      testID="incomingShare.preview"
    >
      {batch.files.length > 0 ? (
        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.mediaStrip}>
          {batch.files.map((file) => {
            const visualKind = getFileVisualKind({ name: file.name, mimeType: file.mimeType });
            const iconName = fileVisualToMobileIcon(visualKind);
            const iconColor = fileVisualMobileColor(visualKind, theme);
            return (
              <View key={file.id} style={styles.mediaSlot}>
                {file.isImage ? (
                  <ExpoImage
                    source={{ uri: file.uri }}
                    style={[
                      styles.imageThumb,
                      {
                        backgroundColor: theme.colors.quiet,
                        borderColor: theme.colors.border,
                      },
                    ]}
                    contentFit="cover"
                    accessibilityLabel={file.name}
                  />
                ) : (
                  <View
                    style={[
                      styles.fileTile,
                      {
                        backgroundColor: theme.colors.surface,
                        borderColor: theme.colors.border,
                      },
                    ]}
                  >
                    <Reicon name={iconName} color={iconColor} size={20} boxSize={24} />
                    <Text style={[styles.fileTileName, { color: theme.colors.textSecondary }]} numberOfLines={2}>
                      {file.name}
                    </Text>
                  </View>
                )}

                {onRemoveFile && !disabled ? (
                  <Pressable
                    onPress={() => {
                      if (Platform.OS === 'ios') {
                        void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {
                          // Ignore haptic errors on unsupported hardware.
                        });
                      }
                      onRemoveFile(file.id);
                    }}
                    hitSlop={8}
                    accessibilityRole="button"
                    accessibilityLabel={tMobile(language, 'mobile.workspace.shareRemoveItem', { name: file.name })}
                    testID={`incomingShare.removeFile.${file.id}`}
                    style={({ pressed }) => [
                      styles.removeBadge,
                      {
                        backgroundColor: theme.colors.ctaNeutral,
                        borderColor: theme.colors.surfaceL2,
                        opacity: pressed ? 0.72 : 1,
                      },
                    ]}
                  >
                    <Reicon name="x" color={theme.colors.onCtaNeutral} size={10} boxSize={12} strokeWidth={2} />
                  </Pressable>
                ) : null}
              </View>
            );
          })}
        </ScrollView>
      ) : null}

      {urlHost ? (
        <View style={styles.urlRow}>
          <Reicon name="globe" color={theme.colors.muted} size={13} boxSize={16} />
          <Text style={[styles.urlHost, { color: theme.colors.textSecondary }]} numberOfLines={1}>
            {urlHost}
          </Text>
        </View>
      ) : null}

      {previewText ? (
        <Pressable
          disabled={!textExpandable}
          onPress={() => setExpanded((prev) => !prev)}
          accessibilityRole={textExpandable ? 'button' : undefined}
          testID="incomingShare.previewText"
        >
          <Text
            style={[styles.previewText, { color: theme.colors.text }]}
            numberOfLines={expanded ? undefined : 3}
            onTextLayout={(event) => {
              if (!expanded) {
                const lines = event.nativeEvent.lines;
                const lastLine = lines[lines.length - 1]?.text ?? '';
                const renderedLen = lines.reduce((acc, l) => acc + l.text.length, 0);
                // Detect truncation even when iOS caps `lines.length` to `numberOfLines` (3):
                // if combined rendered text is shorter than normalized source text (or ends with ellipsis), it's truncated.
                const normalizedFull = previewText.replace(/\s+/g, '');
                const normalizedRendered = lines
                  .map((l) => l.text)
                  .join('')
                  .replace(/\s+/g, '');
                const truncated =
                  lines.length > 3 ||
                  (lines.length >= 3 && lastLine.endsWith('…') && !previewText.trimEnd().endsWith('…')) ||
                  (renderedLen > 0 && normalizedRendered.length + 2 < normalizedFull.length);
                setMeasuredLineCount(truncated ? 4 : lines.length);
              }
            }}
          >
            {previewText}
          </Text>
          {textExpandable ? (
            <Text style={[styles.expandHint, { color: theme.colors.accent }]}>
              {expanded
                ? tMobile(language, 'mobile.workspace.shareCollapseText')
                : tMobile(language, 'mobile.workspace.shareExpandText')}
            </Text>
          ) : null}
        </Pressable>
      ) : null}

      {summaryParts.length > 0 ? (
        <View style={[styles.metaRow, { borderTopColor: theme.colors.border }]}>
          <Text style={[styles.metaText, { color: theme.colors.muted }]} numberOfLines={1}>
            {summaryParts.join(' · ')}
          </Text>
        </View>
      ) : null}
    </View>
  );
});

const styles = StyleSheet.create({
  card: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 14,
    borderCurve: 'continuous',
    padding: 14,
    gap: 10,
  },
  mediaStrip: {
    gap: 10,
    paddingTop: 4,
    paddingRight: 4,
  },
  mediaSlot: {
    position: 'relative',
  },
  imageThumb: {
    width: 64,
    height: 64,
    borderRadius: 10,
    borderCurve: 'continuous',
    borderWidth: StyleSheet.hairlineWidth,
  },
  fileTile: {
    width: 84,
    height: 64,
    borderRadius: 10,
    borderCurve: 'continuous',
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 8,
    paddingVertical: 6,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 4,
  },
  fileTileName: {
    fontSize: 10.5,
    lineHeight: 13,
    textAlign: 'center',
  },
  removeBadge: {
    position: 'absolute',
    top: -5,
    right: -5,
    width: 19,
    height: 19,
    borderRadius: 999,
    borderWidth: 1.5,
    alignItems: 'center',
    justifyContent: 'center',
  },
  urlRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  urlHost: {
    fontSize: 12.5,
    fontWeight: '500',
    flexShrink: 1,
  },
  previewText: {
    fontSize: 14,
    lineHeight: 20,
  },
  expandHint: {
    marginTop: 4,
    fontSize: 12.5,
    fontWeight: '500',
  },
  metaRow: {
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingTop: 8,
    flexDirection: 'row',
    alignItems: 'center',
  },
  metaText: {
    fontSize: 12,
    fontVariant: ['tabular-nums'],
  },
});
