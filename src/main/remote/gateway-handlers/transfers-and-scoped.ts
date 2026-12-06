import { HostError, type Data, type Item, type Store } from '../../../shared/host';
import { getBotGrantMode, getFlowGrantMode, isOwnerPolicy } from '../acl';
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
  'remote.transferInit': async (ctx, input, device) => {
    if (input.direction === 'download' && input.kind === 'attachment') {
      const caps = device.capabilities ?? ctx.negotiatedCapabilities(device.deviceId);
      if (!caps.has('attachment-download-v1')) {
        return {
          ok: false,
          error: { code: 'REMOTE_ACTION_NOT_ALLOWED', details: { capability: 'attachment-download-v1' } },
        };
      }
    }
    try {
      return { ok: true, value: ctx.transferManager.initTransfer(device.deviceId, input) };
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
        const stored = ctx.store.get<Item & Data>('attachments', meta.id);
        if (stored) {
          ctx.store.put('attachments', { ...stored, uploadedByPrincipalId: policy.id });
        }
      }
    }
    return committed;
  },

  'remote.transferCancel': async (ctx, input, device) => ({
    ok: true,
    value: ctx.transferManager.cancelTransfer(device.deviceId, input),
  }),

  'remote.transferPullChunk': async (ctx, input, device) => {
    try {
      return { ok: true, value: ctx.transferManager.pullDownloadChunk(device.deviceId, input) };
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
      const ts = ctx.now();
      const date = new Date(ts);
      const localDay = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
      const monthPrefix = localDay.slice(0, 7);
      let dailyTokensUsed = 0;
      let monthlyUsdSpent = 0;
      if (ctx.readPrincipalUsage) {
        const snap = ctx.readPrincipalUsage(policy.id, localDay, monthPrefix);
        dailyTokensUsed = snap.dailyTokens;
        monthlyUsdSpent = snap.monthlyUsd;
      } else {
        const db = (ctx.store as Store & { db?: import('node:sqlite').DatabaseSync }).db;
        if (db) {
          try {
            const dayRow = db
              .prepare(
                'SELECT COALESCE(SUM(total_tokens), 0) AS total FROM usage_ledger WHERE principal_id = ? AND local_day = ?',
              )
              .get(policy.id, localDay) as { total?: number } | undefined;
            const monthRow = db
              .prepare(
                "SELECT COALESCE(SUM(cost_usd), 0) AS total FROM usage_ledger WHERE principal_id = ? AND local_day LIKE ? AND cost_kind = 'actual_estimate'",
              )
              .get(policy.id, `${monthPrefix}%`) as { total?: number } | undefined;
            dailyTokensUsed = Number(dayRow?.total ?? 0);
            monthlyUsdSpent = Number(monthRow?.total ?? 0);
          } catch {
            // Ignore if ledger table is unavailable in minimal unit tests.
          }
        }
      }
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
    const res = await ctx.invokeHostAction('usage.quotas', { forceRefresh: input.forceRefresh === true });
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
