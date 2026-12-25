import {
  makeInboxItemId,
  type InboxEntityRef,
  type PendingBriefingPublic,
  type ProactiveFeedbackUiBlock,
  type ResolvedInboxItem,
  type UnifiedInboxItem,
  type UnifiedInboxItemKind,
  type UnreadConversationItem,
} from '@tidehand/remote-protocol';
import type { Data, Item, Run } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { OWNER_PRINCIPAL_ID } from '../remote/acl';
import { collectUnrecoveredBadScheduleOccurrences } from '../schedules/end-time-and-cleanup';
import {
  HOST_SECURITY_ALERT_TTL_MS,
  HOST_SECURITY_ALERTS_TABLE,
  type HostSecurityAlertRecord,
} from '../remote/privilege-notification';
import {
  queryActiveChatBotSessions,
  queryActiveGroupSessions,
  queryAttentionRecords,
  queryFlowOptimizationSuggestions,
  queryInboxRunProjections,
  queryLatestAssistantMessagesForBotSessions,
  queryLatestBotMessagesForGroupSessions,
  queryMessagesWithUiBlocksSince,
  queryOpenFollowUps,
  queryPendingAttentionRecords,
  queryPendingMemoryCandidates,
  queryRecordsByIds,
} from '../storage/indexed-queries';
import type { FlowOptimizationSuggestion } from './flow-retrospective-model';
import {
  collectResolvedSkillLearningSuggestions,
  skillLearningSuggestionsSourceProvider,
} from './skill-learning-suggestions';
import { mcpAuthRequiredSourceProvider } from './mcp-auth-inbox-source';
import { digest } from './common';
import { isCandidateExpired } from './memory-model';
import { createInboxTranslator, summarizeAttention } from './inbox-attention-summary';
import { resolveRunEntity } from './inbox-entity-resolver';
import {
  buildFlowSwitchOfferItem,
  collectAutoPausedScheduleItems,
  collectGroupAndScheduleRunFailures,
  extractRunGuardrailSignals,
  type AutoPausedScheduleRow,
} from './inbox-group-and-flow-failures';
import {
  boundInboxDetailText,
  CHANNEL_ERROR_HYSTERESIS_MS,
  clipInboxText as clip,
  collectActiveBotSessionReadState,
  formatInboxRunFailureText,
  isReadPureProactiveFeedbackBlock,
  MAX_INBOX_FEEDBACK_DETAIL_TOTAL_BYTES,
  type InboxProactiveConfigRow as ProactiveConfigRow,
  type InboxSourceContext,
  type InboxSourceProvider,
  type InboxTriageRecord,
  type InboxWatcherRow as WatcherRow,
} from './inbox-types';

type AttentionRow = Item & {
  version: number;
  runId: string;
  kind: 'approval' | 'input';
  status: string;
  details: Data;
  createdAt: number;
  expiresAt?: number;
};

type BotSessionRow = Item & {
  botId: string;
  title?: string;
  purpose?: string;
  archived?: boolean;
  lastReadAt?: number;
  readByPrincipal?: Record<string, number>;
  lastAssistantMessageAt?: number;
  updatedAt: number;
};

type GroupSessionRow = Item & {
  groupChatId: string;
  title?: string;
  archived?: boolean;
  lastReadAt?: number;
  readByPrincipal?: Record<string, number>;
  lastBotMessageAt?: number;
  updatedAt: number;
};

type MemoryCandidateRow = Item & {
  version: number;
  botId: string;
  text: string;
  status: string;
  sourceRefs?: string[];
  targetMemoryId?: string;
  targetVersion?: number;
  createdAt: number;
};

type FollowUpRow = Item & {
  version: number;
  botId: string;
  sessionId: string;
  title: string;
  reason?: string;
  condition?: string;
  dueAt?: number;
  status: string;
  updatedAt: number;
};

type ModelConnectionRow = Item & {
  name?: string;
  provider?: string;
  enabled?: boolean;
  disconnected?: boolean;
  removed?: boolean;
  pendingLogin?: boolean;
  configStatus?: string | { status?: string; code?: string; detail?: string };
  authStatus?: string | { status?: string; code?: string; detail?: string };
  error?: string;
  updatedAt?: number;
};

type ChannelRow = Item & {
  name?: string;
  platform?: string;
  enabled?: boolean;
  status?: string;
  errorCode?: string;
  updatedAt?: number;
};

type ScheduleOccurrenceRow = Item & {
  scheduleId: string;
  status: string;
  trigger?: string;
  reason?: string;
  nominalLocal?: string;
  scheduledForUtc?: number;
  runId?: string;
};

type ScheduleRow = AutoPausedScheduleRow;

type MessageRow = Item & {
  botId: string;
  sessionId: string;
  role?: string;
  text?: string;
  createdAt?: number;
  uiBlocks?: unknown[];
};

const TRANSIENT_MODEL_ERROR_RE =
  /\b(?:429|502|503|504|rate[_ -]?limit(?:ed)?|too many requests|overloaded|temporarily unavailable|timeout|timed out|execution_cancelled|aborted)\b/i;

/** 1. Pending attention requests (tool approvals, structured inputs, secret handoffs, browser handoffs). */
export const attentionSourceProvider: InboxSourceProvider = {
  name: 'attention',
  kinds: ['attention_approval', 'attention_input', 'browser_handoff'],
  collect(ctx) {
    const rows = queryPendingAttentionRecords<AttentionRow>(ctx.store);
    const translateAny = createInboxTranslator(ctx.store);
    const items: UnifiedInboxItem[] = [];
    for (const att of rows) {
      if (att.expiresAt !== undefined && ctx.nowMs >= att.expiresAt) continue;
      const run = ctx.store.get<Run>(STORE_TABLES.runs, att.runId);
      const entity = resolveRunEntity(run, att.details, ctx);
      const isBrowserHandoff = att.details?.type === 'browser_handoff';
      if (isBrowserHandoff && typeof att.details.profileKey === 'string' && att.details.profileKey) {
        ctx.browserHandoffProfiles.add(att.details.profileKey);
      }
      const kind: UnifiedInboxItemKind = isBrowserHandoff
        ? 'browser_handoff'
        : att.kind === 'approval'
          ? 'attention_approval'
          : 'attention_input';
      const { title, summary, titleLocalized, titleTarget } = summarizeAttention(att, translateAny);
      items.push({
        id: makeInboxItemId(kind, att.id),
        kind,
        group: 'decide',
        ref: att.id,
        version: att.version,
        createdAt: att.createdAt,
        updatedAt: att.createdAt,
        expiresAt: att.expiresAt,
        fingerprint: `${att.id}:${att.version}`,
        availability: 'all',
        blocking: true,
        // Per confirmed safety rule D2-A: approvals and interactive inputs NEVER expose batch actions.
        batchActions: [],
        entity,
        title,
        ...(titleLocalized ? { titleLocalized } : {}),
        ...(titleTarget ? { titleTarget } : {}),
        summary,
        payload: { attention: att },
      });
    }
    return items;
  },
};

