import type { EffectiveAclView } from '@tidehand/remote-protocol';
import { readLocalFileBytes } from '../media/nativeFileIo';
import type { MobileProjectSummary } from '../projects/projectClient';
import { resolveProjectCacheFence } from '../projects/projectOfflineCache';
import {
  getSharedProjectOfflineQueue,
  rollbackStagedOfflineEntryDir,
  stageOfflineShareFilesToDocumentDir,
} from '../projects/projectOfflineQueueRuntime';
import { resolveQuickCaptureDailyNoteRelPath } from '../projects/quick-capture/quickCaptureActions';
import { formatIncomingShareText, type IncomingShareBatch } from './incomingShareStore';

export function buildSharedMarkdownDocument(params: { text?: string; url?: string; note?: string; stamp: string }): {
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

export interface ProjectShareDropRemoteActions {
  createProjectEntry: (input: {
    projectId: string;
    parentRelDir: string;
    name: string;
    kind: 'md';
    initialContent: string;
  }) => Promise<{ relPath?: string } | null | undefined>;
  appendProjectFile: (input: {
    projectId: string;
    relPath: string;
    sectionHeading: string;
    content: string;
    createIfMissing: boolean;
    clientMutationId: string;
  }) => Promise<unknown>;
  uploadProjectFile: (input: {
    projectId: string;
    name: string;
    mimeType: string;
    bytes: Uint8Array;
    targetRelDir: string;
    autoTriggerLeadBot: boolean;
    note?: string;
    signal: AbortSignal;
    onProgress: (progress: { percent: number }) => void;
  }) => Promise<unknown>;
  createBotConversation: (
    botId: string,
    title?: string,
    options?: { projectId?: string },
  ) => Promise<{ id?: string } | null | undefined>;
  sendBotMessage: (
    botId: string,
    conversationId: string,
    text: string,
    attachments?: undefined,
    replyTo?: undefined,
    location?: undefined,
    contextRefs?: Array<{ kind: 'file'; id: string; label: string }>,
  ) => Promise<unknown>;
}

export type ProjectShareDropOutcome = 'saved' | 'queued_offline' | 'offline_unavailable';

/**
 * Executes a direct incoming share drop into a writable Project (either online over
 * E2EE chunked RPC or offline via the encrypted project offline queue).
 */
export async function executeIncomingShareProjectDrop(params: {
  batch: IncomingShareBatch;
  project: MobileProjectSummary;
  dropNote: string;
  appendDaily: boolean;
  askLeadBot: boolean;
  canAskLeadBot: boolean;
  isOnline: boolean;
  hostId?: string;
  effectiveAcl: EffectiveAclView | null;
  actions: ProjectShareDropRemoteActions;
  signal: AbortSignal;
  onProgress: (progress: { current: number; total: number; percent: number }) => void;
}): Promise<ProjectShareDropOutcome> {
  const { batch, project, isOnline, hostId, effectiveAcl, actions, signal, onProgress } = params;
  const targetRelDir = project.inboxDir ?? '';
  const trimmedNote = params.dropNote.trim();
  const previewText = formatIncomingShareText(batch);
  const isAppendDaily = batch.files.length === 0 && project.dailyNoteEnabled !== false && params.appendDaily;
  const shouldTriggerLead = !isAppendDaily && params.askLeadBot && params.canAskLeadBot;
  const now = new Date();
  const hhmm = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
  const dailyRelPath = resolveQuickCaptureDailyNoteRelPath(now, project.dailyNotePathTemplate);
  const appendBody = [trimmedNote, previewText].filter(Boolean).join('\n\n');

  if (!isOnline) {
    const queue = getSharedProjectOfflineQueue();
    const fence = resolveProjectCacheFence(hostId, effectiveAcl);
    if (!queue || !fence) {
      return 'offline_unavailable';
    }
    const entryKey = `share-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    let didStageFiles = false;
    try {
      if (isAppendDaily) {
        await queue.enqueue({
          hostId: fence.hostId,
          principalId: fence.principalId,
          aclVersion: fence.aclVersion,
          projectId: project.id,
          projectName: project.name,
          kind: 'append_note',
          relPath: dailyRelPath,
          sectionHeading: `### ${hhmm}`,
          content: appendBody || trimmedNote,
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
          projectId: project.id,
          projectName: project.name,
          kind: 'share_drop',
          parentRelDir: targetRelDir,
          ...(doc ? { fileName: doc.fileName, content: doc.content } : {}),
          ...(combinedNote ? { note: combinedNote } : {}),
          ...(stagedFiles.length > 0 ? { files: stagedFiles } : {}),
          askLeadBot: shouldTriggerLead,
          leadBotId: project.leadBotId,
        });
      }
      return 'queued_offline';
    } catch (err) {
      if (didStageFiles) {
        await rollbackStagedOfflineEntryDir(fence.hostId, entryKey);
      }
      throw err;
    }
  }

  if (isAppendDaily) {
    await actions.appendProjectFile({
      projectId: project.id,
      relPath: dailyRelPath,
      sectionHeading: `### ${hhmm}`,
      content: appendBody || trimmedNote,
      createIfMissing: true,
      clientMutationId: `share-daily-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    });
    return 'saved';
  }

  if (batch.files.length === 0) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 16);
    const doc = buildSharedMarkdownDocument({
      text: batch.text,
      url: batch.url,
      note: trimmedNote,
      stamp,
    });
    const created = await actions.createProjectEntry({
      projectId: project.id,
      parentRelDir: targetRelDir,
      name: doc.fileName,
      kind: 'md',
      initialContent: doc.content,
    });
    if (shouldTriggerLead && created?.relPath) {
      try {
        const conv = await actions.createBotConversation(project.leadBotId, undefined, {
          projectId: project.id,
        });
        if (conv?.id) {
          const prompt = trimmedNote
            ? `Saved \`${created.relPath}\` into this project.\n\nNote: ${trimmedNote}\n\nPlease review and summarize it.`
            : `Saved \`${created.relPath}\` into this project. Please review and summarize its key takeaways.`;
          await actions.sendBotMessage(project.leadBotId, conv.id, prompt, undefined, undefined, undefined, [
            { kind: 'file', id: created.relPath, label: created.relPath.split('/').pop() ?? created.relPath },
          ]);
        }
      } catch {
        // File is already saved; best-effort lead BOT follow-up.
      }
    }
    return 'saved';
  }

  const total = batch.files.length;
  const combinedNote = [trimmedNote, previewText].filter(Boolean).join('\n\n').slice(0, 1000);
  for (let i = 0; i < total; i++) {
    const file = batch.files[i]!;
    onProgress({ current: i + 1, total, percent: 0 });
    const bytes = await readLocalFileBytes(file.uri);
    const isLast = i === total - 1;
    await actions.uploadProjectFile({
      projectId: project.id,
      name: file.name,
      mimeType: file.mimeType,
      bytes,
      targetRelDir,
      autoTriggerLeadBot: isLast && shouldTriggerLead,
      note: isLast && combinedNote ? combinedNote : undefined,
      signal,
      onProgress: ({ percent }) => {
        onProgress({ current: i + 1, total, percent });
      },
    });
  }
  return 'saved';
}
