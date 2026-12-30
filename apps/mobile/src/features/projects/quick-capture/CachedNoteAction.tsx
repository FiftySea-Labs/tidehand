import { useState } from 'react';
import { Pressable, Text } from 'react-native';
import { useHostSessionStore, useMobileLanguage } from '../../../stores/remoteStores';
import { useMobileTheme } from '../../../theme/ThemeProvider';
import { tMobile } from '../../../i18n';
import { resolveProjectCacheFence } from '../projectOfflineCache';
import { getSharedProjectOfflineQueue } from '../projectOfflineQueueRuntime';
import { isVisibleProjectWrite, offlineTarget, type ProjectOfflineQueueEntry } from '../projectOfflineQueue';
import { canWriteOffline } from '../projectWriteAccess';
import { ProjectDraftEditor, type NewDraft } from './ProjectDraftEditor';
import type { MobileProjectFileReadResult } from '../projectClient';
import { mobileToast } from '../../../components/toast';

export function CachedNoteAction({
  hostId,
  projectId,
  file,
}: {
  hostId: string;
  projectId: string;
  file: MobileProjectFileReadResult;
}) {
  const acl = useHostSessionStore((s) => s.effectiveAcl);
  const active = useHostSessionStore((s) => s.activeHost?.hostId);
  const language = useMobileLanguage();
  const {
    theme: { colors: c },
  } = useMobileTheme();
  const [draft, setDraft] = useState<NewDraft | ProjectOfflineQueueEntry>();
  const fence = resolveProjectCacheFence(hostId, acl);
  const queue = getSharedProjectOfflineQueue();
  if (!queue || !fence || active !== hostId || !canWriteOffline(fence, projectId) || typeof file.content !== 'string')
    return null;
  async function open() {
    if (!fence || !queue || !canWriteOffline(fence, projectId)) return;
    try {
      const rows = await queue.loadHost(hostId);
      if (!canWriteOffline(fence, projectId)) return;
      const existing = rows.find(
        (e) =>
          e.kind === 'edit_file' && isVisibleProjectWrite(e, fence, projectId) && offlineTarget(e) === file.relPath,
      );
      setDraft(
        existing ?? {
          ...fence,
          projectId,
          relPath: file.relPath,
          fileName: file.name,
          parentRelDir: file.relPath.split('/').slice(0, -1).join('/'),
          content: file.content,
          baseSha256: file.sha256,
        },
      );
    } catch {
      mobileToast.error(tMobile(language, 'mobile.projects.outboxSaveError'));
    }
  }
  return (
    <>
      <Pressable accessibilityRole="button" onPress={() => void open()}>
        <Text style={{ color: c.accent }}>{tMobile(language, 'mobile.projects.continueDraft')}</Text>
      </Pressable>
      {draft && canWriteOffline(draft, projectId) ? (
        <ProjectDraftEditor draft={draft} onClose={() => setDraft(undefined)} />
      ) : null}
    </>
  );
}
