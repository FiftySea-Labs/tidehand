import React from 'react';
import { Keyboard, Pressable, ScrollView, Text, View } from 'react-native';
import * as Haptics from 'expo-haptics';
import {
  formatEffortLabel,
  type MobileEffortLevel,
  type ResolvedMobileModelSelection,
  type SelectionModelCapabilities,
} from '../../features/bots/modelSelection';
import { tMobile, type MobileLanguage } from '../../i18n';
import { useMobileTheme } from '../../theme/ThemeProvider';
import { Reicon } from '../Reicon';
import { modelPickerStyles as styles } from './modelPickerStyles';

/**
 * Zone 1 — Fixed top dock displaying the active model summary, inline single-row
 * reasoning effort / Fast chips, and strictly isolated override scope actions
 * (`Reset to default` & `Set as BOT default`).
 *
 * Automatically hidden while searching on compact phones to maximize result viewport,
 * and never renders reset controls inside the scrollable model catalog list.
 */
export const ModelPickerCurrentDock = React.memo(function ModelPickerCurrentDock(props: {
  language: MobileLanguage;
  resolved: ResolvedMobileModelSelection;
  capabilities: SelectionModelCapabilities;
  effort: MobileEffortLevel;
  fast: boolean;
  hasOverride: boolean;
  overrideTagLabel?: string;
  allowClear?: boolean;
  clearLabel?: string;
  onClear?: () => void;
  promoteLabel?: string;
  onPromoteToDefault?: () => void;
  onSelectEffort: (next: MobileEffortLevel) => void;
  onToggleFast: () => void;
}) {
  const { theme } = useMobileTheme();
  const { resolved, capabilities, effort, fast, hasOverride, language } = props;

  const showCapabilitiesRow =
    !resolved.unavailable && (capabilities.displayEfforts.length > 0 || capabilities.showFastToggle);
  const showReset = hasOverride && Boolean(props.allowClear && props.onClear);
  const showPromote = hasOverride && Boolean(props.promoteLabel && props.onPromoteToDefault);
  const showScopeActions = showReset || showPromote;

  const providerMetaParts: string[] = [];
  if (resolved.providerName) providerMetaParts.push(resolved.providerName);
  if (resolved.isAcpPlugin && !/\bacp\b/iu.test(resolved.providerName ?? '')) {
    providerMetaParts.push(tMobile(language, 'mobile.bots.acpAgentTag'));
  }
  if (resolved.streamingMode === 'step-committed') {
    providerMetaParts.push(tMobile(language, 'mobile.bots.stepCommittedOutput'));
  }
  const providerSuffix = providerMetaParts.length > 0 ? `· ${providerMetaParts.join(' · ')}` : '';

  const statusTagLabel = props.overrideTagLabel || tMobile(language, 'mobile.bots.modelPickerStatusOverride');

  return (
    <View
      testID="chat.modelPicker.currentDock"
      style={[
        styles.currentDock,
        {
          backgroundColor: resolved.unavailable ? theme.colors.dangerBg : theme.colors.background,
          borderBottomColor: theme.colors.border,
        },
      ]}
    >
      <View style={styles.currentTopRow}>
        <View style={styles.currentIdentity}>
          <Reicon
            name={resolved.unavailable ? 'alertCircle' : 'sparkles'}
            color={
              resolved.unavailable ? theme.colors.dangerFg : hasOverride ? theme.colors.accent : theme.colors.muted
            }
            size={14}
            boxSize={16}
          />
          <Text
            style={[styles.currentName, { color: resolved.unavailable ? theme.colors.dangerFg : theme.colors.text }]}
            numberOfLines={1}
          >
            {resolved.label}
          </Text>
          {providerSuffix ? (
            <Text style={[styles.currentProvider, { color: theme.colors.muted }]} numberOfLines={1}>
              {providerSuffix}
            </Text>
          ) : null}
        </View>

        {resolved.unavailable ? (
          <Text style={[styles.statusBadgeText, { color: theme.colors.dangerFg }]}>
            {tMobile(language, 'mobile.bots.modelPickerStatusUnavailable')}
          </Text>
        ) : hasOverride ? (
          <View style={[styles.statusBadge, { backgroundColor: theme.colors.accentWash }]}>
            <Text style={[styles.statusBadgeText, { color: theme.colors.accent }]}>{statusTagLabel}</Text>
          </View>
        ) : (
          <Text style={[styles.statusQuietText, { color: theme.colors.muted }]}>
            {tMobile(language, 'mobile.bots.modelPickerStatusDefault')}
          </Text>
        )}
      </View>

      {resolved.unavailable ? (
        <Text style={[styles.unavailableNote, { color: theme.colors.textSecondary }]} numberOfLines={2}>
          {tMobile(language, 'mobile.bots.removedOnMacSelectAnother')}
        </Text>
      ) : null}

      {showCapabilitiesRow ? (
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          keyboardShouldPersistTaps="handled"
          accessibilityLabel={tMobile(language, 'mobile.bots.reasoningEffort')}
          style={styles.effortRowScroll}
          contentContainerStyle={styles.effortRowContent}
        >
          {capabilities.displayEfforts.length > 0 ? (
            <>
              <Text style={[styles.effortLabel, { color: theme.colors.muted }]}>
                {tMobile(language, 'mobile.bots.modelPickerEffortShort')}
              </Text>
              <Pressable
                testID="chat.modelPicker.effort.default"
                accessibilityRole="button"
                accessibilityState={{ selected: effort === '' }}
                onPress={() => props.onSelectEffort('')}
                style={[
                  styles.effortChip,
                  {
                    backgroundColor: effort === '' ? theme.colors.selected : theme.colors.quiet,
                    borderColor: effort === '' ? theme.colors.accent : 'transparent',
                  },
                ]}
              >
                <Text
                  style={[
                    styles.effortChipText,
                    {
                      color: effort === '' ? theme.colors.accent : theme.colors.textSecondary,
                      fontWeight: effort === '' ? '600' : '500',
                    },
                  ]}
                >
                  {tMobile(language, 'mobile.effort.default')}
                </Text>
              </Pressable>
              {capabilities.displayEfforts.map((tier) => {
                const selected = effort.toLowerCase() === tier.toLowerCase();
                return (
                  <Pressable
                    key={tier}
                    testID={`chat.modelPicker.effort.${tier}`}
                    accessibilityRole="button"
                    accessibilityState={{ selected }}
                    onPress={() => props.onSelectEffort(tier)}
                    style={[
                      styles.effortChip,
                      {
                        backgroundColor: selected ? theme.colors.selected : theme.colors.quiet,
                        borderColor: selected ? theme.colors.accent : 'transparent',
                      },
                    ]}
                  >
                    <Text
                      style={[
                        styles.effortChipText,
                        {
                          color: selected ? theme.colors.accent : theme.colors.textSecondary,
                          fontWeight: selected ? '600' : '500',
                        },
                      ]}
                    >
                      {formatEffortLabel(tier, language, false) ?? tier}
                    </Text>
                  </Pressable>
                );
              })}
            </>
          ) : null}

          {capabilities.showFastToggle ? (
            <Pressable
              testID="chat.modelPicker.fast"
              accessibilityRole="button"
              accessibilityState={{ selected: fast }}
              onPress={props.onToggleFast}
              style={[
                styles.effortChip,
                {
                  backgroundColor: fast ? theme.colors.selected : theme.colors.quiet,
                  borderColor: fast ? theme.colors.accent : 'transparent',
                },
              ]}
            >
              <Text
                style={[
                  styles.effortChipText,
                  {
                    color: fast ? theme.colors.accent : theme.colors.textSecondary,
                    fontWeight: fast ? '600' : '500',
                  },
                ]}
              >
                {tMobile(language, 'mobile.bots.fast2', { fast: fast ? ' ✓' : '' })}
              </Text>
            </Pressable>
          ) : null}
        </ScrollView>
      ) : null}

      {showScopeActions ? (
        <View style={[styles.scopeActionsRow, { borderTopColor: theme.colors.border }]}>
          {showReset ? (
            <Pressable
              testID="chat.modelPicker.clearDefault"
              accessibilityRole="button"
              onPress={() => {
                Keyboard.dismiss();
                void Haptics.selectionAsync().catch(() => {});
                props.onClear?.();
              }}
              style={({ pressed }) => [
                styles.resetButton,
                resolved.unavailable
                  ? {
                      backgroundColor: theme.colors.ctaNeutral,
                      borderColor: theme.colors.ctaNeutral,
                    }
                  : {
                      backgroundColor: theme.colors.surface,
                      borderColor: theme.colors.fieldBorder,
                    },
                pressed ? { opacity: 0.72 } : null,
              ]}
            >
              <Reicon
                name="undo"
                color={resolved.unavailable ? theme.colors.onCtaNeutral : theme.colors.text}
                size={13}
                boxSize={15}
              />
              <Text
                style={[
                  styles.resetButtonText,
                  { color: resolved.unavailable ? theme.colors.onCtaNeutral : theme.colors.text },
                ]}
                numberOfLines={1}
              >
                {props.clearLabel || tMobile(language, 'mobile.flows.followWorkspaceDefault')}
              </Text>
            </Pressable>
          ) : (
            <View />
          )}

          {showPromote ? (
            <Pressable
              testID="chat.modelPicker.promoteDefault"
              accessibilityRole="button"
              onPress={() => {
                Keyboard.dismiss();
                void Haptics.selectionAsync().catch(() => {});
                props.onPromoteToDefault?.();
              }}
              hitSlop={6}
              style={({ pressed }) => [styles.promoteButton, pressed ? { opacity: 0.65 } : null]}
            >
              <Text style={[styles.promoteButtonText, { color: theme.colors.accent }]} numberOfLines={1}>
                {props.promoteLabel}
              </Text>
            </Pressable>
          ) : null}
        </View>
      ) : null}
    </View>
  );
});
