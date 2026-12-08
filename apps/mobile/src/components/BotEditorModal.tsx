import { type AvatarToneId, type EntityAvatarConfig, resolveBotAvatar } from '@tidehand/avatar-kit';
import { useEffect, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Switch, Text, TextInput, View } from 'react-native';
import { useRemoteActions } from '../context/RemoteAppContext';
import { useHostSessionStore } from '../stores/remoteStores';
import type { MobileBotSummary } from '../features/bots/botChatStore';
import type { MobileBotGroup } from '../features/groups/groupChatStore';
import {
  defaultMobileBotFallbackRole,
  fallbackMobileBotTemplates,
  type MobileBotTemplate,
} from '../features/onboarding/onboardingTypes';
import { canElevateRemotePrivilege, formatRemoteErrorMessage } from '../features/security/aclPermissions';
import { tMobile, type MobileLanguage } from '../i18n';
import { MOBILE_OVERLAY_COLORS } from '../theme/tokens';
import { useMobileTheme } from '../theme/ThemeProvider';
import { AvatarPickerSheet } from './AvatarPickerSheet';
import { MobileBotAvatar } from './EntityAvatar';
import { KeyboardAwareBottomSheet } from './KeyboardAwareBottomSheet';
import {
  confirmMobileCapabilityEnable,
  mobilePolicyRank,
  PermissionPolicyPicker,
  type MobilePermissionPolicy,
} from './PermissionPolicyPicker';
import { Reicon } from './Reicon';

const AVATAR_COLOR_PRESETS = [
  { id: 'coral' as AvatarToneId, labelKey: 'mobile.avatarColor.coral' as const },
  { id: 'cobalt' as AvatarToneId, labelKey: 'mobile.avatarColor.cobalt' as const },
  { id: 'sage' as AvatarToneId, labelKey: 'mobile.avatarColor.sage' as const },
  { id: 'amber' as AvatarToneId, labelKey: 'mobile.avatarColor.amber' as const },
  { id: 'violet' as AvatarToneId, labelKey: 'mobile.avatarColor.violet' as const },
  { id: 'teal' as AvatarToneId, labelKey: 'mobile.avatarColor.teal' as const },
  { id: 'rose' as AvatarToneId, labelKey: 'mobile.avatarColor.rose' as const },
  { id: 'ink' as AvatarToneId, labelKey: 'mobile.avatarColor.ink' as const },
] as const;

/**
 * Minimalist Create / Edit / Archive BOT modal (`remote.botCreate`, `remote.botUpdate`,
 * `remote.botArchive`), strictly respecting mobile security boundaries:
 * - Zero host path inputs (host provisions isolated workspace automatically);
 * - Supports full three-tier permission management and Shell toggle for authorized Owners,
 *   while degrading to monotonic tightening on legacy hosts and locking non-Owner dedicated BOTs;
 * - Supports Owner full edit and M18 dedicated BOT self-service.
 */
