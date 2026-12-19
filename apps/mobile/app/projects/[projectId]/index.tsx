import * as Haptics from 'expo-haptics';
import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  KeyboardAvoidingView,
  Platform,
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
import { MobileBotAvatar, MobileGroupAvatar } from '../../../src/components/EntityAvatar';
import { Reicon } from '../../../src/components/Reicon';
import { RichMessageContent } from '../../../src/components/RichMessageContent';
import { useAdaptiveLayout } from '../../../src/components/ResponsiveLayout';
import { StreamingIndicator } from '../../../src/components/StreamingIndicator';
import { useRemoteActions } from '../../../src/context/RemoteAppContext';
import {
  MobileProjectIdentityBadge,
  MobileProjectStudioLanding,
  MobileSlidingSegmentedControl,
} from '../../../src/features/projects/MobileProjectPrimitives';
import { cachePinnedProjectFile, readCachedPinnedProjectFile } from '../../../src/features/projects/offlineCache';
import {
  canEditProjectRemotely,
  hostSupportsProjectsV2,
  type MobileProjectBacklinkEntry,
  type MobileProjectConversationSummary,
  type MobileProjectDetail,
  type MobileProjectDirResponse,
  type MobileProjectFileEntry,
  type MobileProjectFileReadResult,
  type MobileProjectFrontmatterValue,
  type MobileProjectQuickAction,
  type MobileProjectSchedulesSummary,
  type MobileProjectSearchFileHit,
} from '../../../src/features/projects/projectClient';
import {
  MobileProjectModals,
  type MobileProjectEntryDialogState,
} from '../../../src/features/projects/MobileProjectSheets';
import {
  MobileProjectFileBrowser,
  MobileProjectFileViewer,
  MobileProjectFlowsView,
  MobileProjectTasksView,
} from '../../../src/features/projects/ProjectMobileViews';
import { tMobile } from '../../../src/i18n';
import {
  useChatStore,
  useFlowStore,
  useHostSessionStore,
  useRosterStore,
  useRunStreamStore,
} from '../../../src/stores/remoteStores';
import { useMobileTheme } from '../../../src/theme/ThemeProvider';

type PhoneTab = 'chat' | 'files' | 'flows' | 'tasks';
type PadRailTab = 'files' | 'history' | 'flows' | 'tasks';