/** 2. Standalone manual browser human-takeover locks (deduplicated against attention handoffs) & CUA permissions. */
export const browserAndCuaSourceProvider: InboxSourceProvider = {
  name: 'browser_cua',
  kinds: ['browser_handoff', 'cua_permission_missing'],
  collect(ctx) {
    const items: UnifiedInboxItem[] = [];
    const takeovers = ctx.adapters.getBrowserTakeovers?.() ?? [];
    for (const lock of takeovers) {
      if (!lock.profileKey || ctx.browserHandoffProfiles.has(lock.profileKey)) continue;
      const at = lock.updatedAt ?? ctx.nowMs;
      const title = lock.profileName || lock.profileKey;
      const summary = clip(lock.note || lock.reason || lock.url || `Browser profile "${title}" is in human takeover`);
      items.push({
        id: makeInboxItemId('browser_handoff', `lock:${lock.profileKey}`),
        kind: 'browser_handoff',
        group: 'decide',
        ref: `lock:${lock.profileKey}`,
        createdAt: at,
        updatedAt: at,
        fingerprint: `lock:${lock.profileKey}:${lock.reason ?? ''}`,
        availability: 'host_local_only',
        blocking: true,
        batchActions: [],
        entity: { kind: 'system', id: 'browser', name: title },
        title,
        summary,
        payload: {
          manualTakeover: true,
          profileKey: lock.profileKey,
          profileName: title,
          url: lock.url,
          reason: lock.reason,
        },
      });
    }

    const cua = ctx.adapters.getCuaPermissions?.();
    if (cua?.enabled) {
      const missing: string[] = [];
      if (cua.screenRecording && cua.screenRecording !== 'granted') missing.push('screen');
      if (cua.accessibility && cua.accessibility !== 'granted') missing.push('accessibility');
      if (missing.length > 0) {
        const fp = `cua:${missing.sort().join(',')}`;
        items.push({
          id: makeInboxItemId('cua_permission_missing', 'macos_tcc'),
          kind: 'cua_permission_missing',
          group: 'fix',
          ref: 'macos_tcc',
          createdAt: ctx.nowMs,
          updatedAt: ctx.nowMs,
          fingerprint: fp,
          availability: 'host_local_only',
          blocking: false,
          batchActions: ['dismiss'],
          entity: { kind: 'system', id: 'computer_use', name: 'Computer Use' },
          title: 'macOS permissions required for Computer Use',
          summary: `Missing ${missing.join(' & ')} permission(s) in System Settings.`,
          payload: { missingAreas: missing },
        });
      }
    }
    return items;
  },
};

/** 3. Host-local incoming device QR pairing confirmations (strictly Tier D host_local_only). */
export const remotePairingSourceProvider: InboxSourceProvider = {
  name: 'remote_pairing',
  kinds: ['remote_pairing'],
  collect(ctx) {
    const items: UnifiedInboxItem[] = [];
    for (const req of ctx.adapters.getPendingPairings?.() ?? []) {
      if (req.expiresAt <= ctx.nowMs) continue;
      const createdAt = req.createdAt ?? Math.max(0, req.expiresAt - 5 * 60_000);
      items.push({
        id: makeInboxItemId('remote_pairing', req.requestId),
        kind: 'remote_pairing',
        group: 'decide',
        ref: req.requestId,
        createdAt,
        updatedAt: createdAt,
        expiresAt: req.expiresAt,
        fingerprint: `pairing:${req.requestId}`,
        availability: 'host_local_only',
        blocking: true,
        batchActions: [],
        entity: { kind: 'system', id: 'remote_pairing', name: req.deviceName || 'New device' },
        title: req.deviceName || 'New device pairing request',
        summary: `${req.platform} · ${req.source} · ${req.verifyCode}`,
        payload: { pairing: req },
      });
    }
    return items;
  },
};

/**
 * 4. Failed / interrupted BOT turns (latest run per active chat session),
 * failed / guardrail-blocked Flow runs, and active model switch offers.
 */
