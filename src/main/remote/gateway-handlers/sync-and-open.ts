import { type ActiveEntityRunSummary, isActiveRunStatus, type RemoteTopic } from '@tidehand/remote-protocol';
import type { HostResponse } from '../../../shared/host';
import { isOwnerPolicy } from '../acl';
import { projectRemoteResult } from '../projector';
import type { GatewayNativeActionHandler } from './types';

function enrichScheduleRulesWithLatestOccurrence(projected: { rules: unknown[]; occurrences?: unknown[] }): unknown[] {
  const rulesList = projected.rules;
  const occurrencesList = Array.isArray(projected.occurrences) ? projected.occurrences : [];
  const latestBySchedule = new Map<string, Record<string, unknown>>();
  for (const rawOcc of occurrencesList) {
    if (!rawOcc || typeof rawOcc !== 'object') continue;
    const occ = rawOcc as Record<string, unknown>;
    const sid = typeof occ.scheduleId === 'string' ? occ.scheduleId : '';
    if (!sid) continue;
    const occTime = Number(occ.actualStartedAt ?? occ.scheduledForUtc ?? 0);
    const occNominal = typeof occ.nominalLocal === 'string' ? occ.nominalLocal : '';
    const prev = latestBySchedule.get(sid);
    const prevTime = prev ? Number(prev.actualStartedAt ?? prev.scheduledForUtc ?? 0) : -1;
    const prevNominal = prev && typeof prev.nominalLocal === 'string' ? prev.nominalLocal : '';
    if (!prev || occTime > prevTime || (occTime === prevTime && occNominal.localeCompare(prevNominal) > 0)) {
      latestBySchedule.set(sid, occ);
    }
  }
  return rulesList.map((rawRule) => {
    if (!rawRule || typeof rawRule !== 'object') return rawRule;
    const rule = rawRule as Record<string, unknown>;
    const sid = typeof rule.id === 'string' ? rule.id : '';
    const latest = sid ? latestBySchedule.get(sid) : undefined;
    if (!latest) return rule;
    const status = typeof latest.status === 'string' ? latest.status : 'claimed';
    const runStatus = typeof latest.runStatus === 'string' ? latest.runStatus : undefined;
    const lastOutcome =
      runStatus === 'failed'
        ? 'failed'
        : status === 'blocked' || status === 'missed' || status === 'skipped'
          ? status
          : runStatus === 'completed' || runStatus === 'succeeded'
            ? 'succeeded'
            : undefined;
    return {
      ...rule,
      ...(lastOutcome ? { lastOutcome } : {}),
      lastOccurrence: {
        status,
        ...(runStatus ? { runStatus } : {}),
        ...(typeof latest.nominalLocal === 'string' ? { nominalLocal: latest.nominalLocal } : {}),
        ...(typeof latest.actualStartedAt === 'number' ? { actualStartedAt: latest.actualStartedAt } : {}),
        ...(typeof latest.scheduledForUtc === 'number' ? { scheduledForUtc: latest.scheduledForUtc } : {}),
        ...(typeof latest.runId === 'string' ? { runId: latest.runId } : {}),
        ...(typeof latest.reason === 'string' ? { reason: latest.reason } : {}),
      },
    };
  });
}

