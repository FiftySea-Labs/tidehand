import { writeFile } from 'node:fs/promises';
import { basename } from 'node:path';
import type { MentionCandidate } from '@tidehand/composer-kit';
import {
  ATTACHMENT_PREVIEW_CAPABILITY,
  RemoteProtocolError,
  resolveScheduleAutoSessionTitle,
  SCHEDULE_AUTO_SESSION_CAPABILITY,
  VIDEO_PREVIEW_CAPABILITY,
  WORKSPACE_PREVIEW_CAPABILITY,
} from '@tidehand/remote-protocol';
import { MAX_ATTACHMENT_BYTES } from '../../shared/attachments';
import type { Data, HostResponse, ObjectRef } from '../../shared/host';
import { classifyAttachment } from '../domains/attachments';
import { resolvePreviewMimeType } from '../domains/file-preview';
import { isInlinePlayableVideo } from '../domains/file-preview';
import { isVideoMimeOrExt } from '../platform/video-transcoder';
import { DESKTOP_REMOTE_CAPABILITIES, DESKTOP_REMOTE_CAPABILITY_LIST } from '../remote-client/capabilities';
import type { DesktopRemoteClientPool } from '../remote-client/pool';
import {
  downloadArtifactFromRemoteHost,
  downloadAttachmentFromRemoteHost,
  downloadProjectFileFromRemoteHost,
  downloadWorkspaceFileFromRemoteHost,
} from '../remote-client/transfers';
import { MAX_PDF_DEEP_READ_BYTES } from '../domains/pdf-extract';
import { registerPreviewBuffer } from './preview-protocol';
import {
  handleRemoteArtifactSandboxRegisterProjectFile,
  handleRemoteArtifactSandboxRegisterWorkspaceFile,
} from './remote-html-sandbox-bridge';

export { DESKTOP_REMOTE_CAPABILITIES, DESKTOP_REMOTE_CAPABILITY_LIST };

const BRIDGED_REMOTE_ACTIONS: ReadonlySet<string> = new Set([
  'attachments.read',
  'attachments.export',
  'library.preview',
  'library.revealOrOpen',
  'previewProtocol.registerProjectFile',
  'previewProtocol.registerWorkspaceFile',
  'artifactSandbox.registerProjectFile',
  'artifactSandbox.registerWorkspaceFile',
  'bots.save',
  'bots.archive',
  'bots.restore',
  'bots.deletePreview',
  'bots.delete',
  'flows.save',
  'flows.archive',
  'flows.restore',
  'flows.delete',
  'schedules.save',
  'schedules.delete',
  'workspace.readFile',
  'workspace.previewFile',
]);

export function isDesktopRemoteBridgedAction(action: string): boolean {
  return BRIDGED_REMOTE_ACTIONS.has(action);
}

export interface RemoteActionBridgeDeps {
  remoteClients: DesktopRemoteClientPool;
  pickSaveFile?: (defaultName: string) => Promise<string | undefined>;
  mapError: (error: unknown) => HostResponse;
}

function tryParseOwner(input: Data): ObjectRef | undefined {
  if (input.owner && typeof input.owner === 'object' && !Array.isArray(input.owner)) {
    const raw = input.owner as Data;
    if ((raw.kind === 'bot' || raw.kind === 'flow') && typeof raw.id === 'string' && raw.id.trim()) {
      return { kind: raw.kind, id: raw.id.trim() };
    }
  }
  if (typeof input.botId === 'string' && input.botId.trim()) {
    return { kind: 'bot', id: input.botId.trim() };
  }
  if (typeof input.flowId === 'string' && input.flowId.trim()) {
    return { kind: 'flow', id: input.flowId.trim() };
  }
  return undefined;
}

function stripRemoteForbiddenFields(input: Data, fields: readonly string[]): Data {
  const out: Data = {};
  const blocked = new Set(fields);
  for (const [key, value] of Object.entries(input)) {
    if (blocked.has(key)) continue;
    out[key] = value;
  }
  return out;
}

/**
 * Translates desktop-renderer IPC actions whose local names differ from the
 * remote protocol (`remote.*`) or that require client-side E2EE chunk downloads.
 *
 * Returns `undefined` when `action` does not require bridge translation so the
 * caller can continue with standard allowlist + remote RPC forwarding.
 */
/**
 * Builds a unified desktop preview response (`text`, `image`/`pdf` dataUrl, or
 * inline playable `video` previewUrl) from a remotely downloaded file buffer.
 */
