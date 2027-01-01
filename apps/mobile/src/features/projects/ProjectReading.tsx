import {
  PROJECT_READING_CAPABILITY,
  type ProjectReadingState,
  type ProjectReadingChange,
  type ProjectReadingPosition,
} from '@tidehand/remote-protocol';
import { useEffect, useRef, useState } from 'react';
import { Alert, Pressable, Text, View } from 'react-native';
import { Reicon, type ReiconName } from '../../components/Reicon';
import { mobileToast } from '../../components/toast';
import { useRemoteActions } from '../../context/RemoteAppContext';
import { useHostSessionStore, useMobileLanguage, useRosterStore } from '../../stores/remoteStores';
import { useMobileTheme } from '../../theme/ThemeProvider';
import { tMobile } from '../../i18n';
import { loadMobileProjectDraft } from './editor/mobileDraftStore';
import type { MobileProjectFileReadResult } from './projectClient';
import { resolveProjectCacheFence, type ProjectCacheSecurityFence } from './projectOfflineCache';
import { getSharedProjectOfflineQueue } from './projectOfflineQueueRuntime';
import { offlineTarget } from './projectOfflineQueue';
import { canWriteOffline } from './projectWriteAccess';

export function ProjectReading({
  projectId,
  file,
  open,
  close,
  progress,
}: {
  projectId: string;
  file?: MobileProjectFileReadResult;
  open?: (params: { file: string; readingLine?: string; readingVersion?: string }) => void;
  close?: () => void;
  progress?: () => number;
}) {
  const host = useHostSessionStore((s) => s.activeHost?.hostId);
  const acl = useHostSessionStore((s) => s.effectiveAcl);
  const capable = useHostSessionStore(
    (s) => s.connectionState.kind === 'online' && s.hostCapabilities.has(PROJECT_READING_CAPABILITY),
  );
  const project = useRosterStore((s) => s.projects.find((p) => p.id === projectId));
  const fence = resolveProjectCacheFence(host, acl);
  return capable &&
    project &&
    !project.privacyIsolated &&
    !project.secondaryLock &&
    fence &&
    canWriteOffline(fence, projectId) ? (
    <ReadingActions
      key={JSON.stringify([fence, projectId])}
      projectId={projectId}
      fence={fence}
      file={file}
      open={open}
      close={close}
      progress={progress}
    />
  ) : null;
}

function ReadingActions({
  projectId,
  fence,
  file,
  open,
  close,
  progress,
}: Parameters<typeof ProjectReading>[0] & { fence: ProjectCacheSecurityFence }) {
  const {
    theme: { colors: c },
  } = useMobileTheme();
  const language = useMobileLanguage();
  const { projectReading } = useRemoteActions();
  const [state, setState] = useState<ProjectReadingState>();
  const [error, setError] = useState(false);
  const active = useRef(true);
  const busy = useRef(false);
  function allowed() {
    const project = useRosterStore.getState().projects.find((p) => p.id === projectId);
    return active.current && canWriteOffline(fence, projectId) && !project?.privacyIsolated && !project?.secondaryLock;
  }
  async function refresh(change?: ProjectReadingChange) {
    if (!allowed() || busy.current) return;
    busy.current = true;
    try {
      const data = await projectReading(projectId, change);
      if (!allowed()) return;
      setError(false);
      setState(data);
      if (change?.action === 'share') {
        close?.();
        mobileToast.success(tMobile(language, 'mobile.projects.handoffSent'));
      }
    } catch {
      if (allowed()) setError(true);
    } finally {
      busy.current = false;
    }
  }
  useEffect(() => {
    active.current = true;
    void refresh();
    return () => {
      active.current = false;
    };
  }, [projectId]);
  const share = () => {
    if (!file?.sha256 || !file.content) return;
    const line = 1 + Math.floor((file.content.split('\n').length - 1) * Math.max(0, Math.min(1, progress?.() ?? 0)));
    void refresh({ action: 'share', relPath: file.relPath, sha256: file.sha256, line });
  };
  const resume = async (p: ProjectReadingPosition) => {
    if (!allowed()) return;
    const draft = await loadMobileProjectDraft(fence.hostId, projectId, p.relPath);
    if (!allowed()) return;
    const pending = getSharedProjectOfflineQueue()
      ?.listForHost(fence.hostId)
      .some((e) => e.projectId === projectId && offlineTarget(e) === p.relPath);
    if (pending) {
      mobileToast.info(tMobile(language, 'mobile.projects.continueDraft'));
      return;
    }
    open?.({ file: p.relPath, ...(draft ? {} : { readingLine: String(p.line), readingVersion: p.sha256 }) });
  };
  const command = (label: string, action: () => void, icon: ReiconName = 'laptop', subtle?: string) => (
    <Pressable
      style={{
        flexDirection: 'row',
        alignItems: 'center',
        gap: 10,
        paddingHorizontal: 10,
        paddingVertical: 11,
        borderRadius: 10,
      }}
      accessibilityRole="button"
      onPress={action}
    >
      <Reicon name={icon} color={c.textSecondary} size={16} boxSize={20} />
      <View style={{ flex: 1, gap: 1 }}>
        <Text style={{ fontSize: 14.5, fontWeight: '500', color: c.text }}>{label}</Text>
        {subtle ? <Text style={{ fontSize: 11.5, color: c.muted }}>{subtle}</Text> : null}
      </View>
    </Pressable>
  );
  if (error)
    return command(
      tMobile(language, 'mobile.projects.handoffError') + ' · ' + tMobile(language, 'common.action.retry'),
      () => void refresh(),
      'alertCircle',
    );
  if (!state) return null;
  if (!state.enabled)
    return command(
      tMobile(language, 'mobile.projects.handoffOn'),
      () => void refresh({ action: 'enable' }),
      'laptop',
      tMobile(language, 'mobile.projects.handoffDesc'),
    );
  return (
    <View style={{ gap: 2 }}>
      {file?.sha256 && file.content ? command(tMobile(language, 'mobile.projects.handoffSend'), share, 'share') : null}
      {open
        ? state.positions.map((p) => (
            <View key={p.relPath} style={{ flexDirection: 'row', alignItems: 'center', gap: 6, paddingLeft: 10 }}>
              <Pressable
                accessibilityRole="button"
                onPress={() => void resume(p)}
                style={{ flex: 1, minHeight: 40, justifyContent: 'center' }}
              >
                <Text numberOfLines={2} style={{ color: c.text, fontSize: 13.5 }}>
                  {tMobile(language, 'mobile.projects.handoffContinue')} · {p.relPath}
                </Text>
              </Pressable>
              {command(
                tMobile(language, 'mobile.projects.handoffRemove'),
                () => void refresh({ action: 'forget', relPath: p.relPath }),
                'x',
              )}
            </View>
          ))
        : null}
      {command(
        tMobile(language, 'mobile.projects.handoffOff'),
        () =>
          Alert.alert(tMobile(language, 'mobile.projects.handoffConfirmOff'), undefined, [
            { text: tMobile(language, 'common.action.cancel'), style: 'cancel' },
            {
              text: tMobile(language, 'mobile.projects.handoffOff'),
              style: 'destructive',
              onPress: () => void refresh({ action: 'disable' }),
            },
          ]),
        'closeCircle',
      )}
    </View>
  );
}