export const runsAndFailuresSourceProvider: InboxSourceProvider = {
  name: 'runs_failures',
  kinds: ['switch_offer', 'failed_bot_turn', 'failed_flow_run'],
  collect(ctx) {
    const items: UnifiedInboxItem[] = [];
    const sessions = ctx.store.list<BotSessionRow>(STORE_TABLES.bot_sessions);
    const activeSessionsById = new Map<string, BotSessionRow>();
    for (const sess of sessions) {
      if (sess.archived || sess.purpose !== 'chat' || !ctx.activeBotIds.has(sess.botId)) continue;
      activeSessionsById.set(sess.id, sess);
    }

    const runs = queryInboxRunProjections(ctx.store);
    const latestBotRunBySession = new Map<string, Run>();
    const latestFlowRunByFlow = new Map<string, Run>();

    for (const run of runs) {
      if (
        run.request.trigger === 'memory_review' ||
        run.request.trigger === 'memory_curation' ||
        run.request.trigger === 'flow_retrospective' ||
        run.request.trigger === 'flow_builder' ||
        run.request.trigger === 'follow_up' ||
        (run.request.trigger === 'proactive' &&
          (run.request.origin?.kind === 'heartbeat_bootstrap' || run.request.origin?.kind === 'loop_capture'))
      ) {
        continue;
      }
      if (run.request.executor.kind === 'bot') {
        const sessionId = typeof run.request.target.sessionId === 'string' ? run.request.target.sessionId : '';
        if (!sessionId || !activeSessionsById.has(sessionId)) continue;
        const prev = latestBotRunBySession.get(sessionId);
        if (!prev || run.createdAt > prev.createdAt || (run.createdAt === prev.createdAt && run.id > prev.id)) {
          latestBotRunBySession.set(sessionId, run);
        }
      } else if (run.request.executor.kind === 'flow') {
        const flowId = run.request.executor.id;
        if (!ctx.activeFlowIds.has(flowId)) continue;
        const prev = latestFlowRunByFlow.get(flowId);
        if (!prev || run.createdAt > prev.createdAt || (run.createdAt === prev.createdAt && run.id > prev.id)) {
          latestFlowRunByFlow.set(flowId, run);
        }
      }
    }

    // Active BOT session failures & switch offers
    for (const [sessionId, run] of latestBotRunBySession) {
      const sess = activeSessionsById.get(sessionId)!;
      const botId = run.request.executor.id;
      const botName = ctx.botNames.get(botId) ?? botId;
      const at: number = typeof run.endedAt === 'number' ? run.endedAt : run.createdAt;
      const switchOffer = run.switchOffer;
      const hasActiveSwitchOffer =
        Boolean(switchOffer) && !run.needsVerification && ['failed', 'interrupted', 'partial'].includes(run.status);

      if (hasActiveSwitchOffer && switchOffer) {
        const candidateLabel =
          switchOffer.candidate?.modelName ||
          switchOffer.candidate?.modelId ||
          switchOffer.routeName ||
          'Fallback model';
        items.push({
          id: makeInboxItemId('switch_offer', run.id),
          kind: 'switch_offer',
          group: 'decide',
          ref: run.id,
          createdAt: at,
          updatedAt: at,
          fingerprint: `switch:${run.id}`,
          availability: 'all',
          blocking: true,
          batchActions: [],
          entity: {
            kind: 'bot',
            id: botId,
            name: botName,
            sessionId,
            sessionTitle: sess.title,
            runId: run.id,
          },
          title: `Switch to ${candidateLabel}`,
          summary: formatInboxRunFailureText(run, `Fallback available for ${botName}`, switchOffer.reason),
          payload: {
            runId: run.id,
            botId,
            sessionId,
            switchOffer,
            error: run.error,
            errorDetail: run.errorDetail,
          },
        });
        continue;
      }

      const isFailure = run.status === 'failed' || run.status === 'interrupted' || run.status === 'partial';
      const { hasUnattendedBlock, hasBrowserAuth, browserAuth, unattended, guardrailSummary, fingerprintSuffix } =
        extractRunGuardrailSignals(run);

      if (isFailure || hasUnattendedBlock || hasBrowserAuth) {
        const summary = guardrailSummary ?? formatInboxRunFailureText(run, `Run ${run.status}`);
        const canRetryTurn = isFailure && run.request.trigger === 'bot_message';
        const fingerprint =
          hasBrowserAuth || hasUnattendedBlock
            ? `run:${run.id}:${run.status}:${fingerprintSuffix}`
            : `run:${run.id}:${run.status}`;
        items.push({
          id: makeInboxItemId('failed_bot_turn', sessionId),
          kind: 'failed_bot_turn',
          group: 'fix',
          ref: sessionId,
          createdAt: run.createdAt,
          updatedAt: at,
          fingerprint,
          availability: 'all',
          blocking: false,
          batchActions: canRetryTurn ? ['dismiss', 'retry_run'] : ['dismiss'],
          entity: {
            kind: 'bot',
            id: botId,
            name: botName,
            sessionId,
            sessionTitle: sess.title,
            runId: run.id,
          },
          title: summary,
          summary,
          payload: {
            runId: run.id,
            botId,
            sessionId,
            status: run.status,
            error: run.error,
            errorDetail: run.errorDetail,
            ...(browserAuth ? { browserAuthRequired: browserAuth } : {}),
            ...(unattended ? { unattendedBlocked: unattended } : {}),
          },
        });
      }
    }

    // Cross-link any pending cumulative retrospective suggestion onto the latest flow failure item.
    const pendingOptByFlow = new Map<string, FlowOptimizationSuggestion>();
    for (const sug of queryFlowOptimizationSuggestions<FlowOptimizationSuggestion>(ctx.store, {
      status: 'pending',
      limit: 100,
    })) {
      if (sug.expiresAt > ctx.nowMs && !pendingOptByFlow.has(sug.flowId)) {
        pendingOptByFlow.set(sug.flowId, sug);
      }
    }

    // Active Flow switch offers, failures, unattended blocks & browser auth walls
    for (const [flowId, run] of latestFlowRunByFlow) {
      const flowName = ctx.flowNames.get(flowId) ?? flowId;
      const flowSwitch = buildFlowSwitchOfferItem(flowId, flowName, run);
      if (flowSwitch) {
        items.push(flowSwitch);
        continue;
      }
      const { hasUnattendedBlock, hasBrowserAuth, browserAuth, unattended, guardrailSummary, fingerprintSuffix } =
        extractRunGuardrailSignals(run);
      const isFailure = run.status === 'failed' || run.status === 'interrupted' || run.status === 'partial';
      if (!isFailure && !hasUnattendedBlock && !hasBrowserAuth) continue;

      const at: number = typeof run.endedAt === 'number' ? run.endedAt : run.createdAt;
      const summary = guardrailSummary ?? formatInboxRunFailureText(run, `Flow ${run.status}`);

      const linkedOpt = pendingOptByFlow.get(flowId);
      items.push({
        id: makeInboxItemId('failed_flow_run', flowId),
        kind: 'failed_flow_run',
        group: 'fix',
        ref: flowId,
        createdAt: run.createdAt,
        updatedAt: at,
        fingerprint: `flowrun:${run.id}:${run.status}:${fingerprintSuffix}`,
        availability: 'all',
        blocking: false,
        batchActions: ['dismiss', 'retry_run'],
        entity: {
          kind: 'flow',
          id: flowId,
          name: flowName,
          runId: run.id,
        },
        title: summary,
        summary,
        payload: {
          runId: run.id,
          flowId,
          status: run.status,
          error: run.error,
          errorDetail: run.errorDetail,
          browserAuthRequired: browserAuth,
          unattendedBlocked: unattended,
          ...(linkedOpt
            ? {
                optimizationSuggestionId: linkedOpt.id,
                optimizationTitle: linkedOpt.title,
              }
            : {}),
        },
      });
    }

    items.push(...collectGroupAndScheduleRunFailures(ctx, runs));
    return items;
  },
};

/**
 * 5. Persistent environment health alerts: broken model auth/keys (suppressing transient 429/503),
 * disconnected IM channels (30s hysteresis), and paused automations / missed schedules.
 */