export function buildRemoteDownloadedFilePreview(params: {
  id: string;
  downloaded: { name: string; mimeType: string; bytes: Buffer; sha256: string };
  metaExtra: Record<string, unknown>;
}): { ok: true; value: Record<string, unknown> } {
  const { downloaded } = params;
  const { kind, mimeType, dangerous } = classifyAttachment(downloaded.name, downloaded.mimeType);
  const meta = {
    id: params.id,
    ...params.metaExtra,
    name: downloaded.name,
    mimeType,
    bytes: downloaded.bytes.byteLength,
    kind,
    ...(dangerous ? { dangerous: true } : {}),
    sha256: downloaded.sha256,
    createdAt: Date.now(),
  };
  const maxTextPreview = 128_000;
  const maxBinaryPreview = 15 * 1024 * 1024;
  if (kind === 'text') {
    return {
      ok: true,
      value: {
        meta,
        text: downloaded.bytes.subarray(0, maxTextPreview).toString('utf8'),
        truncated: downloaded.bytes.byteLength > maxTextPreview,
      },
    };
  }
  if ((kind === 'image' || kind === 'pdf') && downloaded.bytes.byteLength <= maxBinaryPreview) {
    const base64 = downloaded.bytes.toString('base64');
    return {
      ok: true,
      value: {
        meta,
        base64,
        dataUrl: `data:${mimeType};base64,${base64}`,
      },
    };
  }
  if (isInlinePlayableVideo(downloaded.name, mimeType) && downloaded.bytes.byteLength <= MAX_ATTACHMENT_BYTES) {
    try {
      const registered = registerPreviewBuffer({
        bytes: downloaded.bytes,
        name: downloaded.name,
        mimeType,
      });
      return {
        ok: true,
        value: {
          meta,
          previewKind: 'video',
          previewUrl: registered.url,
        },
      };
    } catch {
      // Unsupported container MIME falls back cleanly to generic file metadata.
    }
  }
  return { ok: true, value: { meta } };
}

