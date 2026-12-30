import { useEffect, useState } from 'react';
import { Alert, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import type { EntityAvatarConfig } from '@tidehand/avatar-kit';
import type { SessionHubDensity, SessionHubGroupBy, SessionHubStatusFilter } from '@tidehand/composer-kit';
import type { UnifiedSessionItemDto } from '@tidehand/remote-protocol';
import { MobileBotAvatar } from '../../components/EntityAvatar';
import { KeyboardAwareBottomSheet } from '../../components/KeyboardAwareBottomSheet';
import { Reicon, type ReiconName } from '../../components/Reicon';
import { useRetainedModalValue } from '../../components/SafeModal';
import { tMobile, type MobileLanguage } from '../../i18n';
import { useMobileTheme } from '../../theme/ThemeProvider';
import type { MobileBotSummary } from '../bots/botChatStore';
import type { MobileGroupChat } from '../groups/groupChatStore';

export function MobileSessionsFilterSheet(props: {
  visible: boolean;
  language: MobileLanguage;
  statusFilter: SessionHubStatusFilter;
  groupBy: SessionHubGroupBy;
  density: SessionHubDensity;
  includeAutomation: boolean;
  onSelectStatusFilter: (next: SessionHubStatusFilter) => void;
  onSelectGroupBy: (next: SessionHubGroupBy) => void;
  onToggleDensity: () => void;
  onToggleAutomation: () => void;
  onClose: () => void;
}) {
  const { theme } = useMobileTheme();
  const { language } = props;

  const statusItems: Array<{ value: SessionHubStatusFilter; label: string }> = [
    { value: 'active', label: tMobile(language, 'mobile.sessions.statusActive') },
    { value: 'running', label: tMobile(language, 'mobile.sessions.statusRunning') },
    { value: 'attention', label: tMobile(language, 'mobile.sessions.needsYou') },
    { value: 'archived', label: tMobile(language, 'mobile.sessions.statusArchived') },
    { value: 'all', label: tMobile(language, 'mobile.sessions.statusAll') },
  ];

  const groupByItems: Array<{ value: SessionHubGroupBy; label: string }> = [
    { value: 'workspace', label: tMobile(language, 'mobile.sessions.groupByWorkspace') },
    { value: 'entity', label: tMobile(language, 'mobile.sessions.groupByEntity') },
    { value: 'timeline', label: tMobile(language, 'mobile.sessions.groupByTimeline') },
  ];

  return (
    <KeyboardAwareBottomSheet visible={props.visible} onClose={props.onClose} testID="sessions.filterSheet">
      <View style={styles.sheetHeader}>
        <Text style={[styles.sheetTitle, { color: theme.colors.text }]}>
          {tMobile(language, 'mobile.sessions.filterAndDisplay')}
        </Text>
        <Pressable
          onPress={props.onClose}
          hitSlop={8}
          accessibilityRole="button"
          accessibilityLabel={tMobile(language, 'mobile.sessions.cancel')}
          style={[styles.closeBtn, { backgroundColor: theme.colors.quiet }]}
        >
          <Reicon name="x" color={theme.colors.muted} size={15} boxSize={18} />
        </Pressable>
      </View>

      <ScrollView showsVerticalScrollIndicator={false} contentContainerStyle={styles.sheetScroll}>
        <Text style={[styles.sectionLabel, { color: theme.colors.muted }]}>
          {tMobile(language, 'mobile.sessions.statusLabel')}
        </Text>
        {statusItems.map((opt) => {
          const active = props.statusFilter === opt.value;
          return (
            <Pressable
              key={opt.value}
              accessibilityRole="radio"
              accessibilityState={{ selected: active }}
              onPress={() => {
                props.onSelectStatusFilter(opt.value);
                props.onClose();
              }}
              style={({ pressed }) => [
                styles.sheetRow,
                {
                  backgroundColor: active ? theme.colors.accentWash : pressed ? theme.colors.quiet : 'transparent',
                },
              ]}
            >
              <Text
                style={[
                  styles.sheetRowText,
                  { color: active ? theme.colors.accent : theme.colors.text, fontWeight: active ? '600' : '400' },
                ]}
              >
                {opt.label}
              </Text>
              {active ? <Reicon name="check" color={theme.colors.accent} size={15} boxSize={18} /> : null}
            </Pressable>
          );
        })}

        <View style={[styles.divider, { backgroundColor: theme.colors.border }]} />
        <Text style={[styles.sectionLabel, { color: theme.colors.muted }]}>
          {tMobile(language, 'mobile.sessions.groupByLabel')}
        </Text>
        {groupByItems.map((opt) => {
          const active = props.groupBy === opt.value;
          return (
            <Pressable
              key={opt.value}
              accessibilityRole="radio"
              accessibilityState={{ selected: active }}
              onPress={() => props.onSelectGroupBy(opt.value)}
              style={({ pressed }) => [
                styles.sheetRow,
                {
                  backgroundColor: active ? theme.colors.accentWash : pressed ? theme.colors.quiet : 'transparent',
                },
              ]}
            >
              <Text
                style={[
                  styles.sheetRowText,
                  { color: active ? theme.colors.accent : theme.colors.text, fontWeight: active ? '600' : '400' },
                ]}
              >
                {opt.label}
              </Text>
              {active ? <Reicon name="check" color={theme.colors.accent} size={15} boxSize={18} /> : null}
            </Pressable>
          );
        })}

        <View style={[styles.divider, { backgroundColor: theme.colors.border }]} />
        <Pressable
          accessibilityRole="checkbox"
          accessibilityState={{ checked: props.density === 'compact' }}
          onPress={props.onToggleDensity}
          style={({ pressed }) => [styles.sheetRow, { backgroundColor: pressed ? theme.colors.quiet : 'transparent' }]}
        >
          <Text style={[styles.sheetRowText, { color: theme.colors.text }]}>
            {tMobile(language, 'mobile.sessions.compactMode')}
          </Text>
          {props.density === 'compact' ? (
            <Reicon name="check" color={theme.colors.accent} size={15} boxSize={18} />
          ) : null}
        </Pressable>

        <Pressable
          accessibilityRole="checkbox"
          accessibilityState={{ checked: props.includeAutomation }}
          onPress={props.onToggleAutomation}
          style={({ pressed }) => [styles.sheetRow, { backgroundColor: pressed ? theme.colors.quiet : 'transparent' }]}
        >
          <Text style={[styles.sheetRowText, { color: theme.colors.text }]}>
            {tMobile(language, 'mobile.sessions.showAutomation')}
          </Text>
          {props.includeAutomation ? <Reicon name="check" color={theme.colors.accent} size={15} boxSize={18} /> : null}
        </Pressable>
      </ScrollView>
    </KeyboardAwareBottomSheet>
  );
}

export function MobileSessionActionSheet(props: {
  item: UnifiedSessionItemDto | null;
  language: MobileLanguage;
  canWrite: boolean;
  onClose: () => void;
  onStop: (item: UnifiedSessionItemDto) => void;
  onTogglePin: (item: UnifiedSessionItemDto) => void;
  onRename: (item: UnifiedSessionItemDto, nextTitle: string) => Promise<void>;
  onRegenerateTitle: (item: UnifiedSessionItemDto) => void;
  onMarkRead: (item: UnifiedSessionItemDto) => void;
  onOpenInProject: (item: UnifiedSessionItemDto) => void;
  onArchive: (item: UnifiedSessionItemDto) => void;
  onRestore: (item: UnifiedSessionItemDto) => void;
  onDelete: (item: UnifiedSessionItemDto) => Promise<void>;
}) {
  const { theme } = useMobileTheme();
  const { language } = props;
  const [item, clearRetainedItem] = useRetainedModalValue(props.item);
  const [renaming, setRenaming] = useState(false);
  const [draftTitle, setDraftTitle] = useState('');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    setRenaming(false);
    setSaving(false);
    setDraftTitle(props.item?.title ?? '');
  }, [props.item]);

  const state = item?.runtimeSummary?.state ?? 'idle';
  const isRunning = state === 'running';
  const isUnread = Boolean(
    item &&
      (item.runtimeSummary.unreadDone || item.runtimeSummary.hasUnreadMessage || item.runtimeSummary.state === 'error'),
  );

  const commitRename = async () => {
    if (!item) return;
    const trimmed = draftTitle.trim();
    if (!trimmed || saving) return;
    setSaving(true);
    try {
      await props.onRename(item, trimmed);
      props.onClose();
    } catch {
      Alert.alert(tMobile(language, 'mobile.sessions.actionFailed'));
    } finally {
      setSaving(false);
    }
  };

  const confirmDelete = () => {
    if (!item) return;
    const target = item;
    Alert.alert(
      tMobile(language, 'mobile.sessions.deleteTitle'),
      tMobile(language, 'mobile.sessions.deleteConfirm', { title: target.title }),
      [
        { text: tMobile(language, 'mobile.sessions.cancel'), style: 'cancel' },
        {
          text: tMobile(language, 'mobile.sessions.delete'),
          style: 'destructive',
          onPress: () => {
            void props
              .onDelete(target)
              .then(() => {
                props.onClose();
              })
              .catch(() => {
                Alert.alert(tMobile(language, 'mobile.sessions.actionFailed'));
              });
          },
        },
      ],
    );
  };

  const renderActionRow = (opts: {
    key: string;
    icon: ReiconName;
    label: string;
    danger?: boolean;
    onPress: () => void;
  }) => (
    <Pressable
      key={opts.key}
      accessibilityRole="button"
      onPress={opts.onPress}
      style={({ pressed }) => [styles.sheetRow, { backgroundColor: pressed ? theme.colors.quiet : 'transparent' }]}
    >
      <View style={styles.sheetRowLeading}>
        <Reicon
          name={opts.icon}
          color={opts.danger ? theme.colors.danger : theme.colors.muted}
          size={16}
          boxSize={20}
        />
        <Text style={[styles.sheetRowText, { color: opts.danger ? theme.colors.danger : theme.colors.text }]}>
          {opts.label}
        </Text>
      </View>
    </Pressable>
  );

  return (
    <KeyboardAwareBottomSheet
      visible={Boolean(props.item)}
      onClose={props.onClose}
      onDismiss={clearRetainedItem}
      testID="sessions.actionSheet"
    >
      {item ? (
        <>
          <View style={styles.sheetHeader}>
            <Text numberOfLines={1} style={[styles.sheetTitle, { color: theme.colors.text }]}>
              {renaming ? tMobile(language, 'mobile.sessions.rename') : item.title}
            </Text>
            <Pressable
              onPress={props.onClose}
              hitSlop={8}
              accessibilityRole="button"
              accessibilityLabel={tMobile(language, 'mobile.sessions.cancel')}
              style={[styles.closeBtn, { backgroundColor: theme.colors.quiet }]}
            >
              <Reicon name="x" color={theme.colors.muted} size={15} boxSize={18} />
            </Pressable>
          </View>

          {renaming ? (
            <View style={styles.renameBody}>
              <TextInput
                value={draftTitle}
                onChangeText={setDraftTitle}
                autoFocus
                maxLength={120}
                returnKeyType="done"
                onSubmitEditing={() => void commitRename()}
                style={[
                  styles.renameInput,
                  {
                    color: theme.colors.text,
                    backgroundColor: theme.colors.surface,
                    borderColor: theme.colors.border,
                  },
                ]}
              />
              <View style={styles.renameActions}>
                <Pressable
                  onPress={() => setRenaming(false)}
                  style={[styles.renameBtn, { backgroundColor: theme.colors.quiet }]}
                >
                  <Text style={[styles.renameBtnText, { color: theme.colors.text }]}>
                    {tMobile(language, 'mobile.sessions.cancel')}
                  </Text>
                </Pressable>
                <Pressable
                  disabled={saving || !draftTitle.trim()}
                  onPress={() => void commitRename()}
                  style={[
                    styles.renameBtn,
                    { backgroundColor: theme.colors.ctaNeutral, opacity: saving || !draftTitle.trim() ? 0.5 : 1 },
                  ]}
                >
                  <Text style={[styles.renameBtnText, { color: theme.colors.onCtaNeutral }]}>
                    {tMobile(language, 'mobile.sessions.save')}
                  </Text>
                </Pressable>
              </View>
            </View>
          ) : (
            <ScrollView showsVerticalScrollIndicator={false} contentContainerStyle={styles.sheetScroll}>
              {props.canWrite && isRunning
                ? renderActionRow({
                    key: 'stop',
                    icon: 'stop',
                    label: tMobile(language, 'mobile.sessions.stopRun'),
                    onPress: () => {
                      props.onClose();
                      props.onStop(item);
                    },
                  })
                : null}

              {props.canWrite && !item.archived ? (
                <>
                  {renderActionRow({
                    key: 'pin',
                    icon: 'star',
                    label: tMobile(language, item.pinned ? 'mobile.sessions.unpin' : 'mobile.sessions.pin'),
                    onPress: () => {
                      props.onClose();
                      props.onTogglePin(item);
                    },
                  })}
                  {renderActionRow({
                    key: 'rename',
                    icon: 'edit',
                    label: tMobile(language, 'mobile.sessions.rename'),
                    onPress: () => {
                      setDraftTitle(item.title);
                      setRenaming(true);
                    },
                  })}
                  {renderActionRow({
                    key: 'regen',
                    icon: 'sparkles',
                    label: tMobile(language, 'mobile.sessions.regenerateTitle'),
                    onPress: () => {
                      props.onClose();
                      props.onRegenerateTitle(item);
                    },
                  })}
                  {isUnread
                    ? renderActionRow({
                        key: 'read',
                        icon: 'check',
                        label: tMobile(language, 'mobile.sessions.markRead'),
                        onPress: () => {
                          props.onClose();
                          props.onMarkRead(item);
                        },
                      })
                    : null}
                </>
              ) : null}

              {item.projectId
                ? renderActionRow({
                    key: 'project',
                    icon: 'folder',
                    label: tMobile(language, 'mobile.sessions.openInProject'),
                    onPress: () => {
                      props.onClose();
                      props.onOpenInProject(item);
                    },
                  })
                : null}

              {props.canWrite ? (
                <>
                  <View style={[styles.divider, { backgroundColor: theme.colors.border }]} />
                  {renderActionRow({
                    key: 'archive',
                    icon: item.archived ? 'undo' : 'archive',
                    label: tMobile(language, item.archived ? 'mobile.sessions.restore' : 'mobile.sessions.archive'),
                    onPress: () => {
                      props.onClose();
                      if (item.archived) props.onRestore(item);
                      else props.onArchive(item);
                    },
                  })}
                  {renderActionRow({
                    key: 'delete',
                    icon: 'trash',
                    label: tMobile(language, 'mobile.sessions.delete'),
                    danger: true,
                    onPress: confirmDelete,
                  })}
                </>
              ) : null}
            </ScrollView>
          )}
        </>
      ) : null}
    </KeyboardAwareBottomSheet>
  );
}