export const healthAlertsSourceProvider: InboxSourceProvider = {
  name: 'health_alerts',
  kinds: ['model_auth_issue', 'channel_error', 'schedule_or_watcher_paused'],
  collect(ctx) {
    const items: UnifiedInboxItem[] = [];

    // Model connections with persistent auth/config errors
    const connections = ctx.store.list<ModelConnectionRow>(STORE_TABLES.model_connections);
    for (const conn of connections) {
      if (conn.removed || conn.enabled === false) continue;
      const authStatusStr = typeof conn.authStatus === 'string' ? conn.authStatus : conn.authStatus?.status;
      const configStatusStr = typeof conn.configStatus === 'string' ? conn.configStatus : conn.configStatus?.status;
      const authCode = typeof conn.authStatus === 'object' ? conn.authStatus?.code : undefined;
      const configCode = typeof conn.configStatus === 'object' ? conn.configStatus?.code : undefined;
      const authDetail = typeof conn.authStatus === 'object' ? conn.authStatus?.detail : undefined;
      const configDetail = typeof conn.configStatus === 'object' ? conn.configStatus?.detail : undefined;
      const authFailed = authStatusStr === 'failed';
      const configFailed = configStatusStr === 'failed';
      const rawErr = conn.error || authCode || configCode || '';
      const rawDetail = authDetail || configDetail || rawErr;
      const isBroken = conn.disconnected === true || authFailed || configFailed || Boolean(conn.error);
      if (!isBroken) continue;
      if (TRANSIENT_MODEL_ERROR_RE.test(rawErr) || TRANSIENT_MODEL_ERROR_RE.test(rawDetail)) continue;

      const label = conn.name || conn.provider || conn.id;
      const at = conn.updatedAt ?? ctx.nowMs;
      const fp = digest([
        conn.id,
        conn.disconnected ? 'disc' : 'conn',
        authStatusStr,
        authCode,
        configStatusStr,
        conn.error,
      ]);
      const summary = clip(
        rawDetail || (conn.disconnected ? 'Model provider disconnected' : 'Model authentication required'),
      );
      items.push({
        id: makeInboxItemId('model_auth_issue', conn.id),
        kind: 'model_auth_issue',
        group: 'fix',
        ref: conn.id,
        createdAt: at,
        updatedAt: at,
        fingerprint: fp,
        availability: 'read_only_remote',
        blocking: false,
        batchActions: ['dismiss'],
        entity: { kind: 'system', id: `model:${conn.id}`, name: label },
        title: `${label} requires attention`,
        summary,
        payload: {
          connectionId: conn.id,
          provider: conn.provider,
          name: label,
          disconnected: conn.disconnected === true,
          error: rawErr,
        },
      });
    }

    // Enabled IM channels with sustained error / conflict / offline (> 30s hysteresis)
    const channels = ctx.store.list<ChannelRow>(STORE_TABLES.channels);
    for (const ch of channels) {
      if (!ch.enabled) continue;
      if (!ch.status || !['error', 'conflict', 'offline'].includes(ch.status)) continue;
      const updatedAt = ch.updatedAt ?? 0;
      if (updatedAt > 0 && ctx.nowMs - updatedAt < CHANNEL_ERROR_HYSTERESIS_MS) continue;

      const label = ch.name || ch.platform || ch.id;
      const fp = digest([ch.id, ch.status, ch.errorCode]);
      const summary = clip(ch.errorCode ? `${ch.status} (${ch.errorCode})` : `Channel is ${ch.status}`);
      items.push({
        id: makeInboxItemId('channel_error', ch.id),
        kind: 'channel_error',
        group: 'fix',
        ref: ch.id,
        createdAt: updatedAt || ctx.nowMs,
        updatedAt: updatedAt || ctx.nowMs,
        fingerprint: fp,
        availability: 'read_only_remote',
        blocking: false,
        batchActions: ['dismiss'],
        entity: { kind: 'system', id: `channel:${ch.id}`, name: label },
        title: `${label} disconnected`,
        summary,
        payload: {
          channelId: ch.id,
          platform: ch.platform,
          name: label,
          status: ch.status,
          errorCode: ch.errorCode,
        },
      });
    }

    // Auto-paused folder watchers
    for (const watcher of ctx.store.list<WatcherRow>(STORE_TABLES.workspace_watchers)) {
      if (!watcher.pausedReason || !ctx.activeBotIds.has(watcher.botId)) continue;
      const botName = ctx.botNames.get(watcher.botId) ?? watcher.botId;
      const at = watcher.updatedAt ?? ctx.nowMs;
      items.push({
        id: makeInboxItemId('schedule_or_watcher_paused', `watcher:${watcher.id}`),
        kind: 'schedule_or_watcher_paused',
        group: 'fix',
        ref: `watcher:${watcher.id}`,
        createdAt: at,
        updatedAt: at,
        fingerprint: `watcher:${watcher.id}:${watcher.pausedReason}`,
        availability: 'all',
        blocking: false,
        batchActions: ['dismiss'],
        entity: { kind: 'bot', id: watcher.botId, name: botName },
        title: clip(watcher.name || watcher.relativePath || 'Folder watcher paused'),
        summary: clip(watcher.pausedReason),
        payload: {
          kind: 'watcher',
          watcherId: watcher.id,
          botId: watcher.botId,
          pausedReason: watcher.pausedReason,
        },
      });
    }

    // Proactive budget-paused BOTs (today only)
    const todayIso = new Date(ctx.nowMs).toISOString().slice(0, 10);
    for (const cfg of ctx.store.list<ProactiveConfigRow>(STORE_TABLES.proactive_configs)) {
      if (!cfg.enabled || cfg.budgetPausedDate !== todayIso || !ctx.activeBotIds.has(cfg.botId)) continue;
      const botName = ctx.botNames.get(cfg.botId) ?? cfg.botId;
      const at = cfg.updatedAt ?? ctx.nowMs;
      items.push({
        id: makeInboxItemId('schedule_or_watcher_paused', `proactive_budget:${cfg.botId}`),
        kind: 'schedule_or_watcher_paused',
        group: 'fix',
        ref: `proactive_budget:${cfg.botId}`,
        createdAt: at,
        updatedAt: at,
        fingerprint: `proactive_budget:${cfg.botId}:${todayIso}`,
        availability: 'all',
        blocking: false,
        batchActions: ['dismiss'],
        entity: { kind: 'bot', id: cfg.botId, name: botName },
        title: `${botName} proactive check-ins paused for today`,
        summary: 'Daily proactive token or notification budget reached.',
        payload: { kind: 'proactive_budget', botId: cfg.botId, date: todayIso },
      });
    }

    // Auto-paused schedules (paused after consecutive unattended blocks), active terminal-issue
    // one-off/final schedules, and recent missed/blocked occurrences
    const scheduleMap = new Map(ctx.store.list<ScheduleRow>(STORE_TABLES.schedules).map((s) => [s.id, s]));
    items.push(...collectAutoPausedScheduleItems(ctx, scheduleMap.values()));

    const surfacedScheduleIssueIds = new Set<string>();
    for (const sched of scheduleMap.values()) {
      if (sched.deleted || sched.archived || !sched.terminalIssue) continue;
      const targetId = sched.targetId ?? sched.id;
      if (sched.mode === 'flow' && !ctx.activeFlowIds.has(targetId)) continue;
      if (sched.mode !== 'flow' && !ctx.activeBotIds.has(targetId)) continue;
      const entity: InboxEntityRef =
        sched.mode === 'flow'
          ? { kind: 'flow', id: targetId, name: ctx.flowNames.get(targetId) ?? sched.name ?? targetId }
          : {
              kind: 'bot',
              id: targetId,
              name: ctx.botNames.get(targetId) ?? sched.name ?? targetId,
              ...(sched.sessionId ? { sessionId: sched.sessionId } : {}),
            };
      const issue = sched.terminalIssue;
      surfacedScheduleIssueIds.add(sched.id);
      items.push({
        id: makeInboxItemId('schedule_or_watcher_paused', `schedule:${sched.id}`),
        kind: 'schedule_or_watcher_paused',
        group: 'fix',
        ref: `schedule:${sched.id}`,
        createdAt: issue.occurredAt,
        updatedAt: issue.occurredAt,
        fingerprint: `sched_issue:${sched.id}:${issue.kind}:${issue.occurredAt}`,
        availability: 'all',
        blocking: false,
        batchActions: ['dismiss'],
        entity,
        title: clip(sched.name || `Scheduled run ${issue.kind}`),
        summary: clip(`${issue.kind}${issue.reason ? ` · ${issue.reason}` : ''}`),
        payload: {
          kind: 'schedule',
          scheduleId: sched.id,
          ...(issue.occurrenceId ? { occurrenceId: issue.occurrenceId } : {}),
          ...(issue.runId ? { runId: issue.runId } : {}),
          status: issue.kind,
          reason: issue.reason,
        },
      });
    }

    const cutoff = ctx.nowMs - 24 * 60 * 60_000;
    const latestBadOcc = collectUnrecoveredBadScheduleOccurrences(ctx.store, cutoff);
    for (const [scheduleId, occ] of latestBadOcc) {
      if (surfacedScheduleIssueIds.has(scheduleId)) continue;
      const sched = scheduleMap.get(scheduleId);
      if (!sched?.enabled || sched.archived || sched.deleted) continue;
      const targetId = sched.targetId ?? scheduleId;
      const entity: InboxEntityRef =
        sched.mode === 'flow'
          ? { kind: 'flow', id: targetId, name: ctx.flowNames.get(targetId) ?? sched.name ?? targetId }
          : { kind: 'bot', id: targetId, name: ctx.botNames.get(targetId) ?? sched.name ?? targetId };
      const at = occ.scheduledForUtc ?? ctx.nowMs;
      items.push({
        id: makeInboxItemId('schedule_or_watcher_paused', `schedule:${scheduleId}`),
        kind: 'schedule_or_watcher_paused',
        group: 'fix',
        ref: `schedule:${scheduleId}`,
        createdAt: at,
        updatedAt: at,
        fingerprint: `sched:${occ.id}:${occ.status}`,
        availability: 'all',
        blocking: false,
        batchActions: ['dismiss'],
        entity,
        title: clip(sched.name || `Scheduled run ${occ.status}`),
        summary: clip(`${occ.status}${occ.reason ? ` · ${occ.reason}` : ''}`),
        payload: {
          kind: 'schedule',
          scheduleId,
          occurrenceId: occ.id,
          status: occ.status,
          reason: occ.reason,
        },
      });
    }

    return items;
  },
};

