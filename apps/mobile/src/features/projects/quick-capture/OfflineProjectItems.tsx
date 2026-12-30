import { useEffect, useRef, useState } from 'react';
import { Alert, Pressable, Share, Text, View } from 'react-native';
import { mobileToast } from '../../../components/toast';
import { useRemoteActions } from '../../../context/RemoteAppContext';
import { tMobile } from '../../../i18n';
import { useHostSessionStore, useMobileLanguage } from '../../../stores/remoteStores';
import { useMobileTheme } from '../../../theme/ThemeProvider';
import { shareFileSafely } from '../../media/safeSharing';
import { resolveProjectCacheFence, type ProjectCacheSecurityFence } from '../projectOfflineCache';
import { isVisibleProjectWrite, type ProjectOfflineQueueEntry } from '../projectOfflineQueue';
import { getSharedProjectOfflineQueue } from '../projectOfflineQueueRuntime';

const statusKeys = {
  queued_offline: 'mobile.projects.outboxQueued',
  syncing: 'mobile.projects.outboxSyncing',
  conflict: 'mobile.projects.outboxConflict',
  failed: 'mobile.projects.outboxFailed',
} as const;

export function OfflineProjectItems(props: { fence: ProjectCacheSecurityFence; projectId: string; online: boolean }) {
  const { fence, projectId, online } = props;
  const queue = getSharedProjectOfflineQueue();
  const { flushOfflineProjectWrites } = useRemoteActions();
  const language = useMobileLanguage();
  const { theme } = useMobileTheme();
  const c = theme.colors;
  const [expanded, setExpanded] = useState(false);
  const [items, setItems] = useState<ProjectOfflineQueueEntry[]>([]);
  const mounted = useRef(false);
  const busy = useRef(false);
  useEffect(() => {
    if (!queue) return;
    mounted.current = true;
    const sync = () =>
      setItems(queue.listForHost(fence.hostId).filter((e) => isVisibleProjectWrite(e, fence, projectId)));
    const unsubscribe = queue.subscribe(sync);
    void queue
      .loadHost(fence.hostId)
      .then(() => {
        if (mounted.current) sync();
      })
      .catch(() => {
        if (mounted.current) mobileToast.error(tMobile(language, 'mobile.projects.outboxSaveError'));
      });
    return () => {
      mounted.current = false;
      unsubscribe();
    };
  }, [fence, language, projectId, queue]);
  if (!queue || !items.length) return null;

  async function act(item: ProjectOfflineQueueEntry, action: 'remove' | 'retry' | 'share', fileIndex?: number) {
    if (!mounted.current || !queue || busy.current) return;
    const state = useHostSessionStore.getState();
    const current = resolveProjectCacheFence(state.activeHost?.hostId, state.effectiveAcl);
    if (
      !current ||
      !isVisibleProjectWrite(item, current, projectId) ||
      !queue.listForHost(fence.hostId).includes(item) ||
      item.status === 'syncing'
    )
      return;
    busy.current = true;
    try {
      if (action === 'remove') {
        await queue.removeEntry(item.hostId, item.id);
      } else if (action === 'retry') {
        if ((await queue.retryEntry(item.hostId, item.id)) && online) {
          await flushOfflineProjectWrites(item.hostId);
        }
      } else if (fileIndex !== undefined) {
        const file = item.files?.[fileIndex];
        if (file && !(await shareFileSafely(file.persistedUri, { mimeType: file.mimeType })).ok) {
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