export function MobileNewSessionSheet(props: {
  visible: boolean;
  language: MobileLanguage;
  bots: readonly MobileBotSummary[];
  groupChats: readonly MobileGroupChat[];
  onCreate: (target: { kind: 'bot' | 'group'; entityId: string }) => void;
  onClose: () => void;
}) {
  const { theme } = useMobileTheme();
  const { language } = props;

  return (
    <KeyboardAwareBottomSheet visible={props.visible} onClose={props.onClose} testID="sessions.newSessionSheet">
      <View style={styles.sheetHeader}>
        <Text style={[styles.sheetTitle, { color: theme.colors.text }]}>
          {tMobile(language, 'mobile.sessions.newSession')}
        </Text>
        <Pressable
          onPress={props.onClose}
          hitSlop={8}
          accessibilityRole="button"
          accessibilityLabel={tMobile(language, 'mobile.sessions.cancel')}
          style={[styles.closeBtn, { backgroundColor: theme.colors.quiet }]}
        >
          <Reicon name="x" color={theme.colors.muted} size={15} boxSize={18} />
        </Pressable>
      </View>

      <ScrollView showsVerticalScrollIndicator={false} contentContainerStyle={styles.sheetScroll}>
        {props.bots.length > 0 ? (
          <>
            <Text style={[styles.sectionLabel, { color: theme.colors.muted }]}>
              {tMobile(language, 'mobile.base.tabBots')}
            </Text>
            {props.bots.map((bot) => (
              <Pressable
                key={bot.id}
                accessibilityRole="button"
                onPress={() => {
                  props.onClose();
                  props.onCreate({ kind: 'bot', entityId: bot.id });
                }}
                style={({ pressed }) => [
                  styles.sheetRow,
                  { backgroundColor: pressed ? theme.colors.quiet : 'transparent' },
                ]}
              >
                <View style={styles.sheetRowLeading}>
                  <MobileBotAvatar
                    bot={{
                      id: bot.id,
                      name: bot.name,
                      avatarColor: bot.avatarColor,
                      avatar: bot.avatar as EntityAvatarConfig | undefined,
                    }}
                    size={22}
                  />
                  <Text numberOfLines={1} style={[styles.sheetRowText, { color: theme.colors.text }]}>
                    {bot.name}
                  </Text>
                </View>
                <Reicon name="chevronRight" color={theme.colors.muted} size={14} boxSize={16} />
              </Pressable>
            ))}
          </>
        ) : null}

        {props.groupChats.length > 0 ? (
          <>
            {props.bots.length > 0 ? <View style={[styles.divider, { backgroundColor: theme.colors.border }]} /> : null}
            <Text style={[styles.sectionLabel, { color: theme.colors.muted }]}>
              {tMobile(language, 'mobile.sessions.groupChats')}
            </Text>
            {props.groupChats.map((gc) => (
              <Pressable
                key={gc.id}
                accessibilityRole="button"
                onPress={() => {
                  props.onClose();
                  props.onCreate({ kind: 'group', entityId: gc.id });
                }}
                style={({ pressed }) => [
                  styles.sheetRow,
                  { backgroundColor: pressed ? theme.colors.quiet : 'transparent' },
                ]}
              >
                <View style={styles.sheetRowLeading}>
                  <View style={[styles.groupAvatarBadge, { backgroundColor: theme.colors.quiet }]}>
                    <Reicon name="users" color={theme.colors.muted} size={13} boxSize={16} />
                  </View>
                  <Text numberOfLines={1} style={[styles.sheetRowText, { color: theme.colors.text }]}>
                    {gc.name}
                  </Text>
                </View>
                <Reicon name="chevronRight" color={theme.colors.muted} size={14} boxSize={16} />
              </Pressable>
            ))}
          </>
        ) : null}
      </ScrollView>
    </KeyboardAwareBottomSheet>
  );
}