/** 6. Cross-BOT pending memory candidates via indexed `memory_candidates` query. */
export const memoryCandidatesSourceProvider: InboxSourceProvider = {
  name: 'memory_candidates',
  kinds: ['memory_candidate'],
  collect(ctx) {
    const rows = queryPendingMemoryCandidates<MemoryCandidateRow>(ctx.store, 200);
    const items: UnifiedInboxItem[] = [];
    for (const cand of rows) {
      if (!ctx.activeBotIds.has(cand.botId) || isCandidateExpired(cand, ctx.nowMs)) continue;
      const botName = ctx.botNames.get(cand.botId) ?? cand.botId;
      const targetMemory = cand.targetMemoryId
        ? ctx.store.get<Item & { text?: string; tier?: string }>(STORE_TABLES.memories, cand.targetMemoryId)
        : undefined;
      const summary = clip(cand.text, 280);
      items.push({
        id: makeInboxItemId('memory_candidate', cand.id),
        kind: 'memory_candidate',
        group: 'suggest',
        ref: cand.id,
        version: cand.version,
        createdAt: cand.createdAt,
        updatedAt: cand.createdAt,
        fingerprint: `mem:${cand.id}:${cand.version}`,
        availability: 'all',
        blocking: false,
        batchActions: ['apply_memory', 'reject_memory'],
        entity: { kind: 'bot', id: cand.botId, name: botName },
        title: summary,
        summary,
        payload: {
          candidateId: cand.id,
          botId: cand.botId,
          version: cand.version,
          text: cand.text,
          targetMemoryId: cand.targetMemoryId,
          targetVersion: cand.targetVersion,
          previousText: typeof targetMemory?.text === 'string' ? targetMemory.text : undefined,
          targetTier: typeof targetMemory?.tier === 'string' ? targetMemory.tier : undefined,
          sourceRefs: cand.sourceRefs ?? [],
        },
      });
    }
    return items;
  },
};

