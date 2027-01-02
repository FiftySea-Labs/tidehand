import { formatSessionDisplayTitle } from '@tidehand/remote-protocol';
import { useEffect, useMemo, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { MobileBotAvatar, MobileGroupAvatar } from '../../../components/EntityAvatar';
import { Reicon } from '../../../components/Reicon';
import { SafeModal } from '../../../components/SafeModal';
import { SessionStateIndicator } from '../../../components/SessionStateIndicator';
import { tMobile, translateForMobile, type MobileLanguage } from '../../../i18n';
import { MOBILE_OVERLAY_COLORS, type MobileTheme } from '../../../theme/tokens';
import type { MobileBotSummary } from '../../bots/botChatStore';
import type { MobileGroupChat } from '../../groups/groupChatStore';
import type { ProjectPadChatMode } from '../layout/projectPadLayoutTypes';
import type { MobileProjectConversationSummary } from '../projectClient';
import { resolveProjectConversationState } from '../projectConversationHelpers';

export interface MobileProjectChatHeaderBarProps {
  theme: MobileTheme;
  language: MobileLanguage;
  scopeKey: string;
  activeEntity: { kind: 'bot' | 'group'; id: string } | null;
  activeBot?: MobileBotSummary;
  activeGroup?: MobileGroupChat;
  activeGroupMembers: readonly MobileBotSummary[];
  activeName: string;
  boundMembers: ReadonlyArray<{ kind: 'bot' | 'group'; id: string; name: string }>;
  botsById: ReadonlyMap<string, MobileBotSummary>;
  groupChatsById: ReadonlyMap<string, MobileGroupChat>;
  conversations: readonly MobileProjectConversationSummary[];
  effectiveSessionId?: string;
  hasActiveStageTarget: boolean;
  canSplitChat: boolean;
  canCreateSession: boolean;
  chatMode: ProjectPadChatMode;
  onSelectMember: (member: { kind: 'bot' | 'group'; id: string }) => void;
  onSelectSession: (sessionId: string) => void;
  onCreateFreshSession: () => void;
  onChangeChatMode: (next: ProjectPadChatMode, persistPref?: boolean) => void;
}

/**
 * Embedded single-row chat header for Pad Project conversations (`full | split | floating`),
 * matching Desktop `ProjectChatHeaderBar`:
 * `[Avatar + Member ▾ / Active conversation ▾]` on the left, `[New | Float↔Split | Minimize]` on the right.
 */
export function MobileProjectChatHeaderBar(props: MobileProjectChatHeaderBarProps) {
  const { theme, language } = props;
  const c = theme.colors;
  const t = translateForMobile(language);
  const insets = useSafeAreaInsets();

  const [memberPickerOpen, setMemberPickerOpen] = useState(false);
  const [memberQuery, setMemberQuery] = useState('');
  const [sessionPickerOpen, setSessionPickerOpen] = useState(false);
  const [sessionQuery, setSessionQuery] = useState('');

  useEffect(() => {
    setMemberPickerOpen(false);
    setMemberQuery('');
    setSessionPickerOpen(false);
    setSessionQuery('');
  }, [props.scopeKey]);

  const entityConversations = useMemo(() => {
    const entity = props.activeEntity;
    if (!entity) return [];
    return props.conversations
      .filter(
        (conv) =>
          !conv.archived &&
          conv.entityId === entity.id &&
          conv.kind === entity.kind &&
          (!conv.purpose || conv.purpose === 'chat') &&
          (conv.messageCount > 0 || conv.sessionId === props.effectiveSessionId),
      )
      .sort((a, b) => Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) || b.updatedAt - a.updatedAt);
  }, [props.activeEntity, props.conversations, props.effectiveSessionId]);

  const filteredSessions = useMemo(() => {
    const q = sessionQuery.trim().toLowerCase();
    if (!q) return entityConversations;
    return entityConversations.filter(
      (conv) =>
        conv.title.toLowerCase().includes(q) ||
        (conv.referencedRelPaths ?? []).some((p) => p.toLowerCase().includes(q)),
    );
  }, [entityConversations, sessionQuery]);

  const filteredMembers = useMemo(() => {
    const q = memberQuery.trim().toLowerCase();
    if (!q) return props.boundMembers;
    return props.boundMembers.filter((m) => m.name.toLowerCase().includes(q));
  }, [memberQuery, props.boundMembers]);

  const defaultSessionTitle = tMobile(language, 'common.session.defaultTitle');
  const currentConv = useMemo(
    () => props.conversations.find((conv) => conv.sessionId === props.effectiveSessionId),
    [props.conversations, props.effectiveSessionId],
  );

  const currentSessionLabel = useMemo(() => {
    if (!currentConv) return defaultSessionTitle;
    return formatSessionDisplayTitle(
      currentConv.title,
      defaultSessionTitle,
      currentConv.titleSource,
      currentConv.entityName,
    );
  }, [currentConv, defaultSessionTitle]);

  const currentState = currentConv ? resolveProjectConversationState(currentConv) : 'idle';

  return (
    <>
      <View
        style={[
          styles.bar,
          {
            backgroundColor: props.chatMode === 'floating' ? c.surfaceL3 : c.background,
            borderBottomColor: c.border,
          },
        ]}
        testID="projectChat.headerBar"
      >
        <View style={styles.leftCluster}>
          <Pressable
            disabled={props.boundMembers.length <= 1}
            onPress={() => setMemberPickerOpen(true)}
            hitSlop={6}
            accessibilityRole="button"
            accessibilityLabel={t('mobile.projects.switchMember')}
            testID="projectChat.memberSwitcher"
            style={({ pressed }) => [styles.memberBtn, pressed ? { backgroundColor: c.quiet } : null]}
          >
            {props.activeBot ? (
              <MobileBotAvatar bot={props.activeBot} size={20} />
            ) : props.activeGroup && props.activeGroupMembers.length > 0 ? (
              <MobileGroupAvatar
                members={props.activeGroupMembers}
                fallbackId={props.activeGroup.id}
                fallbackName={props.activeGroup.name}
                size={20}
              />
            ) : (
              <Reicon name="bot" color={c.accent} size={14} boxSize={20} />
            )}
            <Text style={[styles.memberName, { color: c.text }]} numberOfLines={1}>
              {props.activeName || 'BOT'}
            </Text>
            {props.boundMembers.length > 1 ? (
              <Reicon name="chevronDown" color={c.muted} size={11} boxSize={13} />
            ) : null}
          </Pressable>

          <Text style={[styles.sep, { color: c.muted }]}>/</Text>

          <Pressable
            onPress={() => setSessionPickerOpen(true)}
            hitSlop={6}
            accessibilityRole="button"
            accessibilityLabel={t('mobile.projects.switchConversation')}
            testID="projectChat.sessionSwitcher"
            style={({ pressed }) => [
              styles.sessionPill,
              {
                backgroundColor: pressed ? c.selected : c.surfaceL2,
                borderColor: c.border,
              },
            ]}
          >
            {currentState !== 'idle' ? <SessionStateIndicator state={currentState} /> : null}
            <Text style={[styles.sessionTitle, { color: c.text }]} numberOfLines={1}>
              {currentSessionLabel}
            </Text>
            <Reicon name="chevronDown" color={c.muted} size={11} boxSize={13} />
          </Pressable>
        </View>

        <View style={styles.rightActions}>
          {props.canCreateSession ? (
            <Pressable
              onPress={props.onCreateFreshSession}
              hitSlop={6}
              accessibilityRole="button"
              accessibilityLabel={t('mobile.projects.newChat')}
              testID="projectChat.newSessionBtn"
              style={({ pressed }) => [styles.iconBtn, pressed ? { backgroundColor: c.quiet } : null]}
            >
              <Reicon name="squarePen" color={c.textSecondary} size={14} boxSize={18} />
            </Pressable>
          ) : null}

          {props.hasActiveStageTarget && props.canSplitChat ? (
            <Pressable
              onPress={() => props.onChangeChatMode(props.chatMode === 'split' ? 'floating' : 'split', true)}
              hitSlop={6}
              accessibilityRole="button"
              accessibilityLabel={t(
                props.chatMode === 'split' ? 'mobile.projects.modeFloatingChat' : 'mobile.projects.modeSplitChat',
              )}
              testID="projectChat.toggleFloatSplitBtn"
              style={({ pressed }) => [styles.iconBtn, pressed ? { backgroundColor: c.quiet } : null]}
            >
              <Reicon
                name={props.chatMode === 'split' ? 'layers' : 'sidebar'}
                color={c.textSecondary}
                size={14}
                boxSize={18}
              />
            </Pressable>
          ) : null}

          {props.hasActiveStageTarget ? (
            <Pressable
              onPress={() => props.onChangeChatMode('minimized')}
              hitSlop={6}
              accessibilityRole="button"
              accessibilityLabel={t('mobile.projects.modeMinimizeChat')}
              testID="projectChat.minimizeBtn"
              style={({ pressed }) => [styles.iconBtn, pressed ? { backgroundColor: c.quiet } : null]}
            >
              <Reicon name="chevronDown" color={c.textSecondary} size={15} boxSize={18} />
            </Pressable>
          ) : null}
        </View>
      </View>

      {/* Member Quick-Switcher Sheet */}
      <SafeModal
        visible={memberPickerOpen}
        transparent
        animationType="fade"
        onRequestClose={() => {
          setMemberPickerOpen(false);
          setMemberQuery('');
        }}
      >
        <View style={[styles.backdrop, { backgroundColor: MOBILE_OVERLAY_COLORS.scrimSheet }]}>
          <Pressable
            style={StyleSheet.absoluteFill}
            onPress={() => {
              setMemberPickerOpen(false);
              setMemberQuery('');
            }}
          />
          <View
            style={[
              styles.modalCard,
              {
                backgroundColor: c.surfaceL3,
                borderColor: c.fieldBorder,
                marginBottom: Math.max(20, insets.bottom + 10),
              },
            ]}
          >
            <View style={[styles.modalHead, { borderBottomColor: c.border }]}>
              <Text style={[styles.modalTitle, { color: c.text }]}>{t('mobile.projects.switchMember')}</Text>
              <Pressable
                onPress={() => {
                  setMemberPickerOpen(false);
                  setMemberQuery('');
                }}
                hitSlop={8}
              >
                <Reicon name="x" color={c.muted} size={15} boxSize={18} />
              </Pressable>
            </View>
            {props.boundMembers.length > 3 ? (
              <View style={[styles.searchBox, { backgroundColor: c.surfaceL2, borderColor: c.fieldBorder }]}>
                <Reicon name="search" color={c.muted} size={13} boxSize={16} />
                <TextInput
                  value={memberQuery}
                  onChangeText={setMemberQuery}
                  placeholder={t('mobile.projects.switchMember')}
                  placeholderTextColor={c.muted}
                  style={[styles.searchInput, { color: c.text }]}
                />
              </View>
            ) : null}
            <ScrollView style={{ maxHeight: 320 }} keyboardShouldPersistTaps="handled">
              {filteredMembers.map((m) => {
                const selected = props.activeEntity?.kind === m.kind && props.activeEntity?.id === m.id;
                const bot = m.kind === 'bot' ? props.botsById.get(m.id) : undefined;
                const group = m.kind === 'group' ? props.groupChatsById.get(m.id) : undefined;
                const groupMembers = group
                  ? group.memberBotIds
                      .map((id) => props.botsById.get(id))
                      .filter((item): item is MobileBotSummary => Boolean(item))
                  : [];
                return (
                  <Pressable
                    key={`${m.kind}:${m.id}`}
                    onPress={() => {
                      setMemberPickerOpen(false);
                      setMemberQuery('');
                      props.onSelectMember({ kind: m.kind, id: m.id });
                    }}
                    style={[styles.itemRow, selected ? { backgroundColor: c.selected } : null]}
                  >
                    {bot ? (
                      <MobileBotAvatar bot={bot} size={22} />
                    ) : group && groupMembers.length > 0 ? (
                      <MobileGroupAvatar
                        members={groupMembers}
                        fallbackId={group.id}
                        fallbackName={group.name}
                        size={22}
                      />
                    ) : (
                      <Reicon
                        name={m.kind === 'group' ? 'users' : 'bot'}
                        color={c.textSecondary}
                        size={15}
                        boxSize={20}
                      />
                    )}
                    <Text
                      style={[styles.itemText, { color: c.text, fontWeight: selected ? '600' : '500' }]}
                      numberOfLines={1}
                    >
                      {m.name}
                    </Text>
                    {selected ? <Reicon name="check" color={c.accent} size={14} boxSize={16} /> : null}
                  </Pressable>
                );
              })}
            </ScrollView>
          </View>
        </View>
      </SafeModal>

      {/* Active Member Session Quick-Switcher Sheet */}
      <SafeModal
        visible={sessionPickerOpen}
        transparent
        animationType="fade"
        onRequestClose={() => {
          setSessionPickerOpen(false);
          setSessionQuery('');
        }}
      >
        <View style={[styles.backdrop, { backgroundColor: MOBILE_OVERLAY_COLORS.scrimSheet }]}>
          <Pressable
            style={StyleSheet.absoluteFill}
            onPress={() => {
              setSessionPickerOpen(false);
              setSessionQuery('');
            }}
          />
          <View
            style={[
              styles.modalCard,
              {
                backgroundColor: c.surfaceL3,
                borderColor: c.fieldBorder,
                marginBottom: Math.max(20, insets.bottom + 10),
              },
            ]}
          >
            <View style={[styles.modalHead, { borderBottomColor: c.border }]}>
              <Text style={[styles.modalTitle, { color: c.text }]} numberOfLines={1}>
                {props.activeName} · {t('mobile.projects.switchConversation')}
              </Text>
              {props.canCreateSession ? (
                <Pressable
                  onPress={() => {
                    setSessionPickerOpen(false);
                    setSessionQuery('');
                    props.onCreateFreshSession();
                  }}
                  style={[styles.newPill, { borderColor: c.border, backgroundColor: c.surfaceL2 }]}
                  testID="projectChat.sessionModalNewBtn"
                >
                  <Reicon name="squarePen" color={c.text} size={12} boxSize={15} />
                  <Text style={[styles.newPillText, { color: c.text }]}>{t('mobile.projects.newChat')}</Text>
                </Pressable>
              ) : null}
            </View>

            <View style={[styles.searchBox, { backgroundColor: c.surfaceL2, borderColor: c.fieldBorder }]}>
              <Reicon name="search" color={c.muted} size={13} boxSize={16} />
              <TextInput
                value={sessionQuery}
                onChangeText={setSessionQuery}
                placeholder={t('mobile.projects.convSearchPlaceholder')}
                placeholderTextColor={c.muted}
                style={[styles.searchInput, { color: c.text }]}
              />
            </View>

            <ScrollView style={{ maxHeight: 340 }} keyboardShouldPersistTaps="handled">
              {filteredSessions.length === 0 ? (
                <Text style={[styles.emptyText, { color: c.muted }]}>{t('mobile.projects.noSearchResults')}</Text>
              ) : (
                filteredSessions.map((conv) => {
                  const active = conv.sessionId === props.effectiveSessionId;
                  const state = resolveProjectConversationState(conv);
                  const display = formatSessionDisplayTitle(
                    conv.title,
                    defaultSessionTitle,
                    conv.titleSource,
                    conv.entityName,
                  );
                  return (
                    <Pressable
                      key={conv.sessionId}
                      onPress={() => {
                        setSessionPickerOpen(false);
                        setSessionQuery('');
                        props.onSelectSession(conv.sessionId);
                      }}
                      style={[styles.itemRow, active ? { backgroundColor: c.selected } : null]}
                    >
                      {state !== 'idle' ? (
                        <SessionStateIndicator state={state} />
                      ) : (
                        <Reicon
                          name={conv.pinned ? 'pin' : 'messageSquare'}
                          color={conv.pinned ? c.accent : c.muted}
                          filled={Boolean(conv.pinned)}
                          size={13}
                          boxSize={16}
                        />
                      )}
                      <Text
                        style={[styles.itemText, { color: c.text, fontWeight: active ? '600' : '500' }]}
                        numberOfLines={1}
                      >
                        {display}
                      </Text>
                      {active ? <Reicon name="check" color={c.accent} size={14} boxSize={16} /> : null}
                    </Pressable>
                  );
                })
              )}
            </ScrollView>
          </View>
        </View>
      </SafeModal>
    </>
  );
}

