import { useEffect, useMemo, useState } from 'react';
import { Alert, Pressable, ScrollView, StyleSheet, Switch, Text, TextInput, View } from 'react-native';
import { groupChatModalStyles as styles } from './group-chat/groupChatModalStyles';
import { SessionRegenerateTitlePill } from './bot-modals/SessionRegenerateTitlePill';
import { formatSessionDisplayTitle } from '@tidehand/remote-protocol';
import { matchesSessionFilter, type SessionFilterTab } from '@tidehand/composer-kit';
import type { MobileBotSummary } from '../features/bots/botChatStore';
import type {
  MobileBotGroup,
  MobileGroupChat,
  MobileGroupDispatchMode,
  MobileGroupSession,
} from '../features/groups/groupChatStore';
import { formatRemoteErrorMessage } from '../features/security/aclPermissions';
import { tMobile, type MobileLanguage } from '../i18n';
import { useMobileTheme } from '../theme/ThemeProvider';
import { GroupDispatchModeControls } from './group-chat/GroupDispatchModeControls';
import { KeyboardAwareBottomSheet } from './KeyboardAwareBottomSheet';
import { Reicon } from './Reicon';
import { SessionProjectBadge } from './SessionProjectBadge';

/**
 * Create a new multi-BOT Group Chat (`groupChats.save`) OR invite additional BOTs
 * from a 1:1 BOT chat (`groupChats.createFromBot`, optionally carrying a 10-message summary).
 */