export function BotEditorModal(props: {
  visible: boolean;
  language: MobileLanguage;
  mode: 'create' | 'edit';
  bot?: MobileBotSummary;
  ownerAccess: boolean;
  botGroups: readonly MobileBotGroup[];
  onSaveCreate: (input: {
    name: string;
    role: string;
    summary?: string;
    avatarColor?: string;
    avatar?: EntityAvatarConfig;
    starterPrompts?: string[];
    groupId?: string;
    allowWebSearch?: boolean;
    allowShell?: boolean;
    permissionPolicy?: MobilePermissionPolicy;
    confirmedHighRisk?: boolean;
  }) => Promise<MobileBotSummary | undefined>;
  onSaveUpdate?: (
    botId: string,
    expectedVersion: number,
    patch: {
      name?: string;
      role?: string;
      summary?: string;
      avatarColor?: string;
      avatar?: EntityAvatarConfig;
      starterPrompts?: string[];
      groupId?: string | null;
      allowWebSearch?: boolean;
      allowShell?: boolean;
      permissionPolicy?: MobilePermissionPolicy;
      confirmedHighRisk?: boolean;
    },
  ) => Promise<MobileBotSummary | undefined>;
  onArchive?: (botId: string, expectedVersion: number) => Promise<void>;
  onSaved?: (bot: MobileBotSummary) => void;
  onArchived?: () => void;
  onClose: () => void;
}) {
  const { theme } = useMobileTheme();
  const { uploadAvatar } = useRemoteActions();
  const effectiveAcl = useHostSessionStore((s) => s.effectiveAcl);
  const hostCapabilities = useHostSessionStore((s) => s.hostCapabilities);
  const canElevate = props.ownerAccess && canElevateRemotePrivilege(effectiveAcl, hostCapabilities);
  const isEdit = props.mode === 'edit' && Boolean(props.bot);
  const [name, setName] = useState('');
  const [role, setRole] = useState('');
  const [summary, setSummary] = useState('');
  const [avatar, setAvatar] = useState<EntityAvatarConfig>(() => resolveBotAvatar({ id: 'new-bot' }));
  const [avatarPickerOpen, setAvatarPickerOpen] = useState(false);
  const avatarColor: AvatarToneId = avatar.tone;
  const [groupId, setGroupId] = useState<string>('');
  const [startersText, setStartersText] = useState('');
  const [permissionPolicy, setPermissionPolicy] = useState<MobilePermissionPolicy>('workspace_auto');
  const [allowShell, setAllowShell] = useState(false);
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [confirmArchive, setConfirmArchive] = useState(false);
  const [busy, setBusy] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [selectedTemplateId, setSelectedTemplateId] = useState<string | null>(null);
  const botTemplates = fallbackMobileBotTemplates(props.language);

  useEffect(() => {
    if (!props.visible) return;
    setErrorText(null);
    setConfirmArchive(false);
    setShowAdvanced(false);
    setAvatarPickerOpen(false);
    setSelectedTemplateId(null);
    if (isEdit && props.bot) {
      setName(props.bot.name);
      setRole(props.bot.role ?? '');
      setSummary(props.bot.summary ?? '');
      setAvatar(resolveBotAvatar(props.bot));
      setGroupId(props.bot.groupId ?? '');
      setStartersText((props.bot.starterPrompts ?? []).join('\n'));
      setPermissionPolicy(props.bot.permissionPolicy ?? 'workspace_auto');
      setAllowShell(props.bot.allowShell !== false);
    } else {
      setName('');
      setRole('');
      setSummary('');
      setAvatar(resolveBotAvatar({ id: 'new-bot', avatarColor: 'coral' }));
      setGroupId('');
      setStartersText('');
      setPermissionPolicy(props.ownerAccess ? 'workspace_auto' : 'ask');
      setAllowShell(false);
    }
  }, [props.visible, isEdit, props.bot, props.ownerAccess]);

  const canSubmit = name.trim().length > 0 && !busy;

  function applyTemplate(tpl: MobileBotTemplate) {
    setSelectedTemplateId(tpl.id);
    setName(tpl.name);
    setRole(tpl.role);
    setSummary(tpl.summary);
    setAvatar(tpl.avatar);
    setStartersText(tpl.starterPrompts.join('\n'));
  }

  async function handleSave() {
    if (!canSubmit) return;
    setBusy(true);
    setErrorText(null);
    const effectiveRole = role.trim() || defaultMobileBotFallbackRole(props.language);
    const starterPrompts = startersText
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
      .slice(0, 4);
    try {
      let result: MobileBotSummary | undefined;
      if (isEdit && props.bot && props.onSaveUpdate) {
        const baselinePolicy: MobilePermissionPolicy = props.bot.permissionPolicy ?? 'workspace_auto';
        const baselineShell = props.bot.allowShell !== false;
        const patch: Parameters<NonNullable<typeof props.onSaveUpdate>>[2] = {
          name: name.trim(),
          role: effectiveRole,
          summary: summary.trim() || undefined,
          avatarColor,
          avatar,
          starterPrompts,
        };
        let isElevating = false;
        if (props.ownerAccess) {
          patch.groupId = groupId || null;
          if (permissionPolicy !== baselinePolicy) {
            patch.permissionPolicy = permissionPolicy;
            if (mobilePolicyRank(permissionPolicy) > mobilePolicyRank(baselinePolicy)) {
              isElevating = true;
            }
          }
          if (allowShell !== baselineShell) {
            patch.allowShell = allowShell;
            if (allowShell && !baselineShell) {
              isElevating = true;
            }
          }
        } else {
          if (permissionPolicy === 'ask' && baselinePolicy !== 'ask') {
            patch.permissionPolicy = 'ask';
          }
          if (!allowShell && baselineShell) {
            patch.allowShell = false;
          }
        }
        if (isElevating) {
          patch.confirmedHighRisk = true;
        }
        result = await props.onSaveUpdate(props.bot.id, props.bot.version ?? 1, patch);
      } else {
        const nextPolicy: MobilePermissionPolicy = props.ownerAccess ? permissionPolicy : 'ask';
        const nextShell = props.ownerAccess ? allowShell : false;
        const isElevating = nextPolicy === 'trusted' || nextShell;
        result = await props.onSaveCreate({
          name: name.trim(),
          role: effectiveRole,
          summary: summary.trim() || undefined,
          avatarColor,
          avatar,
          starterPrompts: starterPrompts.length > 0 ? starterPrompts : undefined,
          groupId: props.ownerAccess && groupId ? groupId : undefined,
          permissionPolicy: nextPolicy,
          ...(props.ownerAccess ? { allowShell: nextShell } : {}),
          ...(isElevating ? { confirmedHighRisk: true } : {}),
        });
      }
      props.onClose();
      if (result) props.onSaved?.(result);
    } catch (err) {
      setErrorText(formatRemoteErrorMessage(err, props.language));
    } finally {
      setBusy(false);
    }
  }

  async function handleArchive() {
    if (!props.bot || !props.onArchive || busy) return;
    if (!confirmArchive) {
      setConfirmArchive(true);
      return;
    }
    setBusy(true);
    setErrorText(null);
    try {
      await props.onArchive(props.bot.id, props.bot.version ?? 1);
      props.onClose();
      props.onArchived?.();
    } catch (err) {
      setErrorText(formatRemoteErrorMessage(err, props.language));
    } finally {
      setBusy(false);
    }
  }

  return (
    <KeyboardAwareBottomSheet visible={props.visible} onClose={props.onClose} maxHeightRatio={0.9}>
      <View style={[styles.sheetHead, { borderBottomColor: theme.colors.border }]}>
        <Text style={{ color: theme.colors.text, fontSize: 16, fontWeight: '700', flex: 1 }}>
          {isEdit ? tMobile(props.language, 'mobile.bots.editBot') : tMobile(props.language, 'mobile.bots.newBot')}
        </Text>
        <Pressable onPress={props.onClose} hitSlop={8}>
          <Reicon name="x" color={theme.colors.muted} size={17} />
        </Pressable>
      </View>

      {errorText ? (
        <View style={[styles.errorBar, { backgroundColor: theme.colors.dangerBg }]}>
          <Text style={{ color: theme.colors.dangerFg, fontSize: 12.5 }}>{errorText}</Text>
        </View>
      ) : null}

      <ScrollView contentContainerStyle={{ padding: 16, gap: 16 }} style={{ maxHeight: 540 }}>
        {!isEdit ? (
          <View style={{ gap: 8 }}>
            <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '600' }}>
              {tMobile(props.language, 'mobile.onboarding.templatePickerLabel')}
            </Text>
            <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 8 }}>
              {botTemplates.map((tpl) => {
                const selected = selectedTemplateId === tpl.id;
                return (
                  <Pressable
                    key={tpl.id}
                    onPress={() => applyTemplate(tpl)}
                    style={{
                      paddingHorizontal: 12,
                      paddingVertical: 7,
                      borderRadius: 999,
                      borderWidth: 1,
                      borderColor: selected ? theme.colors.accent : theme.colors.border,
                      backgroundColor: selected ? theme.colors.surface : theme.colors.background,
                    }}
                  >
                    <Text
                      style={{
                        color: selected ? theme.colors.accent : theme.colors.text,
                        fontSize: 12.5,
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

        <View style={{ gap: 8 }}>
          <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '600' }}>
            {tMobile(props.language, 'mobile.bots.name')}
          </Text>
          <TextInput
            maxLength={120}
            value={name}
            onChangeText={setName}
            placeholder={tMobile(props.language, 'mobile.bots.eGCodeReviewerWeekly')}
            placeholderTextColor={theme.colors.muted}
            style={[
              styles.input,
              { backgroundColor: theme.colors.background, borderColor: theme.colors.border, color: theme.colors.text },
            ]}
          />
        </View>

        <View style={{ gap: 8 }}>
          <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '600' }}>
            {tMobile(props.language, 'mobile.bots.roleInstructions')}
          </Text>
          <TextInput
            multiline
            value={role}
            onChangeText={setRole}
            placeholder={tMobile(props.language, 'mobile.bots.describeWhatThisBotOwns')}
            placeholderTextColor={theme.colors.muted}
            style={[
              styles.input,
              styles.multiline,
              { backgroundColor: theme.colors.background, borderColor: theme.colors.border, color: theme.colors.text },
            ]}
          />
        </View>

        <View style={{ gap: 10 }}>
          <View style={styles.rowBetween}>
            <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '600' }}>
              {tMobile(props.language, 'mobile.bots.avatarAccent')}
            </Text>
            <Pressable onPress={() => setAvatarPickerOpen(true)} hitSlop={8}>
              <Text style={{ color: theme.colors.action, fontSize: 12.5, fontWeight: '600' }}>
                {tMobile(props.language, 'common.avatar.edit')}
              </Text>
            </Pressable>
          </View>
          <View style={styles.avatarPreviewRow}>
            <Pressable onPress={() => setAvatarPickerOpen(true)} hitSlop={6}>
              <MobileBotAvatar
                bot={{
                  id: props.bot?.id ?? (name.trim() || 'new-bot'),
                  name: name.trim() || 'B',
                  avatarColor,
                  avatar,
                }}
                size={52}
                cutoutColor={theme.colors.surface}
              />
            </Pressable>
            <View style={[styles.chipRow, { flex: 1 }]}>
              {AVATAR_COLOR_PRESETS.map((preset) => {
                const active = avatarColor === preset.id;
                const swatch = theme.avatarTones[preset.id]?.swatch ?? theme.colors.accent;
                return (
                  <Pressable
                    key={preset.id}
                    onPress={() => setAvatar((prev) => ({ ...prev, tone: preset.id }))}
                    style={[
                      styles.chip,
                      {
                        flexDirection: 'row',
                        alignItems: 'center',
                        gap: 6,
                        backgroundColor: active ? theme.colors.selected : theme.colors.quiet,
                        borderColor: active ? theme.colors.accent : 'transparent',
                      },
                    ]}
                  >
                    <View style={[styles.swatchDot, { backgroundColor: swatch }]} />
                    <Text
                      style={{
                        color: active ? theme.colors.accent : theme.colors.textSecondary,
                        fontSize: 12.5,
                        fontWeight: active ? '600' : '500',
                      }}
                    >
                      {tMobile(props.language, preset.labelKey)}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          </View>
        </View>

        <Pressable onPress={() => setShowAdvanced((v) => !v)} style={[styles.rowBetween, { paddingVertical: 4 }]}>
          <Text style={{ color: theme.colors.textSecondary, fontSize: 13.5, fontWeight: '600' }}>
            {tMobile(props.language, 'mobile.bots.moreOptionsSummaryGroupStarters')}
          </Text>
          <Reicon
            name={showAdvanced ? 'chevronDown' : 'chevronRight'}
            color={theme.colors.muted}
            size={15}
            boxSize={18}
          />
        </Pressable>

        {showAdvanced ? (
          <View style={{ gap: 14 }}>
            <View style={{ gap: 6 }}>
              <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '600' }}>
                {tMobile(props.language, 'mobile.bots.summary')}
              </Text>
              <TextInput
                maxLength={240}
                value={summary}
                onChangeText={setSummary}
                placeholder={tMobile(props.language, 'mobile.bots.shownUnderTitleOptional')}
                placeholderTextColor={theme.colors.muted}
                style={[
                  styles.input,
                  {
                    backgroundColor: theme.colors.background,
                    borderColor: theme.colors.border,
                    color: theme.colors.text,
                  },
                ]}
              />
            </View>

            {props.ownerAccess && props.botGroups.length > 0 ? (
              <View style={{ gap: 6 }}>
                <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '600' }}>
                  {tMobile(props.language, 'mobile.bots.group2')}
                </Text>
                <View style={styles.chipRow}>
                  <Pressable
                    onPress={() => setGroupId('')}
                    style={[
                      styles.chip,
                      {
                        backgroundColor: !groupId ? theme.colors.selected : theme.colors.quiet,
                        borderColor: !groupId ? theme.colors.accent : 'transparent',
                      },
                    ]}
                  >
                    <Text
                      style={{ color: !groupId ? theme.colors.accent : theme.colors.textSecondary, fontSize: 12.5 }}
                    >
                      {tMobile(props.language, 'mobile.bots.ungrouped')}
                    </Text>
                  </Pressable>
                  {props.botGroups.map((g) => {
                    const active = groupId === g.id;
                    return (
                      <Pressable
                        key={g.id}
                        onPress={() => setGroupId(g.id)}
                        style={[
                          styles.chip,
                          {
                            backgroundColor: active ? theme.colors.selected : theme.colors.quiet,
                            borderColor: active ? theme.colors.accent : 'transparent',
                          },
                        ]}
                      >
                        <Text
                          style={{ color: active ? theme.colors.accent : theme.colors.textSecondary, fontSize: 12.5 }}
                        >
                          {g.name}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>
              </View>
            ) : null}

            <View style={{ gap: 6 }}>
              <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '600' }}>
                {tMobile(props.language, 'mobile.bots.starterPromptsOnePerLine')}
              </Text>
              <TextInput
                multiline
                value={startersText}
                onChangeText={setStartersText}
                placeholder={tMobile(props.language, 'mobile.bots.summarizeTodaysChanges')}
                placeholderTextColor={theme.colors.muted}
                style={[
                  styles.input,
                  {
                    minHeight: 76,
                    textAlignVertical: 'top',
                    backgroundColor: theme.colors.background,
                    borderColor: theme.colors.border,
                    color: theme.colors.text,
                  },
                ]}
              />
            </View>

            {props.ownerAccess ? (
              <>
                <PermissionPolicyPicker
                  language={props.language}
                  entityKind="bot"
                  value={permissionPolicy}
                  baselinePolicy={isEdit ? (props.bot?.permissionPolicy ?? 'workspace_auto') : 'workspace_auto'}
                  canElevate={canElevate}
                  disabled={busy}
                  onChange={setPermissionPolicy}
                />

                <View style={styles.rowBetween}>
                  <Text style={{ color: theme.colors.text, fontSize: 14, flex: 1 }}>
                    {tMobile(props.language, 'mobile.bots.allowShell')}
                  </Text>
                  <Switch
                    value={allowShell}
                    disabled={busy || (!(isEdit && props.bot?.allowShell !== false) && !canElevate)}
                    onValueChange={(next) => {
                      const baselineShell = isEdit ? props.bot?.allowShell !== false : false;
                      if (next && !baselineShell) {
                        if (!canElevate) {
                          setErrorText(tMobile(props.language, 'mobile.bots.upgradeHostToElevatePrivilege'));
                          return;
                        }
                        void confirmMobileCapabilityEnable('shell', props.language).then((ok) => {
                          if (ok) setAllowShell(true);
                        });
                        return;
                      }
                      setAllowShell(next);
                    }}
                    trackColor={{ false: theme.colors.quiet, true: theme.colors.action }}
                  />
                </View>

                {!canElevate &&
                ((isEdit ? (props.bot?.permissionPolicy ?? 'workspace_auto') : 'workspace_auto') !== 'trusted' ||
                  !(isEdit && props.bot?.allowShell !== false)) ? (
                  <Text style={{ color: theme.colors.muted, fontSize: 11.5, lineHeight: 16 }}>
                    {tMobile(props.language, 'mobile.bots.upgradeHostToElevatePrivilege')}
                  </Text>
                ) : null}
              </>
            ) : null}

            <Text style={{ color: theme.colors.muted, fontSize: 11.5, lineHeight: 16 }}>
              {tMobile(props.language, 'mobile.bots.macAutomaticallyAssignsAnIsolated')}
            </Text>
          </View>
        ) : null}

        <Pressable
          disabled={!canSubmit}
          onPress={() => void handleSave()}
          style={[styles.primaryBtn, { backgroundColor: theme.colors.action, opacity: canSubmit ? 1 : 0.45 }]}
          testID="botEditor.submitButton"
        >
          <Text style={{ color: theme.colors.onAction, fontSize: 14.5, fontWeight: '600' }}>
            {busy
              ? '…'
              : isEdit
                ? tMobile(props.language, 'mobile.bots.saveChanges')
                : tMobile(props.language, 'mobile.bots.createBot')}
          </Text>
        </Pressable>

        {isEdit && props.onArchive ? (
          <Pressable
            disabled={busy}
            onPress={() => void handleArchive()}
            style={[styles.dangerBtn, { backgroundColor: theme.colors.dangerBg }]}
            testID="botEditor.archiveButton"
          >
            <Text style={{ color: theme.colors.dangerFg, fontSize: 14, fontWeight: '600' }}>
              {confirmArchive
                ? tMobile(props.language, 'mobile.bots.tapAgainToConfirmArchive')
                : tMobile(props.language, 'mobile.bots.archiveBot')}
            </Text>
          </Pressable>
        ) : null}
      </ScrollView>
      <AvatarPickerSheet
        visible={avatarPickerOpen}
        language={props.language}
        entity="bot"
        entityId={props.bot?.id ?? (name.trim() || 'new-bot')}
        name={name.trim() || 'B'}
        value={avatar}
        onUploadPhoto={uploadAvatar}
        onChange={setAvatar}
        onClose={() => setAvatarPickerOpen(false)}
      />
    </KeyboardAwareBottomSheet>
  );
}

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    backgroundColor: MOBILE_OVERLAY_COLORS.scrim,
    justifyContent: 'flex-end',
    padding: 16,
  },
  sheet: {
    borderRadius: 22,
    borderCurve: 'continuous',
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
  },
  sheetHead: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 18,
    paddingVertical: 14,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  errorBar: {
    paddingHorizontal: 16,
    paddingVertical: 10,
  },
  input: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 12,
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontSize: 14,
  },
  multiline: {
    minHeight: 96,
    textAlignVertical: 'top',
  },
  chipRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
  },
  avatarPreviewRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 14,
  },
  swatchDot: {
    width: 10,
    height: 10,
    borderRadius: 5,
  },
  chip: {
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: 999,
    borderWidth: 1,
  },
  rowBetween: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
  },
  primaryBtn: {
    borderRadius: 999,
    paddingVertical: 13,
    alignItems: 'center',
    justifyContent: 'center',
  },
  dangerBtn: {
    borderRadius: 999,
    paddingVertical: 12,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