const styles = StyleSheet.create({
  bar: {
    minHeight: 42,
    paddingHorizontal: 10,
    paddingVertical: 4,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  leftCluster: {
    flex: 1,
    minWidth: 0,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
  },
  memberBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 6,
    paddingVertical: 4,
    borderRadius: 8,
    maxWidth: 150,
    flexShrink: 0,
  },
  memberName: {
    fontSize: 13,
    fontWeight: '600',
    flexShrink: 1,
  },
  sep: {
    fontSize: 12,
    fontWeight: '400',
  },
  sessionPill: {
    flex: 1,
    minWidth: 72,
    maxWidth: 220,
    height: 28,
    paddingHorizontal: 8,
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
  },
  sessionTitle: {
    fontSize: 12,
    fontWeight: '500',
    flex: 1,
  },
  rightActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 3,
    flexShrink: 0,
  },
  iconBtn: {
    width: 28,
    height: 28,
    borderRadius: 7,
    alignItems: 'center',
    justifyContent: 'center',
  },
  backdrop: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
    padding: 18,
  },
  modalCard: {
    width: '100%',
    maxWidth: 440,
    borderRadius: 20,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 14,
    gap: 10,
  },
  modalHead: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
    paddingBottom: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  modalTitle: {
    fontSize: 14,
    fontWeight: '600',
    flex: 1,
  },
  newPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 9,
    paddingVertical: 5,
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
  },
  newPillText: {
    fontSize: 12,
    fontWeight: '600',
  },
  searchBox: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    height: 34,
    paddingHorizontal: 10,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
  },
  searchInput: {
    flex: 1,
    fontSize: 13,
    paddingVertical: 0,
  },
  itemRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 10,
    paddingVertical: 9,
    borderRadius: 10,
  },
  itemText: {
    flex: 1,
    fontSize: 13.5,
  },
  emptyText: {
    fontSize: 12.5,
    textAlign: 'center',
    paddingVertical: 18,
  },
});
