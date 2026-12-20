import type { EntityAvatarConfig } from '@tidehand/avatar-kit';
import { useRef, useState } from 'react';
import { Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import type { MobileBotGroup } from '../../features/groups/groupChatStore';
import type { MobileBotTemplate } from '../../features/onboarding/onboardingTypes';
import { tMobile, type MobileLanguage } from '../../i18n';
import { CENTERED_MODAL_MIN_WIDTH } from '../../theme/adaptiveLayout';
import { useMobileTheme } from '../../theme/ThemeProvider';
import { MobileBotAvatar } from '../EntityAvatar';
import { useKeyboardHeight } from '../KeyboardAwareBottomSheet';
import { useReliableWindowDimensions } from '../ResponsiveLayout';
import {
  confirmMobileTrustedMode,
  getMobilePermissionPolicyLabel,
  type MobilePermissionPolicy,
} from '../PermissionPolicyPicker';
import { Reicon } from '../Reicon';
import { isBotPermissionElevation, isBotPermissionOptionBlocked, MAX_BOT_STARTER_PROMPTS } from './botEditorHelpers';

const POLICY_OPTIONS: readonly MobilePermissionPolicy[] = ['ask', 'workspace_auto', 'trusted'];

function policyDescriptionKey(policy: MobilePermissionPolicy) {
  switch (policy) {
    case 'ask':
      return 'mobile.bots.policyAskDesc' as const;
    case 'trusted':
      return 'mobile.bots.policyTrustedDesc' as const;
    default:
      return 'mobile.bots.policyWorkspaceAutoDesc' as const;
  }
}

/**
 * Primary scrollable form inside `BotEditorModal`:
 * - Create-mode template strip (when creating a new BOT);
 * - Top centered 76px Hero Avatar with unmistakable edit badge (0px scroll);
 * - Calm L2 grouped sections (Identity, Role & Instructions, Starter Prompts, Group, Permission Policy);
 * - Isolated bottom Danger Zone for archiving in Edit mode.
 */
export function BotEditorFormView(props: {
  language: MobileLanguage;
  isEdit: boolean;
  botId?: string;
  ownerAccess: boolean;
  canElevate: boolean;
  busy: boolean;
  isHeroActive: boolean;
  avatar: EntityAvatarConfig;
  name: string;
  summary: string;
  role: string;
  groupId: string;
  starterPrompts: readonly string[];
  permissionPolicy: MobilePermissionPolicy;
  baselinePolicy: MobilePermissionPolicy;
  botGroups: readonly MobileBotGroup[];
  botTemplates: readonly MobileBotTemplate[];
  selectedTemplateId: string | null;
  onApplyTemplate: (tpl: MobileBotTemplate) => void;
  onChangeName: (value: string) => void;
  onChangeSummary: (value: string) => void;
  onChangeRole: (value: string) => void;
  onChangeStarterPrompt: (index: number, value: string) => void;
  onAddStarterPrompt: () => void;
  onRemoveStarterPrompt: (index: number) => void;
  onChangePermissionPolicy: (next: MobilePermissionPolicy) => void;
  onOpenAvatarPicker: () => void;
  onOpenRoleEditor: () => void;
  onOpenGroupPicker: () => void;
  onRequestArchive?: () => void;
}) {
  const { theme } = useMobileTheme();
  const { width: windowWidth } = useReliableWindowDimensions();
  // Android tablets (`width >= 600`) are already lifted by `AdaptiveSheetModal`; only pad Android fullScreen phones.
  const isAndroidPhoneFullScreen = Platform.OS === 'android' && windowWidth < CENTERED_MODAL_MIN_WIDTH;
  const androidKeyboardLift = useKeyboardHeight(isAndroidPhoneFullScreen);
  const summaryInputRef = useRef<TextInput>(null);
  const [policyHint, setPolicyHint] = useState<string | null>(null);
  const selectedGroup = props.botGroups.find((g) => g.id === props.groupId);
  const showNonOwnerDowngrade = !props.ownerAccess && props.isEdit && props.baselinePolicy !== 'ask';
  const showGroupSection = props.ownerAccess && props.botGroups.length > 0;
  const showPolicySection = props.ownerAccess || showNonOwnerDowngrade;
  const visiblePolicies: readonly MobilePermissionPolicy[] = props.ownerAccess
    ? POLICY_OPTIONS
    : props.baselinePolicy === 'ask'
      ? ['ask']
      : ['ask', props.baselinePolicy];

  async function handleSelectPolicy(next: MobilePermissionPolicy) {
    if (props.busy || next === props.permissionPolicy) return;
    setPolicyHint(null);
    const blocked = isBotPermissionOptionBlocked({
      candidate: next,
      baselinePolicy: props.baselinePolicy,
      ownerAccess: props.ownerAccess,
      canElevate: props.canElevate,
    });
    if (blocked) {
      if (props.ownerAccess) {
        setPolicyHint(tMobile(props.language, 'mobile.bots.upgradeHostToElevatePrivilege'));
      }
      return;
    }
    const isElevatingToTrusted = next === 'trusted' && isBotPermissionElevation(next, props.baselinePolicy);
    if (isElevatingToTrusted) {
      const confirmed = await confirmMobileTrustedMode('bot', props.language);
      if (!confirmed) return;
    }
    props.onChangePermissionPolicy(next);
  }

  return (
    <ScrollView
      style={styles.scroll}
      contentContainerStyle={[
        styles.scrollContent,
        androidKeyboardLift > 0 ? { paddingBottom: 36 + androidKeyboardLift } : null,
      ]}
      keyboardShouldPersistTaps="handled"
      keyboardDismissMode="interactive"
      automaticallyAdjustKeyboardInsets
      showsVerticalScrollIndicator={false}
    >
      {!props.isEdit && props.botTemplates.length > 0 ? (
        <View style={styles.sectionBlock}>
          <Text style={[styles.sectionLabel, { color: theme.colors.muted }]}>
            {tMobile(props.language, 'mobile.onboarding.templatePickerLabel')}
          </Text>
          <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.templateRow}>
            {props.botTemplates.map((tpl) => {
              const selected = props.selectedTemplateId === tpl.id;
              return (
                <Pressable
                  key={tpl.id}
                  disabled={props.busy}
                  onPress={() => props.onApplyTemplate(tpl)}
                  style={[
                    styles.templatePill,
                    {
                      borderColor: selected ? theme.colors.accent : theme.colors.border,
                      backgroundColor: selected ? theme.colors.selected : theme.colors.surface,
                    },
                  ]}
                >
                  <MobileBotAvatar bot={tpl} size={20} cutoutColor={theme.colors.surface} />
                  <Text
                    style={{
                      color: selected ? theme.colors.accent : theme.colors.text,
                      fontSize: 13,
                      fontWeight: selected ? '600' : '500',
                    }}
                  >
                    {tpl.name}
                  </Text>
                </Pressable>
              );
            })}
          </ScrollView>
        </View>
      ) : null}

      {/* Top centered Hero Avatar (0px scroll to change avatar) */}
      <View style={styles.heroWrap}>
        <Pressable
          disabled={props.busy}
          onPress={props.onOpenAvatarPicker}
          testID="botEditor.avatarButton"
          accessibilityRole="button"
          accessibilityLabel={tMobile(props.language, 'mobile.bots.changeAvatar')}
          style={({ pressed }) => [styles.heroTrigger, pressed ? styles.pressed : null]}
        >
          <View style={styles.heroAvatarFrame}>
            <MobileBotAvatar
              bot={{ id: props.botId ?? 'new-bot', name: props.name.trim() || 'B', avatar: props.avatar }}
              size={76}
              hero={props.isHeroActive}
              cutoutColor={theme.colors.background}
            />
            <View
              pointerEvents="none"
              style={[
                styles.heroBadge,
                {
                  backgroundColor: theme.colors.ctaNeutral,
                  borderColor: theme.colors.background,
                },
              ]}
            >
              <Reicon name="edit" color={theme.colors.onCtaNeutral} size={13} boxSize={16} />
            </View>
          </View>
          <Text style={[styles.heroActionLabel, { color: theme.colors.accent }]}>
            {tMobile(props.language, 'mobile.bots.changeAvatar')}
          </Text>
        </Pressable>
      </View>

      {/* Section 1: Identity (Name + Summary) */}
      <View style={styles.sectionBlock}>
        <Text style={[styles.sectionLabel, { color: theme.colors.muted }]}>
          {tMobile(props.language, 'mobile.bots.editorSectionIdentity')}
        </Text>
        <View style={[styles.card, { backgroundColor: theme.colors.surface, borderColor: theme.colors.border }]}>
          <View style={styles.fieldRow}>
            <Text style={[styles.inlineLabel, { color: theme.colors.muted }]}>
              {tMobile(props.language, 'mobile.bots.nameLabel')}
            </Text>
            <TextInput
              editable={!props.busy}
              maxLength={120}
              value={props.name}
              onChangeText={props.onChangeName}
              placeholder={tMobile(props.language, 'mobile.bots.eGCodeReviewerWeekly')}
              placeholderTextColor={theme.colors.muted}
              returnKeyType="next"
              blurOnSubmit={false}
              onSubmitEditing={() => summaryInputRef.current?.focus()}
              testID="botEditor.nameInput"
              style={[styles.inlineInput, { color: theme.colors.text }]}
            />
          </View>
          <View style={[styles.divider, { backgroundColor: theme.colors.border }]} />
          <View style={styles.fieldRow}>
            <Text style={[styles.inlineLabel, { color: theme.colors.muted }]}>
              {tMobile(props.language, 'mobile.bots.summary')}
            </Text>
            <TextInput
              ref={summaryInputRef}
              editable={!props.busy}
              maxLength={240}
              value={props.summary}
              onChangeText={props.onChangeSummary}
              placeholder={tMobile(props.language, 'mobile.bots.shownUnderTitleOptional')}
              placeholderTextColor={theme.colors.muted}
              returnKeyType="done"
              testID="botEditor.summaryInput"
              style={[styles.inlineInput, { color: theme.colors.text }]}
            />
          </View>
        </View>
      </View>

      {/* Section 2: Role & Instructions */}
      <View style={styles.sectionBlock}>
        <View style={styles.sectionHeaderRow}>
          <Text style={[styles.sectionLabel, { color: theme.colors.muted }]}>
            {tMobile(props.language, 'mobile.bots.roleInstructions')}
          </Text>
          <Pressable
            disabled={props.busy}
            onPress={props.onOpenRoleEditor}
            hitSlop={8}
            testID="botEditor.expandRoleButton"
            accessibilityRole="button"
            accessibilityLabel={tMobile(props.language, 'mobile.bots.expandEditor')}
            style={({ pressed }) => [styles.expandTrigger, pressed ? styles.pressed : null]}
          >
            <Text style={{ color: theme.colors.accent, fontSize: 12.5, fontWeight: '600' }}>
              {tMobile(props.language, 'mobile.bots.expandEditor')}
            </Text>
            <Reicon name="maximize" color={theme.colors.accent} size={13} boxSize={15} />
          </Pressable>
        </View>

        <View style={[styles.card, { backgroundColor: theme.colors.surface, borderColor: theme.colors.border }]}>
          <TextInput
            editable={!props.busy}
            multiline
            scrollEnabled
            value={props.role}
            onChangeText={props.onChangeRole}
            placeholder={tMobile(props.language, 'mobile.bots.describeWhatThisBotOwns')}
            placeholderTextColor={theme.colors.muted}
            testID="botEditor.roleInput"
            style={[styles.roleInput, { color: theme.colors.text }]}
          />
        </View>
      </View>

      {/* Section 3: Starter Prompts (dedicated label so 4/4 prompts keep clear section ownership) */}
      <View style={styles.sectionBlock}>
        <Text style={[styles.sectionLabel, { color: theme.colors.muted }]}>
          {tMobile(props.language, 'mobile.bots.starterPrompts')}
        </Text>
        <View style={[styles.card, { backgroundColor: theme.colors.surface, borderColor: theme.colors.border }]}>
          {props.starterPrompts.map((prompt, index) => (
            <View key={`starter-${index}`}>
              {index > 0 ? <View style={[styles.divider, { backgroundColor: theme.colors.border }]} /> : null}
              <View style={styles.starterRow}>
                <TextInput
                  editable={!props.busy}
                  maxLength={120}
                  value={prompt}
                  onChangeText={(value) => props.onChangeStarterPrompt(index, value)}
                  placeholder={tMobile(props.language, 'mobile.bots.starterPromptPlaceholder')}
                  placeholderTextColor={theme.colors.muted}
                  testID={`botEditor.starterInput.${index}`}
                  style={[styles.starterInput, { color: theme.colors.text }]}
                />
                <Pressable
                  disabled={props.busy}
                  onPress={() => props.onRemoveStarterPrompt(index)}
                  hitSlop={8}
                  accessibilityRole="button"
                  accessibilityLabel={tMobile(props.language, 'mobile.bots.removeStarterPrompt')}
                  testID={`botEditor.removeStarter.${index}`}
                  style={({ pressed }) => [styles.removeBtn, pressed ? styles.pressed : null]}
                >
                  <Reicon name="x" color={theme.colors.muted} size={14} boxSize={20} />
                </Pressable>
              </View>
            </View>
          ))}

          {props.starterPrompts.length < MAX_BOT_STARTER_PROMPTS ? (
            <>
              {props.starterPrompts.length > 0 ? (
                <View style={[styles.divider, { backgroundColor: theme.colors.border }]} />
              ) : null}
              <Pressable
                disabled={props.busy}
                onPress={props.onAddStarterPrompt}
                testID="botEditor.addStarterButton"
                accessibilityRole="button"
                style={({ pressed }) => [styles.addStarterRow, pressed ? styles.pressed : null]}
              >
                <Reicon name="plus" color={theme.colors.accent} size={14} boxSize={18} />
                <Text style={{ color: theme.colors.accent, fontSize: 13.5, fontWeight: '600' }}>
                  {tMobile(props.language, 'mobile.bots.addStarterPrompt', {
                    count: props.starterPrompts.length,
                    max: MAX_BOT_STARTER_PROMPTS,
                  })}
                </Text>
              </Pressable>
            </>
          ) : null}
        </View>
      </View>

      {/* Section 4: Sidebar Group (owner with groups only) */}
      {showGroupSection ? (
        <View style={styles.sectionBlock}>
          <Text style={[styles.sectionLabel, { color: theme.colors.muted }]}>
            {tMobile(props.language, 'mobile.bots.group2')}
          </Text>
          <View style={[styles.card, { backgroundColor: theme.colors.surface, borderColor: theme.colors.border }]}>
            <Pressable
              disabled={props.busy}
              onPress={props.onOpenGroupPicker}
              testID="botEditor.groupRow"
              accessibilityRole="button"
              style={({ pressed }) => [styles.navRow, pressed ? styles.pressed : null]}
            >
              <Text style={[styles.navRowLabel, { color: theme.colors.text }]} numberOfLines={1}>
                {tMobile(props.language, 'mobile.bots.group2')}
              </Text>
              <View style={styles.navRowTrailing}>
                <Text style={{ color: theme.colors.muted, fontSize: 14, flexShrink: 1 }} numberOfLines={1}>
                  {selectedGroup ? selectedGroup.name : tMobile(props.language, 'mobile.bots.ungrouped')}
                </Text>
                <Reicon name="chevronRight" color={theme.colors.muted} size={15} boxSize={18} />
              </View>
            </Pressable>
          </View>
        </View>
      ) : null}

      {/* Section 5: Permission Policy */}
      {showPolicySection ? (
        <View style={styles.sectionBlock}>
          <Text style={[styles.sectionLabel, { color: theme.colors.muted }]}>
            {tMobile(props.language, 'mobile.bots.permissionPolicy')}
          </Text>
          <View style={[styles.card, { backgroundColor: theme.colors.surface, borderColor: theme.colors.border }]}>
            {visiblePolicies.map((option, idx) => {
              const active = props.permissionPolicy === option;
              const blockedElevation = isBotPermissionOptionBlocked({
                candidate: option,
                baselinePolicy: props.baselinePolicy,
                ownerAccess: props.ownerAccess,
                canElevate: props.canElevate,
              });
              return (
                <View key={option}>
                  {idx > 0 ? <View style={[styles.divider, { backgroundColor: theme.colors.border }]} /> : null}
                  <Pressable
                    disabled={props.busy}
                    onPress={() => void handleSelectPolicy(option)}
                    testID={`permissionPolicy.option.${option}`}
                    accessibilityRole="radio"
                    accessibilityState={{ selected: active, disabled: props.busy || blockedElevation }}
                    style={({ pressed }) => [
                      styles.policyRow,
                      active ? { backgroundColor: theme.colors.surfaceL2 } : null,
                      blockedElevation ? styles.dimmed : null,
                      pressed ? styles.pressed : null,
                    ]}
                  >
                    <View style={styles.policyCopy}>
                      <Text style={[styles.policyTitle, { color: theme.colors.text }]}>
                        {getMobilePermissionPolicyLabel(option, props.language)}
                      </Text>
                      <Text style={[styles.policyDesc, { color: theme.colors.muted }]}>
                        {tMobile(props.language, policyDescriptionKey(option))}
                      </Text>
                    </View>
                    <View
                      style={[
                        styles.radioCircle,
                        active
                          ? { backgroundColor: theme.colors.ctaNeutral, borderColor: theme.colors.ctaNeutral }
                          : { borderColor: theme.colors.fieldBorder },
                      ]}
                    >
                      {active ? <Reicon name="check" color={theme.colors.onCtaNeutral} size={11} boxSize={14} /> : null}
                    </View>
                  </Pressable>
                </View>
              );
            })}
          </View>

          {policyHint || (props.ownerAccess && !props.canElevate && props.baselinePolicy !== 'trusted') ? (
            <Text style={[styles.footnote, { color: theme.colors.muted }]}>
              {policyHint ?? tMobile(props.language, 'mobile.bots.upgradeHostToElevatePrivilege')}
            </Text>
          ) : null}

          <Text style={[styles.footnote, { color: theme.colors.muted }]}>
            {tMobile(props.language, 'mobile.bots.macAutomaticallyAssignsAnIsolated')}
          </Text>
        </View>
      ) : (
        <Text style={[styles.footnote, { color: theme.colors.muted }]}>
          {tMobile(props.language, 'mobile.bots.macAutomaticallyAssignsAnIsolated')}
        </Text>
      )}

      {/* Isolated Danger Zone (Edit mode only) */}
      {props.isEdit && props.onRequestArchive ? (
        <View style={styles.dangerZone}>
          <Pressable
            disabled={props.busy}
            onPress={props.onRequestArchive}
            testID="botEditor.archiveButton"
            accessibilityRole="button"
            style={({ pressed }) => [
              styles.dangerCard,
              {
                backgroundColor: theme.colors.surface,
                borderColor: theme.colors.dangerBorderSoft,
                opacity: props.busy ? 0.5 : pressed ? 0.72 : 1,
              },
            ]}
          >
            <Reicon name="archive" color={theme.colors.dangerFg} size={15} boxSize={18} />
            <Text style={{ color: theme.colors.dangerFg, fontSize: 14.5, fontWeight: '600' }}>
              {tMobile(props.language, 'mobile.bots.archiveBot')}
            </Text>
          </Pressable>
          <Text style={[styles.dangerHint, { color: theme.colors.muted }]}>
            {tMobile(props.language, 'mobile.bots.archiveBotHint')}
          </Text>
        </View>
      ) : null}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  scroll: {
    flex: 1,
  },
  scrollContent: {
    paddingHorizontal: 16,
    paddingTop: 14,
    paddingBottom: 36,
    gap: 20,
  },
  sectionBlock: {
    gap: 8,
  },
  sectionHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
  },
  sectionLabel: {
    fontSize: 12,
    fontWeight: '600',
    paddingHorizontal: 4,
  },
  expandTrigger: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 4,
    paddingVertical: 2,
  },
  templateRow: {
    gap: 8,
    paddingRight: 4,
  },
  templatePill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  heroWrap: {
    alignItems: 'center',
    paddingTop: 4,
    paddingBottom: 2,
  },
  heroTrigger: {
    alignItems: 'center',
    gap: 8,
  },
  heroAvatarFrame: {
    position: 'relative',
    width: 76,
    height: 76,
    alignItems: 'center',
    justifyContent: 'center',
  },
  heroBadge: {
    position: 'absolute',
    right: -2,
    bottom: -2,
    width: 26,
    height: 26,
    borderRadius: 13,
    borderWidth: 2,
    alignItems: 'center',
    justifyContent: 'center',
  },
  heroActionLabel: {
    fontSize: 13.5,
    fontWeight: '600',
  },
  card: {
    borderRadius: 14,
    borderCurve: 'continuous',
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
  },
  divider: {
    height: StyleSheet.hairlineWidth,
    marginLeft: 14,
  },
  fieldRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 14,
    minHeight: 48,
    gap: 12,
  },
  inlineLabel: {
    minWidth: 76,
    fontSize: 13.5,
    fontWeight: '500',
    flexShrink: 0,
  },
  inlineInput: {
    flex: 1,
    minWidth: 0,
    fontSize: 15,
    paddingVertical: 11,
  },
  roleInput: {
    minHeight: 96,
    maxHeight: 132,
    paddingHorizontal: 14,
    paddingVertical: 12,
    fontSize: 14.5,
    lineHeight: 21,
    textAlignVertical: 'top',
  },
  starterRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingLeft: 14,
    paddingRight: 10,
    minHeight: 44,
    gap: 8,
  },
  starterInput: {
    flex: 1,
    minWidth: 0,
    fontSize: 14,
    paddingVertical: 10,
  },
  removeBtn: {
    width: 28,
    height: 28,
    borderRadius: 14,
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  },
  addStarterRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 14,
    minHeight: 44,
  },
  navRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 14,
    minHeight: 48,
    gap: 12,
  },
  navRowLabel: {
    fontSize: 14.5,
    fontWeight: '500',
    flexShrink: 0,
  },
  navRowTrailing: {
    flex: 1,
    minWidth: 0,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'flex-end',
    gap: 4,
  },
  policyRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 14,
    paddingVertical: 12,
    gap: 12,
  },
  policyCopy: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  policyTitle: {
    fontSize: 14.5,
    fontWeight: '600',
  },
  policyDesc: {
    fontSize: 12.5,
    lineHeight: 17,
  },
  radioCircle: {
    width: 20,
    height: 20,
    borderRadius: 10,
    borderWidth: 1.5,
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  },
  footnote: {
    fontSize: 12,
    lineHeight: 17,
    paddingHorizontal: 4,
  },
  dangerZone: {
    marginTop: 8,
    gap: 8,
  },
  dangerCard: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    minHeight: 48,
    borderRadius: 14,
    borderCurve: 'continuous',
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 16,
  },
  dangerHint: {
    fontSize: 12,
    textAlign: 'center',
    paddingHorizontal: 12,
  },
  dimmed: {
    opacity: 0.48,
  },
  pressed: {
    opacity: 0.72,
  },
});