const styles = StyleSheet.create({
  sheetHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 18,
    paddingTop: 14,
    paddingBottom: 10,
    gap: 12,
  },
  sheetTitle: {
    flex: 1,
    fontSize: 16,
    fontWeight: '600',
  },
  closeBtn: {
    width: 28,
    height: 28,
    borderRadius: 14,
    alignItems: 'center',
    justifyContent: 'center',
  },
  sheetScroll: {
    paddingHorizontal: 12,
    paddingBottom: 16,
    gap: 2,
  },
  sectionLabel: {
    fontSize: 11.5,
    fontWeight: '600',
    paddingHorizontal: 10,
    paddingTop: 8,
    paddingBottom: 4,
  },
  sheetRow: {
    minHeight: 44,
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderRadius: 11,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
  },
  sheetRowLeading: {
    flex: 1,
    minWidth: 0,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  sheetRowText: {
    flexShrink: 1,
    fontSize: 14.5,
  },
  divider: {
    height: StyleSheet.hairlineWidth,
    marginVertical: 6,
    marginHorizontal: 10,
  },
  groupAvatarBadge: {
    width: 22,
    height: 22,
    borderRadius: 11,
    alignItems: 'center',
    justifyContent: 'center',
  },
  renameBody: {
    paddingHorizontal: 16,
    paddingBottom: 18,
    gap: 14,
  },
  renameInput: {
    height: 44,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 12,
    fontSize: 15,
  },
  renameActions: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    gap: 10,
  },
  renameBtn: {
    height: 38,
    paddingHorizontal: 16,
    borderRadius: 10,
    alignItems: 'center',
    justifyContent: 'center',
  },
  renameBtnText: {
    fontSize: 14,
    fontWeight: '600',
  },
});
