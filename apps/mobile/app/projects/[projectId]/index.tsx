import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useShallow } from 'zustand/react/shallow';
import { Reicon } from '../../../src/components/Reicon';
import { useAdaptiveLayout } from '../../../src/components/ResponsiveLayout';
import { useRemoteActions } from '../../../src/context/RemoteAppContext';
import {
  canEditProjectRemotely,
  type MobileProjectConversationSummary,
  type MobileProjectDetail,
  type MobileProjectDirResponse,
  type MobileProjectFileEntry,
  type MobileProjectFileReadResult,
  type MobileProjectQuickAction,
  type MobileProjectSchedulesSummary,
} from '../../../src/features/projects/projectClient';
import {
  MobileProjectFileBrowser,
  MobileProjectFileViewer,
  MobileProjectTasksView,
} from '../../../src/features/projects/ProjectMobileViews';
import { tMobile } from '../../../src/i18n';
import { useChatStore, useHostSessionStore, useRosterStore } from '../../../src/stores/remoteStores';
import { useMobileTheme } from '../../../src/theme/ThemeProvider';

type PhoneTab = 'chat' | 'files' | 'tasks';
type PadRailTab = 'files' | 'history';

export default function ProjectDetailScreen() {
  const { projectId } = useLocalSearchParams<{ projectId: string }>();
  const router = useRouter();
  const { theme } = useMobileTheme();
  const adaptive = useAdaptiveLayout();
  const {
    getProject,
    listProjectDir,
    readProjectFile,
    writeProjectFile,
    listProjectConversations,
    listProjectSchedules,
    approveProjectAutomation,
    createBotConversation,
    loadBotConversation,
    sendBotMessage,
    loadGroupConversation,
    sendGroupMessage,
    runScheduleNow,
  } = useRemoteActions();

  const { language, effectiveAcl } = useHostSessionStore(
    useShallow((s) => ({ language: s.language, effectiveAcl: s.effectiveAcl })),
  );
  const { bots, groupChats } = useRosterStore(useShallow((s) => ({ bots: s.bots, groupChats: s.groupChats })));
  const { messagesBySession, groupMessagesBySession } = useChatStore(
    useShallow((s) => ({
      messagesBySession: s.messagesBySession,
      groupMessagesBySession: s.groupMessagesBySession,
    })),
  );

  const [detail, setDetail] = useState<MobileProjectDetail | null>(null);
  const [phoneTab, setPhoneTab] = useState<PhoneTab>('chat');
  const [padRailTab, setPadRailTab] = useState<PadRailTab>('files');
  const [padShowSplitChat, setPadShowSplitChat] = useState(true);
  const [relDir, setRelDir] = useState('');
  const [dirData, setDirData] = useState<MobileProjectDirResponse | null>(null);
  const [openedFile, setOpenedFile] = useState<MobileProjectFileReadResult | null>(null);
  const [relatedConvs, setRelatedConvs] = useState<MobileProjectConversationSummary[]>([]);
  const [allConvs, setAllConvs] = useState<MobileProjectConversationSummary[]>([]);
  const [schedules, setSchedules] = useState<MobileProjectSchedulesSummary | null>(null);
  const [activeEntity, setActiveEntity] = useState<{ kind: 'bot' | 'group'; id: string } | null>(null);
  const [activeSessionId, setActiveSessionId] = useState<string | undefined>();
  const [switcherOpen, setSwitcherOpen] = useState(false);
  const [draft, setDraft] = useState('');
  const [savingFile, setSavingFile] = useState(false);
  const [sending, setSending] = useState(false);
  const [loading, setLoading] = useState(true);

  const refreshAll = useCallback(async () => {
    if (!projectId) return;
    try {
      const [det, dir, convs, sched] = await Promise.all([
        getProject(projectId),
        listProjectDir({ projectId, relDir }),
        listProjectConversations({ projectId, limit: 40 }),
        listProjectSchedules(projectId),
      ]);
      setDetail(det);
      setDirData(dir);
      setAllConvs(convs);
      setSchedules(sched);
      setActiveEntity((prev) => prev ?? { kind: 'bot', id: det.project.leadBotId });
    } catch {
      // Keep current state on transient failure.
    } finally {
      setLoading(false);
    }
  }, [getProject, listProjectConversations, listProjectDir, listProjectSchedules, projectId, relDir]);

  useEffect(() => {
    void refreshAll();
  }, [refreshAll]);

  useEffect(() => {
    if (!activeEntity) return;
    if (activeEntity.kind === 'bot') {
      void loadBotConversation(activeEntity.id, activeSessionId);
    } else {
      void loadGroupConversation(activeEntity.id, activeSessionId);
    }
  }, [activeEntity, activeSessionId, loadBotConversation, loadGroupConversation]);

  const openFileRelPath = useCallback(
    async (relPath: string) => {
      if (!projectId) return;
      try {
        const [f, rel] = await Promise.all([
          readProjectFile(projectId, relPath),
          listProjectConversations({ projectId, relPath }),
        ]);
        setOpenedFile(f);
        setRelatedConvs(rel);
      } catch (err) {
        Alert.alert(tMobile(language, 'mobile.projects.title'), err instanceof Error ? err.message : String(err));
      }
    },
    [language, listProjectConversations, projectId, readProjectFile],
  );

  const handleSelectFile = useCallback(
    (entry: MobileProjectFileEntry) => {
      void openFileRelPath(entry.relPath);
    },
    [openFileRelPath],
  );

  const handleSaveFile = useCallback(
    async (nextContent: string) => {
      if (!projectId || !openedFile) return;
      setSavingFile(true);
      try {
        await writeProjectFile({
          projectId,
          relPath: openedFile.relPath,
          content: nextContent,
          expectedSha256: openedFile.sha256,
        });
        const reloaded = await readProjectFile(projectId, openedFile.relPath);
        setOpenedFile(reloaded);
      } catch (err) {
        const code = (err as { code?: string })?.code;
        Alert.alert(
          tMobile(language, 'mobile.projects.title'),
          code === 'FILE_CONFLICT'
            ? tMobile(language, 'mobile.projects.fileConflict')
            : err instanceof Error
              ? err.message
              : String(err),
        );
      } finally {
        setSavingFile(false);
      }
    },
    [language, openedFile, projectId, readProjectFile, writeProjectFile],
  );

  const boundMembers = useMemo(() => {
    if (!detail) return [] as Array<{ kind: 'bot' | 'group'; id: string; name: string }>;
    const botIds = new Set([detail.project.leadBotId, ...(detail.project.memberBotIds ?? [])]);
    const list: Array<{ kind: 'bot' | 'group'; id: string; name: string }> = [];
    for (const bot of bots) {
      if (botIds.has(bot.id)) list.push({ kind: 'bot', id: bot.id, name: bot.name });
    }
    for (const gc of groupChats) {
      if (detail.project.groupChatIds?.includes(gc.id)) list.push({ kind: 'group', id: gc.id, name: gc.name });
    }
    return list;
  }, [bots, detail, groupChats]);

  const activeName =
    boundMembers.find((m) => m.kind === activeEntity?.kind && m.id === activeEntity?.id)?.name ??
    detail?.project.name ??
    '';

  const currentMessages = useMemo(() => {
    if (!activeEntity) return [] as Array<{ id: string; role: string; text: string }>;
    const sid = activeSessionId ?? allConvs.find((c) => c.entityId === activeEntity.id)?.sessionId;
    if (!sid) return [];
    if (activeEntity.kind === 'bot') {
      return (messagesBySession[sid] ?? []).map((m) => ({ id: m.id, role: m.role, text: m.text }));
    }
    return (groupMessagesBySession[sid] ?? []).map((m) => ({
      id: m.id,
      role: m.sender.kind === 'user' ? 'user' : 'assistant',
      text: m.text,
    }));
  }, [activeEntity, activeSessionId, allConvs, groupMessagesBySession, messagesBySession]);

  const handleSend = useCallback(async () => {
    const raw = draft.trim();
    if (!raw || !activeEntity || sending) return;
    setSending(true);
    try {
      const text = openedFile ? `[Reading: ${openedFile.relPath}]\n${raw}` : raw;
      if (activeEntity.kind === 'bot') {
        let sid = activeSessionId ?? allConvs.find((c) => c.entityId === activeEntity.id)?.sessionId;
        if (!sid) {
          const created = await createBotConversation(activeEntity.id);
          sid = created?.id;
          if (sid) setActiveSessionId(sid);
        }
        if (sid) {
          await sendBotMessage(activeEntity.id, sid, text);
        }
      } else {
        await sendGroupMessage(activeEntity.id, activeSessionId, text);
      }
      setDraft('');
    } catch (err) {
      Alert.alert(tMobile(language, 'mobile.projects.title'), err instanceof Error ? err.message : String(err));
    } finally {
      setSending(false);
    }
  }, [
    activeEntity,
    activeSessionId,
    allConvs,
    createBotConversation,
    draft,
    language,
    openedFile,
    sendBotMessage,
    sendGroupMessage,
    sending,
  ]);

  const handleQuickAction = useCallback((qa: MobileProjectQuickAction) => {
    if (qa.kind === 'prompt_bot' && qa.promptTemplate) {
      setDraft(qa.promptTemplate);
    } else if (qa.kind === 'run_automation') {
      setPhoneTab('tasks');
    }
  }, []);

  const canEdit = canEditProjectRemotely(effectiveAcl, detail?.remoteGrantMode);
  const actions = detail?.manifest?.actions ?? [];

  const renderChatPane = () => (
    <View style={[styles.chatColumn, { backgroundColor: theme.colors.background }]}>
      <ScrollView contentContainerStyle={styles.chatList}>
        {currentMessages.map((msg) => (
          <View
            key={msg.id}
            style={
              msg.role === 'user'
                ? [styles.userBubble, { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border }]
                : styles.assistantBlock
            }
          >
            <Text selectable style={[styles.msgText, { color: theme.colors.text }]}>
              {msg.text}
            </Text>
          </View>
        ))}
      </ScrollView>

      {actions.length > 0 ? (
        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.chipsRow}>
          {actions.map((qa) => (
            <Pressable
              key={qa.id}
              onPress={() => handleQuickAction(qa)}
              style={[styles.chipBtn, { backgroundColor: theme.colors.surfaceL2, borderColor: theme.colors.border }]}
            >
              <Text style={[styles.chipText, { color: theme.colors.textSecondary }]}>{qa.label}</Text>
            </Pressable>
          ))}
        </ScrollView>
      ) : null}

      <View
        style={[styles.composerWrap, { borderTopColor: theme.colors.border, backgroundColor: theme.colors.surface }]}
      >
        {openedFile ? (
          <Text style={[styles.focusLabel, { color: theme.colors.muted }]} numberOfLines={1}>
            {tMobile(language, 'mobile.projects.readingFocus')}: {openedFile.relPath}
          </Text>
        ) : null}
        <View style={styles.composerRow}>
          <TextInput
            value={draft}
            onChangeText={setDraft}
            placeholder={tMobile(language, 'mobile.projects.askPlaceholder', { name: activeName })}
            placeholderTextColor={theme.colors.muted}
            multiline
            style={[
              styles.composerInput,
              {
                backgroundColor: theme.colors.surfaceL2,
                borderColor: theme.colors.fieldBorder,
                color: theme.colors.text,
              },
            ]}
          />
          <Pressable
            disabled={!draft.trim() || sending}
            onPress={() => void handleSend()}
            style={[
              styles.sendBtn,
              {
                backgroundColor: theme.colors.action,
                opacity: !draft.trim() || sending ? 0.45 : 1,
              },
            ]}
          >
            <Reicon name="arrowUp" color={theme.colors.onAction} size={16} boxSize={20} />
          </Pressable>
        </View>
      </View>
    </View>
  );

  return (
    <SafeAreaView style={[styles.root, { backgroundColor: theme.colors.background }]} edges={['top', 'bottom']}>
      <View style={[styles.header, { borderBottomColor: theme.colors.border }]}>
        <Pressable
          onPress={() => router.back()}
          hitSlop={8}
          style={[styles.iconBtn, { backgroundColor: theme.colors.surface, borderColor: theme.colors.border }]}
        >
          <Reicon name="back" color={theme.colors.text} size={16} boxSize={20} />
        </Pressable>

        <View style={styles.headerTitleBox}>
          <Text style={[styles.title, { color: theme.colors.text }]} numberOfLines={1}>
            {detail?.project.name ?? tMobile(language, 'mobile.projects.title')}
          </Text>
          {detail?.folderLabel ? (
            <Text style={[styles.subTitle, { color: theme.colors.muted }]} numberOfLines={1}>
              {detail.folderLabel}
            </Text>
          ) : null}
        </View>

        <Pressable
          onPress={() => setSwitcherOpen(true)}
          style={[styles.memberPill, { backgroundColor: theme.colors.surfaceL2, borderColor: theme.colors.border }]}
        >
          <Text style={[styles.memberPillText, { color: theme.colors.text }]} numberOfLines={1}>
            {activeName || 'BOT'}
          </Text>
          <Reicon name="chevronDown" color={theme.colors.muted} size={12} boxSize={14} />
        </Pressable>
      </View>

      {loading ? (
        <View style={styles.centerWrap}>
          <ActivityIndicator color={theme.colors.accent} />
        </View>
      ) : adaptive.isWide ? (
        /* iPad Adaptive Layout: Left [Files | History] Rail + Center File + Right Split Chat */
        <View style={styles.padBody}>
          <View
            style={[styles.padRail, { backgroundColor: theme.colors.surface, borderRightColor: theme.colors.border }]}
          >
            <View style={[styles.segWrap, { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border }]}>
              {(['files', 'history'] as const).map((tab) => (
                <Pressable
                  key={tab}
                  onPress={() => setPadRailTab(tab)}
                  style={[styles.segBtn, padRailTab === tab ? { backgroundColor: theme.colors.surface } : undefined]}
                >
                  <Text
                    style={[styles.segText, { color: padRailTab === tab ? theme.colors.text : theme.colors.muted }]}
                  >
                    {tMobile(
                      language,
                      tab === 'files' ? 'mobile.projects.railFiles' : 'mobile.projects.railConversations',
                    )}
                  </Text>
                </Pressable>
              ))}
            </View>
            {padRailTab === 'files' ? (
              <MobileProjectFileBrowser
                theme={theme}
                language={language}
                relDir={relDir}
                dirData={dirData}
                selectedRelPath={openedFile?.relPath}
                onNavigateDir={setRelDir}
                onSelectFile={handleSelectFile}
              />
            ) : (
              <ScrollView contentContainerStyle={styles.historyList}>
                {allConvs.map((conv) => (
                  <Pressable
                    key={conv.sessionId}
                    onPress={() => {
                      setActiveEntity({ kind: conv.kind, id: conv.entityId });
                      setActiveSessionId(conv.sessionId);
                    }}
                    style={[
                      styles.historyRow,
                      {
                        backgroundColor:
                          activeSessionId === conv.sessionId ? theme.colors.selected : theme.colors.surfaceL2,
                        borderColor: theme.colors.border,
                      },
                    ]}
                  >
                    <Text style={[styles.historyTitle, { color: theme.colors.text }]} numberOfLines={1}>
                      {conv.title}
                    </Text>
                    <Text style={[styles.subTitle, { color: theme.colors.muted }]}>{conv.entityName}</Text>
                  </Pressable>
                ))}
              </ScrollView>
            )}
          </View>

          <View style={styles.padStage}>
            {openedFile ? (
              <View style={[styles.padDocPane, { borderRightColor: theme.colors.border }]}>
                <View style={styles.padSplitBar}>
                  <Pressable
                    onPress={() => setPadShowSplitChat((v) => !v)}
                    style={[
                      styles.chipBtn,
                      { backgroundColor: theme.colors.surfaceL2, borderColor: theme.colors.border },
                    ]}
                  >
                    <Text style={[styles.chipText, { color: theme.colors.text }]}>
                      {tMobile(
                        language,
                        padShowSplitChat ? 'mobile.projects.hideSplitChat' : 'mobile.projects.showSplitChat',
                      )}
                    </Text>
                  </Pressable>
                </View>
                <MobileProjectFileViewer
                  theme={theme}
                  language={language}
                  file={openedFile}
                  relatedConversations={relatedConvs}
                  canEdit={canEdit}
                  saving={savingFile}
                  onBack={() => setOpenedFile(null)}
                  onSaveContent={handleSaveFile}
                  onOpenCompanionNotes={(rel) => void openFileRelPath(rel)}
                  onSelectConversation={(conv) => {
                    setActiveEntity({ kind: conv.kind, id: conv.entityId });
                    setActiveSessionId(conv.sessionId);
                    setPadShowSplitChat(true);
                  }}
                />
              </View>
            ) : null}

            {!openedFile || padShowSplitChat ? (
              <View style={openedFile ? styles.padChatSplit : styles.padChatFull}>{renderChatPane()}</View>
            ) : null}
          </View>
        </View>
      ) : (
        /* iPhone Compact Layout: 3-Segment Switcher [Chat | Files | Tasks] */
        <View style={styles.root}>
          <View style={[styles.phoneSegBar, { borderBottomColor: theme.colors.border }]}>
            <View style={[styles.segWrap, { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border }]}>
              {(
                [
                  ['chat', 'mobile.projects.tabChat'],
                  ['files', 'mobile.projects.tabFiles'],
                  ['tasks', 'mobile.projects.tabTasks'],
                ] as const
              ).map(([tab, labelKey]) => (
                <Pressable
                  key={tab}
                  onPress={() => setPhoneTab(tab)}
                  style={[styles.segBtn, phoneTab === tab ? { backgroundColor: theme.colors.surface } : undefined]}
                >
                  <Text style={[styles.segText, { color: phoneTab === tab ? theme.colors.text : theme.colors.muted }]}>
                    {tMobile(language, labelKey)}
                  </Text>
                </Pressable>
              ))}
            </View>
          </View>

          {phoneTab === 'chat' ? renderChatPane() : null}

          {phoneTab === 'files' ? (
            openedFile ? (
              <MobileProjectFileViewer
                theme={theme}
                language={language}
                file={openedFile}
                relatedConversations={relatedConvs}
                canEdit={canEdit}
                saving={savingFile}
                onBack={() => setOpenedFile(null)}
                onSaveContent={handleSaveFile}
                onOpenCompanionNotes={(rel) => void openFileRelPath(rel)}
                onSelectConversation={(conv) => {
                  setActiveEntity({ kind: conv.kind, id: conv.entityId });
                  setActiveSessionId(conv.sessionId);
                  setPhoneTab('chat');
                }}
              />
            ) : (
              <MobileProjectFileBrowser
                theme={theme}
                language={language}
                relDir={relDir}
                dirData={dirData}
                onNavigateDir={setRelDir}
                onSelectFile={handleSelectFile}
              />
            )
          ) : null}

          {phoneTab === 'tasks' ? (
            <MobileProjectTasksView
              theme={theme}
              language={language}
              summary={schedules}
              isOwner={Boolean(effectiveAcl?.isOwner)}
              onApprove={async (key, sha256) => {
                if (!projectId) return;
                await approveProjectAutomation({ projectId, key, sha256 });
                await refreshAll();
              }}
              onRunNow={async (scheduleId) => {
                await runScheduleNow(scheduleId);
                await refreshAll();
              }}
            />
          ) : null}
        </View>
      )}

      {/* BOT / Group Switcher Modal Sheet */}
      <Modal visible={switcherOpen} transparent animationType="fade" onRequestClose={() => setSwitcherOpen(false)}>
        <Pressable style={styles.sheetBackdrop} onPress={() => setSwitcherOpen(false)}>
          <View
            style={[
              styles.sheetCard,
              { backgroundColor: theme.colors.surfaceL3, borderColor: theme.colors.fieldBorder },
            ]}
          >
            <Text style={[styles.title, { color: theme.colors.text, marginBottom: 10 }]}>
              {tMobile(language, 'mobile.projects.switchMember')}
            </Text>
            {boundMembers.map((member) => (
              <Pressable
                key={`${member.kind}:${member.id}`}
                onPress={() => {
                  setActiveEntity({ kind: member.kind, id: member.id });
                  setActiveSessionId(undefined);
                  setSwitcherOpen(false);
                }}
                style={[
                  styles.sheetRow,
                  {
                    backgroundColor:
                      activeEntity?.kind === member.kind && activeEntity?.id === member.id
                        ? theme.colors.selected
                        : 'transparent',
                  },
                ]}
              >
                <Reicon
                  name={member.kind === 'group' ? 'users' : 'bots'}
                  color={theme.colors.textSecondary}
                  size={16}
                  boxSize={20}
                />
                <Text style={[styles.historyTitle, { color: theme.colors.text }]}>{member.name}</Text>
              </Pressable>
            ))}
          </View>
        </Pressable>
      </Modal>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  centerWrap: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  header: {
    height: 54,
    paddingHorizontal: 14,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  iconBtn: {
    width: 34,
    height: 34,
    borderRadius: 17,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
  },
  headerTitleBox: { flex: 1, minWidth: 0 },
  title: { fontSize: 15.5, fontWeight: '600' },
  subTitle: { fontSize: 12 },
  memberPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 10,
    height: 32,
    borderRadius: 16,
    borderWidth: StyleSheet.hairlineWidth,
    maxWidth: 140,
  },
  memberPillText: { fontSize: 12.5, fontWeight: '600', flexShrink: 1 },
  phoneSegBar: {
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  segWrap: {
    flexDirection: 'row',
    padding: 3,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
  },
  segBtn: {
    flex: 1,
    height: 30,
    borderRadius: 8,
    alignItems: 'center',
    justifyContent: 'center',
  },
  segText: { fontSize: 13, fontWeight: '600' },
  padBody: { flex: 1, flexDirection: 'row' },
  padRail: {
    width: 268,
    borderRightWidth: StyleSheet.hairlineWidth,
    paddingTop: 10,
  },
  padStage: { flex: 1, flexDirection: 'row' },
  padDocPane: { flex: 1, borderRightWidth: StyleSheet.hairlineWidth },
  padSplitBar: { paddingHorizontal: 16, paddingTop: 10, alignItems: 'flex-end' },
  padChatSplit: { width: 380 },
  padChatFull: { flex: 1 },
  historyList: { padding: 12, gap: 8 },
  historyRow: {
    padding: 10,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    gap: 2,
  },
  historyTitle: { fontSize: 13.5, fontWeight: '600' },
  chatColumn: { flex: 1 },
  chatList: { padding: 16, gap: 12 },
  userBubble: {
    alignSelf: 'flex-end',
    maxWidth: '82%',
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderRadius: 18,
    borderWidth: StyleSheet.hairlineWidth,
  },
  assistantBlock: { alignSelf: 'stretch' },
  msgText: { fontSize: 14.5, lineHeight: 22 },
  chipsRow: { paddingHorizontal: 14, paddingBottom: 8, gap: 8 },
  chipBtn: {
    paddingHorizontal: 11,
    paddingVertical: 6,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  chipText: { fontSize: 12.5, fontWeight: '500' },
  composerWrap: {
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderTopWidth: StyleSheet.hairlineWidth,
    gap: 6,
  },
  focusLabel: { fontSize: 11.5, paddingHorizontal: 4 },
  composerRow: { flexDirection: 'row', alignItems: 'flex-end', gap: 8 },
  composerInput: {
    flex: 1,
    minHeight: 38,
    maxHeight: 110,
    borderRadius: 18,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 14,
    paddingVertical: 8,
    fontSize: 14.5,
  },
  sendBtn: {
    width: 36,
    height: 36,
    borderRadius: 18,
    alignItems: 'center',
    justifyContent: 'center',
  },
  sheetBackdrop: {
    flex: 1,
    justifyContent: 'flex-end',
    padding: 16,
  },
  sheetCard: {
    borderRadius: 20,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 16,
    gap: 4,
  },
  sheetRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 12,
    paddingVertical: 11,
    borderRadius: 12,
  },
});
