import {
  appendRemoteProjectFile,
  createRemoteProjectEntry,
  writeRemoteProjectFile,
  type MobileCapabilitiesCollection,
  type RemoteRpcClient,
} from './projectClient';
import type { ProjectOfflineFlushExecutor } from './projectOfflineQueue';

export function projectReplayExecutor(
  rpc: RemoteRpcClient,
  capabilities: MobileCapabilitiesCollection,
  upload: ProjectOfflineFlushExecutor,
): ProjectOfflineFlushExecutor {
  const caps = new Set(capabilities);
  return async (entry, checking, checkpoint) => {
    const { projectId, clientMutationId, relPath, content, fileName, parentRelDir, template } = entry;
    const receipts =
      caps.has('project-write-receipts-v1') &&
      template?.kind !== 'folder' &&
      !entry.files?.length &&
      (entry.kind !== 'append_note' || caps.has('projects-v5'));
    const uncertain = { ok: false, checking: true } as const;
    if (checking) {
      if (!receipts) return uncertain;
      const status = await rpc.invoke<{ state: string; relPath?: string; sha256?: string }>(
        'projects.operations.status',
        { projectId, clientMutationId },
      );
      if (status.state === 'committed' && status.relPath && status.sha256)
        return { ok: true, relPath: status.relPath, sha256: status.sha256 };
      if (status.state === 'conflict') return { ok: false, conflict: true, errorCode: 'FILE_CONFLICT' };
      return uncertain;
    }
    const mutation = receipts ? { clientMutationId } : {};
    const acknowledge = (result: { operationId?: string; relPath: string; sha256?: string }) => {
      if (!result?.relPath || (receipts && (result.operationId !== clientMutationId || !result.sha256)))
        return uncertain;
      return { ok: true, relPath: result.relPath, sha256: result.sha256 } as const;
    };
    if (entry.kind === 'create_note' && (fileName || template?.id)) {
      return acknowledge(
        await createRemoteProjectEntry(rpc, capabilities, {
          projectId,
          parentRelDir,
          name: fileName ?? '',
          kind: template?.kind ?? 'md',
          ...mutation,
          ...(template
            ? { templateId: template.id, templateVars: fileName ? { title: fileName } : undefined }
            : { initialContent: content ?? '' }),
        }),
      );
    }
    if (entry.kind === 'append_note' && relPath && content) {
      return acknowledge(
        await appendRemoteProjectFile(rpc, capabilities, {
          projectId,
          relPath,
          content,
          sectionHeading: entry.sectionHeading,
          createIfMissing: true,
          ...mutation,
        }),
      );
    }
    if (entry.kind === 'edit_file' && relPath && typeof content === 'string') {
      if (!entry.baseSha256) return { ok: false, conflict: true, errorCode: 'FILE_CONFLICT' };
      return acknowledge(
        await writeRemoteProjectFile(rpc, capabilities, {
          projectId,
          relPath,
          content,
          expectedSha256: entry.baseSha256,
          autoTouchFrontmatter: /\.(md|markdown)$/i.test(relPath),
          ...mutation,
        }),
      );
    }
    if (entry.kind === 'share_drop') return upload(entry, checking, checkpoint);
    return { ok: false, errorCode: 'INVALID_INPUT' };
  };
}
