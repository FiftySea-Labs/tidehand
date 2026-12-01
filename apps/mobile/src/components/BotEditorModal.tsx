import React, { useEffect, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Switch, Text, TextInput, View } from 'react-native';
import type { MobileBotSummary } from '../features/bots/botChatStore';
import type { MobileBotGroup } from '../features/groups/groupChatStore';
import { formatRemoteErrorMessage } from '../features/security/aclPermissions';
import type { MobileLanguage } from '../i18n';
import { useMobileTheme } from '../theme/ThemeProvider';
import { KeyboardAwareBottomSheet } from './KeyboardAwareBottomSheet';
import { Reicon } from './Reicon';

const AVATAR_COLOR_PRESETS = [
  { id: 'coral', zh: '珊瑚', en: 'Coral' },
  { id: 'cobalt', zh: '石板蓝', en: 'Slate' },
  { id: 'forest', zh: '苔绿', en: 'Sage' },
  { id: 'amber', zh: '琥珀', en: 'Amber' },
  { id: 'graphite', zh: '墨黑', en: 'Graphite' },
] as const;

/**
 * Minimalist Create / Edit / Archive BOT modal (`remote.botCreate`, `remote.botUpdate`,
 * `remote.botArchive`), strictly respecting mobile security boundaries:
 * - Zero host path inputs (host provisions isolated workspace automatically);
 * - Monotonic permission tightening only (`trusted -> workspace_auto -> ask`);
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
    starterPrompts?: string[];
    groupId?: string;
    allowWebSearch?: boolean;
    permissionPolicy?: 'ask' | 'workspace_auto';
  }) => Promise<MobileBotSummary | undefined>;
  onSaveUpdate?: (
    botId: string,
    expectedVersion: number,
    patch: {
      name?: string;
      role?: string;
      summary?: string;
      avatarColor?: string;
      starterPrompts?: string[];
      groupId?: string | null;
      allowWebSearch?: boolean;
      allowShell?: false;
      permissionPolicy?: 'ask' | 'workspace_auto';
    },
  ) => Promise<MobileBotSummary | undefined>;
  onArchive?: (botId: string, expectedVersion: number) => Promise<void>;
  onSaved?: (bot: MobileBotSummary) => void;
  onArchived?: () => void;
  onClose: () => void;
}) {
  const { theme } = useMobileTheme();
  const isEdit = props.mode === 'edit' && Boolean(props.bot);
  const [name, setName] = useState('');
  const [role, setRole] = useState('');
  const [summary, setSummary] = useState('');
  const [avatarColor, setAvatarColor] = useState('coral');
  const [groupId, setGroupId] = useState<string>('');
  const [startersText, setStartersText] = useState('');
  const [allowWebSearch, setAllowWebSearch] = useState(false);
  const [tightenToAsk, setTightenToAsk] = useState(false);
  const [disableShell, setDisableShell] = useState(false);
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [confirmArchive, setConfirmArchive] = useState(false);
  const [busy, setBusy] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);

  useEffect(() => {
    if (!props.visible) return;
    setErrorText(null);
    setConfirmArchive(false);
    setShowAdvanced(false);
    if (isEdit && props.bot) {
      setName(props.bot.name);
      setRole(props.bot.role ?? '');
      setSummary(props.bot.summary ?? '');
      setAvatarColor(props.bot.avatarColor ?? 'coral');
      setGroupId(props.bot.groupId ?? '');
      setStartersText((props.bot.starterPrompts ?? []).join('\n'));
      setAllowWebSearch(Boolean(props.bot.allowWebSearch));
      setTightenToAsk(props.bot.permissionPolicy === 'ask');
      setDisableShell(false);
    } else {
      setName('');
      setRole('');
      setSummary('');
      setAvatarColor('coral');
      setGroupId('');
      setStartersText('');
      setAllowWebSearch(false);
      setTightenToAsk(!props.ownerAccess);
      setDisableShell(false);
    }
  }, [props.visible, isEdit, props.bot, props.ownerAccess]);

  const canSubmit = name.trim().length > 0 && role.trim().length > 0 && !busy;

  async function handleSave() {
    if (!canSubmit) return;
    setBusy(true);
    setErrorText(null);
    const starterPrompts = startersText
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
      .slice(0, 4);
    try {
      let result: MobileBotSummary | undefined;
      if (isEdit && props.bot && props.onSaveUpdate) {
        const patch: Parameters<NonNullable<typeof props.onSaveUpdate>>[2] = {
          name: name.trim(),
          role: role.trim(),
          summary: summary.trim() || undefined,
          avatarColor,
          starterPrompts,
          allowWebSearch,
        };
        if (props.ownerAccess) {
          patch.groupId = groupId || null;
        }
        if (tightenToAsk && props.bot.permissionPolicy !== 'ask') {
          patch.permissionPolicy = 'ask';
        }
        if (disableShell && props.bot.allowShell) {
          patch.allowShell = false;
        }
        result = await props.onSaveUpdate(props.bot.id, props.bot.version ?? 1, patch);
      } else {
        result = await props.onSaveCreate({
          name: name.trim(),
          role: role.trim(),
          summary: summary.trim() || undefined,
          avatarColor,
          starterPrompts: starterPrompts.length > 0 ? starterPrompts : undefined,
          groupId: props.ownerAccess && groupId ? groupId : undefined,
          allowWebSearch,
          permissionPolicy: props.ownerAccess ? (tightenToAsk ? 'ask' : 'workspace_auto') : 'ask',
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
              {isEdit
                ? props.language === 'zh-CN'
                  ? '编辑 BOT'
                  : 'Edit BOT'
                : props.language === 'zh-CN'
                  ? '新建 BOT'
                  : 'New BOT'}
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
            <View style={{ gap: 8 }}>
              <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '600' }}>
                {props.language === 'zh-CN' ? '名称 *' : 'Name *'}
              </Text>
              <TextInput
                maxLength={120}
                value={name}
                onChangeText={setName}
                placeholder={props.language === 'zh-CN' ? '例如：代码审阅助手、周报整理' : 'e.g. Code Reviewer, Weekly Digest'}
                placeholderTextColor={theme.colors.muted}
                style={[
                  styles.input,
                  { backgroundColor: theme.colors.background, borderColor: theme.colors.border, color: theme.colors.text },
                ]}
              />
            </View>

            <View style={{ gap: 8 }}>
              <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '600' }}>
                {props.language === 'zh-CN' ? '角色与指令 *' : 'Role & instructions *'}
              </Text>
              <TextInput
                multiline
                value={role}
                onChangeText={setRole}
                placeholder={
                  props.language === 'zh-CN'
                    ? '描述这个 BOT 负责什么、偏好风格与输出要求…'
                    : 'Describe what this BOT owns, its style, and output format…'
                }
                placeholderTextColor={theme.colors.muted}
                style={[
                  styles.input,
                  styles.multiline,
                  { backgroundColor: theme.colors.background, borderColor: theme.colors.border, color: theme.colors.text },
                ]}
              />
            </View>

            <View style={{ gap: 8 }}>
              <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '600' }}>
                {props.language === 'zh-CN' ? '标识色' : 'Avatar accent'}
              </Text>
              <View style={styles.chipRow}>
                {AVATAR_COLOR_PRESETS.map((preset) => {
                  const active = avatarColor === preset.id;
                  return (
                    <Pressable
                      key={preset.id}
                      onPress={() => setAvatarColor(preset.id)}
                      style={[
                        styles.chip,
                        {
                          backgroundColor: active ? theme.colors.selected : theme.colors.quiet,
                          borderColor: active ? theme.colors.accent : 'transparent',
                        },
                      ]}
                    >
                      <Text
                        style={{
                          color: active ? theme.colors.accent : theme.colors.textSecondary,
                          fontSize: 12.5,
                          fontWeight: active ? '600' : '500',
                        }}
                      >
                        {props.language === 'zh-CN' ? preset.zh : preset.en}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            </View>

            <Pressable
              onPress={() => setShowAdvanced((v) => !v)}
              style={[styles.rowBetween, { paddingVertical: 4 }]}
            >
              <Text style={{ color: theme.colors.textSecondary, fontSize: 13.5, fontWeight: '600' }}>
                {props.language === 'zh-CN' ? '更多设置（简介、分组、开场白与权限）' : 'More options (summary, group, starters, safety)'}
              </Text>
              <Reicon name={showAdvanced ? 'chevronDown' : 'chevronRight'} color={theme.colors.muted} size={15} boxSize={18} />
            </Pressable>

            {showAdvanced ? (
              <View style={{ gap: 14 }}>
                <View style={{ gap: 6 }}>
                  <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '600' }}>
                    {props.language === 'zh-CN' ? '一句话简介' : 'Summary'}
                  </Text>
                  <TextInput
                    maxLength={240}
                    value={summary}
                    onChangeText={setSummary}
                    placeholder={props.language === 'zh-CN' ? '显示在列表标题下方（可选）' : 'Shown under title (optional)'}
                    placeholderTextColor={theme.colors.muted}
                    style={[
                      styles.input,
                      { backgroundColor: theme.colors.background, borderColor: theme.colors.border, color: theme.colors.text },
                    ]}
                  />
                </View>

                {props.ownerAccess && props.botGroups.length > 0 ? (
                  <View style={{ gap: 6 }}>
                    <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '600' }}>
                      {props.language === 'zh-CN' ? '所属分组' : 'Group'}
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
                        <Text style={{ color: !groupId ? theme.colors.accent : theme.colors.textSecondary, fontSize: 12.5 }}>
                          {props.language === 'zh-CN' ? '未分组' : 'Ungrouped'}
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
                            <Text style={{ color: active ? theme.colors.accent : theme.colors.textSecondary, fontSize: 12.5 }}>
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
                    {props.language === 'zh-CN' ? '快捷开场白（每行一条，最多 4 条）' : 'Starter prompts (one per line, up to 4)'}
                  </Text>
                  <TextInput
                    multiline
                    value={startersText}
                    onChangeText={setStartersText}
                    placeholder={props.language === 'zh-CN' ? '帮我总结今天的改动' : 'Summarize today’s changes'}
                    placeholderTextColor={theme.colors.muted}
                    style={[
                      styles.input,
                      { minHeight: 76, textAlignVertical: 'top', backgroundColor: theme.colors.background, borderColor: theme.colors.border, color: theme.colors.text },
                    ]}
                  />
                </View>

                <View style={styles.rowBetween}>
                  <Text style={{ color: theme.colors.text, fontSize: 14, flex: 1 }}>
                    {props.language === 'zh-CN' ? '允许联网搜索' : 'Allow web search'}
                  </Text>
                  <Switch
                    value={allowWebSearch}
                    onValueChange={setAllowWebSearch}
                    trackColor={{ false: theme.colors.quiet, true: theme.colors.action }}
                  />
                </View>

                {props.ownerAccess ? (
                  <View style={styles.rowBetween}>
                    <Text style={{ color: theme.colors.text, fontSize: 14, flex: 1 }}>
                      {isEdit
                        ? props.language === 'zh-CN'
                          ? '收紧为「每次询问审批」'
                          : 'Tighten to Ask before tools'
                        : props.language === 'zh-CN'
                          ? '默认每次操作均询问审批'
                          : 'Ask before running tools'}
                    </Text>
                    <Switch
                      value={tightenToAsk}
                      disabled={isEdit && props.bot?.permissionPolicy === 'ask'}
                      onValueChange={setTightenToAsk}
                      trackColor={{ false: theme.colors.quiet, true: theme.colors.action }}
                    />
                  </View>
                ) : null}

                {isEdit && props.bot?.allowShell ? (
                  <View style={styles.rowBetween}>
                    <Text style={{ color: theme.colors.text, fontSize: 14, flex: 1 }}>
                      {props.language === 'zh-CN' ? '关闭 Shell 执行权限' : 'Disable Shell execution'}
                    </Text>
                    <Switch
                      value={disableShell}
                      onValueChange={setDisableShell}
                      trackColor={{ false: theme.colors.quiet, true: theme.colors.action }}
                    />
                  </View>
                ) : null}

                <Text style={{ color: theme.colors.muted, fontSize: 11.5, lineHeight: 16 }}>
                  {props.language === 'zh-CN'
                    ? 'Mac 主机将自动分配独立安全工作区；高危提权与本地目录挂载仅在 Mac 端设置。'
                    : 'Mac automatically assigns an isolated workspace; privilege elevation and custom paths stay desktop-only.'}
                </Text>
              </View>
            ) : null}

            <Pressable
              disabled={!canSubmit}
              onPress={() => void handleSave()}
              style={[
                styles.primaryBtn,
                { backgroundColor: theme.colors.action, opacity: canSubmit ? 1 : 0.45 },
              ]}
              testID="botEditor.submitButton"
            >
              <Text style={{ color: theme.colors.onAction, fontSize: 14.5, fontWeight: '600' }}>
                {busy
                  ? '…'
                  : isEdit
                    ? props.language === 'zh-CN'
                      ? '保存修改'
                      : 'Save changes'
                    : props.language === 'zh-CN'
                      ? '创建 BOT'
                      : 'Create BOT'}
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
                    ? props.language === 'zh-CN'
                      ? '再次点击确认归档此 BOT'
                      : 'Tap again to confirm archive'
                    : props.language === 'zh-CN'
                      ? '归档此 BOT'
                      : 'Archive BOT'}
                </Text>
              </Pressable>
            ) : null}
          </ScrollView>
    </KeyboardAwareBottomSheet>
  );
}

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    backgroundColor: 'rgba(0, 0, 0, 0.36)',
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