/** 7. Proactive feedback proposals, undelivered deferred briefings, and open follow-ups. */
export const proactiveAndFollowUpsSourceProvider: InboxSourceProvider = {
  name: 'proactive_followups',
  kinds: ['follow_up', 'proactive_feedback'],
  collect(ctx) {
    const items: UnifiedInboxItem[] = [];

    // Open legacy follow-ups (indexed, eliminates 12-way RPC fan-out)
    for (const fu of queryOpenFollowUps<FollowUpRow>(ctx.store, 100)) {
      if (!ctx.activeBotIds.has(fu.botId)) continue;
      const botName = ctx.botNames.get(fu.botId) ?? fu.botId;
      items.push({
        id: makeInboxItemId('follow_up', fu.id),
        kind: 'follow_up',
        group: 'suggest',
        ref: fu.id,
        version: fu.version,
        createdAt: fu.dueAt ?? fu.updatedAt,
        updatedAt: fu.updatedAt,
        fingerprint: `fu:${fu.id}:${fu.version}:${fu.status}`,
        availability: 'all',
        blocking: false,
        batchActions: ['close_follow_up'],
        entity: { kind: 'bot', id: fu.botId, name: botName, sessionId: fu.sessionId },
        title: clip(fu.title, 180),
        summary: clip(fu.reason || fu.title, 260),
        payload: { followUp: fu },
      });
    }

    // Undelivered quiet-hours deferred briefings
    for (const briefing of ctx.store.list<Item & PendingBriefingPublic>(STORE_TABLES.pending_briefings)) {
      if (briefing.deliveredAt || !ctx.activeBotIds.has(briefing.botId)) continue;
      const botName = ctx.botNames.get(briefing.botId) ?? briefing.botId;
      items.push({
        id: makeInboxItemId('proactive_feedback', `briefing:${briefing.id}`),
        kind: 'proactive_feedback',
        group: 'suggest',
        ref: `briefing:${briefing.id}`,
        createdAt: briefing.createdAt,
        updatedAt: briefing.createdAt,
        fingerprint: `briefing:${briefing.id}`,
        availability: 'all',
        blocking: false,
        batchActions: ['dismiss'],
        entity: { kind: 'bot', id: briefing.botId, name: botName, sessionId: briefing.sessionId },
        title: clip(briefing.title, 180),
        summary: clip(briefing.summary, 260),
        payload: {
          subkind: 'briefing',
          briefing,
        },
      });
    }

    // Pure informational proactive reminders clear once read; archived sessions are excluded;
    // proposal-backed cards in active sessions stay until acted on or dismissed.
    // Query uiBlocks messages first and fetch their exact sessions by ID so `purpose: 'schedule'`
    // and legacy sessions with omitted `purpose` are never dropped.
    const cutoff = ctx.nowMs - 7 * 24 * 60 * 60_000;
    const recentMsgs = queryMessagesWithUiBlocksSince<MessageRow>(ctx.store, cutoff, 120);
    const candidateSessionIds = new Set<string>();
    for (const msg of recentMsgs) {
      if (ctx.activeBotIds.has(msg.botId) && msg.sessionId) {
        candidateSessionIds.add(msg.sessionId);
      }
    }
    const candidateSessions = [
      ...queryRecordsByIds<BotSessionRow>(ctx.store, STORE_TABLES.bot_sessions, candidateSessionIds).values(),
    ];
    const { activeSessionIds, readCursorBySessionId } = collectActiveBotSessionReadState(
      candidateSessions,
      ctx.activeBotIds,
      ctx.principalId,
      OWNER_PRINCIPAL_ID,
    );

    let feedbackDetailBytesUsed = 0;
    for (const msg of recentMsgs) {
      if (!ctx.activeBotIds.has(msg.botId) || !activeSessionIds.has(msg.sessionId)) continue;
      const sessionReadAt = readCursorBySessionId.get(msg.sessionId) ?? 0;
      for (const rawBlock of msg.uiBlocks ?? []) {
        const block = rawBlock as Partial<ProactiveFeedbackUiBlock> | undefined;
        if (block?.kind !== 'proactive_feedback' || block.feedbackState !== 'active' || !block.id) continue;
        if (isReadPureProactiveFeedbackBlock(block, msg.createdAt, sessionReadAt)) continue;
        const botName = ctx.botNames.get(msg.botId) ?? msg.botId;
        const at = msg.createdAt ?? ctx.nowMs;
        const rawFullMessageText = boundInboxDetailText(msg.text);
        const normReason = typeof block.reason === 'string' ? block.reason.replace(/\s+/g, ' ').trim() : '';
        const normMsg = rawFullMessageText.replace(/\s+/g, ' ').trim();
        let attachedMessageText: string | undefined;
        if (rawFullMessageText && !normReason?.includes(normMsg)) {
          const msgBytes = Buffer.byteLength(rawFullMessageText, 'utf8');
          if (feedbackDetailBytesUsed + msgBytes <= MAX_INBOX_FEEDBACK_DETAIL_TOTAL_BYTES) {
            attachedMessageText = rawFullMessageText;
            feedbackDetailBytesUsed += msgBytes;
          }
        }
        items.push({
          id: makeInboxItemId('proactive_feedback', `${msg.id}:${block.id}`),
          kind: 'proactive_feedback',
          group: 'suggest',
          ref: `${msg.id}:${block.id}`,
          createdAt: at,
          updatedAt: at,
          fingerprint: `pf:${msg.id}:${block.id}:${block.feedbackState}`,
          availability: 'all',
          blocking: false,
          batchActions: ['dismiss_proactive'],
          entity: { kind: 'bot', id: msg.botId, name: botName, sessionId: msg.sessionId },
          title: clip(block.sourceLabel || 'Proactive check-in', 180),
          summary: clip(block.reason || msg.text || block.sourceLabel || '', 260),
          payload: {
            subkind: 'feedback_block',
            botId: msg.botId,
            sessionId: msg.sessionId,
            messageId: msg.id,
            blockId: block.id,
            block,
            ...(attachedMessageText ? { messageText: attachedMessageText } : {}),
          },
        });
      }
    }

    return items;
  },
};