export const SYNC_AND_OPEN_HANDLERS: Readonly<Record<string, GatewayNativeActionHandler>> = {
  'remote.hostSummary': async (ctx, _input, _device, policy) => ({
    ok: true,
    value: ctx.buildEnrichedHostSummary(policy),
  }),

  'conversations.openBot': async (ctx, input, device, policy) => {
    const botId = typeof input.botId === 'string' ? input.botId.trim() : '';
    if (!botId) return { ok: false, error: { code: 'INVALID_INPUT', details: { field: 'botId' } } };
    const limit =
      typeof input.limit === 'number' && Number.isFinite(input.limit)
        ? Math.max(1, Math.min(200, Math.floor(input.limit)))
        : 50;
    const requestedSessionId =
      typeof input.sessionId === 'string' && input.sessionId.trim() ? input.sessionId.trim() : undefined;
    const includeArchived = input.includeArchived === true;
    const ifNoneMatch =
      typeof input.ifNoneMatch === 'string' && input.ifNoneMatch.trim() ? input.ifNoneMatch.trim() : undefined;
    const ifNoneMatchSessionId =
      typeof input.ifNoneMatchSessionId === 'string' && input.ifNoneMatchSessionId.trim()
        ? input.ifNoneMatchSessionId.trim()
        : undefined;

    const sessionsRes = await ctx
      .invokeHostAction('conversations.list', includeArchived ? { botId, includeArchived: true } : { botId })
      .catch(() => ({
        ok: false as const,
        error: { code: 'APPLICATION_ERROR' },
      }));
    if (!sessionsRes.ok) return sessionsRes;
    const scopedSessions = ctx.aclEnforcer.filterRpcResult(policy, 'conversations.list', { botId }, sessionsRes.value);
    const sessions = Array.isArray(scopedSessions) ? scopedSessions : [];
    const sessionObjects = sessions.filter((item): item is { id: string; archived?: unknown; purpose?: unknown } =>
      Boolean(item && typeof item === 'object' && typeof (item as { id?: unknown }).id === 'string'),
    );
    const accessibleIds = new Set(sessionObjects.map((item) => item.id).filter(Boolean));
    const defaultSession =
      sessionObjects.find((item) => item.archived !== true && (!item.purpose || item.purpose === 'chat')) ??
      sessionObjects.find((item) => item.archived !== true) ??
      sessionObjects[0];
    const activeSessionId =
      requestedSessionId && accessibleIds.has(requestedSessionId) ? requestedSessionId : (defaultSession?.id ?? null);

    // Flush any buffered run deltas for this device before snapshotting `runs.list`
    // so coalesced stream frames never overlap with the returned `activeRuns` cursor.
    ctx.eventBus.flushDeviceRunDeltas(device.deviceId);

    const [pageRes, runsRes, turnChangesRes, controlActionsRes] = await Promise.all([
      activeSessionId
        ? ctx.invokeHostAction('conversations.page', { botId, sessionId: activeSessionId, limit }).catch(() => ({
            ok: false as const,
            error: { code: 'APPLICATION_ERROR' },
          }))
        : Promise.resolve({ ok: true as const, value: null }),
      ctx.invokeHostAction('runs.list', { botId, limit: 30, origin: { principalId: policy.id } }).catch(() => ({
        ok: false as const,
        error: { code: 'APPLICATION_ERROR' },
      })),
      activeSessionId && (isOwnerPolicy(policy) || policy.capabilities.workspaceBrowseAndDiff)
        ? ctx.invokeHostAction('turnChanges.list', { botId, sessionId: activeSessionId }).catch(() => ({
            ok: false as const,
            error: { code: 'APPLICATION_ERROR' },
          }))
        : Promise.resolve({ ok: true as const, value: [] }),
      activeSessionId
        ? ctx.invokeHostAction('controlActions.list', { botId, sessionId: activeSessionId }).catch(() => ({
            ok: false as const,
            error: { code: 'APPLICATION_ERROR' },
          }))
        : Promise.resolve({ ok: true as const, value: [] }),
    ]);

    const scopedRuns = runsRes.ok ? ctx.aclEnforcer.filterRpcResult(policy, 'runs.list', { botId }, runsRes.value) : [];
    const activeRuns = Array.isArray(scopedRuns)
      ? scopedRuns.filter((r) => {
          if (!r || typeof r !== 'object') return false;
          return isActiveRunStatus((r as { status?: unknown }).status);
        })
      : [];
    const latestFailedRun = (() => {
      if (!activeSessionId || !Array.isArray(scopedRuns)) return null;
      const sessionRuns = scopedRuns
        .filter((r) => {
          if (!r || typeof r !== 'object') return false;
          const req = (r as { request?: { target?: { sessionId?: unknown } } }).request;
          return req?.target?.sessionId === activeSessionId;
        })
        .sort((a, b) => {
          const ta = Number((a as { createdAt?: unknown }).createdAt ?? 0);
          const tb = Number((b as { createdAt?: unknown }).createdAt ?? 0);
          return tb - ta;
        });
      const newest = sessionRuns[0] as { status?: unknown; error?: unknown; errorDismissed?: unknown } | undefined;
      if (!newest || newest.errorDismissed === true) return null;
      if ((newest.status === 'failed' || newest.status === 'interrupted') && typeof newest.error === 'string') {
        return newest;
      }
      return null;
    })();
    const scopedTurnChanges =
      activeSessionId && turnChangesRes.ok
        ? ctx.aclEnforcer.filterRpcResult(
            policy,
            'turnChanges.list',
            { botId, sessionId: activeSessionId },
            turnChangesRes.value,
          )
        : [];
    const scopedControlActions =
      activeSessionId && controlActionsRes.ok
        ? ctx.aclEnforcer.filterRpcResult(
            policy,
            'controlActions.list',
            { botId, sessionId: activeSessionId },
            controlActionsRes.value,
          )
        : [];
    const rawPage = pageRes.ok ? pageRes.value : null;
    const projectedPageForEtag = rawPage ? projectRemoteResult('conversations.page', rawPage) : null;
    const etag = projectedPageForEtag ? ctx.computePayloadEtag(projectedPageForEtag) : undefined;
    const pageUnchanged = Boolean(
      activeSessionId &&
        etag &&
        ifNoneMatch &&
        ifNoneMatch === etag &&
        (!ifNoneMatchSessionId || ifNoneMatchSessionId === activeSessionId),
    );

    // Auto-subscribe to this BOT's session stream and any currently active runs.
    const autoTopics: RemoteTopic[] = [`bot:${botId}:sessions`];
    for (const r of activeRuns) {
      if (r && typeof r === 'object' && typeof (r as { id?: unknown }).id === 'string') {
        autoTopics.push(`run:${(r as { id: string }).id}`);
      }
    }
    ctx.eventBus.subscribeIfRoom(device.deviceId, autoTopics);

    return {
      ok: true,
      value: {
        sessions,
        activeSessionId,
        page: pageUnchanged ? null : rawPage,
        ...(pageUnchanged ? { pageUnchanged: true } : {}),
        ...(etag ? { etag } : {}),
        activeRuns,
        latestFailedRun,
        turnChanges: Array.isArray(scopedTurnChanges) ? scopedTurnChanges : [],
        controlActions: Array.isArray(scopedControlActions) ? scopedControlActions : [],
      },
    };
  },

  'remote.syncSnapshot': async (ctx, input, device, policy) => {
    const syncRevision = ctx.getSyncRevision();
    const sinceRevision =
      typeof input.sinceRevision === 'number' && Number.isInteger(input.sinceRevision) ? input.sinceRevision : 0;
    const sinceAclVersion =
      typeof input.sinceAclVersion === 'number' && Number.isInteger(input.sinceAclVersion) ? input.sinceAclVersion : -1;
    if (sinceRevision > 0 && sinceRevision === syncRevision && sinceAclVersion === policy.version) {
      return {
        ok: true,
        value: {
          unchanged: true,
          revision: syncRevision,
          aclVersion: policy.version,
        },
      };
    }
    const caps = device.capabilities ?? ctx.negotiatedCapabilities(device.deviceId);
    const includeBotGroups = caps.has('bot-groups-v1');
    const includeFlowGroups = caps.has('flow-groups-v1');
    const includeGroupChats = caps.has('group-chat-v1');
    const includeUnifiedInbox = caps.has('unified-inbox-v1');
    const skipped = (): Promise<HostResponse> => Promise.resolve({ ok: false as const, error: { code: 'SKIPPED' } });
    const safeInvoke = (act: string, payload: Record<string, unknown> = {}): Promise<HostResponse> =>
      ctx.invokeHostAction(act, payload).catch(() => ({ ok: false as const, error: { code: 'APPLICATION_ERROR' } }));

    const authoritativeOrigin = ctx.buildAuthoritativeOrigin(device, policy);
    const [
      botsRes,
      flowsRes,
      schedulesRes,
      attRes,
      botGroupsRes,
      sidebarPrefsRes,
      groupChatsRes,
      flowGroupsRes,
      inboxRes,
      runsRes,
    ] = await Promise.all([
      safeInvoke('bots.list', { origin: authoritativeOrigin }),
      safeInvoke('flows.list'),
      safeInvoke('schedules.list'),
      safeInvoke('attention.list'),
      includeBotGroups ? safeInvoke('botGroups.list') : skipped(),
      includeBotGroups ? safeInvoke('sidebarPrefs.get', { origin: authoritativeOrigin }) : skipped(),
      includeGroupChats ? safeInvoke('groupChats.list', { origin: authoritativeOrigin }) : skipped(),
      includeFlowGroups ? safeInvoke('flowGroups.list') : skipped(),
      includeUnifiedInbox
        ? safeInvoke('inbox.snapshot', {
            includeResolved: false,
            limit: 80,
            origin: authoritativeOrigin,
          })
        : skipped(),
      safeInvoke('runs.list', { limit: 40 }),
    ]);

    const scopeAndProject = (act: string, res: HostResponse) => {
      if (!res.ok) return [];
      const scoped = ctx.aclEnforcer.filterRpcResult(policy, act, {}, res.value);
      const projected = projectRemoteResult(act, scoped);
      if (Array.isArray(projected)) return projected;
      if (
        act === 'schedules.list' &&
        projected &&
        typeof projected === 'object' &&
        Array.isArray((projected as { rules?: unknown }).rules)
      ) {
        return enrichScheduleRulesWithLatestOccurrence(projected as { rules: unknown[]; occurrences?: unknown[] });
      }
      return [];
    };

    const projectedFlows = scopeAndProject('flows.list', flowsRes);
    const flowStepsById = new Map<string, number>();
    for (const rawFlow of projectedFlows) {
      if (rawFlow && typeof rawFlow === 'object') {
        const f = rawFlow as { id?: unknown; steps?: unknown };
        if (typeof f.id === 'string' && Array.isArray(f.steps)) {
          flowStepsById.set(f.id, f.steps.length);
        }
      }
    }

    const activeEntityRuns: ActiveEntityRunSummary[] = [];
    for (const rawRun of scopeAndProject('runs.list', runsRes)) {
      if (!rawRun || typeof rawRun !== 'object') continue;
      const run = rawRun as {
        id?: unknown;
        status?: unknown;
        createdAt?: unknown;
        updatedAt?: unknown;
        steps?: Array<{ status?: string; name?: string }>;
        request?: {
          trigger?: string;
          executor?: { kind?: string; id?: string };
          target?: Record<string, unknown>;
        };
      };
      if (typeof run.id !== 'string' || typeof run.status !== 'string' || !isActiveRunStatus(run.status)) continue;
      const steps = Array.isArray(run.steps) ? run.steps : [];
      const runningStep = steps.find((s) => s?.status === 'running');
      const hasActiveToolStep = Boolean(runningStep);
      const activeToolLabel = typeof runningStep?.name === 'string' ? runningStep.name.slice(0, 60) : undefined;
      const updatedAt =
        typeof run.updatedAt === 'number'
          ? run.updatedAt
          : typeof run.createdAt === 'number'
            ? run.createdAt
            : undefined;
      if (run.request?.trigger === 'group_message' && typeof run.request.target?.groupChatId === 'string') {
        activeEntityRuns.push({
          entityKind: 'group',
          entityId: run.request.target.groupChatId,
          runId: run.id,
          status: run.status,
          hasActiveToolStep,
          ...(activeToolLabel ? { activeToolLabel } : {}),
          ...(typeof run.request.target.groupSessionId === 'string'
            ? { sessionId: run.request.target.groupSessionId }
            : {}),
          ...(updatedAt ? { updatedAt } : {}),
        });
      } else if (run.request?.executor?.kind === 'bot' && typeof run.request.executor.id === 'string') {
        activeEntityRuns.push({
          entityKind: 'bot',
          entityId: run.request.executor.id,
          runId: run.id,
          status: run.status,
          hasActiveToolStep,
          ...(activeToolLabel ? { activeToolLabel } : {}),
          ...(typeof run.request.target?.sessionId === 'string' ? { sessionId: run.request.target.sessionId } : {}),
          ...(updatedAt ? { updatedAt } : {}),
        });
      } else if (run.request?.executor?.kind === 'flow' && typeof run.request.executor.id === 'string') {
        const stepCount = flowStepsById.get(run.request.executor.id) ?? steps.length;
        const completed = steps.filter(
          (s) =>
            s?.status === 'confirmed' ||
            s?.status === 'completed' ||
            s?.status === 'succeeded' ||
            s?.status === 'skipped',
        ).length;
        const stepIndex =
          stepCount > 0 ? Math.min(stepCount, Math.max(1, completed + (hasActiveToolStep ? 1 : 0))) : undefined;
        activeEntityRuns.push({
          entityKind: 'flow',
          entityId: run.request.executor.id,
          runId: run.id,
          status: run.status,
          hasActiveToolStep,
          ...(activeToolLabel ? { activeToolLabel } : {}),
          ...(typeof stepIndex === 'number' ? { stepIndex } : {}),
          ...(stepCount > 0 ? { stepCount } : {}),
          ...(updatedAt ? { updatedAt } : {}),
        });
      }
    }

    return {
      ok: true,
      value: {
        unchanged: false,
        revision: syncRevision,
        aclVersion: policy.version,
        hostSummary: ctx.buildEnrichedHostSummary(policy),
        bots: scopeAndProject('bots.list', botsRes),
        flows: projectedFlows,
        schedules: scopeAndProject('schedules.list', schedulesRes),
        attentions: scopeAndProject('attention.list', attRes),
        activeEntityRuns,
        ...(includeBotGroups
          ? {
              botGroups: scopeAndProject('botGroups.list', botGroupsRes),
              ...(sidebarPrefsRes.ok
                ? { sidebarPrefs: projectRemoteResult('sidebarPrefs.get', sidebarPrefsRes.value) }
                : {}),
            }
          : {}),
        ...(includeGroupChats ? { groupChats: scopeAndProject('groupChats.list', groupChatsRes) } : {}),
        ...(includeFlowGroups ? { flowGroups: scopeAndProject('flowGroups.list', flowGroupsRes) } : {}),
        ...(includeUnifiedInbox && inboxRes.ok
          ? {
              inboxSnapshot: projectRemoteResult(
                'inbox.snapshot',
                ctx.aclEnforcer.filterRpcResult(policy, 'inbox.snapshot', {}, inboxRes.value),
              ),
            }
          : {}),
      },
    };
  },
};