export function GroupCreateModal(props: {
  visible: boolean;
  language: MobileLanguage;
  bots: readonly MobileBotSummary[];
  botGroups: readonly MobileBotGroup[];
  sourceBotId?: string;
  sourceSessionId?: string;
  onCreateStandalone: (input: {
    name: string;
    memberBotIds: string[];
    leadBotId?: string;
    defaultResponder: 'lead' | 'mentions_only';
    dispatchMode?: MobileGroupDispatchMode;
    maxHops?: number;
    allowHandoff?: boolean;
    groupId?: string;
    instructions?: string;
  }) => Promise<MobileGroupChat | undefined>;
  onCreateFromBot?: (input: {
    sourceBotId: string;
    sourceSessionId?: string;
    memberBotIds: string[];
    name: string;
    defaultResponder: 'lead' | 'mentions_only';
    dispatchMode?: MobileGroupDispatchMode;
    maxHops?: number;
    allowHandoff?: boolean;
    groupId?: string;
    instructions?: string;
    includeRecentSummary: boolean;
  }) => Promise<MobileGroupChat | undefined>;
  onCreated: (groupChat: MobileGroupChat) => void;
  onClose: () => void;
}) {
  const { theme } = useMobileTheme();
  const [selectedIds, setSelectedIds] = useState<string[]>(props.sourceBotId ? [props.sourceBotId] : []);
  const [name, setName] = useState('');
  const [leadBotId, setLeadBotId] = useState<string>(props.sourceBotId ?? '');
  const [defaultResponder, setDefaultResponder] = useState<'lead' | 'mentions_only'>('lead');
  const [dispatchMode, setDispatchMode] = useState<MobileGroupDispatchMode>('parallel');
  const [maxHops, setMaxHops] = useState<number>(4);
  const [allowHandoff, setAllowHandoff] = useState<boolean>(false);
  const [groupId, setGroupId] = useState<string>('');
  const [instructions, setInstructions] = useState('');
  const [includeRecentSummary, setIncludeRecentSummary] = useState<boolean>(Boolean(props.sourceSessionId));
  const [submitting, setSubmitting] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);

  useEffect(() => {
    if (!props.visible) return;
    setSelectedIds(props.sourceBotId ? [props.sourceBotId] : []);
    setName('');
    setLeadBotId(props.sourceBotId ?? '');
    setDefaultResponder('lead');
    setDispatchMode('parallel');
    setMaxHops(4);
    setAllowHandoff(false);
    const sourceBot = props.sourceBotId ? props.bots.find((b) => b.id === props.sourceBotId) : undefined;
    setGroupId(sourceBot?.groupId ?? '');
    setInstructions('');
    setIncludeRecentSummary(Boolean(props.sourceSessionId));
    setErrorText(null);
  }, [props.visible, props.sourceBotId, props.sourceSessionId, props.bots]);

  const selectedBots = useMemo(
    () => selectedIds.map((id) => props.bots.find((b) => b.id === id)).filter((b): b is MobileBotSummary => Boolean(b)),
    [selectedIds, props.bots],
  );

  const effectiveLeadId = leadBotId && selectedIds.includes(leadBotId) ? leadBotId : (selectedIds[0] ?? '');
  const suggestedName = selectedBots
    .slice(0, 3)
    .map((b) => b.name)
    .join(' · ');
  const minRequired = props.sourceBotId ? 2 : 1;
  const canSubmit = selectedIds.length >= minRequired && !submitting;

  function toggleMember(botId: string) {
    if (props.sourceBotId && botId === props.sourceBotId) return;
    setSelectedIds((prev) => {
      if (prev.includes(botId)) return prev.filter((id) => id !== botId);
      if (prev.length >= 8) return prev;
      return [...prev, botId];
    });
  }

  async function handleSubmit() {
    if (!canSubmit) return;
    const finalName = name.trim() || suggestedName;
    if (!finalName) return;
    setSubmitting(true);
    setErrorText(null);
    try {
      let created: MobileGroupChat | undefined;
      if (props.sourceBotId && props.onCreateFromBot) {
        created = await props.onCreateFromBot({
          sourceBotId: props.sourceBotId,
          sourceSessionId: props.sourceSessionId,
          memberBotIds: selectedIds.filter((id) => id !== props.sourceBotId),
          name: finalName,
          defaultResponder,
          dispatchMode,
          maxHops,
          allowHandoff,
          groupId: groupId || undefined,
          instructions: instructions.trim() || undefined,
          includeRecentSummary,
        });
      } else {
        created = await props.onCreateStandalone({
          name: finalName,
          memberBotIds: selectedIds,
          leadBotId: effectiveLeadId || undefined,
          defaultResponder,
          dispatchMode,
          maxHops,
          allowHandoff,
          groupId: groupId || undefined,
          instructions: instructions.trim() || undefined,
        });
      }
      if (created) {
        props.onClose();
        props.onCreated(created);
      }
    } catch (err) {
      setErrorText(formatRemoteErrorMessage(err, props.language));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <KeyboardAwareBottomSheet visible={props.visible} onClose={props.onClose} maxHeightRatio={0.9}>
      <View style={[styles.sheetHead, { borderBottomColor: theme.colors.border }]}>
        <Text style={{ color: theme.colors.text, fontSize: 16, fontWeight: '700', flex: 1 }}>
          {props.sourceBotId
            ? tMobile(props.language, 'mobile.bots.startGroupChatWithThis2')
            : tMobile(props.language, 'mobile.bots.newMultiBotGroupChat')}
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

      <ScrollView contentContainerStyle={{ padding: 16, gap: 16 }} style={{ maxHeight: 520 }}>
        <View style={{ gap: 6 }}>
          <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '600' }}>
            {tMobile(props.language, 'mobile.bots.groupName')}
          </Text>
          <TextInput
            maxLength={80}
            value={name}
            onChangeText={setName}
            placeholder={suggestedName || tMobile(props.language, 'mobile.bots.eGArchitectureReview')}
            placeholderTextColor={theme.colors.muted}
            style={[
              styles.input,
              { backgroundColor: theme.colors.background, borderColor: theme.colors.border, color: theme.colors.text },
            ]}
          />
        </View>

        <View style={{ gap: 8 }}>
          <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '600' }}>
            {tMobile(props.language, 'mobile.bots.members8', { count: selectedIds.length })}
          </Text>
          <View
            style={[styles.pickerList, { borderColor: theme.colors.border, backgroundColor: theme.colors.background }]}
          >
            {props.bots.map((bot, idx) => {
              const checked = selectedIds.includes(bot.id);
              const locked = Boolean(props.sourceBotId && bot.id === props.sourceBotId);
              return (
                <Pressable
                  key={bot.id}
                  disabled={locked || (!checked && selectedIds.length >= 8)}
                  onPress={() => toggleMember(bot.id)}
                  style={[
                    styles.memberRow,
                    {
                      backgroundColor: checked ? theme.colors.selected : 'transparent',
                      borderTopWidth: idx === 0 ? 0 : StyleSheet.hairlineWidth,
                      borderTopColor: theme.colors.border,
                    },
                  ]}
                >
                  <View style={{ flex: 1 }}>
                    <Text style={{ color: theme.colors.text, fontSize: 14.5, fontWeight: checked ? '600' : '500' }}>
                      {bot.name}
                    </Text>
                    {bot.summary || bot.role ? (
                      <Text style={{ color: theme.colors.muted, fontSize: 12 }} numberOfLines={1}>
                        {bot.summary ?? bot.role}
                      </Text>
                    ) : null}
                  </View>
                  {checked ? <Reicon name="check" color={theme.colors.accent} size={16} boxSize={20} /> : null}
                </Pressable>
              );
            })}
          </View>
        </View>

        {selectedBots.length > 1 ? (
          <View style={{ gap: 8 }}>
            <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '600' }}>
              {tMobile(props.language, 'mobile.bots.leadBot')}
            </Text>
            <View style={styles.chipRow}>
              {selectedBots.map((bot) => {
                const active = effectiveLeadId === bot.id;
                return (
                  <Pressable
                    key={bot.id}
                    onPress={() => setLeadBotId(bot.id)}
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
                      {bot.name}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          </View>
        ) : null}

        <View style={{ gap: 8 }}>
          <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '600' }}>
            {tMobile(props.language, 'mobile.bots.whenNobodyIsMentioned')}
          </Text>
          <View style={[styles.segTrack, { backgroundColor: theme.colors.quiet }]}>
            {(
              [
                ['lead', tMobile(props.language, 'mobile.bots.leadResponds')],
                ['mentions_only', tMobile(props.language, 'mobile.bots.mentionsOnly')],
              ] as const
            ).map(([mode, label]) => {
              const active = defaultResponder === mode;
              return (
                <Pressable
                  key={mode}
                  onPress={() => setDefaultResponder(mode)}
                  style={[styles.segBtn, { backgroundColor: active ? theme.colors.surface : 'transparent' }]}
                >
                  <Text
                    style={{
                      color: active ? theme.colors.text : theme.colors.muted,
                      fontSize: 13,
                      fontWeight: active ? '600' : '500',
                    }}
                  >
                    {label}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        </View>

        <GroupDispatchModeControls
          language={props.language}
          dispatchMode={dispatchMode}
          maxHops={maxHops}
          allowHandoff={allowHandoff}
          onChangeDispatchMode={setDispatchMode}
          onChangeMaxHops={setMaxHops}
          onChangeAllowHandoff={setAllowHandoff}
        />

        {props.botGroups.length > 0 ? (
          <View style={{ gap: 8 }}>
            <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '600' }}>
              {tMobile(props.language, 'mobile.bots.sidebarGroup')}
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
                  {tMobile(props.language, 'mobile.bots.ungrouped')}
                </Text>
              </Pressable>
              {props.botGroups.map((grp) => {
                const active = groupId === grp.id;
                return (
                  <Pressable
                    key={grp.id}
                    onPress={() => setGroupId(grp.id)}
                    style={[
                      styles.chip,
                      {
                        backgroundColor: active ? theme.colors.selected : theme.colors.quiet,
                        borderColor: active ? theme.colors.accent : 'transparent',
                      },
                    ]}
                  >
                    <Text style={{ color: active ? theme.colors.accent : theme.colors.textSecondary, fontSize: 12.5 }}>
                      {grp.name}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          </View>
        ) : null}

        <View style={{ gap: 6 }}>
          <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '600' }}>
            {tMobile(props.language, 'mobile.bots.sharedGroupNotesReadOnly')}
          </Text>
          <TextInput
            multiline
            maxLength={4000}
            value={instructions}
            onChangeText={setInstructions}
            placeholder={tMobile(props.language, 'mobile.bots.optionalSharedContextGoalsOr')}
            placeholderTextColor={theme.colors.muted}
            style={[
              styles.input,
              {
                minHeight: 74,
                textAlignVertical: 'top',
                backgroundColor: theme.colors.background,
                borderColor: theme.colors.border,
                color: theme.colors.text,
              },
            ]}
          />
        </View>

        {props.sourceSessionId ? (
          <View style={styles.switchRow}>
            <Text style={{ color: theme.colors.textSecondary, fontSize: 13, flex: 1, lineHeight: 18 }}>
              {tMobile(props.language, 'mobile.bots.includeSummaryOfRecent10')}
            </Text>
            <Switch
              value={includeRecentSummary}
              onValueChange={setIncludeRecentSummary}
              trackColor={{ false: theme.colors.quiet, true: theme.colors.action }}
            />
          </View>
        ) : null}

        <Pressable
          disabled={!canSubmit}
          onPress={() => void handleSubmit()}
          style={[
            styles.primaryBtn,
            {
              backgroundColor: theme.colors.action,
              opacity: canSubmit ? 1 : 0.45,
            },
          ]}
        >
          <Text style={{ color: theme.colors.onAction, fontSize: 14.5, fontWeight: '600' }}>
            {submitting ? '…' : tMobile(props.language, 'mobile.bots.startGroupChat')}
          </Text>
        </Pressable>
      </ScrollView>
    </KeyboardAwareBottomSheet>
  );
}

/**
 * Group Chat Inspector modal mirroring Desktop `GroupInspector.tsx`:
 * - Overview: name, default responder, sidebar group, shared read-only instructions, archive/restore;
 * - Members: set lead, remove member, add BOT member (`groupChats.updateMembers`);
 * - Sessions: switch or create group sessions (`groupChats.sessions.create`).
 */
export function GroupInspectorModal(props: {
  visible: boolean;
  initialTab?: 'overview' | 'members' | 'sessions';
  sessionsOnly?: boolean;
  language: MobileLanguage;
  groupChat: MobileGroupChat | undefined;
  allBots: readonly MobileBotSummary[];
  botGroups: readonly MobileBotGroup[];
  sessions: readonly MobileGroupSession[];
  projectNamesById?: ReadonlyMap<string, string>;
  activeSessionId?: string;
  canManage: boolean;
  canCreateSession: boolean;
  onSavePatch: (patch: {
    name?: string;
    instructions?: string;
    defaultResponder?: 'lead' | 'mentions_only';
    dispatchMode?: MobileGroupDispatchMode;
    maxHops?: number;
    allowHandoff?: boolean;
    groupId?: string | null;
  }) => Promise<void>;
  onUpdateMembers: (patch: { addBotIds?: string[]; removeBotIds?: string[]; leadBotId?: string }) => Promise<void>;
  onToggleArchive: () => Promise<void>;
  onSelectSession: (sessionId: string) => void;
  onCreateSession: () => Promise<void>;
  onRenameSession?: (sessionId: string, title: string) => Promise<void>;
  canRegenerateSessionTitle?: (session: MobileGroupSession) => boolean;
  onRegenerateSessionTitle?: (sessionId: string) => Promise<void>;
  onTogglePinSession?: (sessionId: string, nextPinned: boolean) => Promise<void>;
  onArchiveSession?: (sessionId: string) => Promise<void>;
  onRestoreSession?: (sessionId: string) => Promise<void>;
  onDeleteSession?: (sessionId: string) => Promise<void>;
  onClose: () => void;
}) {
  const { theme } = useMobileTheme();
  const [tab, setTab] = useState<'overview' | 'members' | 'sessions'>('overview');
  const [sessionFilter, setSessionFilter] = useState<SessionFilterTab>('all');
  const [sessionMenuId, setSessionMenuId] = useState<string | null>(null);
  const [renamingSessionId, setRenamingSessionId] = useState<string | null>(null);
  const [renameSessionDraft, setRenameSessionDraft] = useState('');
  const [nameDraft, setNameDraft] = useState(props.groupChat?.name ?? '');
  const [instructionsDraft, setInstructionsDraft] = useState(props.groupChat?.instructions ?? '');
  const [busy, setBusy] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);

  useEffect(() => {
    if (!props.visible || !props.groupChat) return;
    setTab(props.sessionsOnly ? 'sessions' : (props.initialTab ?? 'overview'));
    setNameDraft(props.groupChat.name);
    setInstructionsDraft(props.groupChat.instructions ?? '');
    setErrorText(null);
  }, [props.visible, props.groupChat, props.initialTab, props.sessionsOnly]);

  const gc = props.groupChat;
  const botsById = useMemo(() => new Map(props.allBots.map((b) => [b.id, b])), [props.allBots]);
  const memberBots = useMemo(
    () => (gc?.memberBotIds ?? []).map((id) => botsById.get(id)).filter((b): b is MobileBotSummary => Boolean(b)),
    [gc, botsById],
  );
  const availableToAdd = useMemo(
    () => props.allBots.filter((b) => !(gc?.memberBotIds ?? []).includes(b.id)),
    [props.allBots, gc],
  );

  async function run(task: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setErrorText(null);
    try {
      await task();
    } catch (err) {
      setErrorText(formatRemoteErrorMessage(err, props.language));
    } finally {
      setBusy(false);
    }
  }

  return (
    <KeyboardAwareBottomSheet visible={props.visible && Boolean(gc)} onClose={props.onClose} maxHeightRatio={0.9}>
      <View style={[styles.sheetHead, { borderBottomColor: theme.colors.border }]}>
        <Text style={{ color: theme.colors.text, fontSize: 16, fontWeight: '700', flex: 1 }} numberOfLines={1}>
          {props.sessionsOnly ? tMobile(props.language, 'mobile.workspace.sessions') : (gc?.name ?? '')}
        </Text>
        <Pressable onPress={props.onClose} hitSlop={8}>
          <Reicon name="x" color={theme.colors.muted} size={17} />
        </Pressable>
      </View>

      {!props.sessionsOnly ? (
        <View style={{ paddingHorizontal: 16, paddingTop: 12 }}>
          <View style={[styles.segTrack, { backgroundColor: theme.colors.quiet }]}>
            {(
              [
                ['overview', tMobile(props.language, 'mobile.bots.overview')],
                ['members', tMobile(props.language, 'mobile.bots.members', { count: memberBots.length })],
                ['sessions', tMobile(props.language, 'mobile.workspace.sessions')],
              ] as const
            ).map(([key, label]) => {
              const active = tab === key;
              return (
                <Pressable
                  key={key}
                  onPress={() => setTab(key)}
                  style={[styles.segBtn, { backgroundColor: active ? theme.colors.surface : 'transparent' }]}
                >
                  <Text
                    style={{
                      color: active ? theme.colors.text : theme.colors.muted,
                      fontSize: 12.5,
                      fontWeight: active ? '600' : '500',
                    }}
                  >
                    {label}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        </View>
      ) : null}

      {errorText ? (
        <View style={[styles.errorBar, { backgroundColor: theme.colors.dangerBg, marginTop: 10 }]}>
          <Text style={{ color: theme.colors.dangerFg, fontSize: 12.5 }}>{errorText}</Text>
        </View>
      ) : null}

      <ScrollView contentContainerStyle={{ padding: 16, gap: 14 }} style={{ maxHeight: 460 }}>
        {gc && tab === 'overview' ? (
          <>
            <View style={{ gap: 6 }}>
              <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '600' }}>
                {tMobile(props.language, 'mobile.bots.groupName')}
              </Text>
              <View style={{ flexDirection: 'row', gap: 8 }}>
                <TextInput
                  editable={props.canManage && !gc.archived}
                  maxLength={80}
                  value={nameDraft}
                  onChangeText={setNameDraft}
                  style={[
                    styles.input,
                    {
                      flex: 1,
                      backgroundColor: theme.colors.background,
                      borderColor: theme.colors.border,
                      color: theme.colors.text,
                    },
                  ]}
                />
                {props.canManage && nameDraft.trim() && nameDraft.trim() !== gc.name ? (
                  <Pressable
                    disabled={busy}
                    onPress={() => void run(() => props.onSavePatch({ name: nameDraft.trim() }))}
                    style={[styles.savePill, { backgroundColor: theme.colors.action }]}
                  >
                    <Text style={{ color: theme.colors.onAction, fontSize: 12.5, fontWeight: '600' }}>
                      {tMobile(props.language, 'common.action.save')}
                    </Text>
                  </Pressable>
                ) : null}
              </View>
            </View>

            <View style={{ gap: 6 }}>
              <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '600' }}>
                {tMobile(props.language, 'mobile.bots.defaultResponder')}
              </Text>
              <View style={[styles.segTrack, { backgroundColor: theme.colors.quiet }]}>
                {(
                  [
                    ['lead', tMobile(props.language, 'mobile.bots.lead2')],
                    ['mentions_only', tMobile(props.language, 'mobile.bots.mentionsOnly')],
                  ] as const
                ).map(([mode, label]) => {
                  const active = (gc.defaultResponder === 'mentions_only' ? 'mentions_only' : 'lead') === mode;
                  return (
                    <Pressable
                      key={mode}
                      disabled={!props.canManage || gc.archived || busy}
                      onPress={() => void run(() => props.onSavePatch({ defaultResponder: mode }))}
                      style={[styles.segBtn, { backgroundColor: active ? theme.colors.surface : 'transparent' }]}
                    >
                      <Text
                        style={{
                          color: active ? theme.colors.text : theme.colors.muted,
                          fontSize: 12.5,
                          fontWeight: active ? '600' : '500',
                        }}
                      >
                        {label}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            </View>

            <GroupDispatchModeControls
              language={props.language}
              dispatchMode={gc.dispatchMode === 'sequential' ? 'sequential' : 'parallel'}
              maxHops={gc.maxHops ?? 4}
              allowHandoff={gc.allowHandoff === true}
              disabled={!props.canManage || gc.archived || busy}
              onChangeDispatchMode={(next) => void run(() => props.onSavePatch({ dispatchMode: next }))}
              onChangeMaxHops={(next) => void run(() => props.onSavePatch({ maxHops: next }))}
              onChangeAllowHandoff={(next) => void run(() => props.onSavePatch({ allowHandoff: next }))}
            />

            {props.canManage && props.botGroups.length > 0 ? (
              <View style={{ gap: 6 }}>
                <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '600' }}>
                  {tMobile(props.language, 'mobile.bots.sidebarGroup')}
                </Text>
                <View style={styles.chipRow}>
                  <Pressable
                    disabled={busy || gc.archived}
                    onPress={() => void run(() => props.onSavePatch({ groupId: null }))}
                    style={[
                      styles.chip,
                      {
                        backgroundColor: !gc.groupId ? theme.colors.selected : theme.colors.quiet,
                        borderColor: !gc.groupId ? theme.colors.accent : 'transparent',
                      },
                    ]}
                  >
                    <Text
                      style={{ color: !gc.groupId ? theme.colors.accent : theme.colors.textSecondary, fontSize: 12.5 }}
                    >
                      {tMobile(props.language, 'mobile.bots.ungrouped')}
                    </Text>
                  </Pressable>
                  {props.botGroups.map((grp) => {
                    const active = gc.groupId === grp.id;
                    return (
                      <Pressable
                        key={grp.id}
                        disabled={busy || gc.archived}
                        onPress={() => void run(() => props.onSavePatch({ groupId: grp.id }))}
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
                          {grp.name}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>
              </View>
            ) : null}

            <View style={{ gap: 6 }}>
              <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '600' }}>
                {tMobile(props.language, 'mobile.bots.sharedGroupNotesReadOnly')}
              </Text>
              <TextInput
                editable={props.canManage && !gc.archived}
                multiline
                maxLength={4000}
                value={instructionsDraft}
                onChangeText={setInstructionsDraft}
                placeholder={tMobile(props.language, 'mobile.bots.optionalSharedNotes')}
                placeholderTextColor={theme.colors.muted}
                style={[
                  styles.input,
                  {
                    minHeight: 74,
                    textAlignVertical: 'top',
                    backgroundColor: theme.colors.background,
                    borderColor: theme.colors.border,
                    color: theme.colors.text,
                  },
                ]}
              />
              {props.canManage && !gc.archived && instructionsDraft.trim() !== (gc.instructions ?? '') ? (
                <Pressable
                  disabled={busy}
                  onPress={() => void run(() => props.onSavePatch({ instructions: instructionsDraft.trim() }))}
                  style={[styles.primaryBtn, { backgroundColor: theme.colors.action }]}
                >
                  <Text style={{ color: theme.colors.onAction, fontSize: 13.5, fontWeight: '600' }}>
                    {tMobile(props.language, 'mobile.bots.saveSharedNotes')}
                  </Text>
                </Pressable>
              ) : null}
            </View>

            <Text style={{ color: theme.colors.muted, fontSize: 12, lineHeight: 17 }}>
              {tMobile(props.language, 'mobile.bots.groupTrustedDowngradeNotice')}
            </Text>

            {props.canManage ? (
              <Pressable
                disabled={busy}
                onPress={() => void run(props.onToggleArchive)}
                style={[styles.secondaryBtn, { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border }]}
              >
                <Text
                  style={{
                    color: gc.archived ? theme.colors.accent : theme.colors.dangerFg,
                    fontSize: 13.5,
                    fontWeight: '600',
                  }}
                >
                  {gc.archived
                    ? tMobile(props.language, 'mobile.bots.restoreGroupChat')
                    : tMobile(props.language, 'mobile.bots.archiveGroupChat')}
                </Text>
              </Pressable>
            ) : null}
          </>
        ) : null}

        {gc && tab === 'members' ? (
          <>
            <View
              style={[
                styles.pickerList,
                { borderColor: theme.colors.border, backgroundColor: theme.colors.background },
              ]}
            >
              {memberBots.map((bot, idx) => {
                const isLead = bot.id === gc.leadBotId;
                return (
                  <View
                    key={bot.id}
                    style={[
                      styles.memberRow,
                      {
                        borderTopWidth: idx === 0 ? 0 : StyleSheet.hairlineWidth,
                        borderTopColor: theme.colors.border,
                      },
                    ]}
                  >
                    <View style={{ flex: 1 }}>
                      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                        <Text style={{ color: theme.colors.text, fontSize: 14.5, fontWeight: '600' }}>{bot.name}</Text>
                        {isLead ? (
                          <Text style={{ color: theme.colors.accent, fontSize: 11.5, fontWeight: '600' }}>
                            {tMobile(props.language, 'mobile.bots.lead3')}
                          </Text>
                        ) : null}
                      </View>
                    </View>
                    {props.canManage && !gc.archived ? (
                      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}>
                        {!isLead ? (
                          <Pressable
                            disabled={busy}
                            onPress={() => void run(() => props.onUpdateMembers({ leadBotId: bot.id }))}
                            hitSlop={6}
                          >
                            <Text style={{ color: theme.colors.accent, fontSize: 12, fontWeight: '600' }}>
                              {tMobile(props.language, 'mobile.bots.makeLead')}
                            </Text>
                          </Pressable>
                        ) : null}
                        {memberBots.length > 1 ? (
                          <Pressable
                            disabled={busy}
                            onPress={() => void run(() => props.onUpdateMembers({ removeBotIds: [bot.id] }))}
                            hitSlop={6}
                          >
                            <Text style={{ color: theme.colors.dangerFg, fontSize: 12, fontWeight: '500' }}>
                              {tMobile(props.language, 'common.action.remove')}
                            </Text>
                          </Pressable>
                        ) : null}
                      </View>
                    ) : null}
                  </View>
                );
              })}
            </View>

            {props.canManage && !gc.archived && availableToAdd.length > 0 && memberBots.length < 8 ? (
              <View style={{ gap: 8 }}>
                <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '600' }}>
                  {tMobile(props.language, 'mobile.bots.addBotMember')}
                </Text>
                <View style={styles.chipRow}>
                  {availableToAdd.map((bot) => (
                    <Pressable
                      key={bot.id}
                      disabled={busy}
                      onPress={() => void run(() => props.onUpdateMembers({ addBotIds: [bot.id] }))}
                      style={[styles.chip, { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border }]}
                    >
                      <Text style={{ color: theme.colors.text, fontSize: 12.5, fontWeight: '500' }}>+ {bot.name}</Text>
                    </Pressable>
                  ))}
                </View>
              </View>
            ) : null}
          </>
        ) : null}

        {gc && tab === 'sessions' ? (
          <>
            {props.canCreateSession && !gc.archived ? (
              <Pressable
                disabled={busy}
                onPress={() =>
                  void run(async () => {
                    await props.onCreateSession();
                    props.onClose();
                  })
                }
                style={[styles.primaryBtn, { backgroundColor: theme.colors.action }]}
              >
                <Text style={{ color: theme.colors.onAction, fontSize: 14, fontWeight: '600' }}>
                  {tMobile(props.language, 'mobile.bots.newGroupTopic')}
                </Text>
              </Pressable>
            ) : null}

            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              contentContainerStyle={{ flexDirection: 'row', gap: 6 }}
            >
              {(
                [
                  ['all', tMobile(props.language, 'common.session.filterAll')],
                  ['active', tMobile(props.language, 'common.session.filterActive')],
                  ['attention', tMobile(props.language, 'common.session.filterAttention')],
                  ['archived', tMobile(props.language, 'common.session.filterArchived')],
                ] as const
              ).map(([fid, label]) => {
                const activeFilter = sessionFilter === fid;
                return (
                  <Pressable
                    key={fid}
                    onPress={() => setSessionFilter(fid)}
                    style={{
                      paddingHorizontal: 10,
                      paddingVertical: 5,
                      borderRadius: 999,
                      backgroundColor: activeFilter ? theme.colors.text : theme.colors.quiet,
                    }}
                  >
                    <Text
                      style={{
                        color: activeFilter ? theme.colors.surface : theme.colors.textSecondary,
                        fontSize: 12,
                        fontWeight: activeFilter ? '600' : '500',
                      }}
                    >
                      {label}
                    </Text>
                  </Pressable>
                );
              })}
            </ScrollView>

            <View
              style={[
                styles.pickerList,
                { borderColor: theme.colors.border, backgroundColor: theme.colors.background },
              ]}
            >
              {[...props.sessions]
                .filter((sess) =>
                  matchesSessionFilter(
                    { archived: sess.archived, state: sess.runtimeSummary?.state ?? 'idle' },
                    sessionFilter,
                  ),
                )
                .sort((a, b) => {
                  const pa = a.pinned ? 1 : 0;
                  const pb = b.pinned ? 1 : 0;
                  if (pa !== pb) return pb - pa;
                  return (b.updatedAt ?? 0) - (a.updatedAt ?? 0);
                })
                .map((sess, idx) => {
                  const active = sess.id === props.activeSessionId;
                  const st = sess.runtimeSummary?.state ?? 'idle';
                  const dotColor =
                    st === 'awaiting'
                      ? theme.colors.warning
                      : st === 'error'
                        ? theme.colors.danger
                        : st === 'running'
                          ? theme.colors.accent
                          : st === 'unread_done'
                            ? theme.colors.success
                            : null;
                  const menuOpen = sessionMenuId === sess.id;
                  const isRenaming = renamingSessionId === sess.id;
                  return (
                    <View
                      key={sess.id}
                      style={{
                        borderTopWidth: idx === 0 ? 0 : StyleSheet.hairlineWidth,
                        borderTopColor: theme.colors.border,
                      }}
                    >
                      {isRenaming ? (
                        <View style={[styles.memberRow, { gap: 8 }]}>
                          <TextInput
                            autoFocus
                            value={renameSessionDraft}
                            onChangeText={setRenameSessionDraft}
                            onSubmitEditing={() => {
                              const next = renameSessionDraft.trim();
                              if (next && props.onRenameSession) {
                                void run(() => props.onRenameSession!(sess.id, next));
                              }
                              setRenamingSessionId(null);
                            }}
                            style={[
                              styles.input,
                              {
                                flex: 1,
                                backgroundColor: theme.colors.surface,
                                borderColor: theme.colors.accent,
                                color: theme.colors.text,
                                paddingVertical: 6,
                              },
                            ]}
                          />
                          <Pressable
                            onPress={() => {
                              const next = renameSessionDraft.trim();
                              if (next && props.onRenameSession) {
                                void run(() => props.onRenameSession!(sess.id, next));
                              }
                              setRenamingSessionId(null);
                            }}
                            hitSlop={8}
                          >
                            <Reicon name="check" color={theme.colors.accent} size={16} boxSize={20} />
                          </Pressable>
                          <Pressable onPress={() => setRenamingSessionId(null)} hitSlop={8}>
                            <Reicon name="x" color={theme.colors.muted} size={15} boxSize={18} />
                          </Pressable>
                        </View>
                      ) : (
                        <View
                          style={[
                            styles.memberRow,
                            { backgroundColor: active ? theme.colors.selected : 'transparent', gap: 8 },
                          ]}
                        >
                          <Pressable
                            onPress={() => {
                              props.onSelectSession(sess.id);
                              props.onClose();
                            }}
                            style={{ flex: 1, flexDirection: 'row', alignItems: 'center', gap: 8 }}
                          >
                            {dotColor ? (
                              <View style={{ width: 7, height: 7, borderRadius: 4, backgroundColor: dotColor }} />
                            ) : null}
                            <View style={{ flex: 1, minWidth: 0, flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                              <Text
                                style={{
                                  color: theme.colors.text,
                                  fontSize: 14,
                                  fontWeight: active ? '600' : '400',
                                  flexShrink: 1,
                                }}
                                numberOfLines={1}
                              >
                                {formatSessionDisplayTitle(
                                  sess.title,
                                  tMobile(props.language, 'common.session.defaultTitle'),
                                  sess.titleSource,
                                  gc.name,
                                )}
                              </Text>
                              <SessionProjectBadge
                                name={sess.projectId ? props.projectNamesById?.get(sess.projectId) : undefined}
                              />
                            </View>
                            {sess.pinned && !sess.archived ? (
                              <Text style={{ color: theme.colors.muted, fontSize: 11, fontWeight: '600' }}>
                                {tMobile(props.language, 'common.session.groupPinned')}
                              </Text>
                            ) : null}
                            {active ? <Reicon name="check" color={theme.colors.accent} size={15} boxSize={18} /> : null}
                          </Pressable>
                          {props.canCreateSession && !gc.archived ? (
                            <Pressable
                              onPress={() => setSessionMenuId((cur) => (cur === sess.id ? null : sess.id))}
                              hitSlop={8}
                            >
                              <Reicon name="moreHorizontal" color={theme.colors.muted} size={16} boxSize={20} />
                            </Pressable>
                          ) : null}
                        </View>
                      )}
                      {menuOpen && !isRenaming ? (
                        <View
                          style={{
                            flexDirection: 'row',
                            flexWrap: 'wrap',
                            gap: 8,
                            paddingHorizontal: 14,
                            paddingVertical: 8,
                            backgroundColor: theme.colors.quiet,
                            borderTopWidth: StyleSheet.hairlineWidth,
                            borderTopColor: theme.colors.border,
                          }}
                        >
                          {!sess.archived && props.onTogglePinSession ? (
                            <Pressable
                              onPress={() => {
                                setSessionMenuId(null);
                                void run(() => props.onTogglePinSession!(sess.id, !sess.pinned));
                              }}
                              style={{
                                paddingHorizontal: 10,
                                paddingVertical: 5,
                                borderRadius: 999,
                                backgroundColor: theme.colors.raised,
                              }}
                            >
                              <Text style={{ color: theme.colors.text, fontSize: 12 }}>
                                {sess.pinned
                                  ? tMobile(props.language, 'common.session.actionUnpin')
                                  : tMobile(props.language, 'common.session.actionPin')}
                              </Text>
                            </Pressable>
                          ) : null}
                          {!sess.archived && props.onRenameSession ? (
                            <Pressable
                              onPress={() => {
                                setSessionMenuId(null);
                                setRenamingSessionId(sess.id);
                                setRenameSessionDraft(
                                  formatSessionDisplayTitle(
                                    sess.title,
                                    tMobile(props.language, 'common.session.defaultTitle'),
                                    sess.titleSource,
                                    gc.name,
                                  ),
                                );
                              }}
                              style={{
                                paddingHorizontal: 10,
                                paddingVertical: 5,
                                borderRadius: 999,
                                backgroundColor: theme.colors.raised,
                              }}
                            >
                              <Text style={{ color: theme.colors.text, fontSize: 12 }}>
                                {tMobile(props.language, 'common.session.actionRename')}
                              </Text>
                            </Pressable>
                          ) : null}
                          {!sess.archived &&
                          props.onRegenerateSessionTitle &&
                          (!props.canRegenerateSessionTitle || props.canRegenerateSessionTitle(sess)) ? (
                            <SessionRegenerateTitlePill
                              language={props.language}
                              theme={theme}
                              onPress={() => {
                                setSessionMenuId(null);
                                void run(() => props.onRegenerateSessionTitle!(sess.id));
                              }}
                            />
                          ) : null}
                          {sess.archived && props.onRestoreSession ? (
                            <Pressable
                              onPress={() => {
                                setSessionMenuId(null);
                                void run(() => props.onRestoreSession!(sess.id));
                              }}
                              style={{
                                paddingHorizontal: 10,
                                paddingVertical: 5,
                                borderRadius: 999,
                                backgroundColor: theme.colors.raised,
                              }}
                            >
                              <Text style={{ color: theme.colors.text, fontSize: 12 }}>
                                {tMobile(props.language, 'common.session.actionRestore')}
                              </Text>
                            </Pressable>
                          ) : !sess.archived && props.onArchiveSession ? (
                            <Pressable
                              onPress={() => {
                                setSessionMenuId(null);
                                void run(() => props.onArchiveSession!(sess.id));
                              }}
                              style={{
                                paddingHorizontal: 10,
                                paddingVertical: 5,
                                borderRadius: 999,
                                backgroundColor: theme.colors.raised,
                              }}
                            >
                              <Text style={{ color: theme.colors.text, fontSize: 12 }}>
                                {tMobile(props.language, 'common.session.actionArchive')}
                              </Text>
                            </Pressable>
                          ) : null}
                          {props.onDeleteSession ? (
                            <Pressable
                              onPress={() => {
                                setSessionMenuId(null);
                                Alert.alert(
                                  tMobile(props.language, 'common.session.actionDelete'),
                                  sess.title || sess.id,
                                  [
                                    { text: tMobile(props.language, 'common.action.cancel'), style: 'cancel' },
                                    {
                                      text: tMobile(props.language, 'common.action.delete'),
                                      style: 'destructive',
                                      onPress: () => void run(() => props.onDeleteSession!(sess.id)),
                                    },
                                  ],
                                );
                              }}
                              style={{
                                paddingHorizontal: 10,
                                paddingVertical: 5,
                                borderRadius: 999,
                                backgroundColor: theme.colors.dangerBg,
                              }}
                            >
                              <Text style={{ color: theme.colors.dangerFg, fontSize: 12, fontWeight: '600' }}>
                                {tMobile(props.language, 'common.session.actionDelete')}
                              </Text>
                            </Pressable>
                          ) : null}
                        </View>
                      ) : null}
                    </View>
                  );
                })}
            </View>
          </>
        ) : null}
      </ScrollView>
    </KeyboardAwareBottomSheet>
  );
}