export async function tryHandleDesktopRemoteBridgeAction(
  activeHostId: string,
  action: string,
  input: Data,
  deps: RemoteActionBridgeDeps,
): Promise<HostResponse | undefined> {
  const { remoteClients, pickSaveFile, mapError } = deps;

  if (action === 'attachments.read') {
    const session = remoteClients.getSession(activeHostId);
    if (!session) return { ok: false, error: { code: 'HOST_OFFLINE', details: { hostId: activeHostId } } };
    const attachmentId = typeof input.attachmentId === 'string' ? input.attachmentId.trim() : '';
    if (!attachmentId) return { ok: false, error: { code: 'INVALID_INPUT', details: { field: 'attachmentId' } } };
    const owner = tryParseOwner(input);
    const wantsPreview = input.variant === 'preview';
    if (wantsPreview && session.rpc.hasNegotiatedCapability?.(ATTACHMENT_PREVIEW_CAPABILITY)) {
      try {
        const previewRes = await session.rpc.invoke<{
          name: string;
          mimeType: string;
          bytes: number;
          originalBytes: number;
          width?: number;
          height?: number;
          originalWidth?: number;
          originalHeight?: number;
          preview: boolean;
          fullAvailable: boolean;
          base64?: string;
        }>('remote.attachmentPreview', {
          kind: 'attachment',
          attachmentId,
          ...(owner ? { owner } : {}),
          ...(typeof input.maxEdge === 'number' ? { maxEdge: input.maxEdge } : {}),
        });
        if (previewRes?.base64) {
          const { kind, mimeType, dangerous } = classifyAttachment(previewRes.name, previewRes.mimeType);
          const meta = {
            id: attachmentId,
            botId: owner?.kind === 'bot' ? owner.id : '',
            ...(owner ? { owner } : {}),
            name: previewRes.name,
            mimeType,
            bytes: previewRes.originalBytes || previewRes.bytes,
            kind,
            ...(previewRes.originalWidth ? { width: previewRes.originalWidth } : {}),
            ...(previewRes.originalHeight ? { height: previewRes.originalHeight } : {}),
            ...(dangerous ? { dangerous: true } : {}),
            sha256: '',
            createdAt: Date.now(),
          };
          return {
            ok: true,
            value: {
              meta,
              base64: previewRes.base64,
              dataUrl: `data:${previewRes.mimeType || mimeType};base64,${previewRes.base64}`,
              preview: previewRes.preview,
              fullAvailable: previewRes.fullAvailable,
            },
          };
        }
      } catch {
        // Fall through cleanly to byte-exact chunked original download.
      }
    }
    try {
      const downloaded = await downloadAttachmentFromRemoteHost(session.rpc, {
        attachmentId,
        owner,
        transport: session.route,
      });
      return buildRemoteDownloadedFilePreview({
        id: attachmentId,
        downloaded,
        metaExtra: {
          botId: owner?.kind === 'bot' ? owner.id : '',
          ...(owner ? { owner } : {}),
        },
      });
    } catch (error) {
      return mapError(error);
    }
  }

  if (action === 'attachments.export') {
    const session = remoteClients.getSession(activeHostId);
    if (!session) return { ok: false, error: { code: 'HOST_OFFLINE', details: { hostId: activeHostId } } };
    if (!pickSaveFile) return { ok: false, error: { code: 'ACTION_UNSUPPORTED' } };
    const attachmentId = typeof input.attachmentId === 'string' ? input.attachmentId.trim() : '';
    if (!attachmentId) return { ok: false, error: { code: 'INVALID_INPUT', details: { field: 'attachmentId' } } };
    const owner = tryParseOwner(input);
    try {
      const downloaded = await downloadAttachmentFromRemoteHost(session.rpc, {
        attachmentId,
        owner,
        transport: session.route,
      });
      const safeName = downloaded.name.replace(/[/\\\0]/g, '_') || 'attachment';
      const outputPath = await pickSaveFile(safeName);
      if (!outputPath) return { ok: true, value: false };
      await writeFile(outputPath, downloaded.bytes, { mode: 0o600 });
      return { ok: true, value: true };
    } catch (error) {
      return mapError(error);
    }
  }

  if (action === 'library.preview') {
    const session = remoteClients.getSession(activeHostId);
    if (!session) return { ok: false, error: { code: 'HOST_OFFLINE', details: { hostId: activeHostId } } };
    try {
      const preview = (await remoteClients.invokeHost(activeHostId, 'library.preview', input)) as {
        item?: {
          id?: string;
          name?: string;
          entryKind?: string;
          mimeType?: string;
          provenance?: { runId?: string };
        };
        previewKind?: string;
        dataUrl?: string;
        reason?: string;
      };
      const itemId =
        typeof preview?.item?.id === 'string'
          ? preview.item.id
          : typeof input.itemId === 'string'
            ? input.itemId.trim()
            : '';
      if (
        preview &&
        input.thumbnail === true &&
        !preview.dataUrl &&
        isVideoMimeOrExt(preview.item?.mimeType, preview.item?.name) &&
        session.rpc.hasNegotiatedCapability?.(ATTACHMENT_PREVIEW_CAPABILITY) &&
        session.rpc.hasNegotiatedCapability?.(VIDEO_PREVIEW_CAPABILITY) &&
        (itemId.startsWith('att:') || (itemId.startsWith('art:') && preview.item?.provenance?.runId))
      ) {
        try {
          const previewReq = itemId.startsWith('att:')
            ? { kind: 'attachment', attachmentId: itemId.slice(4), maxEdge: 512 }
            : { kind: 'artifact', runId: preview.item!.provenance!.runId, artifactId: itemId.slice(4), maxEdge: 512 };
          const poster = await session.rpc.invoke<{
            mimeType: string;
            base64?: string;
            preview: boolean;
          }>('remote.attachmentPreview', previewReq);
          if (poster?.base64) {
            const { reason: _dropReason, ...rest } = preview;
            return {
              ok: true,
              value: {
                ...rest,
                previewKind: 'image',
                dataUrl: `data:${poster.mimeType || 'image/jpeg'};base64,${poster.base64}`,
                preview: poster.preview,
              },
            };
          }
        } catch {
          // Keep original video fallback card.
        }
      }
      if (
        preview &&
        preview.reason === 'TRANSFER_REQUIRED' &&
        !preview.dataUrl &&
        (preview.previewKind === 'image' || preview.previewKind === 'pdf' || preview.previewKind === 'video')
      ) {
        if (
          preview.previewKind === 'image' &&
          session.rpc.hasNegotiatedCapability?.(ATTACHMENT_PREVIEW_CAPABILITY) &&
          (itemId.startsWith('att:') || (itemId.startsWith('art:') && preview.item?.provenance?.runId))
        ) {
          try {
            const maxEdge = input.thumbnail === true ? 512 : 1024;
            const previewReq = itemId.startsWith('att:')
              ? { kind: 'attachment', attachmentId: itemId.slice(4), maxEdge }
              : { kind: 'artifact', runId: preview.item!.provenance!.runId, artifactId: itemId.slice(4), maxEdge };
            const fastPreview = await session.rpc.invoke<{
              mimeType: string;
              base64?: string;
              preview: boolean;
            }>('remote.attachmentPreview', previewReq);
            if (fastPreview?.base64) {
              const { reason: _dropReason, ...rest } = preview;
              return {
                ok: true,
                value: {
                  ...rest,
                  dataUrl: `data:${fastPreview.mimeType || 'image/jpeg'};base64,${fastPreview.base64}`,
                  preview: fastPreview.preview,
                },
              };
            }
          } catch {
            // Fall through to full chunked transfer below.
          }
        }
        let downloadedBytes: Buffer | undefined;
        let downloadedMime: string | undefined;
        if (itemId.startsWith('att:')) {
          const dl = await downloadAttachmentFromRemoteHost(session.rpc, {
            attachmentId: itemId.slice(4),
            transport: session.route,
          });
          downloadedBytes = dl.bytes;
          downloadedMime = dl.mimeType;
        } else if (itemId.startsWith('art:') && preview.item?.provenance?.runId) {
          const dl = await downloadArtifactFromRemoteHost(session.rpc, {
            runId: preview.item.provenance.runId,
            artifactId: itemId.slice(4),
            transport: session.route,
          });
          downloadedBytes = dl.bytes;
        }
        if (preview.previewKind === 'video') {
          if (downloadedBytes && downloadedBytes.byteLength <= MAX_ATTACHMENT_BYTES) {
            const resolvedName = preview.item?.name || 'video.mp4';
            const resolvedMime = classifyAttachment(resolvedName, downloadedMime || preview.item?.mimeType).mimeType;
            if (isInlinePlayableVideo(resolvedName, resolvedMime)) {
              try {
                const registered = registerPreviewBuffer({
                  bytes: downloadedBytes,
                  name: resolvedName,
                  mimeType: resolvedMime,
                });
                const { reason: _dropReason, ...rest } = preview;
                return {
                  ok: true,
                  value: {
                    ...rest,
                    previewKind: 'video',
                    previewUrl: registered.url,
                  },
                };
              } catch {
                // Unsupported video container falls through to clean unsupported downgrade below.
              }
            }
          }
          // Never return a dangling remote `previewKind: 'video'` without `previewUrl` (e.g. `ws:*` docs or unsupported containers).
          const { reason: _dropReason, ...rest } = preview;
          return {
            ok: true,
            value: {
              ...rest,
              previewKind: 'unsupported',
              reason: 'BINARY_PREVIEW_UNSUPPORTED',
            },
          };
        }
        if (downloadedBytes && downloadedBytes.byteLength <= 15 * 1024 * 1024) {
          const mime =
            preview.previewKind === 'pdf'
              ? 'application/pdf'
              : downloadedMime?.startsWith('image/')
                ? downloadedMime
                : preview.item?.mimeType?.startsWith('image/')
                  ? preview.item.mimeType
                  : 'image/png';
          const { reason: _dropReason, ...rest } = preview;
          return {
            ok: true,
            value: {
              ...rest,
              dataUrl: `data:${mime};base64,${downloadedBytes.toString('base64')}`,
            },
          };
        }
      }
      return { ok: true, value: preview };
    } catch (error) {
      return mapError(error);
    }
  }

  if (action === 'library.revealOrOpen') {
    if (input.mode !== 'export') {
      return { ok: false, error: { code: 'ACTION_UNSUPPORTED' } };
    }
    const session = remoteClients.getSession(activeHostId);
    if (!session) return { ok: false, error: { code: 'HOST_OFFLINE', details: { hostId: activeHostId } } };
    if (!pickSaveFile) return { ok: false, error: { code: 'ACTION_UNSUPPORTED' } };
    const itemId = typeof input.itemId === 'string' ? input.itemId.trim() : '';
    if (!itemId) return { ok: false, error: { code: 'INVALID_INPUT', details: { field: 'itemId' } } };
    try {
      if (itemId.startsWith('att:')) {
        const attachmentId = itemId.slice(4);
        const downloaded = await downloadAttachmentFromRemoteHost(session.rpc, {
          attachmentId,
          transport: session.route,
        });
        const safeName = downloaded.name.replace(/[/\\\0]/g, '_') || 'document';
        const outputPath = await pickSaveFile(safeName);
        if (!outputPath) return { ok: true, value: { ok: false, cancelled: true } };
        await writeFile(outputPath, downloaded.bytes, { mode: 0o600 });
        return { ok: true, value: { ok: true, exported: true } };
      }
      if (itemId.startsWith('art:')) {
        const artifactId = itemId.slice(4);
        const runId = typeof input.runId === 'string' ? input.runId.trim() : '';
        if (!runId) return { ok: false, error: { code: 'INVALID_INPUT', details: { field: 'runId' } } };
        const downloaded = await downloadArtifactFromRemoteHost(session.rpc, {
          runId,
          artifactId,
          transport: session.route,
        });
        const safeName = downloaded.name.replace(/[/\\\0]/g, '_') || 'artifact';
        const outputPath = await pickSaveFile(safeName);
        if (!outputPath) return { ok: true, value: { ok: false, cancelled: true } };
        await writeFile(outputPath, downloaded.bytes, { mode: 0o600 });
        return { ok: true, value: { ok: true, exported: true } };
      }
      return { ok: false, error: { code: 'ACTION_UNSUPPORTED' } };
    } catch (error) {
      return mapError(error);
    }
  }

  if (action === 'artifactSandbox.registerProjectFile') {
    return handleRemoteArtifactSandboxRegisterProjectFile(activeHostId, input, { remoteClients, mapError });
  }

  if (action === 'artifactSandbox.registerWorkspaceFile') {
    return handleRemoteArtifactSandboxRegisterWorkspaceFile(activeHostId, input, { remoteClients, mapError });
  }

  if (action === 'previewProtocol.registerWorkspaceFile') {
    const session = remoteClients.getSession(activeHostId);
    if (!session) return { ok: false, error: { code: 'HOST_OFFLINE', details: { hostId: activeHostId } } };
    const botId = typeof input.botId === 'string' ? input.botId.trim() : '';
    const fileToken =
      typeof input.fileToken === 'string' && input.fileToken.trim() ? input.fileToken.trim() : undefined;
    const relativePath =
      typeof input.relativePath === 'string' && input.relativePath.trim()
        ? input.relativePath.trim()
        : typeof input.path === 'string' && input.path.trim()
          ? input.path.trim()
          : '';
    if (!botId || (!fileToken && !relativePath)) return { ok: false, error: { code: 'INVALID_INPUT' } };
    try {
      const downloaded = await downloadWorkspaceFileFromRemoteHost(session.rpc, {
        botId,
        ...(fileToken ? { fileToken } : {}),
        ...(relativePath ? { relativePath } : {}),
        ...(typeof input.sessionId === 'string' ? { sessionId: input.sessionId } : {}),
        transport: session.route,
      });
      const classified = classifyAttachment(downloaded.name);
      const mimeType = resolvePreviewMimeType(
        downloaded.name,
        downloaded.mimeType && downloaded.mimeType !== 'application/octet-stream'
          ? downloaded.mimeType
          : classified.mimeType,
      );
      const registered = registerPreviewBuffer({
        bytes: downloaded.bytes,
        name: downloaded.name,
        mimeType,
        maxBytes: MAX_ATTACHMENT_BYTES,
      });
      return { ok: true, value: registered };
    } catch (error) {
      return mapError(error);
    }
  }

  if (action === 'previewProtocol.registerProjectFile') {
    const session = remoteClients.getSession(activeHostId);
    if (!session) return { ok: false, error: { code: 'HOST_OFFLINE', details: { hostId: activeHostId } } };
    const projectId = typeof input.projectId === 'string' ? input.projectId.trim() : '';
    const relPath = typeof input.relPath === 'string' ? input.relPath.trim() : '';
    if (!projectId || !relPath) return { ok: false, error: { code: 'INVALID_INPUT' } };
    try {
      const downloaded = await downloadProjectFileFromRemoteHost(session.rpc, {
        projectId,
        relPath,
        transport: session.route,
      });
      const { mimeType } = classifyAttachment(downloaded.name, downloaded.mimeType);
      const registered = registerPreviewBuffer({
        bytes: downloaded.bytes,
        name: downloaded.name,
        mimeType,
        maxBytes: MAX_PDF_DEEP_READ_BYTES,
      });
      return { ok: true, value: { ...registered, sha256: downloaded.sha256, bytes: downloaded.bytes.byteLength } };
    } catch (error) {
      return mapError(error);
    }
  }

  if (action === 'bots.save') {
    const existingId = typeof input.id === 'string' && input.id.trim() ? input.id.trim() : undefined;
    // Host workspace binding is read-only over remote; never forward local workspacePath strings.
    const sanitized = stripRemoteForbiddenFields(input, ['workspacePath']);
    try {
      const targetAction = existingId ? 'remote.botUpdate' : 'remote.botCreate';
      const payload = existingId ? { ...sanitized, botId: existingId } : sanitized;
      const value = await remoteClients.invokeHost(activeHostId, targetAction, payload);
      return { ok: true, value };
    } catch (error) {
      return mapError(error);
    }
  }

  if (action === 'bots.archive' || action === 'bots.restore') {
    try {
      const targetAction = action === 'bots.archive' ? 'remote.botArchive' : 'remote.botRestore';
      const value = await remoteClients.invokeHost(activeHostId, targetAction, input);
      return { ok: true, value };
    } catch (error) {
      return mapError(error);
    }
  }

  if (action === 'bots.deletePreview' || action === 'bots.delete') {
    try {
      const targetAction = action === 'bots.deletePreview' ? 'remote.botDeletePreview' : 'remote.botDelete';
      const value = await remoteClients.invokeHost(activeHostId, targetAction, input);
      return { ok: true, value };
    } catch (error) {
      return mapError(error);
    }
  }

  if (action === 'flows.save') {
    const sanitized = stripRemoteForbiddenFields(input, ['workspacePath']);
    try {
      const value = await remoteClients.invokeHost(activeHostId, 'remote.flowSave', sanitized);
      return { ok: true, value };
    } catch (error) {
      return mapError(error);
    }
  }

  if (action === 'flows.archive' || action === 'flows.restore' || action === 'flows.delete') {
    try {
      const targetAction =
        action === 'flows.archive'
          ? 'remote.flowArchive'
          : action === 'flows.restore'
            ? 'remote.flowRestore'
            : 'remote.flowDelete';
      const value = await remoteClients.invokeHost(activeHostId, targetAction, input);
      return { ok: true, value };
    } catch (error) {
      return mapError(error);
    }
  }

  if (action === 'schedules.save' || action === 'schedules.delete') {
    try {
      const targetAction = action === 'schedules.save' ? 'remote.scheduleSave' : 'remote.scheduleDelete';
      let payload = input;
      if (
        action === 'schedules.save' &&
        input.mode === 'bot' &&
        input.autoCreateSession === true &&
        !(typeof input.sessionId === 'string' && input.sessionId.trim())
      ) {
        const supportsAutoSession = Boolean(
          remoteClients.getSession?.(activeHostId)?.rpc?.hasNegotiatedCapability?.(SCHEDULE_AUTO_SESSION_CAPABILITY),
        );
        if (!supportsAutoSession) {
          const targetBotId = typeof input.targetId === 'string' ? input.targetId.trim() : '';
          if (!targetBotId) {
            return { ok: false, error: { code: 'INVALID_INPUT', details: { field: 'targetId' } } };
          }
          const targetProjectId =
            typeof input.projectId === 'string' && input.projectId.trim() ? input.projectId.trim() : undefined;
          const created = await remoteClients.invokeHost<{ id?: string }>(activeHostId, 'conversations.create', {
            botId: targetBotId,
            title: resolveScheduleAutoSessionTitle(typeof input.name === 'string' ? input.name : undefined),
            ...(targetProjectId ? { projectId: targetProjectId } : {}),
          });
          if (!created?.id) {
            return { ok: false, error: { code: 'SCHEDULE_SESSION_UNAVAILABLE' } };
          }
          const nextPayload = stripRemoteForbiddenFields(input, ['autoCreateSession']);
          payload = { ...nextPayload, sessionId: created.id };
        }
      }
      const value = await remoteClients.invokeHost(activeHostId, targetAction, payload);
      return { ok: true, value };
    } catch (error) {
      return mapError(error);
    }
  }

  if (action === 'workspace.previewFile') {
    const session = remoteClients.getSession(activeHostId);
    if (!session) return { ok: false, error: { code: 'HOST_OFFLINE', details: { hostId: activeHostId } } };
    const botId = typeof input.botId === 'string' ? input.botId.trim() : '';
    if (!botId) return { ok: false, error: { code: 'INVALID_INPUT' } };
    try {
      if (session.rpc.hasNegotiatedCapability?.(WORKSPACE_PREVIEW_CAPABILITY)) {
        const value = await remoteClients.invokeHost(activeHostId, 'workspace.previewFile', input);
        return { ok: true, value };
      }
      // Graceful fallback for older hosts without `workspace-preview-v1`.
      const relativePath =
        typeof input.relativePath === 'string' && input.relativePath.trim()
          ? input.relativePath.trim()
          : typeof input.path === 'string'
            ? input.path.trim()
            : '';
      if (!relativePath) return { ok: false, error: { code: 'INVALID_INPUT' } };
      const res = await remoteClients.invokeHost<{
        relativePath?: string;
        text?: string;
        content?: string;
        bytes?: number;
        size?: number;
      }>(activeHostId, 'remote.workspaceReadFile', { botId, relativePath });
      const textContent =
        typeof res?.text === 'string' ? res.text : typeof res?.content === 'string' ? res.content : '';
      const resolvedPath = typeof res?.relativePath === 'string' && res.relativePath ? res.relativePath : relativePath;
      const name = basename(resolvedPath.replace(/\\/g, '/')) || resolvedPath;
      const isMd = /\.(md|markdown|mdx)$/i.test(name);
      const isHtml = /\.html?$/i.test(name);
      return {
        ok: true,
        value: {
          path: resolvedPath,
          relativePath: resolvedPath,
          displayPath: resolvedPath,
          name,
          bytes:
            typeof res?.bytes === 'number'
              ? res.bytes
              : typeof res?.size === 'number'
                ? res.size
                : Buffer.byteLength(textContent, 'utf8'),
          writable: false,
          editable: false,
          previewKind: isMd ? 'markdown' : isHtml ? 'html' : 'text',
          text: textContent,
        },
      };
    } catch (error) {
      return mapError(error);
    }
  }

  if (action === 'workspace.readFile') {
    const botId = typeof input.botId === 'string' ? input.botId.trim() : '';
    const relativePath =
      typeof input.relativePath === 'string' && input.relativePath.trim()
        ? input.relativePath.trim()
        : typeof input.path === 'string'
          ? input.path.trim()
          : '';
    if (!botId || !relativePath) {
      return { ok: false, error: { code: 'INVALID_INPUT' } };
    }
    try {
      const res = await remoteClients.invokeHost<{
        relativePath?: string;
        text?: string;
        content?: string;
        bytes?: number;
        size?: number;
      }>(activeHostId, 'remote.workspaceReadFile', { botId, relativePath });
      const text = typeof res?.text === 'string' ? res.text : typeof res?.content === 'string' ? res.content : '';
      const resolvedPath = typeof res?.relativePath === 'string' && res.relativePath ? res.relativePath : relativePath;
      return {
        ok: true,
        value: {
          path: resolvedPath,
          displayPath: resolvedPath,
          name: basename(resolvedPath.replace(/\\/g, '/')) || resolvedPath,
          text,
          bytes:
            typeof res?.bytes === 'number'
              ? res.bytes
              : typeof res?.size === 'number'
                ? res.size
                : Buffer.byteLength(text, 'utf8'),
          writable: false,
        },
      };
    } catch (error) {
      return mapError(error);
    }
  }

  return undefined;
}