/** 8. Pending cumulative Flow optimization suggestions (owner-only, non-blocking, dismiss-only batch). */
export const flowOptimizationSourceProvider: InboxSourceProvider = {
  name: 'flow_optimization',
  kinds: ['flow_optimization'],
  collect(ctx) {
    const rows = queryFlowOptimizationSuggestions<FlowOptimizationSuggestion>(ctx.store, {
      status: 'pending',
      limit: 100,
    });
    const items: UnifiedInboxItem[] = [];
    for (const sug of rows) {
      if (sug.expiresAt <= ctx.nowMs) continue;
      if (!ctx.activeFlowIds.has(sug.flowId)) continue;
      const flowName = ctx.flowNames.get(sug.flowId) ?? sug.flowName ?? sug.flowId;
      items.push({
        id: makeInboxItemId('flow_optimization', sug.id),
        kind: 'flow_optimization',
        group: 'suggest',
        ref: sug.id,
        version: sug.version,
        createdAt: sug.createdAt,
        updatedAt: sug.updatedAt,
        expiresAt: sug.expiresAt,
        fingerprint: `fsug:${sug.id}:${sug.version}:${sug.status}`,
        availability: 'all',
        blocking: false,
        // Never allow bulk auto-apply of Flow definition diffs; only batch dismiss is safe.
        batchActions: ['dismiss'],
        entity: {
          kind: 'flow',
          id: sug.flowId,
          name: flowName,
          ...(sug.analyzedRunIds[0] ? { runId: sug.analyzedRunIds[0] } : {}),
        },
        title: clip(sug.title, 180),
        summary: clip(sug.summary, 280),
        payload: {
          suggestionId: sug.id,
          flowId: sug.flowId,
          baseFlowVersion: sug.baseFlowVersion,
          triggerReason: sug.triggerReason,
          rootCauseCategory: sug.rootCauseCategory,
          secondaryCategories: sug.secondaryCategories,
          confidence: sug.confidence,
          failureCount: sug.failureCount,
          windowSize: sug.windowSize,
          analyzedRunIds: sug.analyzedRunIds,
          evidence: sug.evidence,
          recommendations: sug.recommendations,
          proposedPatch: sug.proposedPatch,
          patchRejectedReasons: sug.patchRejectedReasons,
          repairContext: sug.repairContext,
        },
      });
    }
    return items;
  },
};

/** Host-local durable alerts for committed remote privilege elevations (strictly host_local_only). */
export const remotePrivilegeAlertsSourceProvider: InboxSourceProvider = {
  name: 'remote_privilege_alerts',
  kinds: ['remote_privilege_elevated'],
  collect(ctx) {
    if (ctx.principalId !== OWNER_PRINCIPAL_ID) return [];
    const cutoff = ctx.nowMs - HOST_SECURITY_ALERT_TTL_MS;
    const rows = ctx.store.list<HostSecurityAlertRecord>(HOST_SECURITY_ALERTS_TABLE);
    const items: UnifiedInboxItem[] = [];
    for (const row of rows) {
      if (row.kind !== 'remote_privilege_elevated' || row.createdAt < cutoff) continue;
      const entity: InboxEntityRef =
        row.entityKind === 'bot' && row.entityId
          ? { kind: 'bot', id: row.entityId, name: ctx.botNames.get(row.entityId) ?? row.entityName ?? row.entityId }
          : row.entityKind === 'flow' && row.entityId
            ? {
                kind: 'flow',
                id: row.entityId,
                name: ctx.flowNames.get(row.entityId) ?? row.entityName ?? row.entityId,
              }
            : { kind: 'system', id: 'remote_security', name: row.deviceName || 'Remote device' };
      items.push({
        id: makeInboxItemId('remote_privilege_elevated', row.id),
        kind: 'remote_privilege_elevated',
        group: 'fix',
        ref: row.id,
        createdAt: row.createdAt,
        updatedAt: row.createdAt,
        fingerprint: `rpe:${row.id}`,
        availability: 'host_local_only',
        blocking: false,
        batchActions: ['dismiss'],
        entity,
        title: clip(row.title, 160),
        summary: clip(row.body || row.summary, 240),
        payload: {
          alertId: row.id,
          deviceId: row.deviceId,
          deviceName: row.deviceName,
          action: row.action,
          fields: row.fields,
          summary: row.summary,
          settingsRoute: 'settings/remote',
        },
      });
    }
    return items;
  },
};

export const BUILTIN_INBOX_SOURCES: readonly InboxSourceProvider[] = [
  attentionSourceProvider,
  browserAndCuaSourceProvider,
  remotePairingSourceProvider,
  remotePrivilegeAlertsSourceProvider,
  mcpAuthRequiredSourceProvider,
  runsAndFailuresSourceProvider,
  healthAlertsSourceProvider,
  memoryCandidatesSourceProvider,
  flowOptimizationSourceProvider,
  skillLearningSuggestionsSourceProvider,
  proactiveAndFollowUpsSourceProvider,
];

