import { randomUUID } from 'node:crypto';
import { basename } from 'node:path';
import { VIDEO_PREVIEW_CAPABILITY } from '@tidehand/remote-protocol';
import { HostError, type AttachmentMeta, type Data, type Item, type ObjectRef } from '../../../shared/host';
import {
  MAX_PROJECT_BINARY_STREAM_BYTES,
  MAX_PROJECT_COMPILE_OUTPUT_BYTES,
  type ProjectRecord,
} from '../../../shared/projects';
import { STORE_TABLES } from '../../../shared/store-tables';
import { getBotGrantMode, getFlowGrantMode, isBotWritable, isOwnerPolicy } from '../acl';

const MAX_REMOTE_INLINE_COMPILE_BYTES = 420 * 1024;
import { defaultReadUsageFromStore } from '../acl/store';
import { localDayKey } from '../acl/types';
import type { GatewayNativeActionHandler } from './types';

const handleInboxAction: GatewayNativeActionHandler = async (ctx, input, device, policy, action) => {
  const { origin: _ignoredOrigin, ...rest } = input;
  return ctx.invokeHostAction(action, {
    ...rest,
    origin: ctx.buildAuthoritativeOrigin(device, policy),
  });
};

const handleLibraryAction: GatewayNativeActionHandler = async (ctx, input, _device, policy, action) => {
  const { principalId: _ignoredPrincipal, remote: _ignoredRemote, ...rest } = input;
  return ctx.invokeHostAction(action, {
    ...rest,
    principalId: policy.id,
    ...(action === 'library.preview' ? { remote: true } : {}),
  });
};

const handleUsageScopedAction: GatewayNativeActionHandler = async (ctx, input, _device, policy, action) => {
  if (!isOwnerPolicy(policy)) {
    const {
      principalId: _ignoredPrincipal,
      executorId: rawExecId,
      executorKind: rawExecKind,
      groupBy: rawGroupBy,
      dimension: rawDimension,
      ...rest
    } = input;
    if (
      action === 'usage.breakdown' &&
      rawDimension !== undefined &&
      rawDimension !== 'model' &&
      rawDimension !== 'executor'
    ) {
      return { ok: true, value: [] };
    }
    const nextInput: Data = {
      ...rest,
      principalId: policy.id,
      ...(action === 'usage.summary' && rawGroupBy === 'provider'
        ? { groupBy: 'model' }
        : rawGroupBy !== undefined
          ? { groupBy: rawGroupBy }
          : {}),
      ...(rawDimension !== undefined ? { dimension: rawDimension } : {}),
    };
    if (typeof rawExecId === 'string' && rawExecId.trim()) {
      const allowedExec =
        rawExecKind === 'flow'
          ? getFlowGrantMode(policy, rawExecId.trim()) !== 'none'
          : getBotGrantMode(policy, rawExecId.trim()) !== 'none';
      if (allowedExec) {
        nextInput.executorKind = rawExecKind;
        nextInput.executorId = rawExecId.trim();
      }
    }
    return ctx.invokeHostAction(action, nextInput);
  }
  return ctx.invokeHostAction(action, input);
};

