import { useCallback, useEffect, useRef, useState } from 'react';
import { AppState, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import type { MobileLocationPrecision } from '@tidehand/remote-protocol';
import {
  AttachSheetGrabber,
  AttachSheetSectionLabel,
  AttachSheetShortcutRow,
  attachSheetSharedStyles,
  triggerAttachSheetSelectionHaptic,
} from '../../components/composer/ComposerAttachSheetParts';
import { KeyboardAwareBottomSheet } from '../../components/KeyboardAwareBottomSheet';
import { Reicon } from '../../components/Reicon';
import { tMobile, translateMobile, type MobileLanguage } from '../../i18n';
import { useMobileTheme } from '../../theme/ThemeProvider';
import { hasImageInClipboard } from '../media/clipboardImage';
import {
  createLatestClipboardCheckRunner,
  resolveBotAttachSheetSections,
  type MobileAttachSourceKind,
} from './botAttachSheetModel';

export type { MobileAttachSourceKind } from './botAttachSheetModel';

export interface BotAttachSheetProps {
  visible: boolean;
  language: MobileLanguage;
  locationEnabled: boolean;
  onClose: () => void;
  onDismiss?: () => void;
  onPickAttachment: (kind: MobileAttachSourceKind) => void;
  onAttachLocation: (precision: MobileLocationPrecision) => void;
  onTriggerSlash?: () => void;
  onTriggerMention?: () => void;
  onNewConversation?: () => void;
  /** Optional override for clipboard image metadata detection (defaults to OS metadata check). */
  checkClipboardHasImage?: () => Promise<boolean>;
}

const LOCATION_PILL_HIT_SLOP = { top: 6, bottom: 6, left: 2, right: 2 } as const;

export function BotAttachSheet(props: BotAttachSheetProps) {
  const { theme } = useMobileTheme();
  const [hasClipboardImage, setHasClipboardImage] = useState(false);

  const checkClipboardRef = useRef(props.checkClipboardHasImage ?? hasImageInClipboard);
  checkClipboardRef.current = props.checkClipboardHasImage ?? hasImageInClipboard;
  const visibleRef = useRef(props.visible);
  visibleRef.current = props.visible;
  const onDismissProp = props.onDismiss;

  // Silently check clipboard image metadata when the sheet opens or returns to foreground.
  // Keep state intact while closing so iOS exit animations never jump in height; reset on dismiss.
  useEffect(() => {
    if (!props.visible) return;
    const runner = createLatestClipboardCheckRunner();
    const refresh = () => {
      void runner.refresh(() => checkClipboardRef.current(), setHasClipboardImage);
    };
    refresh();
    const sub = AppState.addEventListener('change', (nextState) => {
      if (nextState === 'active') refresh();
    });
    return () => {
      runner.cancel();
      sub.remove();
    };
  }, [props.visible]);

  const handleDismiss = useCallback(() => {
    if (!visibleRef.current) {
      setHasClipboardImage(false);
    }
    onDismissProp?.();
  }, [onDismissProp]);

  const sections = resolveBotAttachSheetSections({
    hasClipboardImage,
    hasSlash: Boolean(props.onTriggerSlash),
    hasMention: Boolean(props.onTriggerMention),
    locationEnabled: props.locationEnabled,
  });

  return (
    <KeyboardAwareBottomSheet
      visible={props.visible}
      onClose={props.onClose}
      onDismiss={handleDismiss}
      maxWidth={460}
      maxHeightRatio={0.7}
    >
      <ScrollView
        style={{ flexShrink: 1 }}
        contentContainerStyle={attachSheetSharedStyles.sheetBody}
        nestedScrollEnabled
        bounces={false}
      >
        <AttachSheetGrabber />

        {/* High-frequency 3-column media tile strip (Camera / Photos / Files) */}
        <View style={localStyles.mediaTileRow} testID="bot.attachSheet.mediaTiles">
          {sections.mediaTiles.map((tile) => {
            const label = tMobile(props.language, tile.labelKey);
            const a11yLabel = translateMobile(props.language, tile.a11yKey);
            return (
              <Pressable
                key={tile.kind}
                testID={tile.testID}
                accessibilityRole="button"
                accessibilityLabel={a11yLabel}
                onPress={() => {
                  triggerAttachSheetSelectionHaptic();
                  props.onPickAttachment(tile.kind);
                }}
                style={({ pressed }) => [
                  localStyles.mediaTile,
                  { backgroundColor: pressed ? theme.colors.selected : theme.colors.quiet },
                ]}
              >
                <Reicon name={tile.icon} color={theme.colors.text} size={20} boxSize={24} />
                <Text
                  style={[localStyles.mediaTileLabel, { color: theme.colors.text }]}
                  numberOfLines={1}
                  adjustsFontSizeToFit
                  minimumFontScale={0.8}
                  maxFontSizeMultiplier={1.35}
                >
                  {label}
                </Text>
              </Pressable>
            );
          })}
        </View>

        {/* Conditional clipboard image shortcut (shown only when clipboard holds an image) */}
        {sections.showClipboardShortcut ? (
          <Pressable
            testID="bot.attachSheet.clipboard"
            accessibilityRole="button"
            accessibilityLabel={tMobile(props.language, 'mobile.bots.pasteImageFromClipboard')}
            onPress={() => {
              triggerAttachSheetSelectionHaptic();
              props.onPickAttachment('clipboard');
            }}
            style={({ pressed }) => [
              localStyles.clipboardBanner,
              { backgroundColor: pressed ? theme.colors.selected : theme.colors.accentWash },
            ]}
          >
            <View style={attachSheetSharedStyles.leadingSlot}>
              <Reicon name="clipboard" color={theme.colors.accent} size={16} boxSize={22} />
            </View>
            <Text style={[localStyles.clipboardLabel, { color: theme.colors.text }]} numberOfLines={1}>
              {tMobile(props.language, 'mobile.bots.pasteImageFromClipboard')}
            </Text>
            <Text style={[localStyles.clipboardAction, { color: theme.colors.accent }]}>
              {tMobile(props.language, 'mobile.bots.attachPasteAction')}
            </Text>
          </Pressable>
        ) : null}

        {/* Grouped Quick input section (`/` and `@` fallbacks with uniform icon slots) */}
        {sections.showQuickInputSection ? (
          <View style={localStyles.quickInputSection} testID="bot.attachSheet.quickInputSection">
            <AttachSheetSectionLabel label={tMobile(props.language, 'mobile.bots.attachSectionQuickInput')} />
            {sections.shortcutItems.map((item, idx) =>
              item === 'slash' ? (
                <AttachSheetShortcutRow
                  key="slash"
                  testID="bot.attachSheet.slash"
                  sigil="/"
                  label={tMobile(props.language, 'common.composer.slash.title')}
                  showTopDivider={idx > 0}
                  onPress={() => {
                    props.onClose();
                    props.onTriggerSlash?.();
                  }}
                />
              ) : (
                <AttachSheetShortcutRow
                  key="mention"
                  testID="bot.attachSheet.mention"
                  sigil="@"
                  label={tMobile(props.language, 'common.composer.mention.title')}
                  showTopDivider={idx > 0}
                  onPress={() => {
                    props.onClose();
                    props.onTriggerMention?.();
                  }}
                />
              ),
            )}
            {props.onNewConversation ? (
              <Pressable
                testID="bot.attachSheet.newConversation"
                accessibilityRole="button"
                accessibilityLabel={tMobile(props.language, 'common.session.newConversation')}
                onPress={() => {
                  triggerAttachSheetSelectionHaptic();
                  props.onClose();
                  props.onNewConversation?.();
                }}
                style={({ pressed }) => [
                  {
                    flexDirection: 'row',
                    alignItems: 'center',
                    gap: 12,
                    paddingVertical: 11,
                    paddingHorizontal: 4,
                    borderTopWidth: StyleSheet.hairlineWidth,
                    borderTopColor: theme.colors.border,
                    backgroundColor: pressed ? theme.colors.selected : 'transparent',
                  },
                ]}
              >
                <View style={attachSheetSharedStyles.leadingSlot}>
                  <Reicon name="squarePen" color={theme.colors.textSecondary} size={16} boxSize={22} />
                </View>
                <Text style={{ flex: 1, fontSize: 15, fontWeight: '500', color: theme.colors.text }} numberOfLines={1}>
                  {tMobile(props.language, 'common.session.newConversation')}
                </Text>
                <Reicon name="chevronRight" color={theme.colors.muted} size={14} boxSize={16} />
              </Pressable>
            ) : null}
          </View>
        ) : null}

        {/* Single-row dual-pill Share location entry (City / Precise) */}
        {sections.showLocationSection ? (
          <>
            {sections.showLocationDivider ? (
              <View
                style={[
                  localStyles.sectionDivider,
                  {
                    backgroundColor: theme.colors.border,
                    marginTop: sections.showQuickInputSection ? 6 : 14,
                  },
                ]}
              />
            ) : null}
            <View style={localStyles.locationRow} testID="bot.attachSheet.locationRow">
              <View style={localStyles.locationLeft}>
                <View style={attachSheetSharedStyles.leadingSlot}>
                  <Reicon name="mapPin" color={theme.colors.textSecondary} size={16} boxSize={22} />
                </View>
                <Text style={[localStyles.locationTitle, { color: theme.colors.text }]} numberOfLines={1}>
                  {tMobile(props.language, 'mobile.bots.attachLocationRow')}
                </Text>
              </View>

              <View style={localStyles.locationPills}>
                <Pressable
                  testID="bot.attachSheet.location.city"
                  accessibilityRole="button"
                  accessibilityLabel={tMobile(props.language, 'mobile.bots.locationShareCity')}
                  hitSlop={LOCATION_PILL_HIT_SLOP}
                  onPress={() => {
                    triggerAttachSheetSelectionHaptic();
                    props.onAttachLocation('city');
                  }}
                  style={({ pressed }) => [
                    localStyles.locationPill,
                    { backgroundColor: pressed ? theme.colors.selected : theme.colors.quiet },
                  ]}
                >
                  <Text style={[localStyles.locationPillText, { color: theme.colors.text }]}>
                    {tMobile(props.language, 'mobile.bots.attachLocationCityPill')}
                  </Text>
                </Pressable>

                <Pressable
                  testID="bot.attachSheet.location.precise"
                  accessibilityRole="button"
                  accessibilityLabel={tMobile(props.language, 'mobile.bots.locationSharePrecise')}
                  hitSlop={LOCATION_PILL_HIT_SLOP}
                  onPress={() => {
                    triggerAttachSheetSelectionHaptic();
                    props.onAttachLocation('precise');
                  }}
                  style={({ pressed }) => [
                    localStyles.locationPill,
                    localStyles.locationPillSecondary,
                    {
                      borderColor: theme.colors.border,
                      backgroundColor: pressed ? theme.colors.quiet : theme.colors.surface,
                    },
                  ]}
                >
                  <Text style={[localStyles.locationPillText, { color: theme.colors.textSecondary }]}>
                    {tMobile(props.language, 'mobile.bots.attachLocationPrecisePill')}
                  </Text>
                </Pressable>
              </View>
            </View>
          </>
        ) : null}
      </ScrollView>
    </KeyboardAwareBottomSheet>
  );
}

const localStyles = StyleSheet.create({
  mediaTileRow: {
    flexDirection: 'row',
    gap: 10,
  },
  mediaTile: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    paddingVertical: 14,
    paddingHorizontal: 8,
    borderRadius: 14,
    borderCurve: 'continuous',
  },
  mediaTileLabel: {
    fontSize: 13,
    fontWeight: '500',
  },
  clipboardBanner: {
    marginTop: 10,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingHorizontal: 12,
    paddingVertical: 11,
    borderRadius: 12,
    borderCurve: 'continuous',
  },
  clipboardLabel: {
    flex: 1,
    fontSize: 14.5,
    fontWeight: '500',
  },
  clipboardAction: {
    fontSize: 13,
    fontWeight: '600',
    flexShrink: 0,
  },
  quickInputSection: {
    marginTop: 16,
  },
  sectionDivider: {
    height: StyleSheet.hairlineWidth,
    marginHorizontal: 4,
    marginBottom: 8,
  },
  locationRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    flexWrap: 'wrap',
    gap: 10,
    paddingHorizontal: 4,
    paddingVertical: 6,
  },
  locationLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    flexShrink: 1,
    minWidth: 0,
  },
  locationTitle: {
    fontSize: 15,
    fontWeight: '500',
    flexShrink: 1,
  },
  locationPills: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'flex-end',
    flexWrap: 'wrap',
    marginLeft: 'auto',
    maxWidth: '100%',
    gap: 8,
    flexShrink: 0,
  },
  locationPill: {
    minHeight: 32,
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 999,
    alignItems: 'center',
    justifyContent: 'center',
  },
  locationPillSecondary: {
    borderWidth: StyleSheet.hairlineWidth,
  },
  locationPillText: {
    fontSize: 13,
    fontWeight: '500',
  },
});