export interface MentionCatalogFallbackBot {
  id: string;
  name: string;
  summary?: string;
  role?: string;
  archived?: boolean;
  updatedAt?: number;
}

export interface MentionCatalogFallbackFlow {
  id: string;
  name: string;
  goal?: string;
  archived?: boolean;
  updatedAt?: number;
}

export interface MentionCatalogFallbackSession {
  id: string;
  botId?: string;
  title?: string;
  purpose?: string;
  archived?: boolean;
  updatedAt?: number;
}

export interface MentionCatalogFallbackGroup {
  id: string;
  memberBotIds?: readonly string[];
  leadBotId?: string;
  archived?: boolean;
}

/**
 * Assembles a baseline `@` mention catalog from standard Tier-A entities when connected
 * to a legacy remote host predating `composer-ux-v1` or while rendering from offline cache.
 */
export function buildMentionCatalogFallback(params: {
  botId?: string;
  groupChatId?: string;
  bots?: readonly MentionCatalogFallbackBot[];
  flows?: readonly MentionCatalogFallbackFlow[];
  sessions?: readonly MentionCatalogFallbackSession[];
  groupChat?: MentionCatalogFallbackGroup;
}): { hasWorkspace: boolean; truncatedFiles: boolean; items: MentionCandidate[] } {
  const botId = params.botId?.trim() || undefined;
  const groupChatId = params.groupChatId?.trim() || undefined;
  const items: MentionCandidate[] = [];

  const memberIds =
    groupChatId && params.groupChat && !params.groupChat.archived ? (params.groupChat.memberBotIds ?? []) : [];
  const memberSet = new Set(memberIds);
  const leadBotId = params.groupChat?.leadBotId;

  if (groupChatId && memberIds.length > 0) {
    items.push({
      kind: 'all',
      id: '__all__',
      label: 'all',
      subtitle: String(memberIds.length),
      groupMember: true,
    });
  }

  for (const bot of params.bots ?? []) {
    if (!bot?.id || !bot.name || bot.archived) continue;
    if (botId && bot.id === botId) continue;
    const isMember = memberSet.has(bot.id);
    if (groupChatId && !isMember) continue;
    items.push({
      kind: 'bot',
      id: bot.id,
      label: bot.name,
      subtitle: bot.summary || bot.role || '',
      ...(typeof bot.updatedAt === 'number' ? { updatedAt: bot.updatedAt } : {}),
      ...(isMember ? { groupMember: true } : {}),
      ...(leadBotId && bot.id === leadBotId ? { lead: true } : {}),
    });
  }

  for (const flow of params.flows ?? []) {
    if (!flow?.id || !flow.name || flow.archived) continue;
    items.push({
      kind: 'flow',
      id: flow.id,
      label: flow.name,
      subtitle: flow.goal || '',
      ...(typeof flow.updatedAt === 'number' ? { updatedAt: flow.updatedAt } : {}),
    });
  }

  if (botId) {
    const recentSessions = (params.sessions ?? [])
      .filter((s) => {
        if (!s?.id || s.archived) return false;
        if (s.botId && s.botId !== botId) return false;
        if (s.purpose && s.purpose !== 'chat') return false;
        return true;
      })
      .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
      .slice(0, 20);
    for (const sess of recentSessions) {
      items.push({
        kind: 'session',
        id: sess.id,
        label: sess.title || sess.id,
        ...(typeof sess.updatedAt === 'number' ? { updatedAt: sess.updatedAt } : {}),
      });
    }
  }

  return {
    hasWorkspace: false,
    truncatedFiles: false,
    items,
  };
}

