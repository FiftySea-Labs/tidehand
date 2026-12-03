import { writeFile } from 'node:fs/promises';
import { basename } from 'node:path';
import type { Data, HostResponse, ObjectRef } from '../../shared/host';
import { classifyAttachment } from '../domains/attachments';
import {
  downloadArtifactFromRemoteHost,
  downloadAttachmentFromRemoteHost,
  type DesktopRemoteClientPool,
} from '../remote-client';

/**
 * Full capability set advertised by the Desktop Remote Client during E2EE session
 * negotiation and enforced by `HostRouter` fast-fail allowlist checks.
 */
export const DESKTOP_REMOTE_CAPABILITY_LIST = [
  'diff-v1',
  'sync-v1',
  'compress-v1',
  'no-redundant-ack-v1',
  'delta-sync-v1',
  'bot-groups-v1',
  'group-chat-v1',
  'mobile-manage-v1',
  'attachment-download-v1',
  'search-v1',
  'usage-v1',
  'capabilities-manage-v1',
  'library-v1',
  'proactive-v1',
  'webhook-remote-v1',
] as const;

export const DESKTOP_REMOTE_CAPABILITIES: ReadonlySet<string> = new Set(DESKTOP_REMOTE_CAPABILITY_LIST);

const BRIDGED_REMOTE_ACTIONS: ReadonlySet<string> = new Set([
  'attachments.read',
  'attachments.export',
  'library.preview',
  'library.revealOrOpen',
  'bots.save',
  'bots.archive',
  'bots.restore',
  'bots.deletePreview',
  'bots.delete',
  'flows.save',
  'flows.archive',
  'flows.restore',
  'schedules.save',
  'schedules.delete',
  'workspace.readFile',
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
    try {
      const downloaded = await downloadAttachmentFromRemoteHost(session.rpc, { attachmentId, owner });
      const { kind, mimeType, dangerous } = classifyAttachment(downloaded.name, downloaded.mimeType);
      const meta = {
        id: attachmentId,
        botId: owner?.kind === 'bot' ? owner.id : '',
        ...(owner ? { owner } : {}),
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
      return { ok: true, value: { meta } };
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
      const downloaded = await downloadAttachmentFromRemoteHost(session.rpc, { attachmentId, owner });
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
          entryKind?: string;
          mimeType?: string;
          provenance?: { runId?: string };
        };
        previewKind?: string;
        dataUrl?: string;
        reason?: string;
      };
      if (
        preview &&
        preview.reason === 'TRANSFER_REQUIRED' &&
        !preview.dataUrl &&
        (preview.previewKind === 'image' || preview.previewKind === 'pdf')
      ) {
        const itemId =
          typeof preview.item?.id === 'string'
            ? preview.item.id
            : typeof input.itemId === 'string'
              ? input.itemId.trim()
              : '';
        let downloadedBytes: Buffer | undefined;
        let downloadedMime: string | undefined;
        if (itemId.startsWith('att:')) {
          const dl = await downloadAttachmentFromRemoteHost(session.rpc, { attachmentId: itemId.slice(4) });
          downloadedBytes = dl.bytes;
          downloadedMime = dl.mimeType;
        } else if (itemId.startsWith('art:') && preview.item?.provenance?.runId) {
          const dl = await downloadArtifactFromRemoteHost(session.rpc, {
            runId: preview.item.provenance.runId,
            artifactId: itemId.slice(4),
          });
          downloadedBytes = dl.bytes;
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
        const downloaded = await downloadAttachmentFromRemoteHost(session.rpc, { attachmentId });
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
        const downloaded = await downloadArtifactFromRemoteHost(session.rpc, { runId, artifactId });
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

  if (action === 'flows.archive' || action === 'flows.restore') {
    try {
      const targetAction = action === 'flows.archive' ? 'remote.flowArchive' : 'remote.flowRestore';
      const value = await remoteClients.invokeHost(activeHostId, targetAction, input);
      return { ok: true, value };
    } catch (error) {
      return mapError(error);
    }
  }

  if (action === 'schedules.save' || action === 'schedules.delete') {
    try {
      const targetAction = action === 'schedules.save' ? 'remote.scheduleSave' : 'remote.scheduleDelete';
      const value = await remoteClients.invokeHost(activeHostId, targetAction, input);
      return { ok: true, value };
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
