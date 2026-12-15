/**
 * Controlled cross-BOT file & deliverable artifact handoff.
 *
 * Outbound (`attachmentPaths`): validates caller-authorized files via
 * `resolveAuthorizedFileForExport`, re-checks via `O_RDONLY | O_NOFOLLOW`,
 * and stages read-only copies under the target BOT's attachment store for
 * native `inputRefs` / `attachment-views/` projection without loosening
 * BOT workspace isolation.
 *
 * Inbound (`artifacts`): idempotently mirrors child BOT `attach_file`
 * deliverables into caller-owned read-only views so the caller BOT can inspect
 * or forward them without direct access to the child BOT's workspace.
 */

import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { HostError, type AttachmentMeta, type Execution, type Item, type Store } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import type { PrincipalAclPolicy } from '../remote/acl';
import { queryMirroredAttachmentsForRun } from '../storage/indexed-queries';
import { resolveAuthorizedFileForExport } from './attach-file-tool';
import { MAX_ATTACHMENT_BYTES, type Attachments } from './attachments';
import type { ReadGrantRow } from './workspace/path-policy';

export const MAX_HANDOFF_FILES = 10;
export const MAX_HANDOFF_TOTAL_BYTES = 50 * 1024 * 1024; // 50 MiB
const MAX_SESSION_DELEGATION_ATTACHMENTS = 12;

export interface ValidatedHandoffFile {
  requestedPath: string;
  realPath: string;
  name: string;
  bytes: number;
}

export interface DelegationArtifactSummary {
  attachmentId: string;
  sourceAttachmentId: string;
  name: string;
  mimeType: string;
  bytes: number;
  kind: string;
  sha256: string;
  readablePath?: string;
}

/**
 * Validates all outbound `attachmentPaths` before prompting user approval so
 * invalid, sensitive, out-of-scope, or oversized files fail fast.
 */
export async function validateOutboundHandoffFiles(params: {
  store: Store;
  execution: Execution;
  activeGrants: readonly ReadGrantRow[];
  attachmentPaths: readonly string[];
  principalPolicy?: PrincipalAclPolicy;
  dataRoot?: string;
}): Promise<ValidatedHandoffFile[]> {
  const { store, execution, activeGrants, attachmentPaths, principalPolicy, dataRoot } = params;
  if (attachmentPaths.length === 0) return [];
  if (attachmentPaths.length > MAX_HANDOFF_FILES) {
    throw new HostError('TOO_MANY_ATTACHMENTS', { max: MAX_HANDOFF_FILES });
  }

  const seenRealPaths = new Set<string>();
  const validated: ValidatedHandoffFile[] = [];
  let totalBytes = 0;

  for (const rawPath of attachmentPaths) {
    const resolved = await resolveAuthorizedFileForExport(
      store,
      execution,
      activeGrants,
      rawPath,
      principalPolicy,
      dataRoot,
    );
    if (seenRealPaths.has(resolved.realPath)) continue;
    seenRealPaths.add(resolved.realPath);

    totalBytes += resolved.bytes;
    if (totalBytes > MAX_HANDOFF_TOTAL_BYTES) {
      throw new HostError('ATTACHMENT_TOO_LARGE', { maxBytes: MAX_HANDOFF_TOTAL_BYTES });
    }

    validated.push({
      requestedPath: rawPath,
      realPath: resolved.realPath,
      name: basename(resolved.realPath),
      bytes: resolved.bytes,
    });
  }

  return validated;
}

/**
 * Reads validated files with `O_NOFOLLOW` TOCTOU verification and stages them
 * as **unbound** target-BOT-owned attachments (without `sessionId`/`runId`) so
 * any mid-batch failure or downstream `runs.start` failure rolls back cleanly
 * via `removeUnboundAttachments`. Call `finalizeStagedHandoffFiles` after
 * `runs.start` succeeds to bind accepted attachments to the child run/session.
 */
export function stageOutboundHandoffFiles(params: {
  attachments: Attachments;
  files: readonly ValidatedHandoffFile[];
  targetBotId: string;
  callerBotName: string;
  principalId: string;
}): AttachmentMeta[] {
  const { attachments, files, targetBotId, callerBotName, principalId } = params;
  if (files.length === 0) return [];

  const targetOwner = { kind: 'bot' as const, id: targetBotId };
  const staged: AttachmentMeta[] = [];
  let totalBytes = 0;

  try {
    for (const file of files) {
      let fd: number | undefined;
      let bytes: Buffer;
      try {
        fd = openSync(file.realPath, constants.O_RDONLY | constants.O_NOFOLLOW);
        const info = fstatSync(fd);
        if (!info.isFile()) throw new HostError('RESOURCE_UNREADABLE');
        if (info.size === 0) throw new HostError('ATTACHMENT_EMPTY');
        if (info.size > MAX_ATTACHMENT_BYTES) {
          throw new HostError('ATTACHMENT_TOO_LARGE', { maxBytes: MAX_ATTACHMENT_BYTES });
        }
        totalBytes += info.size;
        if (totalBytes > MAX_HANDOFF_TOTAL_BYTES) {
          throw new HostError('ATTACHMENT_TOO_LARGE', { maxBytes: MAX_HANDOFF_TOTAL_BYTES });
        }
        bytes = readFileSync(fd);
      } catch (err) {
        if (err instanceof HostError) throw err;
        throw new HostError('RESOURCE_UNREADABLE');
      } finally {
        if (fd !== undefined) {
          try {
            closeSync(fd);
          } catch {
            /* ignore close error */
          }
        }
      }

      const meta = attachments.stageBytes(targetOwner, file.name, bytes, undefined, {
        uploadedByPrincipalId: principalId,
        origin: 'upload',
        caption: `Handed off by ${callerBotName}`.slice(0, 240),
      });
      staged.push(meta);
    }
    return staged;
  } catch (err) {
    cleanupUnboundHandoffFiles(attachments, targetBotId, staged);
    throw err;
  }
}

