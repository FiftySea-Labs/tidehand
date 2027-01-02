import { ProjectReading } from '../ProjectReading';
import { useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Alert, AppState, Pressable, Share, Text, View, ScrollView } from 'react-native';
import { SafeModal } from '../../../components/SafeModal';
import { mobileToast } from '../../../components/toast';
import { useRemoteActions } from '../../../context/RemoteAppContext';
import { tMobile, type MobileStaticCatalogKey } from '../../../i18n';
import { useHostSessionStore, useChatStore, useMobileLanguage, useRosterStore } from '../../../stores/remoteStores';
import { useMobileTheme } from '../../../theme/ThemeProvider';
import { shareFileSafely } from '../../media/safeSharing';
import { resolveProjectCacheFence, type ProjectCacheSecurityFence } from '../projectOfflineCache';
import { useRouter, type Href } from 'expo-router';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useAppLockLocked } from '../../../components/AppLockGate';
import { ProjectDraftEditor } from './ProjectDraftEditor';
import {
  canRetryProjectWrite,
  offlineTarget,
  type RecentProjectFile,
  isVisibleProjectWrite,
  type ProjectOfflineQueueEntry,
} from '../projectOfflineQueue';
import { getSharedProjectOfflineQueue } from '../projectOfflineQueueRuntime';
import { useProjectSecondaryLock, isMobileProjectUnlocked } from '../useProjectSecondaryLock';
import type { MobileProjectSummary } from '../projectClient';
import { listQuickCaptureWritableProjects } from './quickCaptureActions';

const statusKeys = {
  paused: 'mobile.projects.localPaused',
  checking: 'mobile.projects.checking',
  queued_offline: 'mobile.projects.outboxQueued',
  syncing: 'mobile.projects.outboxSyncing',
  conflict: 'mobile.projects.outboxConflict',
  failed: 'mobile.projects.outboxFailed',
} as const;

function subscribeForeground(refresh: () => void) {
  const subscription = AppState.addEventListener('change', refresh);
  return () => subscription.remove();
}

const inForeground = () => AppState.currentState !== 'background';

interface OfflineItemsProps {
  fence: ProjectCacheSecurityFence;
  project: MobileProjectSummary;
  online: boolean;
  compact?: boolean;
  grouped?: boolean;
  attention?: boolean;
  onClose?: () => void;
}

export function ProjectSyncAction(props: {
  fence: ProjectCacheSecurityFence | null;
  project: MobileProjectSummary | null;
  online: boolean;
}) {
  return props.fence && props.project ? (
    <OfflineProjectItems
      compact
      key={JSON.stringify([props.fence, props.project.id])}
      fence={props.fence}
      project={props.project}
      online={props.online}
    />
  ) : null;
}

export function OfflineProjectItems(props: OfflineItemsProps) {
  const { project } = props;
  const language = useMobileLanguage();
  const { theme } = useMobileTheme();
  const foreground = useSyncExternalStore(subscribeForeground, inForeground);
  const lock = useProjectSecondaryLock({
    projectId: project.id,
    enabled: project.secondaryLock === true,
    promptMessage: tMobile(language, 'mobile.projects.secondaryLockPrompt', { name: project.name }),
    cancelLabel: tMobile(language, 'common.action.cancel'),
  });
  const appLocked = useAppLockLocked();
  const acl = useHostSessionStore((s) => s.effectiveAcl);
  if (!foreground || appLocked || !listQuickCaptureWritableProjects([project], acl).length) return null;
  if (lock.locked) {
    return (
      <Pressable
        accessibilityRole="button"
        disabled={lock.authenticating}
        onPress={() => void lock.unlock()}
        style={{ paddingVertical: 8 }}
      >
        <Text style={{ color: theme.colors.accent }}>
          {tMobile(language, 'mobile.projects.secondaryLockUnlockBtn')}
        </Text>
        {lock.errorMessage ? <Text style={{ color: theme.colors.dangerFg }}>{lock.errorMessage}</Text> : null}
      </Pressable>
    );
  }
  return <UnlockedItems key={lock.revision} {...props} isCurrent={lock.isCurrent} />;
}

function canManage(projectId: string) {
  const project = useRosterStore.getState().projects.find((p) => p.id === projectId);
  return !project?.secondaryLock || isMobileProjectUnlocked(projectId);
}