/** Collects unread BOT chat sessions and Group Chat sessions for the requesting principal. */
export function collectUnreadConversations(ctx: InboxSourceContext): UnreadConversationItem[] {
  const unread: UnreadConversationItem[] = [];
  const isOwner = ctx.principalId === OWNER_PRINCIPAL_ID;

  // Build quick latest assistant message preview lookup for unread sessions
  const unreadBotSessions: BotSessionRow[] = [];
  for (const sess of queryActiveChatBotSessions<BotSessionRow>(ctx.store, ctx.activeBotIds)) {
    if (typeof sess.lastAssistantMessageAt !== 'number') continue;
    const readCursor = isOwner
      ? Math.max(sess.lastReadAt ?? 0, sess.readByPrincipal?.[OWNER_PRINCIPAL_ID] ?? 0)
      : (sess.readByPrincipal?.[ctx.principalId] ?? 0);
    if (sess.lastAssistantMessageAt > readCursor) {
      unreadBotSessions.push(sess);
    }
  }

  const unreadGroupSessions: GroupSessionRow[] = [];
  for (const sess of queryActiveGroupSessions<GroupSessionRow>(ctx.store, ctx.activeGroupIds)) {
    if (typeof sess.lastBotMessageAt !== 'number') continue;
    const readCursor = isOwner
      ? Math.max(sess.lastReadAt ?? 0, sess.readByPrincipal?.[OWNER_PRINCIPAL_ID] ?? 0)
      : (sess.readByPrincipal?.[ctx.principalId] ?? 0);
    if (sess.lastBotMessageAt > readCursor) {
      unreadGroupSessions.push(sess);
    }
  }

  const latestBotMsgBySession = queryLatestAssistantMessagesForBotSessions<MessageRow>(
    ctx.store,
    unreadBotSessions.map((s) => ({ botId: s.botId, sessionId: s.id })),
  );
  for (const sess of unreadBotSessions) {
    unread.push({
      id: `unread:bot:${sess.botId}:${sess.id}`,
      entityKind: 'bot',
      entityId: sess.botId,
      entityName: ctx.botNames.get(sess.botId) ?? sess.botId,
      sessionId: sess.id,
      sessionTitle: clip(sess.title || ctx.botNames.get(sess.botId) || 'Chat', 120),
      lastMessageAt: sess.lastAssistantMessageAt ?? sess.updatedAt,
      preview: clip(latestBotMsgBySession.get(sess.id)?.text, 180),
      unreadCount: 1,
    });
  }

  const latestGroupMsgBySession = queryLatestBotMessagesForGroupSessions<
    Item & {
      groupChatId?: string;
      groupSessionId?: string;
      sender?: { kind?: string };
      hiddenNoReply?: boolean;
      text?: string;
      createdAt?: number;
      seq?: number;
    }
  >(
    ctx.store,
    unreadGroupSessions.map((s) => ({ groupChatId: s.groupChatId, groupSessionId: s.id })),
  );
  for (const sess of unreadGroupSessions) {
    unread.push({
      id: `unread:group:${sess.groupChatId}:${sess.id}`,
      entityKind: 'group',
      entityId: sess.groupChatId,
      entityName: ctx.groupNames.get(sess.groupChatId) ?? sess.groupChatId,
      sessionId: sess.id,
      sessionTitle: clip(sess.title || ctx.groupNames.get(sess.groupChatId) || 'Group chat', 120),
      lastMessageAt: sess.lastBotMessageAt ?? sess.updatedAt,
      preview: clip(latestGroupMsgBySession.get(sess.id)?.text, 180),
      unreadCount: 1,
    });
  }

  return unread.sort((a, b) => b.lastMessageAt - a.lastMessageAt || a.id.localeCompare(b.id));
}

/** Collects recently handled items (settled attentions, dismissed triage entries, decided memories). */
export function collectResolvedHistory(
  ctx: InboxSourceContext,
  activeDismissals: readonly InboxTriageRecord[],
  limit = 100,
): ResolvedInboxItem[] {
  const resolved: ResolvedInboxItem[] = [];
  const cutoff = ctx.nowMs - 7 * 24 * 60 * 60_000;
  const translateAny = createInboxTranslator(ctx.store);

  for (const att of queryAttentionRecords<AttentionRow>(ctx.store, 120)) {
    if (att.status === 'pending' || att.status === 'waiting') continue;
    const run = ctx.store.get<Run>(STORE_TABLES.runs, att.runId);
    const entity = resolveRunEntity(run, att.details, ctx);
    const kind: UnifiedInboxItemKind =
      att.details?.type === 'browser_handoff'
        ? 'browser_handoff'
        : att.kind === 'approval'
          ? 'attention_approval'
          : 'attention_input';
    const { title, summary, titleLocalized, titleTarget } = summarizeAttention(att, translateAny);
    resolved.push({
      id: makeInboxItemId(kind, att.id),
      kind,
      ref: att.id,
      status: att.status,
      title,
      ...(titleLocalized ? { titleLocalized } : {}),
      ...(titleTarget ? { titleTarget } : {}),
      summary,
      entity,
      resolvedAt: att.createdAt,
      restorable: false,
    });
  }

  for (const cand of ctx.store.list<MemoryCandidateRow>(STORE_TABLES.memory_candidates)) {
    if ((cand.status !== 'accepted' && cand.status !== 'rejected') || cand.createdAt < cutoff) continue;
    if (!ctx.activeBotIds.has(cand.botId)) continue;
    const botName = ctx.botNames.get(cand.botId) ?? cand.botId;
    resolved.push({
      id: makeInboxItemId('memory_candidate', cand.id),
      kind: 'memory_candidate',
      ref: cand.id,
      status: cand.status,
      title: clip(cand.text, 180),
      entity: { kind: 'bot', id: cand.botId, name: botName },
      resolvedAt: cand.createdAt,
      restorable: false,
    });
  }

  for (const sug of queryFlowOptimizationSuggestions<FlowOptimizationSuggestion>(ctx.store, { limit: 100 })) {
    if (
      (sug.status !== 'applied' &&
        sug.status !== 'rolled_back' &&
        sug.status !== 'handed_off' &&
        sug.status !== 'dismissed') ||
      sug.updatedAt < cutoff
    ) {
      continue;
    }
    if (!ctx.activeFlowIds.has(sug.flowId)) continue;
    const flowName = ctx.flowNames.get(sug.flowId) ?? sug.flowName ?? sug.flowId;
    resolved.push({
      id: makeInboxItemId('flow_optimization', sug.id),
      kind: 'flow_optimization',
      ref: sug.id,
      status: sug.status,
      title: clip(sug.title, 180),
      summary:
        sug.status === 'applied' && typeof sug.appliedFlowVersion === 'number'
          ? `Applied as v${sug.appliedFlowVersion} (from v${sug.baseFlowVersion})`
          : sug.status === 'rolled_back' && typeof sug.rolledBackFlowVersion === 'number'
            ? `Rolled back to v${sug.baseFlowVersion} as v${sug.rolledBackFlowVersion}`
            : clip(sug.summary, 180),
      entity: {
        kind: 'flow',
        id: sug.flowId,
        name: flowName,
        ...(sug.handedOffSessionId ? { sessionId: sug.handedOffSessionId } : {}),
      },
      resolvedAt: sug.updatedAt,
      restorable: false,
    });
  }

  resolved.push(...collectResolvedSkillLearningSuggestions(ctx, cutoff));

  for (const rec of activeDismissals) {
    if (rec.updatedAt < cutoff) continue;
    resolved.push({
      id: rec.itemId,
      kind: rec.kind,
      ...(rec.kindLabelKey ? { kindLabelKey: rec.kindLabelKey } : {}),
      ref: rec.itemId.slice(rec.kind.length + 1),
      status: 'dismissed',
      title: rec.title,
      summary: rec.summary,
      entity: rec.entity,
      resolvedAt: rec.updatedAt,
      restorable: true,
    });
  }

  return resolved.sort((a, b) => b.resolvedAt - a.resolvedAt || a.id.localeCompare(b.id)).slice(0, limit);
}
