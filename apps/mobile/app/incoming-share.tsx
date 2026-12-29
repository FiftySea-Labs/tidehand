import { useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Switch, Text, TextInput, View } from 'react-native';
import * as FileSystem from 'expo-file-system';
import { type Href, useRouter } from 'expo-router';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useShallow } from 'zustand/react/shallow';
import { Reicon } from '../src/components/Reicon';
import { useAdaptiveLayout } from '../src/components/ResponsiveLayout';
import { mobileToast } from '../src/components/toast';
import { useRemoteActions } from '../src/context/RemoteAppContext';
import { readLocalFileBytes } from '../src/features/media/nativeFileIo';
import {
  canEditProjectRemotely,
  hostSupportsProjects,
  type MobileProjectSummary,
} from '../src/features/projects/projectClient';
import { resolveProjectCacheFence } from '../src/features/projects/projectOfflineCache';
import {
  getSharedProjectOfflineQueue,
  rollbackStagedOfflineEntryDir,
  stageOfflineShareFilesToDocumentDir,
} from '../src/features/projects/projectOfflineQueueRuntime';
import { canChatWithBot, formatRemoteErrorMessage } from '../src/features/security/aclPermissions';
import {
  clearIncomingShareBatch,
  formatIncomingShareText,
  getIncomingShareBatch,
  selectIncomingShareBot,
  subscribeIncomingShare,
  type IncomingShareBatch,
} from '../src/features/share/incomingShareStore';
import { tMobile } from '../src/i18n';
import { useHostSessionStore, useRosterStore } from '../src/stores/remoteStores';
import { useMobileTheme } from '../src/theme/ThemeProvider';

function buildSharedMarkdownDocument(params: { text?: string; url?: string; note?: string; stamp: string }): {
  fileName: string;
  content: string;
} {
  const lines: string[] = [];
  const cleanUrl = params.url?.trim();
  const cleanText = params.text?.trim();
  const cleanNote = params.note?.trim();

  if (cleanUrl) {
    lines.push('---');
    lines.push(`captured_at: ${new Date().toISOString()}`);
    lines.push(`source_url: ${cleanUrl}`);
    lines.push('---', '');
  }

  lines.push(`# Capture ${params.stamp}`, '');
  if (cleanNote) {
    lines.push(cleanNote, '');
  }
  if (cleanText) {
    lines.push(cleanText, '');
  }
  if (cleanUrl && !cleanText?.includes(cleanUrl)) {
    lines.push(cleanUrl, '');
  }

  return {
    fileName: `capture-${params.stamp}.md`,
    content: `${lines.join('\n').trimEnd()}\n`,
  };
}

async function cleanupShareBatchFiles(batch: IncomingShareBatch | null): Promise<void> {
  if (!batch?.files.length) return;
  await Promise.all(
    batch.files
      .map((f) => f.isolatedDir)
      .filter((dir): dir is string => Boolean(dir))
      .map((dir) => FileSystem.deleteAsync(dir, { idempotent: true }).catch(() => {})),
  );
}

/**
 * Incoming OS share destination chooser (P2-1 + V1-PR 3 Direct Drop).
 * Supports direct E2EE chunked drops into writable Projects (defaulting to project root
 * or configured `inboxDir`) as well as handing off to a writable BOT composer.
 */