function UnlockedItems(props: OfflineItemsProps & { isCurrent: () => boolean }) {
  const {
    fence,
    project: { id: projectId },
    online,
  } = props;
  const queue = getSharedProjectOfflineQueue();
  const router = useRouter();
  const { flushOfflineProjectWrites, retryOutboxMessage } = useRemoteActions();
  const supportsReceipts = useHostSessionStore((s) => s.hostCapabilities.has('project-write-receipts-v1'));
  const conversations = useChatStore((s) => s.conversationsByBot);
  const messages = useChatStore((s) => s.messagesBySession);
  const chats = Object.values(conversations)
    .flat()
    .filter((s) => s.projectId === projectId && (!s.ownerPrincipalId || s.ownerPrincipalId === fence.principalId))
    .flatMap((s) =>
      (messages[s.id] ?? [])
        .filter((m) => m.outboxEntryId)
        .map((m) => ({ session: s.id, status: m.outboxStatus, id: m.outboxEntryId! })),
    );
  const [editor, setEditor] = useState<ProjectOfflineQueueEntry>();
  const [recent, setRecent] = useState<RecentProjectFile[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [failed, setFailed] = useState(false);

  const language = useMobileLanguage();
  const { theme } = useMobileTheme();
  const c = theme.colors;
  const [expanded, setExpanded] = useState(false);
  const [items, setItems] = useState<ProjectOfflineQueueEntry[]>([]);
  const [inaccessible, setInaccessible] = useState<string[]>([]);
  const mounted = useRef(false);
  const busy = useRef(false);
  function allowed() {
    if (!mounted.current || !inForeground() || !props.isCurrent()) return false;
    const state = useHostSessionStore.getState();
    const current = resolveProjectCacheFence(state.activeHost?.hostId, state.effectiveAcl);
    return (
      current?.hostId === fence.hostId &&
      current.principalId === fence.principalId &&
      current.aclVersion === fence.aclVersion &&
      canManage(projectId) &&
      listQuickCaptureWritableProjects(useRosterStore.getState().projects, state.effectiveAcl).some(
        (p) => p.id === projectId,
      )
    );
  }
  useLayoutEffect(() => {
    if (!queue) return;
    mounted.current = true;
    const sync = () => {
      if (!allowed()) return;
      setItems(queue.listForHost(fence.hostId).filter((e) => isVisibleProjectWrite(e, fence, projectId)));
      setInaccessible(queue.inaccessibleIds(fence, (id) => canManage(id) && (!props.grouped || id === projectId)));
      setRecent(queue.listRecent(fence, projectId));
      setLoaded(true);
      setFailed(false);
    };
    const unsubscribe = queue.subscribe(sync);
    if (allowed())
      void queue
        .loadHost(fence.hostId)
        .then(sync)
        .catch(() => {
          if (allowed()) setFailed(true);
          if (allowed()) mobileToast.error(tMobile(language, 'mobile.projects.outboxSaveError'));
        });
    return () => {
      mounted.current = false;
      unsubscribe();
    };
  }, [fence, language, projectId, queue]);
  if (!queue) return null;
  const label = (key: MobileStaticCatalogKey) => tMobile(language, key);
  const visible = props.attention ? items.filter((e) => ['conflict', 'failed', 'checking'].includes(e.status)) : items;
  const waiting = props.attention ? chats.filter((e) => e.status === 'failed') : chats;
  const retryable = visible.filter(canRetryProjectWrite);
  const files = recent.filter((r) => !items.some((i) => offlineTarget(i) === r.relPath));
  if (props.attention && !visible.length && !inaccessible.length && !waiting.length) return null;
  const open = (params: { file?: string; sessionId?: string }) => {
    if (!allowed()) return;
    setExpanded(false);
    props.onClose?.();
    router.push({ pathname: '/projects/[projectId]', params: { projectId, ...params } } as Href);
  };
  const run = async (action: () => Promise<unknown>) => {
    if (!allowed() || busy.current) return;
    busy.current = true;
    try {
      await action();
    } catch {
      if (allowed()) mobileToast.error(label('mobile.projects.outboxSaveError'));
    } finally {
      busy.current = false;
    }
  };
  const history = (action: { remove?: string; enabled?: boolean }) =>
    run(() => queue.history(fence, projectId, action, allowed));
  const retryAll = () =>
    run(async () => {
      for (const entry of retryable) {
        await queue.retryEntry(
          fence.hostId,
          entry.id,
          () => allowed() && queue.listForHost(fence.hostId).includes(entry) && canRetryProjectWrite(entry),
        );
      }
      if (allowed() && online) await flushOfflineProjectWrites(fence.hostId);
    });
  const command = (name: string, action: () => void) => (
    <Pressable accessibilityRole="button" style={{ minHeight: 44, justifyContent: 'center' }} onPress={action}>
      <Text style={{ color: c.textSecondary }}>{name}</Text>
    </Pressable>
  );

  async function cleanup() {
    if (!allowed() || !queue || busy.current) return;
    busy.current = true;
    try {
      await queue.removeInaccessible(fence, inaccessible, (id) => allowed() && canManage(id));
    } catch {
      if (allowed()) mobileToast.error(tMobile(language, 'mobile.projects.outboxSaveError'));
    } finally {
      busy.current = false;
    }
  }

  async function act(item: ProjectOfflineQueueEntry, action: 'remove' | 'retry' | 'share', fileIndex?: number) {
    if (!queue || busy.current) return;
    const canAct = () =>
      allowed() &&
      isVisibleProjectWrite(item, fence, projectId) &&
      queue.listForHost(fence.hostId).includes(item) &&
      item.status !== 'syncing';
    if (!canAct()) return;
    busy.current = true;
    try {
      if (action === 'remove') {
        await queue.removeEntry(item.hostId, item.id, canAct);
      } else if (action === 'retry') {
        if (item.status === 'checking') {
          if (!supportsReceipts || item.files?.length || item.template?.kind === 'folder') {
            if (item.files?.length || item.template?.kind === 'folder') open({});
            else open({ file: offlineTarget(item) });
          } else if (online && allowed()) await flushOfflineProjectWrites(item.hostId);
          return;
        }
        if (item.status === 'paused' && item.template) {
          if (!online) return;
          await queue.revise(item, { submitTemplate: true }, canAct);
          if (allowed()) await flushOfflineProjectWrites(item.hostId);
          return;
        }
        if ((await queue.retryEntry(item.hostId, item.id, canAct)) && online && allowed()) {
          await flushOfflineProjectWrites(item.hostId);
        }
      } else if (fileIndex !== undefined) {
        const file = item.files?.[fileIndex];
        if (
          file &&
          !(await shareFileSafely(file.persistedUri, { mimeType: file.mimeType, canShare: canAct })).ok &&
          canAct()
        ) {
          mobileToast.error(tMobile(language, 'mobile.projects.outboxSaveError'));
        }
      } else {
        await Share.share({ message: item.pendingContent ?? item.content ?? item.note ?? '' });
      }
    } catch {
      mobileToast.error(tMobile(language, 'mobile.projects.outboxSaveError'));
    } finally {
      busy.current = false;
    }
  }

  const contents = (
    <View style={{ gap: 8 }}>
      {props.grouped ? (
        <Text style={{ fontSize: 17, fontWeight: '600', color: c.text }}>{props.project.name}</Text>
      ) : null}
      {!loaded && failed ? <Text style={{ color: c.dangerFg }}>{label('mobile.projects.outboxSaveError')}</Text> : null}
      {loaded && !visible.length && !waiting.length && !files.length && !inaccessible.length ? (
        <Text style={{ color: c.muted }}>{label('mobile.projects.noPending')}</Text>
      ) : null}
      {retryable.length > 1 && online ? command(label('mobile.projects.retryFailed'), retryAll) : null}
      {waiting.length ? (
        <Text style={{ fontWeight: '600', color: c.text }}>{label('mobile.projects.pendingChats')}</Text>
      ) : null}
      {waiting.map((chat) => (
        <View key={chat.id} style={{ flexDirection: 'row', gap: 16 }}>
          {command(
            label(
              chat.status === 'failed'
                ? 'mobile.projects.outboxFailed'
                : chat.status === 'sending'
                  ? 'mobile.projects.outboxSyncing'
                  : 'mobile.projects.outboxQueued',
            ),
            () => open({ sessionId: chat.session }),
          )}
          {chat.status === 'failed' && online
            ? command(label('common.action.retry'), () => void run(() => retryOutboxMessage(chat.id)))
            : null}
        </View>
      ))}
      {inaccessible.length > 0 && (
        <Pressable
          accessibilityRole="button"
          style={{ paddingVertical: 8 }}
          onPress={() =>
            Alert.alert(tMobile(language, 'mobile.projects.outboxCleanConfirm'), undefined, [
              { text: tMobile(language, 'mobile.projects.cancel'), style: 'cancel' },
              {
                text: tMobile(language, 'mobile.projects.outboxClean'),
                style: 'destructive',
                onPress: () => void cleanup(),
              },
            ])
          }
        >
          <Text style={{ color: c.dangerFg }}>{tMobile(language, 'mobile.projects.outboxClean')}</Text>
        </Pressable>
      )}
      {visible.length ? (
        <Text style={{ fontWeight: '600', color: c.text }}>{label('mobile.projects.pendingFiles')}</Text>
      ) : null}
      {visible.map((item) => (
        <View key={item.id} style={{ gap: 5, paddingLeft: 10, borderLeftWidth: 2, borderLeftColor: c.fieldBorder }}>
          <Text style={{ color: c.text }}>{offlineTarget(item)}</Text>
          <Text style={{ color: c.textSecondary }}>
            {item.lastErrorCode === 'FILE_ALREADY_EXISTS'
              ? label('mobile.projects.syncNameTaken')
              : tMobile(language, statusKeys[item.status])}
            {item.files?.length ? ' · ' + (item.uploadedPaths?.length ?? 0) + '/' + item.files.length : null}
          </Text>
          <View style={{ flexDirection: 'row', gap: 18, flexWrap: 'wrap' }}>
            {!item.files?.length &&
            !item.template &&
            ['create_note', 'edit_file', 'append_note'].includes(item.kind) &&
            !(item.kind === 'append_note' && ['syncing', 'checking'].includes(item.status))
              ? command(
                  label(
                    item.status === 'conflict' || item.status === 'checking'
                      ? 'mobile.projects.compareAndSave'
                      : 'mobile.projects.continueDraft',
                  ),
                  () => {
                    if (allowed()) setEditor(item);
                  },
                )
              : null}
            {item.status === 'queued_offline'
              ? command(
                  label('mobile.projects.pause'),
                  () => void run(() => queue.revise(item, { pause: true }, allowed)),
                )
              : null}
          </View>
          {item.template ? (
            <Text style={{ color: c.muted }}>
              {item.template.id ?? item.template.kind} · {label('mobile.projects.templateLocal')}
            </Text>
          ) : null}
          {item.status !== 'syncing' && (
            <>
              {item.files?.map((file, index) => (
                <Pressable
                  key={file.id}
                  accessibilityRole="button"
                  style={{ paddingVertical: 8 }}
                  onPress={() => void act(item, 'share', index)}
                >
                  <Text style={{ color: c.accent }}>
                    {tMobile(language, 'mobile.projects.outboxShare')} · {file.name}
                  </Text>
                </Pressable>
              ))}
              <View style={{ flexDirection: 'row', columnGap: 16, flexWrap: 'wrap' }}>
                {item.content || item.note ? (
                  <Pressable
                    accessibilityRole="button"
                    style={{ paddingVertical: 8 }}
                    onPress={() => void act(item, 'share')}
                  >
                    <Text style={{ color: c.accent }}>{tMobile(language, 'mobile.projects.outboxShare')}</Text>
                  </Pressable>
                ) : null}
                {(online &&
                  (canRetryProjectWrite(item) || item.status === 'checking' || item.status === 'queued_offline')) ||
                (item.status === 'paused' && (!item.template || online)) ? (
                  <Pressable
                    accessibilityRole="button"
                    style={{ paddingVertical: 8 }}
                    onPress={() =>
                      item.template && item.status !== 'checking'
                        ? Alert.alert(offlineTarget(item), item.template.id ?? item.template.kind, [
                            { text: label('mobile.projects.cancel'), style: 'cancel' },
                            { text: label('mobile.projects.submitTemplate'), onPress: () => void act(item, 'retry') },
                          ])
                        : void act(item, 'retry')
                    }
                  >
                    <Text style={{ color: c.accent }}>
                      {label(
                        item.template && item.status !== 'checking'
                          ? 'mobile.projects.submitTemplate'
                          : item.status === 'paused'
                            ? 'mobile.projects.resume'
                            : item.status === 'checking'
                              ? 'mobile.projects.checkReceipt'
                              : 'common.action.retry',
                      )}
                    </Text>
                  </Pressable>
                ) : null}
                <Pressable
                  accessibilityRole="button"
                  style={{ paddingVertical: 8 }}
                  onPress={() =>
                    Alert.alert(tMobile(language, 'mobile.projects.outboxRemoveConfirm'), undefined, [
                      { text: tMobile(language, 'mobile.projects.cancel'), style: 'cancel' },
                      {
                        text: tMobile(language, 'mobile.projects.outboxRemove'),
                        style: 'destructive',
                        onPress: () => void act(item, 'remove'),
                      },
                    ])
                  }
                >
                  <Text style={{ color: c.dangerFg }}>
                    {label(
                      item.status === 'checking' ? 'mobile.projects.confirmChecked' : 'mobile.projects.outboxRemove',
                    )}
                  </Text>
                </Pressable>
              </View>
            </>
          )}
        </View>
      ))}
      {!props.attention && loaded ? (
        <View style={{ gap: 8 }}>
          <Text style={{ fontWeight: '600', color: c.text }}>{label('mobile.projects.recentWork')}</Text>
          <ProjectReading projectId={projectId} open={open} />
          {files.map((file) => (
            <View key={file.relPath} style={{ flexDirection: 'row', gap: 12, alignItems: 'center' }}>
              <Pressable style={{ flex: 1 }} onPress={() => open({ file: file.relPath })}>
                <Text style={{ color: c.text }} numberOfLines={2}>
                  {file.relPath}
                </Text>
              </Pressable>
              {command(label('mobile.projects.forget'), () => void history({ remove: file.relPath }))}
            </View>
          ))}
          <View style={{ flexDirection: 'row', gap: 16, flexWrap: 'wrap' }}>
            {recent.length
              ? command(label('mobile.projects.clearRecent'), () =>
                  Alert.alert(label('mobile.projects.recentConfirmClear'), undefined, [
                    { text: label('common.action.cancel'), style: 'cancel' },
                    {
                      text: label('mobile.projects.clearRecent'),
                      style: 'destructive',
                      onPress: () => void history({}),
                    },
                  ]),
                )
              : null}
            {command(
              label(
                queue.historyEnabled(fence, projectId) ? 'mobile.projects.stopHistory' : 'mobile.projects.startHistory',
              ),
              () => void history({ enabled: !queue.historyEnabled(fence, projectId) }),
            )}
          </View>
        </View>
      ) : null}
      {editor && (items.some((e) => e.id === editor.id) || queue.hasSettled(editor)) ? (
        <ProjectDraftEditor draft={editor} guard={allowed} onClose={() => setEditor(undefined)} />
      ) : null}
    </View>
  );
  if (props.grouped) return contents;
  return (
    <View style={props.compact ? undefined : { paddingHorizontal: 16 }}>
      {props.compact ? (
        <Pressable
          testID="project.sync"
          accessibilityRole="button"
          accessibilityLabel={label('mobile.projects.syncManagement') + (items.length ? ' ' + items.length : '')}
          onPress={() => setExpanded(true)}
          style={{ minWidth: 44, minHeight: 44, alignItems: 'center', justifyContent: 'center' }}
        >
          <Text style={{ color: items.length ? c.accent : c.textSecondary, fontSize: 13, fontWeight: '600' }}>
            {label('mobile.projects.syncShort')}
          </Text>
          {!!items.length && (
            <Text style={{ position: 'absolute', right: 0, top: 0, color: c.accent, fontWeight: '600', fontSize: 11 }}>
              {items.length}
            </Text>
          )}
        </Pressable>
      ) : (
        command(
          label('mobile.projects.syncManagement') +
            (items.length ? ' · ' + tMobile(language, 'mobile.projects.outboxCount', { count: items.length }) : ''),
          () => setExpanded(true),
        )
      )}
      <SafeModal
        visible={expanded}
        onRequestClose={() => setExpanded(false)}
        animationType="slide"
        presentationStyle="pageSheet"
      >
        <SafeAreaView style={{ flex: 1, backgroundColor: c.surface, padding: 20 }}>
          <View
            style={{
              flexDirection: 'row',
              width: '100%',
              maxWidth: 640,
              alignSelf: 'center',
              alignItems: 'center',
              justifyContent: 'space-between',
            }}
          >
            <Text style={{ color: c.text, fontSize: 20, fontWeight: '600' }}>
              {label('mobile.projects.syncManagement')}
            </Text>
            {command(label('common.action.back'), () => setExpanded(false))}
          </View>
          <ScrollView
            keyboardShouldPersistTaps="handled"
            contentContainerStyle={{ paddingVertical: 16, width: '100%', maxWidth: 640, alignSelf: 'center' }}
          >
            {contents}
          </ScrollView>
        </SafeAreaView>
      </SafeModal>
    </View>
  );
}