export default function ProjectDetailScreen() {
  const { projectId } = useLocalSearchParams<{ projectId: string }>();
  const router = useRouter();
  const { theme } = useMobileTheme();
  const adaptive = useAdaptiveLayout();
  const {
    getProject,
    updateProject,
    listProjectDir,
    readProjectFile,
    writeProjectFile,
    updateProjectFrontmatter,
    createProjectEntry,
    renameProjectEntry,
    moveProjectEntry,
    trashProjectEntry,
    togglePinProjectFile,
    searchProject,
    listProjectBacklinks,
    readProjectMemory,
    writeProjectMemory,
    listProjectConversations,
    listProjectSchedules,
    approveProjectAutomation,
    createBotConversation,
    loadBotConversation,
    sendBotMessage,
    loadGroupConversation,
    sendGroupMessage,
    runScheduleNow,
    startFlow,
  } = useRemoteActions();

  const { language, effectiveAcl, hostCapabilities, activeHost } = useHostSessionStore(
    useShallow((s) => ({
      language: s.language,
      effectiveAcl: s.effectiveAcl,
      hostCapabilities: s.hostCapabilities,
      activeHost: s.activeHost,
    })),
  );
  const supportsV2 = hostSupportsProjectsV2(hostCapabilities);
  const activeHostId = activeHost?.hostId ?? 'default';
  const { bots, groupChats } = useRosterStore(useShallow((s) => ({ bots: s.bots, groupChats: s.groupChats })));
  const flows = useFlowStore((s) => s.flows);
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
  const [fileFilter, setFileFilter] = useState<'all' | 'md' | 'pdf' | 'media' | 'sheet'>('all');
  const [fileSort, setFileSort] = useState<'name' | 'recent'>('name');
  const [searchQuery, setSearchQuery] = useState('');
  const [searchHits, setSearchHits] = useState<MobileProjectSearchFileHit[]>([]);
  const [dirData, setDirData] = useState<MobileProjectDirResponse | null>(null);
  const [openedFile, setOpenedFile] = useState<MobileProjectFileReadResult | null>(null);
  const [openedOffline, setOpenedOffline] = useState(false);
  const [backlinks, setBacklinks] = useState<MobileProjectBacklinkEntry[]>([]);
  const [relatedConvs, setRelatedConvs] = useState<MobileProjectConversationSummary[]>([]);
  const [allConvs, setAllConvs] = useState<MobileProjectConversationSummary[]>([]);
  const [schedules, setSchedules] = useState<MobileProjectSchedulesSummary | null>(null);
  const [activeEntity, setActiveEntity] = useState<{ kind: 'bot' | 'group'; id: string } | null>(null);
  const [activeSessionId, setActiveSessionId] = useState<string | undefined>();
  const [switcherOpen, setSwitcherOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsName, setSettingsName] = useState('');
  const [settingsMemory, setSettingsMemory] = useState('');
  const [settingsMemSha, setSettingsMemSha] = useState('');
  const [entryMenuTarget, setEntryMenuTarget] = useState<MobileProjectFileEntry | null>(null);
  const [entryDialog, setEntryDialog] = useState<MobileProjectEntryDialogState>(null);
  const [captureSheet, setCaptureSheet] = useState<{ title: string; targetDir: string; text: string } | null>(null);
  const [draft, setDraft] = useState('');
  const [savingFile, setSavingFile] = useState(false);
  const [sending, setSending] = useState(false);
  const [loading, setLoading] = useState(true);

  // Use wide split layout for standard 1024pt iPad landscape (detailPaneWidth ~956pt after 68pt rail).
  const useWideSplit = adaptive.width >= 900;

  const refreshMetadata = useCallback(async () => {
    if (!projectId) return;
    try {
      const [det, convs, sched] = await Promise.all([
        getProject(projectId),
        listProjectConversations({ projectId, limit: 40 }),
        listProjectSchedules(projectId),
      ]);
      setDetail(det);
      setAllConvs(convs);
      setSchedules(sched);
      setActiveEntity((prev) => prev ?? { kind: 'bot', id: det.project.leadBotId });
    } catch {
      // Keep existing state on transient offline error.
    } finally {
      setLoading(false);
    }
  }, [getProject, listProjectConversations, listProjectSchedules, projectId]);

  const refreshDir = useCallback(async () => {
    if (!projectId) return;
    try {
      const dir = await listProjectDir({ projectId, relDir, filter: fileFilter, sort: fileSort });
      setDirData(dir);
    } catch {
      // Keep existing directory listing on transient error.
    }
  }, [fileFilter, fileSort, listProjectDir, projectId, relDir]);

  useEffect(() => {
    if (!projectId || !supportsV2 || !searchQuery.trim()) {
      setSearchHits([]);
      return;
    }
    let cancelled = false;
    const timer = setTimeout(() => {
      void searchProject({ projectId, query: searchQuery.trim(), limit: 25 })
        .then((res) => {
          if (!cancelled) setSearchHits(res.files ?? []);
        })
        .catch(() => {
          if (!cancelled) setSearchHits([]);
        });
    }, 150);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [projectId, searchProject, searchQuery, supportsV2]);

  useEffect(() => {
    void refreshMetadata();
  }, [refreshMetadata]);

  useEffect(() => {
    void refreshDir();
  }, [refreshDir]);

  useEffect(() => {
    if (!activeEntity) return;
    let cancelled = false;
    if (activeEntity.kind === 'bot') {
      void loadBotConversation(activeEntity.id, activeSessionId).then((resolvedId) => {
        if (!cancelled && typeof resolvedId === 'string' && resolvedId && !activeSessionId) {
          setActiveSessionId(resolvedId);
        }
      });
    } else {
      void loadGroupConversation(activeEntity.id, activeSessionId).then((resolvedId) => {
        if (!cancelled && resolvedId && !activeSessionId) {
          setActiveSessionId(resolvedId);
        }
      });
    }
    return () => {
      cancelled = true;
    };
  }, [activeEntity, activeSessionId, loadBotConversation, loadGroupConversation]);

  const openFileRelPath = useCallback(
    async (relPath: string, createNotesIfMissing = false) => {
      if (!projectId) return;
      try {
        if (createNotesIfMissing) {
          await writeProjectFile({
            projectId,
            relPath,
            content: `# ${
              relPath
                .split('/')
                .pop()
                ?.replace(/\.notes\.md$/i, '') ?? 'Notes'
            }\n\n- [p.1] `,
            expectedSha256: '',
          });
          await refreshDir();
        }
        const [f, rel, bl] = await Promise.all([
          readProjectFile(projectId, relPath),
          listProjectConversations({ projectId, relPath }),
          supportsV2
            ? listProjectBacklinks(projectId, relPath).catch(() => [] as MobileProjectBacklinkEntry[])
            : Promise.resolve([] as MobileProjectBacklinkEntry[]),
        ]);
        setOpenedFile(f);
        setOpenedOffline(false);
        setRelatedConvs(rel);
        setBacklinks(bl);
        if (detail?.manifest?.pinnedFiles?.includes(relPath)) {
          cachePinnedProjectFile(activeHostId, projectId, f);
        }
      } catch (err) {
        const cached = readCachedPinnedProjectFile(activeHostId, projectId, relPath);
        if (cached) {
          setOpenedFile(cached);
          setOpenedOffline(true);
          setRelatedConvs([]);
          setBacklinks([]);
          return;
        }
        Alert.alert(tMobile(language, 'mobile.projects.title'), err instanceof Error ? err.message : String(err));
      }
    },
    [
      activeHostId,
      detail?.manifest?.pinnedFiles,
      language,
      listProjectBacklinks,
      listProjectConversations,
      projectId,
      readProjectFile,
      refreshDir,
      supportsV2,
      writeProjectFile,
    ],
  );

  const handlePatchFrontmatter = useCallback(
    async (patch: Record<string, MobileProjectFrontmatterValue | null>) => {
      if (!projectId || !openedFile) return;
      try {
        await updateProjectFrontmatter({
          projectId,
          relPath: openedFile.relPath,
          patch,
          expectedSha256: openedFile.sha256,
        });
        const reloaded = await readProjectFile(projectId, openedFile.relPath);
        setOpenedFile(reloaded);
      } catch (err) {
        Alert.alert(tMobile(language, 'mobile.projects.title'), err instanceof Error ? err.message : String(err));
      }
    },
    [language, openedFile, projectId, readProjectFile, updateProjectFrontmatter],
  );

  const openSettingsSheet = useCallback(async () => {
    if (!projectId || !detail) return;
    setSettingsName(detail.project.name);
    setSettingsOpen(true);
    try {
      const mem = await readProjectMemory(projectId);
      setSettingsMemory(mem.content ?? '');
      setSettingsMemSha(mem.sha256 ?? '');
    } catch {
      setSettingsMemory('');
      setSettingsMemSha('');
    }
  }, [detail, projectId, readProjectMemory]);

  const submitEntryDialog = useCallback(async () => {
    if (!projectId || !entryDialog) return;
    const val = entryDialog.value.trim();
    if (entryDialog.mode !== 'move' && !val) return;
    const cur = entryDialog;
    setEntryDialog(null);
    try {
      if (cur.mode === 'create') {
        await createProjectEntry({ projectId, parentRelDir: relDir, name: val, kind: cur.kind });
      } else if (cur.mode === 'rename') {
        await renameProjectEntry({ projectId, relPath: cur.entry.relPath, newName: val });
      } else {
        await moveProjectEntry({ projectId, relPath: cur.entry.relPath, targetParentRelDir: val });
      }
      await refreshDir();
    } catch (err) {
      Alert.alert(tMobile(language, 'mobile.projects.title'), err instanceof Error ? err.message : String(err));
    }
  }, [createProjectEntry, entryDialog, language, moveProjectEntry, projectId, refreshDir, relDir, renameProjectEntry]);

  const handleSelectFile = useCallback(
    (entry: MobileProjectFileEntry) => {
      void openFileRelPath(entry.relPath, false);
    },
    [openFileRelPath],
  );

  const handleSaveFile = useCallback(
    async (nextContent: string): Promise<boolean> => {
      if (!projectId || !openedFile) return false;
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
        return true;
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
        return false;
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
      const contextRefs = openedFile
        ? [{ kind: 'file' as const, id: openedFile.relPath, path: openedFile.relPath, label: openedFile.name }]
        : undefined;
      if (activeEntity.kind === 'bot') {
        let sid = activeSessionId ?? allConvs.find((c) => c.entityId === activeEntity.id)?.sessionId;
        if (!sid) {
          const created = await createBotConversation(activeEntity.id);
          sid = created?.id;
          if (sid) setActiveSessionId(sid);
        }
        if (sid) {
          await sendBotMessage(activeEntity.id, sid, raw, undefined, undefined, undefined, contextRefs);
        }
      } else {
        await sendGroupMessage(activeEntity.id, activeSessionId, raw, undefined, contextRefs);
        const resolved = await loadGroupConversation(activeEntity.id, activeSessionId);
        if (resolved && !activeSessionId) setActiveSessionId(resolved);
      }
      setDraft('');
      void refreshMetadata();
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
    loadGroupConversation,
    openedFile,
    refreshMetadata,
    sendBotMessage,
    sendGroupMessage,
    sending,
  ]);

  const handleQuickAction = useCallback(
    (qa: MobileProjectQuickAction) => {
      if (qa.kind === 'prompt_bot' && qa.promptTemplate) {
        setDraft(qa.promptTemplate);
        return;
      }
      if (qa.kind === 'capture_modal') {
        setCaptureSheet({
          title: qa.label,
          targetDir: qa.targetDir ?? detail?.manifest?.inboxDir ?? '00-Inbox',
          text: '',
        });
        return;
      }
      if (qa.kind === 'run_automation') {
        if (useWideSplit) setPadRailTab('tasks');
        else setPhoneTab('tasks');
      }
    },
    [detail?.manifest?.inboxDir, useWideSplit],
  );

  const submitCapture = useCallback(async () => {
    if (!projectId || !captureSheet) return;
    const text = captureSheet.text.trim();
    if (!text) return;
    setCaptureSheet(null);
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 16);
    try {
      await createProjectEntry({
        projectId,
        parentRelDir: captureSheet.targetDir,
        name: `capture-${stamp}.md`,
        kind: 'md',
        initialContent: `# Capture ${stamp}\n\n${text}\n`,
      });
      await refreshDir();
    } catch (err) {
      Alert.alert(tMobile(language, 'mobile.projects.title'), err instanceof Error ? err.message : String(err));
    }
  }, [captureSheet, createProjectEntry, language, projectId, refreshDir]);

  const handleApproveAutomation = useCallback(
    async (key: string, sha256: string) => {
      if (!projectId) return;
      try {
        await approveProjectAutomation({ projectId, key, sha256 });
        await refreshMetadata();
      } catch (err) {
        Alert.alert(tMobile(language, 'mobile.projects.title'), err instanceof Error ? err.message : String(err));
      }
    },
    [approveProjectAutomation, language, projectId, refreshMetadata],
  );

  const handleRunScheduleNow = useCallback(
    async (scheduleId: string, expectedVersion?: number) => {
      try {
        await runScheduleNow(scheduleId, expectedVersion);
        await refreshMetadata();
      } catch (err) {
        Alert.alert(tMobile(language, 'mobile.projects.title'), err instanceof Error ? err.message : String(err));
      }
    },
    [language, refreshMetadata, runScheduleNow],
  );

  const canEdit = canEditProjectRemotely(effectiveAcl, detail?.remoteGrantMode);
  const actions = (detail?.manifest?.actions ?? []).filter((qa) => canEdit || qa.kind !== 'capture_modal');
  const botsById = useMemo(() => new Map(bots.map((b) => [b.id, b])), [bots]);
  const leadBot = detail ? botsById.get(detail.project.leadBotId) : undefined;
  const activeBot = activeEntity?.kind === 'bot' ? botsById.get(activeEntity.id) : undefined;
  const activeGroup = activeEntity?.kind === 'group' ? groupChats.find((g) => g.id === activeEntity.id) : undefined;
  const activeGroupMembers = useMemo(
    () =>
      (activeGroup?.memberBotIds ?? [])
        .map((id) => botsById.get(id))
        .filter((b): b is NonNullable<typeof b> => Boolean(b)),
    [activeGroup?.memberBotIds, botsById],
  );
  const resolvedSessionId =
    activeSessionId ?? (activeEntity ? allConvs.find((c) => c.entityId === activeEntity.id)?.sessionId : undefined);
  const activeBotStream = useRunStreamStore((s) =>
    activeEntity?.kind === 'bot' && resolvedSessionId ? s.activeRunsBySession[resolvedSessionId] : undefined,
  );
  const isStreaming = Boolean(
    activeBotStream &&
      (activeBotStream.status === 'running' ||
        activeBotStream.status === 'queued' ||
        activeBotStream.status === 'waiting'),
  );
  const pendingConsentCount = (schedules?.pendingConsents?.length ?? 0) || (detail?.project.pendingConsentCount ?? 0);

  const phoneTabOptions = useMemo(
    () => [
      { value: 'chat' as const, label: tMobile(language, 'mobile.projects.tabChat') },
      { value: 'files' as const, label: tMobile(language, 'mobile.projects.tabFiles') },
      { value: 'flows' as const, label: tMobile(language, 'mobile.projects.tabFlows') },
      { value: 'tasks' as const, label: tMobile(language, 'mobile.projects.tabTasks'), dot: pendingConsentCount > 0 },
    ],
    [language, pendingConsentCount],
  );

  const padRailOptions = useMemo(
    () => [
      { value: 'files' as const, label: tMobile(language, 'mobile.projects.railFiles') },
      { value: 'history' as const, label: tMobile(language, 'mobile.projects.railConversations') },
      { value: 'flows' as const, label: tMobile(language, 'mobile.projects.tabFlows') },
      { value: 'tasks' as const, label: tMobile(language, 'mobile.projects.tabTasks'), dot: pendingConsentCount > 0 },
    ],
    [language, pendingConsentCount],
  );

  const renderChatPane = () => (
    <KeyboardAvoidingView
      style={[styles.chatColumn, { backgroundColor: theme.colors.background }]}
      behavior={Platform.OS === 'ios' ? 'padding' : undefined}
      keyboardVerticalOffset={Platform.OS === 'ios' ? 96 : 0}
    >
      <ScrollView contentContainerStyle={styles.chatList} keyboardShouldPersistTaps="handled">
        {currentMessages.length === 0 && !isStreaming && detail ? (
          <MobileProjectStudioLanding
            theme={theme}
            language={language}
            project={detail.project}
            detail={detail}
            leadBot={leadBot}
            actions={actions}
            onTriggerAction={handleQuickAction}
            onOpenPinnedFile={(relPath) => {
              void openFileRelPath(relPath, false);
              if (!useWideSplit) setPhoneTab('files');
            }}
          />
        ) : (
          <>
            {currentMessages.map((msg) => (
              <View
                key={msg.id}
                style={
                  msg.role === 'user'
                    ? [styles.userBubble, { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border }]
                    : styles.assistantBlock
                }
              >
                {msg.role === 'user' ? (
                  <Text selectable style={[styles.msgText, { color: theme.colors.text }]}>
                    {msg.text}
                  </Text>
                ) : (
                  <RichMessageContent text={msg.text} language={language} selectable={true} />
                )}
              </View>
            ))}
            {isStreaming ? (
              <View style={styles.assistantBlock}>
                {activeBotStream?.text ? (
                  <RichMessageContent text={activeBotStream.text} language={language} streaming selectable={false} />
                ) : (
                  <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, paddingVertical: 6 }}>
                    <StreamingIndicator />
                    <Text style={[styles.subTitle, { color: theme.colors.muted }]}>
                      {tMobile(language, 'mobile.projects.thinking')}
                    </Text>
                  </View>
                )}
              </View>
            ) : null}
          </>
        )}
      </ScrollView>

      {actions.length > 0 && currentMessages.length > 0 ? (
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
    </KeyboardAvoidingView>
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

        {detail ? (
          <MobileProjectIdentityBadge
            theme={theme}
            projectId={detail.project.id}
            icon={detail.project.icon}
            color={detail.project.color}
            templateId={detail.project.templateId}
            pending={pendingConsentCount > 0}
            size="sm"
          />
        ) : null}

        <View style={styles.headerTitleBox}>
          <Text style={[styles.title, { color: theme.colors.text }]} numberOfLines={1}>
            {detail?.project.name ?? tMobile(language, 'mobile.projects.title')}
          </Text>
          {detail?.folderLabel && detail.folderLabel !== detail.project.name ? (
            <Text style={[styles.subTitle, { color: theme.colors.muted }]} numberOfLines={1}>
              {detail.folderLabel}
            </Text>
          ) : null}
        </View>

        <Pressable
          onPress={() => {
            void Haptics.selectionAsync().catch(() => {});
            setSwitcherOpen(true);
          }}
          style={[styles.memberPill, { backgroundColor: theme.colors.surfaceL2, borderColor: theme.colors.border }]}
        >
          {activeBot ? (
            <MobileBotAvatar bot={activeBot} size={18} />
          ) : activeGroup && activeGroupMembers.length > 0 ? (
            <MobileGroupAvatar
              members={activeGroupMembers}
              fallbackId={activeGroup.id}
              fallbackName={activeGroup.name}
              size={18}
            />
          ) : null}
          <Text style={[styles.memberPillText, { color: theme.colors.text }]} numberOfLines={1}>
            {activeName || 'BOT'}
          </Text>
          <Reicon name="chevronDown" color={theme.colors.muted} size={12} boxSize={14} />
        </Pressable>

        <Pressable
          onPress={() => void openSettingsSheet()}
          hitSlop={8}
          style={[styles.iconBtn, { backgroundColor: theme.colors.surface, borderColor: theme.colors.border }]}
        >
          <Reicon name="moreHorizontal" color={theme.colors.text} size={16} boxSize={20} />
        </Pressable>
      </View>

      {loading ? (
        <View style={styles.centerWrap}>
          <ActivityIndicator color={theme.colors.accent} />
        </View>
      ) : useWideSplit ? (
        /* iPad Landscape Split Workspace: Left [Files | History | Tasks] Rail + Center File + Right Split Chat */
        <View style={styles.padBody}>
          <View
            style={[styles.padRail, { backgroundColor: theme.colors.surface, borderRightColor: theme.colors.border }]}
          >
            <View style={styles.padSegMargin}>
              <MobileSlidingSegmentedControl
                theme={theme}
                options={padRailOptions}
                value={padRailTab}
                onChange={setPadRailTab}
              />
            </View>
            {padRailTab === 'files' ? (
              <MobileProjectFileBrowser
                theme={theme}
                language={language}
                relDir={relDir}
                dirData={dirData}
                selectedRelPath={openedFile?.relPath}
                filter={fileFilter}
                sort={fileSort}
                searchQuery={searchQuery}
                searchHits={searchHits}
                supportsSearch={supportsV2}
                canEdit={canEdit}
                isOwner={Boolean(effectiveAcl?.isOwner)}
                onFilterChange={setFileFilter}
                onSortToggle={() => setFileSort((s) => (s === 'name' ? 'recent' : 'name'))}
                onSearchChange={setSearchQuery}
                onOpenCreate={() => setEntryDialog({ mode: 'create', kind: 'md', value: 'note.md' })}
                onNavigateDir={setRelDir}
                onSelectFile={handleSelectFile}
                onOpenSearchHit={(rel) => void openFileRelPath(rel, false)}
                onEntryMenu={setEntryMenuTarget}
              />
            ) : padRailTab === 'history' ? (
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
            ) : padRailTab === 'flows' ? (
              <MobileProjectFlowsView
                theme={theme}
                language={language}
                flows={flows.filter((f) => detail?.project.flowIds?.includes(f.id))}
                onRunFlow={async (fid) => {
                  await startFlow(fid, {});
                }}
              />
            ) : (
              <MobileProjectTasksView
                theme={theme}
                language={language}
                summary={schedules}
                isOwner={Boolean(effectiveAcl?.isOwner)}
                onApprove={handleApproveAutomation}
                onRunNow={handleRunScheduleNow}
              />
            )}
          </View>

          <View style={styles.padStage}>
            {openedFile ? (
              <View style={[styles.padDocPane, { borderRightColor: theme.colors.border }]}>
                <MobileProjectFileViewer
                  key={openedFile.relPath}
                  theme={theme}
                  language={language}
                  file={openedFile}
                  backlinks={backlinks}
                  offlineCached={openedOffline}
                  relatedConversations={relatedConvs}
                  canEdit={canEdit}
                  isOwner={Boolean(effectiveAcl?.isOwner)}
                  saving={savingFile}
                  splitToggleLabel={tMobile(
                    language,
                    padShowSplitChat ? 'mobile.projects.hideSplitChat' : 'mobile.projects.showSplitChat',
                  )}
                  onToggleSplit={() => setPadShowSplitChat((v) => !v)}
                  onBack={() => setOpenedFile(null)}
                  onSaveContent={handleSaveFile}
                  onPatchFrontmatter={supportsV2 ? handlePatchFrontmatter : undefined}
                  onOpenLinkedFile={(rel) => void openFileRelPath(rel, false)}
                  onOpenCompanionNotes={(rel, exists) => void openFileRelPath(rel, !exists)}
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
        /* iPhone / Narrow Tablet Compact Layout: 3-Segment Switcher [Chat | Files | Tasks] */
        <View style={styles.root}>
          <View style={[styles.phoneSegBar, { borderBottomColor: theme.colors.border }]}>
            <MobileSlidingSegmentedControl
              theme={theme}
              options={phoneTabOptions}
              value={phoneTab}
              onChange={setPhoneTab}
            />
          </View>

          {phoneTab === 'chat' ? renderChatPane() : null}

          {phoneTab === 'files' ? (
            openedFile ? (
              <MobileProjectFileViewer
                key={openedFile.relPath}
                theme={theme}
                language={language}
                file={openedFile}
                backlinks={backlinks}
                offlineCached={openedOffline}
                relatedConversations={relatedConvs}
                canEdit={canEdit}
                isOwner={Boolean(effectiveAcl?.isOwner)}
                saving={savingFile}
                onBack={() => setOpenedFile(null)}
                onSaveContent={handleSaveFile}
                onPatchFrontmatter={supportsV2 ? handlePatchFrontmatter : undefined}
                onOpenLinkedFile={(rel) => void openFileRelPath(rel, false)}
                onOpenCompanionNotes={(rel, exists) => void openFileRelPath(rel, !exists)}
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
                filter={fileFilter}
                sort={fileSort}
                searchQuery={searchQuery}
                searchHits={searchHits}
                supportsSearch={supportsV2}
                canEdit={canEdit}
                isOwner={Boolean(effectiveAcl?.isOwner)}
                onFilterChange={setFileFilter}
                onSortToggle={() => setFileSort((s) => (s === 'name' ? 'recent' : 'name'))}
                onSearchChange={setSearchQuery}
                onOpenCreate={() => setEntryDialog({ mode: 'create', kind: 'md', value: 'note.md' })}
                onNavigateDir={setRelDir}
                onSelectFile={handleSelectFile}
                onOpenSearchHit={(rel) => void openFileRelPath(rel, false)}
                onEntryMenu={setEntryMenuTarget}
              />
            )
          ) : null}

          {phoneTab === 'flows' ? (
            <MobileProjectFlowsView
              theme={theme}
              language={language}
              flows={flows.filter((f) => detail?.project.flowIds?.includes(f.id))}
              onRunFlow={async (fid) => {
                await startFlow(fid, {});
              }}
            />
          ) : null}

          {phoneTab === 'tasks' ? (
            <MobileProjectTasksView
              theme={theme}
              language={language}
              summary={schedules}
              isOwner={Boolean(effectiveAcl?.isOwner)}
              onApprove={handleApproveAutomation}
              onRunNow={handleRunScheduleNow}
            />
          ) : null}
        </View>
      )}

      <MobileProjectModals
        theme={theme}
        language={language}
        isOwner={Boolean(effectiveAcl?.isOwner)}
        supportsV2={supportsV2}
        switcherOpen={switcherOpen}
        onCloseSwitcher={() => setSwitcherOpen(false)}
        boundMembers={boundMembers}
        activeEntity={activeEntity}
        onSelectMember={(member) => {
          setActiveEntity({ kind: member.kind, id: member.id });
          setActiveSessionId(undefined);
          setSwitcherOpen(false);
        }}
        captureSheet={captureSheet}
        onChangeCaptureText={(text) => setCaptureSheet((cur) => (cur ? { ...cur, text } : null))}
        onCloseCapture={() => setCaptureSheet(null)}
        onSubmitCapture={() => void submitCapture()}
        entryMenuTarget={entryMenuTarget}
        onCloseEntryMenu={() => setEntryMenuTarget(null)}
        onPinToggle={(target) => {
          if (projectId) void togglePinProjectFile({ projectId, relPath: target.relPath }).then(() => refreshDir());
        }}
        onStartRename={(target) => setEntryDialog({ mode: 'rename', entry: target, value: target.name })}
        onStartMove={(target) => {
          const parent = target.relPath.includes('/') ? target.relPath.slice(0, target.relPath.lastIndexOf('/')) : '';
          setEntryDialog({ mode: 'move', entry: target, value: parent });
        }}
        onDeleteEntry={(target) => {
          if (!projectId) return;
          void trashProjectEntry({ projectId, relPath: target.relPath }).then(() => {
            if (openedFile?.relPath === target.relPath) setOpenedFile(null);
            return refreshDir();
          });
        }}
        entryDialog={entryDialog}
        onChangeEntryDialog={setEntryDialog}
        onSubmitEntryDialog={() => void submitEntryDialog()}
        settingsOpen={settingsOpen}
        onCloseSettings={() => setSettingsOpen(false)}
        settingsName={settingsName}
        onChangeSettingsName={setSettingsName}
        settingsMemory={settingsMemory}
        onChangeSettingsMemory={setSettingsMemory}
        onSaveSettings={() => {
          if (!projectId || !detail) return;
          void (async () => {
            try {
              if (settingsName.trim() && settingsName.trim() !== detail.project.name) {
                await updateProject({
                  projectId,
                  expectedVersion: detail.project.version,
                  name: settingsName.trim(),
                });
              }
              await writeProjectMemory({
                projectId,
                content: settingsMemory,
                expectedSha256: settingsMemSha || undefined,
              });
              setSettingsOpen(false);
              await refreshMetadata();
            } catch (err) {
              Alert.alert(tMobile(language, 'mobile.projects.title'), err instanceof Error ? err.message : String(err));
            }
          })();
        }}
      />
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
  padSegMargin: {
    marginHorizontal: 14,
    marginBottom: 4,
  },
  segBtn: {
    flex: 1,
    height: 30,
    borderRadius: 8,
    alignItems: 'center',
    justifyContent: 'center',
  },
  segText: { fontSize: 12.5, fontWeight: '600' },
  padBody: { flex: 1, flexDirection: 'row' },
  padRail: {
    width: 272,
    borderRightWidth: StyleSheet.hairlineWidth,
    paddingTop: 10,
  },
  padStage: { flex: 1, flexDirection: 'row' },
  padDocPane: { flex: 1, borderRightWidth: StyleSheet.hairlineWidth },
  padChatSplit: { width: 380 },
  padChatFull: { flex: 1 },
  historyList: { padding: 14, gap: 8 },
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
    shadowOpacity: 0.14,
    shadowRadius: 18,
    shadowOffset: { width: 0, height: 8 },
    elevation: 8,
  },
  sheetRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 12,
    paddingVertical: 11,
    borderRadius: 12,
  },
  captureInput: {
    minHeight: 110,
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 12,
    fontSize: 14,
    marginBottom: 12,
  },
  captureActions: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    gap: 8,
  },
  captureSaveBtn: {
    paddingHorizontal: 14,
    paddingVertical: 7,
    borderRadius: 999,
  },
  captureSaveText: { fontSize: 13, fontWeight: '600' },
});