/** Removes unbound staged handoff attachments (records + blobs) on failure or replay. */
export function cleanupUnboundHandoffFiles(
  attachments: Attachments,
  targetBotId: string,
  staged: readonly AttachmentMeta[],
): void {
  if (staged.length === 0) return;
  try {
    attachments.removeUnboundAttachments(
      { kind: 'bot', id: targetBotId },
      staged.map((item) => item.id),
    );
  } catch {
    /* ignore cleanup failure */
  }
}

/**
 * Second phase of outbound file handoff: binds staged attachments adopted by
 * `childRunInputRefs` to `(sessionId, childRunId)` and immediately purges any
 * un-adopted attachments (e.g., on idempotent `requestId` replays).
 */
export function finalizeStagedHandoffFiles(params: {
  attachments: Attachments;
  targetBotId: string;
  staged: readonly AttachmentMeta[];
  acceptedInputRefs?: readonly string[];
  sessionId: string;
  childRunId: string;
}): void {
  const { attachments, targetBotId, staged, acceptedInputRefs, sessionId, childRunId } = params;
  if (staged.length === 0) return;
  const accepted = new Set(acceptedInputRefs ?? []);
  const unused: AttachmentMeta[] = [];
  for (const meta of staged) {
    if (accepted.has(meta.id)) {
      attachments.updateMetadata(meta.id, { sessionId, runId: childRunId });
    } else {
      unused.push(meta);
    }
  }
  if (unused.length > 0) {
    cleanupUnboundHandoffFiles(attachments, targetBotId, unused);
  }
}

/**
 * Idempotently mirrors `attach_file` deliverables produced by a settled child
 * run into caller-owned read-only attachments and materializes their
 * `attachment-views/` paths when host attachment paths are permitted.
 */
export function mirrorChildDeliverablesToCaller(params: {
  store: Store;
  attachments?: Attachments;
  childRunId: string;
  callerBotId: string;
  callerSessionId?: string;
  principalId: string;
  allowHostAttachmentPaths: boolean;
}): { artifacts: DelegationArtifactSummary[]; mirroredMetas: AttachmentMeta[] } {
  const { store, attachments, childRunId, callerBotId, callerSessionId, principalId, allowHostAttachmentPaths } =
    params;
  if (!attachments) return { artifacts: [], mirroredMetas: [] };

  const childMessage = store.get<Item & { attachments?: AttachmentMeta[] }>(STORE_TABLES.messages, `run:${childRunId}`);
  const childRunRecord = store.get<Item & { result?: { deliverableAttachments?: AttachmentMeta[] } }>(
    STORE_TABLES.runs,
    childRunId,
  );
  const deliverables = Array.isArray(childMessage?.attachments)
    ? childMessage.attachments
    : Array.isArray(childRunRecord?.result?.deliverableAttachments)
      ? childRunRecord.result.deliverableAttachments
      : [];
  if (deliverables.length === 0) return { artifacts: [], mirroredMetas: [] };

  const callerOwner = { kind: 'bot' as const, id: callerBotId };
  const existingMirrors = queryMirroredAttachmentsForRun<AttachmentMeta>(store, callerBotId, childRunId).filter(
    (row) => typeof row.originalAttachmentId === 'string',
  );
  const existingBySourceId = new Map(existingMirrors.map((row) => [row.originalAttachmentId!, row]));

  const artifacts: DelegationArtifactSummary[] = [];
  const mirroredMetas: AttachmentMeta[] = [];

  for (const childAtt of deliverables.slice(0, MAX_HANDOFF_FILES)) {
    if (!childAtt?.id || childAtt.dangerous === true) continue;
    try {
      let mirrored = existingBySourceId.get(childAtt.id);
      if (!mirrored) {
        const bytes = attachments.readBlob(childAtt);
        mirrored = attachments.stageBytes(callerOwner, childAtt.name, bytes, childAtt.mimeType, {
          ...(callerSessionId ? { sessionId: callerSessionId } : {}),
          runId: childRunId,
          originalAttachmentId: childAtt.id,
          uploadedByPrincipalId: principalId,
          origin: 'deliverable',
          caption: childAtt.caption ?? 'Deliverable from delegated BOT',
        });
        existingBySourceId.set(childAtt.id, mirrored);
      }

      let readablePath: string | undefined;
      if (allowHostAttachmentPaths) {
        try {
          const resolved = attachments.readAttachmentFilePath(callerOwner, mirrored.id);
          if (resolved.path?.includes('attachment-views')) {
            readablePath = resolved.path;
          }
        } catch {
          readablePath = undefined;
        }
      }

      mirroredMetas.push(mirrored);
      artifacts.push({
        attachmentId: mirrored.id,
        sourceAttachmentId: childAtt.id,
        name: mirrored.name,
        mimeType: mirrored.mimeType,
        bytes: mirrored.bytes,
        kind: mirrored.kind,
        sha256: mirrored.sha256,
        ...(readablePath ? { readablePath } : {}),
      });
    } catch {
      // Skip corrupted or unavailable deliverable without failing delegation settlement.
    }
  }

  return { artifacts, mirroredMetas };
}