function isOfflineTransportError(reason: unknown): reason is RemoteProtocolError {
  return (
    reason instanceof RemoteProtocolError && (reason.code === 'HOST_OFFLINE' || reason.code === 'TRANSPORT_CLOSED')
  );
}

/**
 * Queries standard Tier-A remote lists to serve baseline `@` candidates when connected
 * to a host that does not negotiate `composer-ux-v1`.
 *
 * If every initiated sub-request fails due to offline transport, rethrows the offline
 * error so `HostRouter` falls through to `tryOfflineReadFallback` instead of caching
 * an empty catalog.
 */
export async function tryLegacyMentionCatalogFallback(
  activeHostId: string,
  input: Data,
  remoteClients: DesktopRemoteClientPool,
): Promise<HostResponse> {
  const botId = typeof input.botId === 'string' && input.botId.trim() ? input.botId.trim() : undefined;
  const groupChatId =
    typeof input.groupChatId === 'string' && input.groupChatId.trim() ? input.groupChatId.trim() : undefined;

  const botsPromise = remoteClients.invokeHost<MentionCatalogFallbackBot[]>(activeHostId, 'bots.list', {});
  const flowsPromise = remoteClients.invokeHost<MentionCatalogFallbackFlow[]>(activeHostId, 'flows.list', {});
  const sessionsPromise = botId
    ? remoteClients.invokeHost<MentionCatalogFallbackSession[]>(activeHostId, 'conversations.list', { botId })
    : undefined;
  const groupPromise = groupChatId
    ? remoteClients.invokeHost<MentionCatalogFallbackGroup>(activeHostId, 'groupChats.get', { id: groupChatId })
    : undefined;

  const [botsRes, flowsRes, sessionsRes, groupRes] = await Promise.allSettled([
    botsPromise,
    flowsPromise,
    sessionsPromise ?? Promise.resolve<MentionCatalogFallbackSession[]>([]),
    groupPromise ?? Promise.resolve<MentionCatalogFallbackGroup | undefined>(undefined),
  ]);

  const initiatedResults: PromiseSettledResult<unknown>[] = [botsRes, flowsRes];
  if (sessionsPromise) initiatedResults.push(sessionsRes);
  if (groupPromise) initiatedResults.push(groupRes);
  if (initiatedResults.every((res) => res.status === 'rejected' && isOfflineTransportError(res.reason))) {
    throw (initiatedResults[0] as PromiseRejectedResult).reason;
  }

  return {
    ok: true,
    value: buildMentionCatalogFallback({
      botId,
      groupChatId,
      bots: botsRes.status === 'fulfilled' && Array.isArray(botsRes.value) ? botsRes.value : [],
      flows: flowsRes.status === 'fulfilled' && Array.isArray(flowsRes.value) ? flowsRes.value : [],
      sessions: sessionsRes.status === 'fulfilled' && Array.isArray(sessionsRes.value) ? sessionsRes.value : [],
      groupChat: groupRes.status === 'fulfilled' ? groupRes.value : undefined,
    }),
  };
}
