import { isActiveRunStatus, type RemoteTopic } from '@tidehand/remote-protocol';
import { type ActiveEntityRunInput, collectActiveEntityRunsFromList } from '../../../shared/active-entity-runs';
import {
  dismissedBotReply,
  findUnansweredSessionRun,
  isFailedDisplayRun,
  isSupersededSteerRun,
  type HostResponse,
  type Run,
} from '../../../shared/host';
import { STORE_TABLES } from '../../../shared/store-tables';
import { queryActiveRuns } from '../../storage/indexed-queries';
import { isOwnerPolicy, isRunWaitingOnlyOnDelegatedApproval } from '../acl';
import { projectRemoteResult } from '../projector';
import { rewriteRemotePayloadProjectLinks } from '../project-link-rewrite';
import type { GatewayNativeActionHandler } from './types';

function isInternalProactiveReflection(raw: unknown): boolean {
  if (!raw || typeof raw !== 'object') return false;
  const req = (raw as { request?: { trigger?: unknown; origin?: { kind?: unknown } } }).request;
  return (
    req?.trigger === 'proactive' && (req.origin?.kind === 'heartbeat_bootstrap' || req.origin?.kind === 'loop_capture')
  );
}

/**
 * Ephemeral subagent child runs belong inside their parent run's subagent step group
 * (and `subagents.inspect`), never as standalone top-level conversation streams or
 * cross-session fallback active runs for unrelated sessions of the same BOT.
 */
