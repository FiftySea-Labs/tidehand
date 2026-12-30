import { useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Alert, AppState, Pressable, Share, Text, View } from 'react-native';
import { mobileToast } from '../../../components/toast';
import { useRemoteActions } from '../../../context/RemoteAppContext';
import { tMobile } from '../../../i18n';
import { useHostSessionStore, useMobileLanguage, useRosterStore } from '../../../stores/remoteStores';
import { useMobileTheme } from '../../../theme/ThemeProvider';
import { shareFileSafely } from '../../media/safeSharing';
import { resolveProjectCacheFence, type ProjectCacheSecurityFence } from '../projectOfflineCache';
import { isVisibleProjectWrite, type ProjectOfflineQueueEntry } from '../projectOfflineQueue';
import { getSharedProjectOfflineQueue } from '../projectOfflineQueueRuntime';
import { useProjectSecondaryLock, isMobileProjectUnlocked } from '../useProjectSecondaryLock';
import type { MobileProjectSummary } from '../projectClient';
import { listQuickCaptureWritableProjects } from './quickCaptureActions';

const statusKeys = {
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
  if (!foreground) return null;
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
  const { flushOfflineProjectWrites } = useRemoteActions();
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
      setInaccessible(queue.inaccessibleIds(fence, canManage));
    };
    const unsubscribe = queue.subscribe(sync);
    if (allowed())
      void queue
        .loadHost(fence.hostId)
        .then(sync)
        .catch(() => {
          if (allowed()) mobileToast.error(tMobile(language, 'mobile.projects.outboxSaveError'));
        });
    return () => {
      mounted.current = false;
      unsubscribe();
    };
  }, [fence, language, projectId, queue]);
  if (!queue || (!items.length && !inaccessible.length)) return null;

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
        await Share.share({ message: item.content || item.note || '' });
      }
    } catch {
      mobileToast.error(tMobile(language, 'mobile.projects.outboxSaveError'));
    } finally {
      busy.current = false;
    }
  }

  return (
    <View style={{ gap: 8 }}>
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
      {items.length > 0 && (
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded }}
          onPress={() => setExpanded(!expanded)}
          style={{ minHeight: 36, justifyContent: 'center' }}
        >
          <Text style={{ color: c.accent }}>
            {tMobile(language, 'mobile.projects.outboxCount', { count: items.length })}
          </Text>
        </Pressable>
      )}
      {expanded &&
        items.map((item) => (
          <View key={item.id} style={{ gap: 5, paddingLeft: 10, borderLeftWidth: 2, borderLeftColor: c.fieldBorder }}>
            <Text style={{ color: c.text }}>{item.relPath || item.fileName || item.files?.[0]?.name}</Text>
            <Text style={{ color: c.textSecondary }}>
              {tMobile(language, statusKeys[item.status])}
              {item.lastErrorCode ? ' · ' + item.lastErrorCode : ''}
            </Text>
            {item.content || item.note ? (
              <Text selectable style={{ color: c.text }}>
                {item.content || item.note}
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
                  {online || item.status !== 'queued_offline' ? (
                    <Pressable
                      accessibilityRole="button"
                      style={{ paddingVertical: 8 }}
                      onPress={() => void act(item, 'retry')}
                    >
                      <Text style={{ color: c.accent }}>{tMobile(language, 'common.action.retry')}</Text>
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
                    <Text style={{ color: c.dangerFg }}>{tMobile(language, 'mobile.projects.outboxRemove')}</Text>
                  </Pressable>
                </View>
              </>
            )}
          </View>
        ))}
    </View>
  );
}