export const TRANSFERS_AND_SCOPED_HANDLERS: Readonly<Record<string, GatewayNativeActionHandler>> = {
  'remote.transferInit': async (ctx, input, device, policy) => {
    const caps = device.capabilities ?? ctx.negotiatedCapabilities(device.deviceId);
    if (input.direction === 'download' && input.kind === 'attachment') {
      if (!caps.has('attachment-download-v1')) {
        return {
          ok: false,
          error: { code: 'REMOTE_ACTION_NOT_ALLOWED', details: { capability: 'attachment-download-v1' } },
        };
      }
    }
    try {
      return {
        ok: true,
        value: await ctx.transferManager.initTransferAsync(device.deviceId, input, {
          principalId: policy.id,
          allowVideoVariant: caps.has(VIDEO_PREVIEW_CAPABILITY),
        }),
      };
    } catch (error) {
      if (error instanceof HostError) return { ok: false, error: { code: error.code, details: error.details } };
      return { ok: false, error: { code: 'APPLICATION_ERROR' } };
    }
  },

  'remote.transferCommit': async (ctx, input, device, policy) => {
    const committed = await ctx.transferManager.commitTransfer(device.deviceId, input);
    // Tag newly uploaded attachment with uploader principalId so non-owners cannot cross-attach each other's uploads.
    if (committed.ok && committed.value && typeof committed.value === 'object') {
      const meta = committed.value as { id?: string };
      if (typeof meta.id === 'string' && meta.id) {
        const stored = ctx.store.get<Item & Data>(STORE_TABLES.attachments, meta.id);
        if (stored) {
          ctx.store.put(STORE_TABLES.attachments, { ...stored, uploadedByPrincipalId: policy.id });
        }
      }
    }
    return committed;
  },

  'remote.transferCancel': async (ctx, input, device) => ({
    ok: true,
    value: ctx.transferManager.cancelTransfer(device.deviceId, input),
  }),

  'projects.files.commitUpload': async (ctx, input, device, policy) => {
    const projectId = typeof input.projectId === 'string' ? input.projectId.trim() : '';
    const transferId = typeof input.transferId === 'string' ? input.transferId.trim() : '';
    if (!projectId) return { ok: false, error: { code: 'INVALID_INPUT', details: { field: 'projectId' } } };
    if (!transferId) return { ok: false, error: { code: 'INVALID_INPUT', details: { field: 'transferId' } } };

    const consumed = ctx.transferManager.consumeRawTransferBytes(device.deviceId, transferId, {
      expectedOwner: { kind: 'project', id: projectId },
    });
    if (!consumed.ok) {
      return {
        ok: false,
        error: { code: consumed.code, ...(consumed.details ? { details: consumed.details } : {}) },
      };
    }

    const fileName =
      typeof input.fileName === 'string' && input.fileName.trim() ? input.fileName.trim() : consumed.name;
    const origin = ctx.buildAuthoritativeOrigin(device, policy);
    const saved = await ctx.invokeHostAction('projects.files.commitUpload', {
      projectId,
      bytes: consumed.bytes,
      fileName,
      ...(input.targetRelDir !== undefined ? { targetRelDir: input.targetRelDir } : {}),
      origin,
    });
    if (!saved.ok || !saved.value || typeof saved.value !== 'object') {
      return saved;
    }

    const resultValue = { ...(saved.value as { relPath: string; size: number; sha256: string; sessionId?: string }) };
    if (input.autoTriggerLeadBot === true && typeof resultValue.relPath === 'string' && resultValue.relPath) {
      const project = ctx.store.get<ProjectRecord>(STORE_TABLES.projects, projectId);
      const leadBotId = project?.leadBotId;
      const canWriteLeadBot = Boolean(
        leadBotId && (isOwnerPolicy(policy) || isBotWritable(getBotGrantMode(policy, leadBotId))),
      );
      if (leadBotId && canWriteLeadBot) {
        const note = typeof input.note === 'string' ? input.note.trim().slice(0, 1000) : '';
        const promptText = note
          ? `Saved \`${resultValue.relPath}\` into this project.\n\nNote: ${note}\n\nPlease review and summarize it.`
          : `Saved \`${resultValue.relPath}\` into this project. Please review and summarize its key takeaways.`;
        try {
          const sent = await ctx.invokeHostAction('conversations.send', {
            botId: leadBotId,
            requestId: randomUUID(),
            text: promptText,
            contextRefs: [{ kind: 'file', id: resultValue.relPath, label: basename(resultValue.relPath) }],
            origin,
          });
          if (sent.ok && sent.value && typeof sent.value === 'object') {
            const sid = (sent.value as { sessionId?: unknown }).sessionId;
            if (typeof sid === 'string' && sid) {
              resultValue.sessionId = sid;
            }
          }
        } catch {
          // Best-effort follow-up trigger; the saved file result still succeeds cleanly.
        }
      }
    }

    return { ok: true, value: resultValue };
  },

  'workspace.downloadInit': async (ctx, input, device, policy) => {
    const botId = typeof input.botId === 'string' ? input.botId.trim() : '';
    const fileToken =
      typeof input.fileToken === 'string' && input.fileToken.trim() ? input.fileToken.trim() : undefined;
    const relativePath =
      typeof input.relativePath === 'string' && input.relativePath.trim()
        ? input.relativePath.trim()
        : typeof input.path === 'string' && input.path.trim()
          ? input.path.trim()
          : '';
    if (!botId) return { ok: false, error: { code: 'INVALID_INPUT', details: { field: 'botId' } } };
    if (!fileToken && !relativePath) {
      return { ok: false, error: { code: 'INVALID_INPUT', details: { field: 'relativePath' } } };
    }

    const origin = ctx.buildAuthoritativeOrigin(device, policy);
    const loaded = await ctx.invokeHostAction('workspace.downloadInit', {
      botId,
      ...(fileToken ? { fileToken } : {}),
      ...(relativePath ? { relativePath } : {}),
      ...(typeof input.sessionId === 'string' ? { sessionId: input.sessionId } : {}),
      origin,
    });
    if (!loaded.ok || !loaded.value || typeof loaded.value !== 'object') {
      return loaded;
    }

    const file = loaded.value as {
      relativePath?: string;
      name?: string;
      mimeType?: string;
      bytes?: Buffer;
    };
    if (!Buffer.isBuffer(file.bytes) || !file.name) {
      return { ok: false, error: { code: 'RESOURCE_UNREADABLE' } };
    }
    try {
      const chunkSize = typeof input.chunkSize === 'number' ? input.chunkSize : undefined;
      const variant = typeof input.variant === 'string' ? input.variant : undefined;
      const caps = device.capabilities ?? ctx.negotiatedCapabilities(device.deviceId);
      const value = await ctx.transferManager.initWorkspaceFileDownload(device.deviceId, {
        botId,
        relPath: file.relativePath || file.name,
        name: file.name,
        mimeType: file.mimeType || 'application/octet-stream',
        bytes: file.bytes,
        chunkSize,
        variant,
        allowVideoVariant: caps.has(VIDEO_PREVIEW_CAPABILITY),
      });
      return { ok: true, value };
    } catch (error) {
      if (error instanceof HostError) return { ok: false, error: { code: error.code, details: error.details } };
      return { ok: false, error: { code: 'APPLICATION_ERROR' } };
    }
  },

  'projects.files.downloadInit': async (ctx, input, device, policy) => {
    const projectId = typeof input.projectId === 'string' ? input.projectId.trim() : '';
    const rawRelPath = typeof input.relPath === 'string' ? input.relPath.trim() : '';
    if (!projectId) return { ok: false, error: { code: 'INVALID_INPUT', details: { field: 'projectId' } } };
    if (!rawRelPath) return { ok: false, error: { code: 'INVALID_INPUT', details: { field: 'relPath' } } };

    const origin = ctx.buildAuthoritativeOrigin(device, policy);
    const loaded = await ctx.invokeHostAction('projects.files.downloadInit', {
      projectId,
      relPath: rawRelPath,
      origin,
    });
    if (!loaded.ok || !loaded.value || typeof loaded.value !== 'object') {
      return loaded;
    }

    const file = loaded.value as {
      projectId?: string;
      relPath?: string;
      name?: string;
      mimeType?: string;
      bytes?: Buffer;
    };
    if (!Buffer.isBuffer(file.bytes) || !file.name || !file.relPath) {
      return { ok: false, error: { code: 'RESOURCE_UNREADABLE' } };
    }
    try {
      const chunkSize = typeof input.chunkSize === 'number' ? input.chunkSize : undefined;
      return {
        ok: true,
        value: ctx.transferManager.initProjectFileDownload(device.deviceId, {
          projectId,
          relPath: file.relPath,
          name: file.name,
          mimeType: file.mimeType || 'application/octet-stream',
          bytes: file.bytes,
          maxBytes: MAX_PROJECT_BINARY_STREAM_BYTES,
          chunkSize,
        }),
      };
    } catch (error) {
      if (error instanceof HostError) return { ok: false, error: { code: error.code, details: error.details } };
      return { ok: false, error: { code: 'APPLICATION_ERROR' } };
    }
  },

  'projects.files.compileExport': async (ctx, input, device, policy) => {
    const { origin: _ignoredOrigin, _returnRawBytes: _ignoredRaw, ...rest } = input;
    const origin = ctx.buildAuthoritativeOrigin(device, policy);
    const hasOutputRelPath = typeof rest.outputRelPath === 'string' && rest.outputRelPath.trim().length > 0;
    if (hasOutputRelPath) {
      return ctx.invokeHostAction('projects.files.compileExport', { ...rest, origin });
    }

    const compiled = await ctx.invokeHostAction('projects.files.compileExport', {
      ...rest,
      origin,
      _returnRawBytes: true,
    });
    if (!compiled.ok || !compiled.value || typeof compiled.value !== 'object') {
      return compiled;
    }

    const payload = compiled.value as {
      format?: string;
      fileName?: string;
      mimeType?: string;
      chapterCount?: number;
      _rawBytes?: Buffer;
    };
    const rawBytes = payload._rawBytes;
    if (!Buffer.isBuffer(rawBytes)) {
      return { ok: false, error: { code: 'RESOURCE_UNREADABLE' } };
    }

    const fileName = typeof payload.fileName === 'string' && payload.fileName ? payload.fileName : 'compiled';
    const mimeType =
      typeof payload.mimeType === 'string' && payload.mimeType ? payload.mimeType : 'application/octet-stream';
    const format = typeof payload.format === 'string' ? payload.format : 'md';
    const chapterCount = typeof payload.chapterCount === 'number' ? payload.chapterCount : 0;

    if (rawBytes.byteLength <= MAX_REMOTE_INLINE_COMPILE_BYTES) {
      return {
        ok: true,
        value: {
          format,
          fileName,
          mimeType,
          bytes: rawBytes.byteLength,
          totalBytes: rawBytes.byteLength,
          chapterCount,
          contentBase64: rawBytes.toString('base64'),
        },
      };
    }

    try {
      const projectId = typeof rest.projectId === 'string' ? rest.projectId.trim() : '';
      const chunkSize = typeof rest.chunkSize === 'number' ? rest.chunkSize : undefined;
      const staged = ctx.transferManager.initProjectFileDownload(device.deviceId, {
        projectId,
        relPath: `__compile__/${fileName}`,
        name: fileName,
        mimeType,
        bytes: rawBytes,
        maxBytes: MAX_PROJECT_COMPILE_OUTPUT_BYTES,
        chunkSize,
      });
      return {
        ok: true,
        value: {
          format,
          fileName,
          mimeType,
          bytes: rawBytes.byteLength,
          totalBytes: rawBytes.byteLength,
          chapterCount,
          transferId: staged.transferId,
          chunkSize: staged.chunkSize,
          totalChunks: staged.totalChunks,
          sha256: staged.sha256,
        },
      };
    } catch (error) {
      if (error instanceof HostError) return { ok: false, error: { code: error.code, details: error.details } };
      return { ok: false, error: { code: 'APPLICATION_ERROR' } };
    }
  },

  'remote.transferPullChunk': async (ctx, input, device) => {
    try {
      return { ok: true, value: ctx.transferManager.pullDownloadChunk(device.deviceId, input) };
    } catch (error) {
      if (error instanceof HostError) return { ok: false, error: { code: error.code, details: error.details } };
      return { ok: false, error: { code: 'APPLICATION_ERROR' } };
    }
  },

  'remote.attachmentPreview': async (ctx, input) => {
    try {
      const kind = typeof input.kind === 'string' ? input.kind.trim() : '';
      if (kind !== 'attachment' && kind !== 'artifact') {
        return { ok: false, error: { code: 'INVALID_INPUT', details: { field: 'kind' } } };
      }
      const maxEdge = typeof input.maxEdge === 'number' ? input.maxEdge : undefined;
      if (kind === 'artifact') {
        const runId = typeof input.runId === 'string' ? input.runId.trim() : '';
        const artifactId = typeof input.artifactId === 'string' ? input.artifactId.trim() : '';
        if (!runId || !artifactId) return { ok: false, error: { code: 'INVALID_INPUT' } };
        if (!ctx.readArtifactBytes) return { ok: false, error: { code: 'ARTIFACT_UNAVAILABLE' } };
        const loaded = ctx.readArtifactBytes(runId, artifactId);
        const value = await ctx.attachmentPreview.buildPreviewForSource(
          {
            name: loaded.name,
            mimeType: loaded.mimeType,
            bytes: loaded.bytes,
          },
          maxEdge,
        );
        return { ok: true, value };
      }

      const attachmentId = typeof input.attachmentId === 'string' ? input.attachmentId.trim() : '';
      if (!attachmentId) return { ok: false, error: { code: 'INVALID_INPUT', details: { field: 'attachmentId' } } };
      if (!ctx.readAttachmentBytes) return { ok: false, error: { code: 'ATTACHMENT_UNAVAILABLE' } };

      let owner: ObjectRef | undefined;
      if (input.owner !== undefined) {
        if (!input.owner || typeof input.owner !== 'object' || Array.isArray(input.owner)) {
          return { ok: false, error: { code: 'INVALID_INPUT', details: { field: 'owner' } } };
        }
        const rawOwner = input.owner as Record<string, unknown>;
        if (
          (rawOwner.kind !== 'bot' && rawOwner.kind !== 'flow') ||
          typeof rawOwner.id !== 'string' ||
          !rawOwner.id.trim()
        ) {
          return { ok: false, error: { code: 'INVALID_INPUT', details: { field: 'owner' } } };
        }
        owner = { kind: rawOwner.kind, id: rawOwner.id.trim() };
      }

      const loaded = ctx.readAttachmentBytes(attachmentId, owner);
      const storedMeta = ctx.store.get<AttachmentMeta>(STORE_TABLES.attachments, attachmentId);
      const value = await ctx.attachmentPreview.buildPreviewForSource(
        {
          name: loaded.name,
          mimeType: loaded.mimeType,
          bytes: loaded.bytes,
          sha256: storedMeta?.sha256,
        },
        maxEdge,
      );
      return { ok: true, value };
    } catch (error) {
      if (error instanceof HostError) return { ok: false, error: { code: error.code, details: error.details } };
      return { ok: false, error: { code: 'APPLICATION_ERROR' } };
    }
  },

  'remote.pushRegister': async (ctx, input, device) => {
    if (!ctx.pushService) return { ok: false, error: { code: 'ACTION_UNSUPPORTED' } };
    try {
      return { ok: true, value: await ctx.pushService.register(device.deviceId, input) };
    } catch (error) {
      if (error instanceof HostError) return { ok: false, error: { code: error.code, details: error.details } };
      return { ok: false, error: { code: 'APPLICATION_ERROR' } };
    }
  },

  'remote.pushUnregister': async (ctx, _input, device) => {
    if (!ctx.pushService) return { ok: false, error: { code: 'ACTION_UNSUPPORTED' } };
    return { ok: true, value: await ctx.pushService.unregister(device.deviceId) };
  },

  'dictation.transcribe': async (ctx, input, device, policy) => {
    if (typeof input.transferId !== 'string' || !input.transferId.trim()) return undefined;
    const consumed = ctx.transferManager.consumeRawTransferBytes(device.deviceId, input.transferId);
    if (!consumed.ok) {
      return {
        ok: false,
        error: { code: consumed.code, ...(consumed.details ? { details: consumed.details } : {}) },
      };
    }
    const { transferId: _tid, ...rest } = input;
    return ctx.invokeHostAction('dictation.transcribe', {
      ...rest,
      wavBase64: consumed.bytes.toString('base64'),
      origin: ctx.buildAuthoritativeOrigin(device, policy),
    });
  },

  'search.global': async (ctx, input, _device, policy) => {
    const { principalId: _ignoredPrincipal, ...rest } = input;
    return ctx.invokeHostAction('search.global', {
      ...rest,
      principalId: policy.id,
    });
  },

  'composer.mentionCatalog': async (ctx, input, device, policy) => {
    const { principalId: _ignoredPrincipal, ...rest } = input;
    return ctx.invokeHostAction('composer.mentionCatalog', {
      ...rest,
      principalId: policy.id,
      origin: ctx.buildAuthoritativeOrigin(device, policy),
    });
  },

  'inbox.snapshot': handleInboxAction,
  'sessions.overview': handleInboxAction,
  'inbox.dismiss': handleInboxAction,
  'inbox.undismiss': handleInboxAction,
  'inbox.batchAction': handleInboxAction,
  'inbox.markAllRead': handleInboxAction,
  'inbox.undo': handleInboxAction,

  'library.list': handleLibraryAction,
  'library.get': handleLibraryAction,
  'library.preview': handleLibraryAction,
  'library.stageToTarget': handleLibraryAction,

  'usage.summary': handleUsageScopedAction,
  'usage.breakdown': handleUsageScopedAction,

  'usage.quotas': async (ctx, input, _device, policy) => {
    if (!isOwnerPolicy(policy)) {
      const localDay = localDayKey(ctx.now());
      const monthPrefix = localDay.slice(0, 7);
      const snap = ctx.readPrincipalUsage
        ? ctx.readPrincipalUsage(policy.id, localDay, monthPrefix)
        : defaultReadUsageFromStore(ctx.store, policy.id, localDay, monthPrefix);
      const dailyTokensUsed = snap.dailyTokens;
      const monthlyUsdSpent = snap.monthlyUsd;
      return {
        ok: true,
        value: {
          scope: 'member',
          principalId: policy.id,
          displayName: policy.displayName,
          dailyTokensUsed,
          dailyTokenLimit: policy.quota?.dailyTokenLimit ?? null,
          monthlyUsdSpent: Math.round(monthlyUsdSpent * 10_000) / 10_000,
          monthlyUsdSoftCap: policy.quota?.monthlyUsdSoftCap ?? null,
          monthlyUsdHardCap: policy.quota?.monthlyUsdHardCap ?? null,
        },
      };
    }
    const res = await ctx.invokeHostAction('usage.quotas', {
      forceRefresh: input.forceRefresh === true,
      refreshIfStale: input.refreshIfStale === true,
    });
    if (!res.ok) return res;
    return {
      ok: true,
      value: {
        scope: 'owner',
        connections: Array.isArray(res.value) ? res.value : [],
      },
    };
  },
};