/**
 * Registers newly mirrored read-only artifact paths on the active execution's
 * `runReadFilePaths` so `read_file` / `read_image` / `run_shell` can inspect
 * them immediately within the same turn.
 */
export function appendRunReadFilePaths(execution: Execution, artifacts: readonly DelegationArtifactSummary[]): void {
  const newPaths = artifacts
    .map((item) => item.readablePath)
    .filter((p): p is string => typeof p === 'string' && p.length > 0);
  if (newPaths.length === 0) return;
  const existing = Array.isArray(execution.prepared.metadata?.runReadFilePaths)
    ? (execution.prepared.metadata.runReadFilePaths as string[]).filter((p): p is string => typeof p === 'string')
    : [];
  const merged = [...new Set([...existing, ...newPaths])];
  execution.prepared.metadata = {
    ...execution.prepared.metadata,
    runReadFilePaths: merged,
  };
}

/**
 * Records mirrored deliverable attachment IDs on the caller's session record
 * (capped at 12 newest) so synchronous `delegate_to_bot` artifacts remain
 * readable in subsequent turns of the same owner conversation.
 */
export function recordSessionDelegationAttachments(
  store: Store,
  callerBotId: string,
  callerSessionId: string | undefined,
  mirroredMetas: readonly AttachmentMeta[],
): void {
  if (!callerSessionId || mirroredMetas.length === 0) return;
  const session = store.get<Item & { botId?: string; delegationAttachmentIds?: string[] }>(
    STORE_TABLES.bot_sessions,
    callerSessionId,
  );
  if (!session || session.botId !== callerBotId) return;
  const existing = Array.isArray(session.delegationAttachmentIds)
    ? session.delegationAttachmentIds.filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    : [];
  const nextIds = [...new Set([...mirroredMetas.map((m) => m.id), ...existing])].slice(
    0,
    MAX_SESSION_DELEGATION_ATTACHMENTS,
  );
  store.put(STORE_TABLES.bot_sessions, {
    ...session,
    delegationAttachmentIds: nextIds,
  });
}

/**
 * Appends prior session message attachments and mirrored synchronous delegation
 * attachment IDs into `targetIds` without duplicates, capped at `maxCount`.
 */
export function collectSessionAttachmentIds(
  messages: ReadonlyArray<{
    attachments?: ReadonlyArray<{ id?: string }>;
    uiBlocks?: ReadonlyArray<unknown>;
  }>,
  delegationAttachmentIds: readonly string[] | undefined,
  targetIds: string[],
  maxCount = 24,
): void {
  const seen = new Set(targetIds.map((id) => id.trim()));
  const pushId = (id: unknown): boolean => {
    if (typeof id === 'string') {
      const normalized = id.trim();
      if (normalized && !seen.has(normalized)) {
        seen.add(normalized);
        targetIds.push(normalized);
        return targetIds.length >= maxCount;
      }
    }
    return false;
  };
  for (let i = messages.length - 1; i >= 0 && targetIds.length < maxCount; i--) {
    const msgAtts = messages[i]?.attachments;
    if (msgAtts?.length) {
      for (const att of msgAtts) {
        if (pushId(att?.id)) return;
      }
    }
    const uiBlocks = messages[i]?.uiBlocks;
    if (uiBlocks?.length) {
      for (const block of uiBlocks) {
        if (!block || typeof block !== 'object') continue;
        const att = (block as { attachment?: { id?: unknown; dangerous?: unknown } }).attachment;
        if (att?.dangerous === true) continue;
        if (pushId(att?.id)) return;
      }
    }
  }
  if (!Array.isArray(delegationAttachmentIds)) return;
  for (const attId of delegationAttachmentIds) {
    if (targetIds.length >= maxCount) return;
    if (pushId(attId)) return;
  }
}