function isEphemeralSubagentChildRun(raw: unknown): boolean {
  if (!raw || typeof raw !== 'object') return false;
  const req = (raw as { request?: { origin?: { ephemeralSubagent?: unknown } } }).request;
  return req?.origin?.ephemeralSubagent === true;
}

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
        ...(latest.trigger === 'schedule_trial' ? { trigger: 'schedule_trial' } : {}),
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

  'remote.ackRelayMigration': async (ctx, input, device) => {
    const revision =
      typeof input.revision === 'number' && Number.isSafeInteger(input.revision) && input.revision > 0
        ? input.revision
        : 0;
    const status = input.status === 'applied' || input.status === 'blocked' ? input.status : undefined;
    const reason =
      input.reason === 'PINNED_TRANSPORT_UNAVAILABLE' || input.reason === 'INVALID_ENDPOINT' ? input.reason : undefined;
    if (!revision || !status) {
      return { ok: false, error: { code: 'INVALID_INPUT', details: { field: 'revision' } } };
    }
    ctx.onRelayMigrationAck?.(device.deviceId, {
      revision,
      status,
      ...(reason ? { reason } : {}),
    });
    return {
      ok: true,
      value: { ok: true, acknowledgedRevision: revision },
    };
  },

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

    const origin = ctx.buildAuthoritativeOrigin(device, policy);
    const sessionsRes = await ctx
      .invokeHostAction(
        'conversations.list',
        includeArchived ? { botId, includeArchived: true, origin } : { botId, origin },
      )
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
    if (requestedSessionId && !accessibleIds.has(requestedSessionId))
      return { ok: false, error: { code: 'CONVERSATION_NOT_FOUND' } };
    const activeSessionId = requestedSessionId ?? defaultSession?.id ?? null;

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
    const visibleScopedRuns = Array.isArray(scopedRuns)
      ? scopedRuns.filter((r) => !isInternalProactiveReflection(r) && !isEphemeralSubagentChildRun(r))
      : [];
    const activeRuns = visibleScopedRuns.filter((r) => {
      if (!r || typeof r !== 'object') return false;
      return isActiveRunStatus((r as { status?: unknown }).status);
    });
    let newestSessionRun = (() => {
      if (!activeSessionId || visibleScopedRuns.length === 0) return undefined;
      const sessionRuns = visibleScopedRuns
        .filter((r) => {
          if (!r || typeof r !== 'object') return false;
          if (isSupersededSteerRun(r as { status?: unknown; error?: unknown; steeredIntoRunId?: unknown })) {
            return false;
          }
          const req = (r as { request?: { target?: { sessionId?: unknown } } }).request;
          return req?.target?.sessionId === activeSessionId;
        })
        .sort((a, b) => {
          const ta = Number((a as { createdAt?: unknown }).createdAt ?? 0);
          const tb = Number((b as { createdAt?: unknown }).createdAt ?? 0);
          return tb - ta;
        });
      return sessionRuns[0] as Run | undefined;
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
    const rawPage = pageRes.ok
      ? ctx.aclEnforcer.filterRpcResult(policy, 'conversations.page', { botId }, pageRes.value)
      : null;
    // Other sessions can fill the entire BOT-wide window. Keep its active subscriptions intact.
    if (!newestSessionRun && activeSessionId && runsRes.ok) {
      const tail = (rawPage as { items?: { id: string; role: string; runId?: string }[] } | null)?.items?.at(-1);
      if (tail?.role === 'user') {
        const scope = { botId, sessionId: activeSessionId };
        const recent = await ctx
          .invokeHostAction('runs.list', { ...scope, limit: 30, origin: { principalId: policy.id } })
          .catch(() => undefined);
        const scoped = recent?.ok && ctx.aclEnforcer.filterRpcResult(policy, 'runs.list', scope, recent.value);
        if (Array.isArray(scoped)) newestSessionRun = findUnansweredSessionRun(scoped, botId, activeSessionId, tail);
      }
    }
    const latestFailedRun = isFailedDisplayRun(newestSessionRun) ? newestSessionRun : null;
    const dismissedFailedRun = dismissedBotReply(newestSessionRun);
    const rewrittenPage = rawPage
      ? rewriteRemotePayloadProjectLinks(
          ctx.store,
          policy,
          'conversations.page',
          { botId, sessionId: activeSessionId },
          rawPage,
          { dataRoot: ctx.dataRoot },
        )
      : null;
    const projectedPageForEtag = rewrittenPage ? projectRemoteResult('conversations.page', rewrittenPage) : null;
    const etag = projectedPageForEtag ? ctx.computePayloadEtag(projectedPageForEtag) : undefined;
    const pageUnchanged = Boolean(
      activeSessionId && etag && ifNoneMatch && ifNoneMatch === etag && ifNoneMatchSessionId === activeSessionId,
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
        ...(dismissedFailedRun ? { dismissedFailedRun } : {}),
        turnChanges: Array.isArray(scopedTurnChanges) ? scopedTurnChanges : [],
        controlActions: Array.isArray(scopedControlActions) ? scopedControlActions : [],
      },
    };
  },

  'remote.syncSnapshot': async (ctx, input, device, policy) => {
    const syncRevision = ctx.getSyncRevision();
    const syncEpoch = ctx.getSyncEpoch?.() ?? '';
    const sinceRevision =
      typeof input.sinceRevision === 'number' && Number.isInteger(input.sinceRevision) ? input.sinceRevision : 0;
    const sinceAclVersion =
      typeof input.sinceAclVersion === 'number' && Number.isInteger(input.sinceAclVersion) ? input.sinceAclVersion : -1;
    const sinceEpoch = typeof input.sinceEpoch === 'string' ? input.sinceEpoch.trim() : '';

    const safeInvoke = (act: string, payload: Record<string, unknown> = {}): Promise<HostResponse> =>
      ctx.invokeHostAction(act, payload).catch(() => ({ ok: false as const, error: { code: 'APPLICATION_ERROR' } }));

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

    const collectActiveEntityRuns = (flowStepsById: ReadonlyMap<string, number>) => {
      const rawActiveRuns = queryActiveRuns(ctx.store).filter(
        (run) =>
          isActiveRunStatus(run.status) && !isInternalProactiveReflection(run) && !isEphemeralSubagentChildRun(run),
      );
      const scopedActiveRuns = ctx.aclEnforcer.filterRpcResult(policy, 'runs.list', {}, rawActiveRuns);
      const normalized = Array.isArray(scopedActiveRuns)
        ? (scopedActiveRuns as Run[]).map((run) =>
            isRunWaitingOnlyOnDelegatedApproval(ctx.store, policy, run) ? { ...run, status: 'running' as const } : run,
          )
        : [];
      return collectActiveEntityRunsFromList(normalized as ActiveEntityRunInput[], flowStepsById);
    };

    if (
      syncEpoch.length > 0 &&
      sinceEpoch === syncEpoch &&
      sinceRevision > 0 &&
      sinceRevision === syncRevision &&
      sinceAclVersion === policy.version
    ) {
      const attRes = await safeInvoke('attention.list');
      const storedFlowSteps = new Map<string, number>();
      for (const rawFlow of ctx.store.list<{ id: string; steps?: unknown }>(STORE_TABLES.flows)) {
        if (rawFlow && typeof rawFlow.id === 'string' && Array.isArray(rawFlow.steps)) {
          storedFlowSteps.set(rawFlow.id, rawFlow.steps.length);
        }
      }
      return {
        ok: true,
        value: {
          unchanged: true,
          revision: syncRevision,
          aclVersion: policy.version,
          syncEpoch,
          attentions: scopeAndProject('attention.list', attRes),
          activeEntityRuns: collectActiveEntityRuns(storedFlowSteps),
        },
      };
    }
    const caps = device.capabilities ?? ctx.negotiatedCapabilities(device.deviceId);
    const includeBotGroups = caps.has('bot-groups-v1');
    const includeFlowGroups = caps.has('flow-groups-v1');
    const includeGroupChats = caps.has('group-chat-v1');
    const includeUnifiedInbox = caps.has('unified-inbox-v1');
    const includeProjects = caps.has('projects-v1');
    const skipped = (): Promise<HostResponse> => Promise.resolve({ ok: false as const, error: { code: 'SKIPPED' } });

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
      projectsRes,
    ] = await Promise.all([
      safeInvoke('bots.list', { origin: authoritativeOrigin }),
      safeInvoke('flows.list'),
      safeInvoke('schedules.list', { origin: authoritativeOrigin }),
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
      includeProjects ? safeInvoke('projects.list', { includeArchived: true, origin: authoritativeOrigin }) : skipped(),
    ]);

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

    const activeEntityRuns = collectActiveEntityRuns(flowStepsById);

    return {
      ok: true,
      value: {
        unchanged: false,
        revision: syncRevision,
        aclVersion: policy.version,
        ...(syncEpoch ? { syncEpoch } : {}),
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
        ...(includeProjects && projectsRes.ok
          ? {
              projects: (() => {
                const scoped = ctx.aclEnforcer.filterRpcResult(policy, 'projects.list', {}, projectsRes.value);
                const projected = projectRemoteResult('projects.list', scoped);
                return projected &&
                  typeof projected === 'object' &&
                  Array.isArray((projected as { projects?: unknown[] }).projects)
                  ? (projected as { projects: unknown[] }).projects
                  : [];
              })(),
            }
          : {}),
      },
    };
  },
};