export default function IncomingShareScreen() {
  const router = useRouter();
  const adaptive = useAdaptiveLayout();
  const { theme } = useMobileTheme();
  const { createProjectEntry, appendProjectFile, uploadProjectFile, createBotConversation, sendBotMessage } =
    useRemoteActions();
  const { language, activeHost, effectiveAcl, hostCapabilities, connectionState, demoMode } = useHostSessionStore(
    useShallow((s) => ({
      language: s.language,
      activeHost: s.activeHost,
      effectiveAcl: s.effectiveAcl,
      hostCapabilities: s.hostCapabilities,
      connectionState: s.connectionState,
      demoMode: s.demoMode,
    })),
  );
  const { bots, projects } = useRosterStore(useShallow((s) => ({ bots: s.bots, projects: s.projects })));
  const batch = useSyncExternalStore(subscribeIncomingShare, getIncomingShareBatch, getIncomingShareBatch);

  const [query, setQuery] = useState('');
  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(null);
  const [dropNote, setDropNote] = useState('');
  const [appendDaily, setAppendDaily] = useState(false);
  const [askLeadBot, setAskLeadBot] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [uploadProgress, setUploadProgress] = useState<{ current: number; total: number; percent: number } | null>(
    null,
  );
  const abortControllerRef = useRef<AbortController | null>(null);

  const isOnline = connectionState.kind === 'online';
  const projectsEnabled = hostSupportsProjects(hostCapabilities);

  const writableProjects = useMemo(() => {
    if (demoMode || !projectsEnabled) return [] as MobileProjectSummary[];
    return projects.filter((p) => !p.archived && canEditProjectRemotely(effectiveAcl, p.remoteGrantMode, p.id));
  }, [demoMode, effectiveAcl, projects, projectsEnabled]);

  const filteredProjects = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return writableProjects;
    return writableProjects.filter(
      (p) =>
        p.name.toLowerCase().includes(q) ||
        p.folderLabel.toLowerCase().includes(q) ||
        (p.inboxDir ?? '').toLowerCase().includes(q),
    );
  }, [query, writableProjects]);

  const selectedProject = useMemo(
    () => writableProjects.find((p) => p.id === selectedProjectId) ?? null,
    [selectedProjectId, writableProjects],
  );

  const filteredBots = useMemo(() => {
    const q = query.trim().toLowerCase();
    return bots.filter((bot) => {
      if (!canChatWithBot(effectiveAcl, bot.id)) return false;
      if (!q) return true;
      return bot.name.toLowerCase().includes(q) || (bot.workspaceLabel ?? '').toLowerCase().includes(q);
    });
  }, [bots, effectiveAcl, query]);

  const previewText = batch ? formatIncomingShareText(batch) : '';
  const canAskLeadBot = Boolean(selectedProject && canChatWithBot(effectiveAcl, selectedProject.leadBotId));

  function formatDestinationLabel(project: MobileProjectSummary): string {
    return project.inboxDir
      ? tMobile(language, 'mobile.projects.destSubdir', { dir: project.inboxDir })
      : tMobile(language, 'mobile.projects.destRoot');
  }

  async function handleCancel() {
    abortControllerRef.current?.abort();
    abortControllerRef.current = null;
    const removed = clearIncomingShareBatch(batch?.id);
    await cleanupShareBatchFiles(removed);
    if (router.canGoBack()) router.back();
    else router.replace('/(tabs)/bots');
  }

  function handleSelectBot(botId: string) {
    if (!batch || submitting) return;
    if (selectIncomingShareBot(batch.id, botId)) {
      router.replace(`/bots/${encodeURIComponent(botId)}`);
    }
  }

  async function handleConfirmProjectDrop() {
    if (!batch || !selectedProject || submitting) return;

    const targetRelDir = selectedProject.inboxDir ?? '';
    const trimmedNote = dropNote.trim();
    const shouldTriggerLead = askLeadBot && canAskLeadBot;
    const isAppendDaily = batch.files.length === 0 && appendDaily;
    const now = new Date();
    const yyyy = String(now.getFullYear());
    const mm = String(now.getMonth() + 1).padStart(2, '0');
    const dd = String(now.getDate()).padStart(2, '0');
    const hhmm = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
    // Expand the capture-time local calendar date honoring the project's configured dailyNote.pathTemplate
    // so offline shares queued before midnight never drift into tomorrow's daily note upon reconnect.
    const rawDailyTpl =
      selectedProject.dailyNotePathTemplate?.trim() || '01-Daily/{{YYYY}}/{{YYYY-MM}}/{{YYYY-MM-DD}}.md';
    const expandedDaily = rawDailyTpl
      .replace(/\{\{YYYY-MM-DD\}\}/g, `${yyyy}-${mm}-${dd}`)
      .replace(/\{\{date\}\}/g, `${yyyy}-${mm}-${dd}`)
      .replace(/\{\{YYYY-MM\}\}/g, `${yyyy}-${mm}`)
      .replace(/\{\{YYYY\}\}/g, yyyy)
      .replace(/\{\{MM\}\}/g, mm)
      .replace(/\{\{DD\}\}/g, dd)
      .replace(/^\/+/, '');
    const dailyRelPath = /\.(md|markdown|txt)$/i.test(expandedDaily) ? expandedDaily : `${expandedDaily}.md`;
    const appendBody = [trimmedNote, batch.text?.trim(), batch.url?.trim()].filter(Boolean).join('\n\n');

    if (!isOnline) {
      const queue = getSharedProjectOfflineQueue();
      const fence = resolveProjectCacheFence(activeHost?.hostId, effectiveAcl);
      if (!queue || !fence) {
        mobileToast.info(tMobile(language, 'mobile.projects.shareOfflineHint'));
        return;
      }
      setSubmitting(true);
      const entryKey = `share-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
      let didStageFiles = false;
      try {
        if (isAppendDaily) {
          await queue.enqueue({
            hostId: fence.hostId,
            principalId: fence.principalId,
            aclVersion: fence.aclVersion,
            projectId: selectedProject.id,
            projectName: selectedProject.name,
            kind: 'append_note',
            relPath: dailyRelPath,
            sectionHeading: `### ${hhmm}`,
            content: appendBody || previewText || trimmedNote,
          });
        } else {
          const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 16);
          const stagedFiles = await stageOfflineShareFilesToDocumentDir({
            hostId: fence.hostId,
            entryKey,
            files: batch.files,
          });
          didStageFiles = stagedFiles.length > 0;
          const doc =
            stagedFiles.length === 0
              ? buildSharedMarkdownDocument({ text: batch.text, url: batch.url, note: trimmedNote, stamp })
              : undefined;
          const combinedNote = [trimmedNote, previewText].filter(Boolean).join('\n\n').slice(0, 1000);
          await queue.enqueue({
            hostId: fence.hostId,
            principalId: fence.principalId,
            aclVersion: fence.aclVersion,
            projectId: selectedProject.id,
            projectName: selectedProject.name,
            kind: 'share_drop',
            parentRelDir: targetRelDir,
            ...(doc ? { fileName: doc.fileName, content: doc.content } : {}),
            ...(combinedNote ? { note: combinedNote } : {}),
            ...(stagedFiles.length > 0 ? { files: stagedFiles } : {}),
            askLeadBot: shouldTriggerLead,
            leadBotId: selectedProject.leadBotId,
          });
        }
        const removed = clearIncomingShareBatch(batch.id);
        await cleanupShareBatchFiles(removed);
        mobileToast.success(tMobile(language, 'mobile.projects.shareQueuedOffline'));
        if (router.canGoBack()) router.back();
        else router.replace(`/projects/${encodeURIComponent(selectedProject.id)}` as Href);
      } catch (err) {
        if (didStageFiles) {
          await rollbackStagedOfflineEntryDir(fence.hostId, entryKey);
        }
        mobileToast.error(err instanceof Error ? err.message : String(err));
      } finally {
        setSubmitting(false);
      }
      return;
    }

    setSubmitting(true);
    const controller = new AbortController();
    abortControllerRef.current = controller;

    try {
      if (isAppendDaily) {
        await appendProjectFile({
          projectId: selectedProject.id,
          relPath: dailyRelPath,
          sectionHeading: `### ${hhmm}`,
          content: appendBody || previewText || trimmedNote,
          createIfMissing: true,
          clientMutationId: `share-daily-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
        });
      } else if (batch.files.length === 0) {
        // Pure text/URL capture: zero transfer overhead via direct Markdown creation.
        const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 16);
        const doc = buildSharedMarkdownDocument({
          text: batch.text,
          url: batch.url,
          note: trimmedNote,
          stamp,
        });
        const created = await createProjectEntry({
          projectId: selectedProject.id,
          parentRelDir: targetRelDir,
          name: doc.fileName,
          kind: 'md',
          initialContent: doc.content,
        });
        if (shouldTriggerLead && created?.relPath) {
          try {
            const conv = await createBotConversation(selectedProject.leadBotId, undefined, {
              projectId: selectedProject.id,
            });
            if (conv?.id) {
              const prompt = trimmedNote
                ? `Saved \`${created.relPath}\` into this project.\n\nNote: ${trimmedNote}\n\nPlease review and summarize it.`
                : `Saved \`${created.relPath}\` into this project. Please review and summarize its key takeaways.`;
              await sendBotMessage(selectedProject.leadBotId, conv.id, prompt, undefined, undefined, undefined, [
                { kind: 'file', id: created.relPath, label: created.relPath.split('/').pop() ?? created.relPath },
              ]);
            }
          } catch {
            // File is already saved; best-effort lead BOT follow-up.
          }
        }
      } else {
        const total = batch.files.length;
        const combinedNote = [trimmedNote, previewText].filter(Boolean).join('\n\n').slice(0, 1000);
        for (let i = 0; i < total; i++) {
          const file = batch.files[i]!;
          setUploadProgress({ current: i + 1, total, percent: 0 });
          const bytes = await readLocalFileBytes(file.uri);
          const isLast = i === total - 1;
          await uploadProjectFile({
            projectId: selectedProject.id,
            name: file.name,
            mimeType: file.mimeType,
            bytes,
            targetRelDir,
            autoTriggerLeadBot: isLast && shouldTriggerLead,
            note: isLast && combinedNote ? combinedNote : undefined,
            signal: controller.signal,
            onProgress: ({ percent }) => {
              setUploadProgress({ current: i + 1, total, percent });
            },
          });
        }
      }

      const removed = clearIncomingShareBatch(batch.id);
      await cleanupShareBatchFiles(removed);
      const targetProjectId = selectedProject.id;
      const targetProjectName = selectedProject.name;
      mobileToast.success(tMobile(language, 'mobile.projects.savedToProject', { name: targetProjectName }), {
        action: {
          label: tMobile(language, 'mobile.projects.openProject'),
          onPress: () => router.push(`/projects/${encodeURIComponent(targetProjectId)}` as Href),
        },
      });
      if (router.canGoBack()) router.back();
      else router.replace(`/projects/${encodeURIComponent(targetProjectId)}` as Href);
    } catch (err) {
      const code = (err as { code?: string })?.code;
      if (code !== 'TRANSFER_CANCELLED') {
        mobileToast.error(formatRemoteErrorMessage(err, language));
      }
    } finally {
      abortControllerRef.current = null;
      setSubmitting(false);
      setUploadProgress(null);
    }
  }

  return (
    <SafeAreaView style={[styles.screen, { backgroundColor: theme.colors.background }]} testID="incomingShare.screen">
      <View style={[styles.header, { borderBottomColor: theme.colors.border }]}>
        <Pressable onPress={() => void handleCancel()} hitSlop={8} testID="incomingShare.cancel">
          <Reicon name="x" color={theme.colors.text} size={18} />
        </Pressable>
        <Text style={{ color: theme.colors.text, fontSize: 16, fontWeight: '600' }}>
          {tMobile(language, 'mobile.workspace.shareToBot')}
        </Text>
        <View style={{ width: 24 }} />
      </View>

      {!batch ? (
        <View style={styles.emptyWrap}>
          <Text style={{ color: theme.colors.muted, fontSize: 14 }}>
            {tMobile(language, 'mobile.workspace.noSharedContentWaiting')}
          </Text>
        </View>
      ) : (
        <ScrollView
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={[
            styles.content,
            {
              width: '100%',
              maxWidth: adaptive.isWide ? 600 : undefined,
              alignSelf: 'center',
              paddingHorizontal: adaptive.horizontalPadding,
            },
          ]}
        >
          <View
            style={[styles.previewCard, { backgroundColor: theme.colors.surfaceL2, borderColor: theme.colors.border }]}
            testID="incomingShare.preview"
          >
            {previewText ? (
              <Text style={{ color: theme.colors.text, fontSize: 14, lineHeight: 20 }} numberOfLines={4}>
                {previewText}
              </Text>
            ) : null}
            {batch.files.length > 0 ? (
              <View style={styles.fileChipRow}>
                {batch.files.map((file) => (
                  <View
                    key={file.id}
                    style={[styles.fileChip, { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border }]}
                  >
                    <Reicon
                      name={file.isImage ? 'image' : 'fileText'}
                      color={theme.colors.muted}
                      size={13}
                      boxSize={16}
                    />
                    <Text style={{ color: theme.colors.text, fontSize: 12.5, maxWidth: 200 }} numberOfLines={1}>
                      {file.name}
                    </Text>
                  </View>
                ))}
              </View>
            ) : null}
          </View>

          {!isOnline ? (
            <View style={[styles.offlineRail, { borderLeftColor: theme.colors.fieldBorder }]}>
              <Text style={{ color: theme.colors.muted, fontSize: 12.5 }}>
                {tMobile(language, 'mobile.projects.shareOfflineHint')}
              </Text>
            </View>
          ) : null}

          {selectedProject ? (
            <View
              style={[
                styles.dropConfirmCard,
                { backgroundColor: theme.colors.surfaceL3, borderColor: theme.colors.fieldBorder },
              ]}
              testID="incomingShare.projectConfirm"
            >
              <View style={styles.dropConfirmHeader}>
                <View style={{ flex: 1, minWidth: 0 }}>
                  <Text style={{ color: theme.colors.text, fontSize: 15, fontWeight: '600' }} numberOfLines={1}>
                    {selectedProject.name}
                  </Text>
                  <Text style={{ color: theme.colors.muted, fontSize: 12.5, marginTop: 2 }} numberOfLines={1}>
                    {formatDestinationLabel(selectedProject)}
                  </Text>
                </View>
                {!submitting ? (
                  <Pressable
                    onPress={() => setSelectedProjectId(null)}
                    style={[styles.changeBtn, { borderColor: theme.colors.border }]}
                  >
                    <Text style={{ color: theme.colors.textSecondary, fontSize: 12.5, fontWeight: '500' }}>
                      {tMobile(language, 'mobile.projects.shareChangeTarget')}
                    </Text>
                  </Pressable>
                ) : null}
              </View>

              <TextInput
                value={dropNote}
                onChangeText={setDropNote}
                editable={!submitting}
                placeholder={tMobile(language, 'mobile.projects.shareDropNotePlaceholder')}
                placeholderTextColor={theme.colors.muted}
                style={[
                  styles.noteInput,
                  {
                    backgroundColor: theme.colors.surfaceL2,
                    borderColor: theme.colors.fieldBorder,
                    color: theme.colors.text,
                  },
                ]}
              />

              {batch.files.length === 0 ? (
                <View style={styles.toggleRow}>
                  <Text style={{ color: theme.colors.textSecondary, fontSize: 13.5, flex: 1 }}>
                    {tMobile(language, 'mobile.projects.shareAppendDaily')}
                  </Text>
                  <Switch
                    value={appendDaily}
                    onValueChange={setAppendDaily}
                    disabled={submitting}
                    trackColor={{ false: theme.colors.border, true: theme.colors.accent }}
                  />
                </View>
              ) : null}

              {canAskLeadBot ? (
                <View style={styles.toggleRow}>
                  <Text style={{ color: theme.colors.textSecondary, fontSize: 13.5, flex: 1 }}>
                    {tMobile(language, 'mobile.projects.shareAskLeadBot')}
                  </Text>
                  <Switch
                    value={askLeadBot}
                    onValueChange={setAskLeadBot}
                    disabled={submitting}
                    trackColor={{ false: theme.colors.border, true: theme.colors.accent }}
                  />
                </View>
              ) : null}

              {uploadProgress ? (
                <View style={styles.progressWrap} testID="incomingShare.progress">
                  <Text style={{ color: theme.colors.muted, fontSize: 12 }}>
                    {tMobile(language, 'mobile.projects.shareSavingProgress', {
                      current: uploadProgress.current,
                      total: uploadProgress.total,
                      percent: uploadProgress.percent,
                    })}
                  </Text>
                  <View style={[styles.progressTrack, { backgroundColor: theme.colors.quiet }]}>
                    <View
                      style={[
                        styles.progressFill,
                        {
                          backgroundColor: theme.colors.accent,
                          width: `${Math.max(4, Math.min(100, uploadProgress.percent))}%`,
                        },
                      ]}
                    />
                  </View>
                </View>
              ) : null}

              <Pressable
                disabled={submitting}
                onPress={() => void handleConfirmProjectDrop()}
                style={[
                  styles.primaryCta,
                  {
                    backgroundColor: theme.colors.ctaNeutral,
                    opacity: submitting ? 0.5 : 1,
                  },
                ]}
                testID="incomingShare.confirmProjectDrop"
              >
                {submitting ? (
                  <ActivityIndicator size="small" color={theme.colors.onCtaNeutral} />
                ) : (
                  <Text style={{ color: theme.colors.onCtaNeutral, fontSize: 14, fontWeight: '600' }}>
                    {tMobile(language, 'mobile.projects.shareSaveToProject')}
                  </Text>
                )}
              </Pressable>
            </View>
          ) : (
            <>
              <TextInput
                value={query}
                onChangeText={setQuery}
                placeholder={
                  writableProjects.length > 0
                    ? tMobile(language, 'mobile.projects.shareSearchPlaceholder')
                    : tMobile(language, 'mobile.workspace.searchBot')
                }
                placeholderTextColor={theme.colors.muted}
                style={[
                  styles.searchInput,
                  {
                    backgroundColor: theme.colors.surface,
                    borderColor: theme.colors.fieldBorder,
                    color: theme.colors.text,
                  },
                ]}
              />

              {writableProjects.length > 0 ? (
                <View style={styles.sectionWrap}>
                  <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '600' }}>
                    {activeHost
                      ? `${activeHost.hostName} · ${tMobile(language, 'mobile.projects.shareSectionProjects')}`
                      : tMobile(language, 'mobile.projects.shareSectionProjects')}
                  </Text>
                  <View
                    style={[
                      styles.listCard,
                      { backgroundColor: theme.colors.surface, borderColor: theme.colors.border },
                    ]}
                  >
                    {filteredProjects.length === 0 ? (
                      <Text style={{ color: theme.colors.muted, fontSize: 13.5, padding: 16 }}>
                        {tMobile(language, 'mobile.projects.emptyTitle')}
                      </Text>
                    ) : (
                      filteredProjects.map((project, idx) => (
                        <Pressable
                          key={project.id}
                          onPress={() => setSelectedProjectId(project.id)}
                          style={[
                            styles.botRow,
                            {
                              borderTopWidth: idx === 0 ? 0 : StyleSheet.hairlineWidth,
                              borderTopColor: theme.colors.border,
                            },
                          ]}
                          testID={`incomingShare.project.${project.id}`}
                        >
                          <Reicon name="folder" color={theme.colors.accent} size={17} boxSize={22} />
                          <View style={{ flex: 1, minWidth: 0 }}>
                            <Text
                              style={{ color: theme.colors.text, fontSize: 15, fontWeight: '600' }}
                              numberOfLines={1}
                            >
                              {project.name}
                            </Text>
                            <Text style={{ color: theme.colors.muted, fontSize: 12, marginTop: 2 }} numberOfLines={1}>
                              {formatDestinationLabel(project)}
                            </Text>
                          </View>
                          <Reicon name="chevronRight" color={theme.colors.muted} size={15} boxSize={18} />
                        </Pressable>
                      ))
                    )}
                  </View>
                </View>
              ) : null}

              <View style={styles.sectionWrap}>
                <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '600' }}>
                  {activeHost
                    ? `${activeHost.hostName} · ${
                        writableProjects.length > 0
                          ? tMobile(language, 'mobile.projects.shareSectionBots')
                          : tMobile(language, 'mobile.workspace.chooseDestinationBot')
                      }`
                    : tMobile(language, 'mobile.workspace.pairAndConnectAMac')}
                </Text>

                <View
                  style={[styles.listCard, { backgroundColor: theme.colors.surface, borderColor: theme.colors.border }]}
                >
                  {filteredBots.length === 0 ? (
                    <Text style={{ color: theme.colors.muted, fontSize: 13.5, padding: 16 }}>
                      {tMobile(language, 'mobile.workspace.noWritableBotsAvailable')}
                    </Text>
                  ) : (
                    filteredBots.map((bot, idx) => (
                      <Pressable
                        key={bot.id}
                        onPress={() => handleSelectBot(bot.id)}
                        style={[
                          styles.botRow,
                          {
                            borderTopWidth: idx === 0 ? 0 : StyleSheet.hairlineWidth,
                            borderTopColor: theme.colors.border,
                          },
                        ]}
                        testID={`incomingShare.bot.${bot.id}`}
                      >
                        <View style={{ flex: 1, minWidth: 0 }}>
                          <Text style={{ color: theme.colors.text, fontSize: 15, fontWeight: '600' }} numberOfLines={1}>
                            {bot.name}
                          </Text>
                          {bot.workspaceLabel && bot.workspaceLabel !== bot.id ? (
                            <Text style={{ color: theme.colors.muted, fontSize: 12, marginTop: 2 }} numberOfLines={1}>
                              {bot.workspaceLabel}
                            </Text>
                          ) : null}
                        </View>
                        <Reicon name="chevronRight" color={theme.colors.muted} size={15} boxSize={18} />
                      </Pressable>
                    ))
                  )}
                </View>
              </View>
            </>
          )}
        </ScrollView>
      )}
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    paddingVertical: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  emptyWrap: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: 24 },
  content: { padding: 16, gap: 16 },
  sectionWrap: { gap: 8 },
  previewCard: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 14, padding: 14, gap: 10 },
  fileChipRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  fileChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 999,
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  offlineRail: {
    borderLeftWidth: 1.5,
    paddingLeft: 10,
    paddingVertical: 2,
  },
  dropConfirmCard: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 18,
    padding: 16,
    gap: 12,
  },
  dropConfirmHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  changeBtn: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 999,
    paddingHorizontal: 10,
    paddingVertical: 5,
  },
  noteInput: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 12,
    paddingHorizontal: 12,
    paddingVertical: 9,
    fontSize: 13.5,
  },
  toggleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
  },
  progressWrap: { gap: 6 },
  progressTrack: {
    height: 4,
    borderRadius: 999,
    overflow: 'hidden',
  },
  progressFill: {
    height: 4,
    borderRadius: 999,
  },
  primaryCta: {
    height: 42,
    borderRadius: 12,
    alignItems: 'center',
    justifyContent: 'center',
  },
  searchInput: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 999,
    paddingHorizontal: 14,
    paddingVertical: 10,
    fontSize: 14,
  },
  listCard: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 14, overflow: 'hidden' },
  botRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    paddingVertical: 14,
    gap: 12,
  },
});
