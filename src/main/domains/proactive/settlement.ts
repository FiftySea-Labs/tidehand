/**
 * Run settlement logic for TideHand Proactive Presence ("Initiative"):
 * settles warm-bootstrap setup runs, post-chat idle open-loop capture runs,
 * explicit briefing queues, silent reflections, Quiet Hours deferrals,
 * and Unread Cap = 1 anti-double-pinging protection.
 */

import {
  computeNextRhythmWakeMs,
  isInQuietHours,
  nextQuietWindowEndMs,
  type ProactiveAuditLogPublic,
  type ProactiveFeedbackUiBlock,
  type ProactiveOpenLoop,
  type ProactiveProposalAction,
  type ProactiveTriggerKind,
  type QuietHoursConfig,
} from '@tidehand/remote-protocol';
import type { Item, Run, Store } from '../../../shared/host';
import { STORE_TABLES } from '../../../shared/store-tables';
import type { Bot, Session } from '../bots';
import { id } from '../common';
import type {
  ProactiveConfigRecord,
  ProactiveLoopUpdate,
  StagedBriefingQueueItem,
  StagedProactiveFeedback,
} from '../proactive';
import {
  computeFailureBackoffMs,
  DEFAULT_OPEN_LOOP_TTL_MS,
  hasActiveFocusOrLoop,
  hasUnreadProactiveMessage,
  MAX_CHECKLIST_ITEMS,
  MAX_OPEN_LOOP_TTL_MS,
  normalizeRhythm,
  parseBootstrapOutput,
  parseLoopCaptureOutput,
  pruneOpenLoops,
} from './helpers';

export interface SettlementDeps {
  store: Store;
  nowFn: () => number;
  proactiveConfigsTable: string;
  getConfig: (botId: string) => ProactiveConfigRecord;
  effectiveQuietHours: (botId: string) => QuietHoursConfig;
  ensurePrimaryChatSession: (botId: string) => Session;
  computeNextWake: (cfg: ProactiveConfigRecord, nowMs: number) => number | undefined;
  recordAudit: (entry: Omit<ProactiveAuditLogPublic, 'id' | 'createdAt'> & { createdAt?: number }) => void;
  consumeStagedFeedback: (runId: string) => StagedProactiveFeedback | undefined;
  consumeStagedBriefingQueue: (runId: string) => StagedBriefingQueueItem | undefined;
  deferToBriefing: (params: {
    botId: string;
    sessionId: string;
    sourceKind: Exclude<ProactiveTriggerKind, 'briefing'>;
    sourceKey: string;
    sourceLabel: string;
    title: string;
    summary: string;
    dataSources: string[];
    actions?: ProactiveProposalAction[];
    deliverAfterMs: number;
  }) => void;
}

export function applyOpenLoopUpdates(
  existing: ProactiveOpenLoop[],
  updates: ProactiveLoopUpdate[] | undefined,
  nowMs: number,
): ProactiveOpenLoop[] {
  if (!updates?.length) return pruneOpenLoops(existing, nowMs);
  const byId = new Map(updates.map((u) => [u.id, u]));
  const updated = existing.map((loop) => {
    const hit = byId.get(loop.id);
    if (!hit || loop.status !== 'open') return loop;
    return {
      ...loop,
      status: hit.status,
      ...(hit.reason ? { resolvedReason: hit.reason.slice(0, 200) } : {}),
      updatedAt: nowMs,
    };
  });
  return pruneOpenLoops(updated, nowMs);
}

const QUIET_NO_UPDATE_TOOL_NAMES = new Set(['schedule_report_no_update', 'proactive_stay_silent']);

/**
 * Returns true when an automated scheduled/proactive/webhook run already recorded an
 * explicit quiet `noUpdate` via `schedule_report_no_update` or `proactive_stay_silent`,
 * received zero user steers, and only hit `MODEL_TOOL_LOOP_DETECTED` on a trailing spin.
 */
export function isQuietTrailingToolLoop(
  run: Pick<Run, 'status' | 'error' | 'request' | 'result' | 'steps' | 'steeredInputs'>,
  hasStagedNoUpdate: boolean,
): boolean {
  if (run.status !== 'failed' || run.error !== 'MODEL_TOOL_LOOP_DETECTED') return false;
  if (Array.isArray(run.steeredInputs) && run.steeredInputs.length > 0) return false;
  const trigger = run.request.trigger;
  if (trigger === 'schedule_trial' || run.request.origin?.manualTest === true) return false;
  const isAutomated = trigger === 'schedule' || trigger === 'proactive' || run.request.origin?.kind === 'webhook';
  if (!isAutomated) return false;
  if (hasStagedNoUpdate || run.result?.noUpdate === true) return true;
  return Boolean(
    run.steps?.some(
      (step) => step.kind === 'tool' && step.status === 'confirmed' && QUIET_NO_UPDATE_TOOL_NAMES.has(step.name),
    ),
  );
}

export interface SettleProactiveRunOptions {
  hasDeliverableAttachments?: boolean;
}

export interface ProactiveSettleOutcome {
  suppressChatMessage?: boolean;
  deferredToBriefing?: boolean;
  feedbackBlock?: ProactiveFeedbackUiBlock;
  urgent?: boolean;
  nextDigest?: string;
  runPatch?: Partial<Run>;
}

export function settleProactiveRun(
  deps: SettlementDeps,
  run: Run,
  options?: SettleProactiveRunOptions,
): ProactiveSettleOutcome {
  const {
    store,
    nowFn,
    proactiveConfigsTable,
    getConfig,
    effectiveQuietHours,
    ensurePrimaryChatSession,
    computeNextWake,
    recordAudit,
    consumeStagedFeedback,
    consumeStagedBriefingQueue,
    deferToBriefing,
  } = deps;

  if (run.request.executor.kind !== 'bot') return {};
  const botId = run.request.executor.id;
  const originKind = run.request.origin?.kind;
  const nowMs = nowFn();
  const toolsUsed = (run.steps ?? [])
    .filter((s) => s.kind === 'tool')
    .map((s) => s.name)
    .filter(Boolean);
  const tokensUsed =
    typeof run.usage?.totalTokens === 'number'
      ? run.usage.totalTokens
      : (run.usage?.inputTokens ?? 0) + (run.usage?.outputTokens ?? 0);
  const failed = run.status !== 'succeeded' && run.status !== 'partial';

  // 1. Warm Bootstrap settlement (never posts raw JSON into chat)
  if (run.request.trigger === 'proactive' && originKind === 'heartbeat_bootstrap') {
    const bot = store.get<Bot>(STORE_TABLES.bots, botId);
    if (failed || !bot) {
      store.transaction(() => {
        const cfg = getConfig(botId);
        store.put<ProactiveConfigRecord>(proactiveConfigsTable, {
          ...cfg,
          version: cfg.version + 1,
          bootstrapStatus: 'failed',
          bootstrapError: (run.error || 'Bootstrap failed').slice(0, 200),
          nextCheckAt: hasActiveFocusOrLoop(cfg, nowMs) ? computeNextWake(cfg, nowMs) : undefined,
          updatedAt: nowMs,
        });
      });
      recordAudit({
        botId,
        runId: run.id,
        triggerKind: 'heartbeat',
        sourceLabel: 'Initiative setup',
        outcome: 'failed',
        reason: run.error || 'Bootstrap failed',
        toolsUsed,
        dataSources: [],
        tokensUsed,
      });
      return { suppressChatMessage: true };
    }

    const parsed = parseBootstrapOutput(run.text || '', bot);
    store.transaction(() => {
      const cfg = getConfig(botId);
      const existingNormalized = new Set(cfg.checklistItems.map((i) => i.text.trim().toLowerCase()));
      const nextItems = [...cfg.checklistItems];
      for (const item of parsed.focusItems) {
        if (nextItems.length >= MAX_CHECKLIST_ITEMS) break;
        if (existingNormalized.has(item.text.trim().toLowerCase())) continue;
        existingNormalized.add(item.text.trim().toLowerCase());
        nextItems.push({
          id: id(),
          text: item.text,
          enabled: true,
          origin: 'bootstrap',
          createdAt: nowMs,
          updatedAt: nowMs,
        });
      }

      const existingLoopTitles = new Set((cfg.openLoops ?? []).map((l) => l.title.trim().toLowerCase()));
      const nextLoops = [...(cfg.openLoops ?? [])];
      for (const loop of parsed.openLoops) {
        if (existingLoopTitles.has(loop.title.trim().toLowerCase())) continue;
        existingLoopTitles.add(loop.title.trim().toLowerCase());
        const revisitMs = (loop.revisitHours ?? 12) * 3_600_000;
        const expiresMs = Math.min(
          MAX_OPEN_LOOP_TTL_MS,
          Math.max(DEFAULT_OPEN_LOOP_TTL_MS, revisitMs + 24 * 3_600_000),
        );
        nextLoops.push({
          id: id(),
          title: loop.title,
          context: loop.context,
          origin: 'bootstrap',
          revisitAt: nowMs + Math.min(revisitMs, expiresMs),
          expiresAt: nowMs + expiresMs,
          status: 'open',
          createdAt: nowMs,
          updatedAt: nowMs,
        });
      }

      const prunedLoops = pruneOpenLoops(nextLoops, nowMs);
      const updatedCfg: ProactiveConfigRecord = {
        ...cfg,
        version: cfg.version + 1,
        checklistItems: nextItems,
        openLoops: prunedLoops,
        bootstrapStatus: 'ready',
        bootstrapError: undefined,
        bootstrappedAt: nowMs,
        consecutiveFailures: 0,
        updatedAt: nowMs,
      };
      updatedCfg.nextCheckAt = computeNextWake(updatedCfg, nowMs);
      store.put<ProactiveConfigRecord>(proactiveConfigsTable, updatedCfg);
    });

    recordAudit({
      botId,
      runId: run.id,
      triggerKind: 'heartbeat',
      sourceLabel: 'Initiative setup',
      outcome: 'bootstrapped',
      innerNote: parsed.innerNote,
      reason: parsed.innerNote,
      toolsUsed,
      dataSources: ['Role', 'Memory', 'Recent chat'],
      tokensUsed,
    });
    return { suppressChatMessage: true };
  }

  // 2. Post-conversation Idle Open-Loop Capture settlement (always silent in chat)
  if (run.request.trigger === 'proactive' && originKind === 'loop_capture') {
    if (failed) {
      recordAudit({
        botId,
        runId: run.id,
        triggerKind: 'heartbeat',
        sourceLabel: 'Open loop reflection',
        outcome: 'failed',
        reason: run.error || 'Open loop reflection failed',
        toolsUsed,
        dataSources: ['Recent chat'],
        tokensUsed,
      });
      return { suppressChatMessage: true };
    }

    const parsed = parseLoopCaptureOutput(run.text || '');
    const sourceSessionId =
      typeof run.request.origin?.sourceSessionId === 'string'
        ? run.request.origin.sourceSessionId
        : typeof run.request.input?.sessionId === 'string'
          ? run.request.input.sessionId
          : undefined;

    let addedCount = 0;
    store.transaction(() => {
      const cfg = getConfig(botId);
      let loops = applyOpenLoopUpdates(
        cfg.openLoops ?? [],
        parsed.resolve.map((r) => ({ id: r.id, status: 'resolved' as const, reason: r.reason })),
        nowMs,
      );
      const existingOpenTitles = new Set(
        loops.filter((l) => l.status === 'open').map((l) => l.title.trim().toLowerCase()),
      );
      for (const item of parsed.add) {
        if (existingOpenTitles.has(item.title.trim().toLowerCase())) continue;
        existingOpenTitles.add(item.title.trim().toLowerCase());
        const ttlMs = (item.ttlDays ?? 5) * 24 * 3_600_000;
        const revisitMs = (item.revisitHours ?? 6) * 3_600_000;
        loops.push({
          id: id(),
          title: item.title,
          context: item.context,
          origin: 'conversation',
          ...(sourceSessionId ? { sourceSessionId } : {}),
          revisitAt: nowMs + Math.min(ttlMs, revisitMs),
          expiresAt: nowMs + ttlMs,
          status: 'open',
          createdAt: nowMs,
          updatedAt: nowMs,
        });
        addedCount += 1;
      }
      loops = pruneOpenLoops(loops, nowMs);

      if (addedCount > 0 || parsed.resolve.length > 0) {
        const updatedCfg: ProactiveConfigRecord = {
          ...cfg,
          version: cfg.version + 1,
          openLoops: loops,
          updatedAt: nowMs,
        };
        updatedCfg.nextCheckAt = computeNextWake(updatedCfg, nowMs);
        store.put<ProactiveConfigRecord>(proactiveConfigsTable, updatedCfg);
      }
    });

    const innerNote =
      parsed.summary ||
      (addedCount > 0 || parsed.resolve.length > 0
        ? `Remembered ${addedCount} open loop${addedCount === 1 ? '' : 's'}, resolved ${parsed.resolve.length}.`
        : 'Reflected on recent chat; no new open loops.');
    recordAudit({
      botId,
      runId: run.id,
      triggerKind: 'heartbeat',
      sourceLabel: 'Open loop reflection',
      outcome: 'silent',
      innerNote,
      reason: innerNote,
      toolsUsed,
      dataSources: ['Recent chat'],
      tokensUsed,
    });
    return { suppressChatMessage: true };
  }

  const isHeartbeat = run.request.trigger === 'proactive' && originKind === 'heartbeat';
  const isWatcher = run.request.trigger === 'proactive' && originKind === 'watcher';
  const isWebhook = originKind === 'webhook';
  const isSchedule = run.request.trigger === 'schedule';
  const isWaitWake = originKind === 'wait_wake';
  if (!isHeartbeat && !isWatcher && !isWebhook && !isSchedule && !isWaitWake) return {};

  const triggerKind: Exclude<ProactiveTriggerKind, 'briefing'> = isHeartbeat
    ? 'heartbeat'
    : isWatcher
      ? 'watcher'
      : isWebhook
        ? 'webhook'
        : isWaitWake
          ? 'wait_wake'
          : 'schedule';
  const sourceLabel =
    typeof run.request.origin?.sourceLabel === 'string' && run.request.origin.sourceLabel.trim()
      ? run.request.origin.sourceLabel.trim()
      : isHeartbeat
        ? 'Initiative'
        : isWatcher
          ? 'Workspace watcher'
          : isWebhook
            ? 'Webhook'
            : isWaitWake
              ? 'Event wake'
              : 'Schedule';

  const staged = consumeStagedFeedback(run.id);
  const queuedBriefing = consumeStagedBriefingQueue(run.id);
  const silentStage = store.get<
    Item & { reason?: string; nextDigest?: string; innerJournal?: string; loopUpdates?: ProactiveLoopUpdate[] }
  >(STORE_TABLES.flow_no_update_stage, run.id);
  const hasGuardrailAlert = Boolean(run.result?.unattendedBlocked || run.result?.browserAuthRequired);
  const quietTrailingLoop = !hasGuardrailAlert && isQuietTrailingToolLoop(run, Boolean(silentStage));
  const effectiveFailed = failed && !quietTrailingLoop;
  const silentByDefault = run.request.input?.silentByDefault === true;
  const noUpdate = run.result?.noUpdate === true || quietTrailingLoop;

  const quietLoopRunPatch: Partial<Run> | undefined = quietTrailingLoop
    ? {
        status: 'succeeded',
        error: undefined,
        errorDetail: undefined,
        switchOffer: undefined,
        needsVerification: undefined,
        modelRetryAt: undefined,
        result: {
          ...(run.result ?? {}),
          noUpdate: true,
          ...(silentStage?.reason ? { noUpdateReason: silentStage.reason } : {}),
          ...(silentStage?.nextDigest ? { nextDigest: silentStage.nextDigest } : {}),
          ...(silentStage?.innerJournal ? { proactiveInnerJournal: silentStage.innerJournal } : {}),
          ...(Array.isArray(silentStage?.loopUpdates) && silentStage.loopUpdates.length > 0
            ? { proactiveLoopUpdates: silentStage.loopUpdates }
            : {}),
        },
      }
    : undefined;
  if (quietTrailingLoop && silentStage) {
    store.remove(STORE_TABLES.flow_no_update_stage, run.id);
  }

  // Persist innerJournal / lastCheckDigest, loopUpdates, and advance checked overdue open loops
  // so remaining open loops follow natural rhythm instead of re-triggering every 5 minutes.
  const resultLoopUpdates = Array.isArray(run.result?.proactiveLoopUpdates)
    ? (run.result.proactiveLoopUpdates as ProactiveLoopUpdate[])
    : undefined;
  const nextJournal =
    staged?.innerJournal ??
    staged?.nextDigest ??
    queuedBriefing?.innerJournal ??
    silentStage?.innerJournal ??
    silentStage?.nextDigest ??
    (typeof run.result?.proactiveInnerJournal === 'string' ? run.result.proactiveInnerJournal : undefined) ??
    (typeof run.result?.nextDigest === 'string' ? run.result.nextDigest : undefined);
  const loopUpdates =
    staged?.loopUpdates ?? queuedBriefing?.loopUpdates ?? silentStage?.loopUpdates ?? resultLoopUpdates;
  if (isHeartbeat) {
    const isManualRun = run.request.origin?.manual === true;
    store.transaction(() => {
      const cfg = getConfig(botId);
      const qh = effectiveQuietHours(botId);
      if (effectiveFailed && !isManualRun) {
        const failures = (cfg.consecutiveFailures ?? 0) + 1;
        let backoffTarget = nowMs + computeFailureBackoffMs(failures);
        if (qh.enabled && isInQuietHours(backoffTarget, qh)) {
          backoffTarget = nextQuietWindowEndMs(backoffTarget, qh) + 5 * 60_000;
        }
        store.put<ProactiveConfigRecord>(proactiveConfigsTable, {
          ...cfg,
          version: cfg.version + 1,
          consecutiveFailures: failures,
          nextCheckAt: backoffTarget,
          updatedAt: nowMs,
        });
        return;
      }
      const nextNaturalWake = computeNextRhythmWakeMs({
        nowMs,
        rhythm: normalizeRhythm(cfg.rhythm, cfg.cadence),
        quietHours: qh,
        jitterSeed: Math.floor(nowMs / 60_000) + cfg.version + 1,
      });
      let nextLoops = applyOpenLoopUpdates(cfg.openLoops ?? [], loopUpdates, nowMs);
      let advancedOverdue = false;
      if (!effectiveFailed) {
        nextLoops = nextLoops.map((loop) => {
          if (loop.status === 'open' && loop.revisitAt <= nowMs) {
            advancedOverdue = true;
            return {
              ...loop,
              revisitAt: Math.min(loop.expiresAt, nextNaturalWake),
              updatedAt: nowMs,
            };
          }
          return loop;
        });
      }
      const needsResetFailures = !effectiveFailed && (cfg.consecutiveFailures ?? 0) > 0;
      if (nextJournal || loopUpdates?.length || advancedOverdue || needsResetFailures) {
        const updatedCfg: ProactiveConfigRecord = {
          ...cfg,
          version: cfg.version + 1,
          ...(nextJournal
            ? { innerJournal: nextJournal.slice(0, 1500), lastCheckDigest: nextJournal.slice(0, 1500) }
            : {}),
          openLoops: nextLoops,
          ...(!effectiveFailed ? { consecutiveFailures: 0 } : {}),
          updatedAt: nowMs,
        };
        if (loopUpdates?.length || advancedOverdue) {
          updatedCfg.nextCheckAt = computeNextWake(updatedCfg, nowMs);
        }
        store.put<ProactiveConfigRecord>(proactiveConfigsTable, updatedCfg);
      }
    });
  }

  if (effectiveFailed || hasGuardrailAlert) {
    recordAudit({
      botId,
      runId: run.id,
      triggerKind,
      sourceLabel,
      outcome: 'failed',
      reason: run.error || (hasGuardrailAlert ? 'Unattended guardrail alert' : 'Run failed'),
      toolsUsed,
      dataSources: staged?.dataSources ?? [],
      tokensUsed,
    });
    return { urgent: true };
  }

  const sessionId =
    run.request.target.sessionId ??
    (typeof run.request.input?.sessionId === 'string' ? run.request.input.sessionId : undefined) ??
    ensurePrimaryChatSession(botId).id;
  const qh = effectiveQuietHours(botId);

  // Explicit briefing queue from proactive_queue_briefing tool.
  if (queuedBriefing && !staged) {
    const deliverAfterMs = isInQuietHours(nowMs, qh)
      ? nextQuietWindowEndMs(nowMs, qh)
      : computeNextRhythmWakeMs({ nowMs, rhythm: 'light', quietHours: qh });
    deferToBriefing({
      botId,
      sessionId,
      sourceKind: triggerKind,
      sourceKey: queuedBriefing.sourceKey,
      sourceLabel: queuedBriefing.sourceLabel,
      title: queuedBriefing.title,
      summary: queuedBriefing.summary,
      dataSources: queuedBriefing.dataSources,
      actions: queuedBriefing.actions,
      deliverAfterMs,
    });
    recordAudit({
      botId,
      runId: run.id,
      triggerKind,
      sourceLabel: queuedBriefing.sourceLabel,
      outcome: 'queued_briefing',
      innerNote: queuedBriefing.reason || queuedBriefing.title,
      reason: queuedBriefing.reason || `Queued for briefing: ${queuedBriefing.title}`,
      toolsUsed,
      dataSources: queuedBriefing.dataSources,
      tokensUsed,
    });
    return {
      suppressChatMessage: true,
      deferredToBriefing: true,
      ...(quietLoopRunPatch ? { runPatch: quietLoopRunPatch } : {}),
    };
  }

  const hasSubstantiveScheduleOutput =
    isSchedule &&
    (Boolean(run.text?.trim()) || Boolean(run.uiBlocks?.length) || options?.hasDeliverableAttachments === true);

  // Silent suppression: explicit noUpdate, OR silentByDefault without explicit proactive_emit_feedback.
  // For scheduled BOT runs, substantive reports / cards / attachments deliver normally unless the BOT
  // explicitly opted into silence (`schedule_report_no_update`, `proactive_stay_silent`, or `[[no-update]]`).
  if (noUpdate || (silentByDefault && !staged && !hasSubstantiveScheduleOutput)) {
    const reason =
      typeof run.result?.noUpdateReason === 'string'
        ? run.result.noUpdateReason
        : silentStage?.reason
          ? silentStage.reason
          : silentByDefault
            ? 'Checked quietly; nothing worth interrupting for right now'
            : 'Reported no update';
    recordAudit({
      botId,
      runId: run.id,
      triggerKind,
      sourceLabel,
      outcome: 'silent',
      innerNote: reason,
      reason,
      toolsUsed,
      dataSources: staged?.dataSources ?? [],
      tokensUsed,
    });
    return { suppressChatMessage: true, ...(quietLoopRunPatch ? { runPatch: quietLoopRunPatch } : {}) };
  }

  const urgent = staged?.urgent === true || run.request.origin?.urgent === true;
  const isManual = run.request.origin?.manual === true;

  // Quiet Hours gate: defer non-urgent reach-out to briefing.
  if (isInQuietHours(nowMs, qh) && !(qh.allowUrgent && urgent)) {
    const deliverAfterMs = nextQuietWindowEndMs(nowMs, qh);
    const trimmedRunText = run.text.trim().slice(0, 1500);
    const fallbackQuietSummary =
      trimmedRunText ||
      (run.uiBlocks?.length
        ? `${sourceLabel} (${run.uiBlocks.length} interactive card${run.uiBlocks.length === 1 ? '' : 's'})`
        : options?.hasDeliverableAttachments
          ? `${sourceLabel} (attachment ready)`
          : sourceLabel);
    deferToBriefing({
      botId,
      sessionId,
      sourceKind: triggerKind,
      sourceKey: staged?.sourceKey ?? `${triggerKind}:${botId}`,
      sourceLabel: staged?.sourceLabel ?? sourceLabel,
      title: staged?.title ?? sourceLabel,
      summary: staged?.summary ?? fallbackQuietSummary,
      dataSources: staged?.dataSources ?? toolsUsed.slice(0, 6),
      actions: staged?.actions,
      deliverAfterMs,
    });
    recordAudit({
      botId,
      runId: run.id,
      triggerKind,
      sourceLabel: staged?.sourceLabel ?? sourceLabel,
      outcome: 'deferred_quiet_hours',
      ...(staged?.intent ? { intent: staged.intent } : {}),
      innerNote: `Deferred until ${qh.end}`,
      reason: `Deferred until ${qh.end}`,
      toolsUsed,
      dataSources: staged?.dataSources ?? [],
      tokensUsed,
    });
    return { suppressChatMessage: true, deferredToBriefing: true };
  }

  // Social Unread Cap = 1: never send a second non-urgent heartbeat while the user hasn't read the first.
  if (isHeartbeat && !isManual && !urgent && hasUnreadProactiveMessage(store, botId)) {
    const deliverAfterMs = computeNextRhythmWakeMs({ nowMs, rhythm: 'light', quietHours: qh });
    deferToBriefing({
      botId,
      sessionId,
      sourceKind: triggerKind,
      sourceKey: staged?.sourceKey ?? `${triggerKind}:${botId}`,
      sourceLabel: staged?.sourceLabel ?? sourceLabel,
      title: staged?.title ?? sourceLabel,
      summary: staged?.summary ?? run.text.trim().slice(0, 1500),
      dataSources: staged?.dataSources ?? toolsUsed.slice(0, 6),
      actions: staged?.actions,
      deliverAfterMs,
    });
    recordAudit({
      botId,
      runId: run.id,
      triggerKind,
      sourceLabel: staged?.sourceLabel ?? sourceLabel,
      outcome: 'queued_briefing',
      ...(staged?.intent ? { intent: staged.intent } : {}),
      innerNote: 'Previous proactive note is still unread; queued instead of double-pinging.',
      reason: 'Deferred to briefing (previous proactive message unread)',
      toolsUsed,
      dataSources: staged?.dataSources ?? [],
      tokensUsed,
    });
    return { suppressChatMessage: true, deferredToBriefing: true };
  }

  const originSourceKey =
    typeof run.request.origin?.sourceKey === 'string' && run.request.origin.sourceKey.trim()
      ? run.request.origin.sourceKey.trim()
      : isWatcher && typeof run.request.origin?.watcherId === 'string'
        ? `watcher:${run.request.origin.watcherId}`
        : isWebhook && typeof run.request.origin?.webhookId === 'string'
          ? `webhook:${run.request.origin.webhookId}`
          : isSchedule && typeof run.request.origin?.scheduleId === 'string'
            ? `schedule:${run.request.origin.scheduleId}`
            : `${triggerKind}:${botId}`;

  const feedbackBlock: ProactiveFeedbackUiBlock | undefined = staged
    ? {
        id: `proactive:${run.id}`,
        kind: 'proactive_feedback',
        sourceKind: staged.sourceKind,
        sourceKey:
          staged.sourceKind === 'watcher' || staged.sourceKind === 'webhook' || staged.sourceKind === 'schedule'
            ? originSourceKey
            : staged.sourceKey,
        sourceLabel: staged.sourceLabel,
        ...(staged.intent ? { intent: staged.intent } : {}),
        ...(staged.reason ? { reason: staged.reason } : {}),
        dataSources: staged.dataSources.length > 0 ? staged.dataSources : toolsUsed.slice(0, 5),
        actions: staged.actions,
        feedbackState: 'active',
        createdAt: nowMs,
      }
    : isHeartbeat || isWatcher || isWebhook
      ? {
          id: `proactive:${run.id}`,
          kind: 'proactive_feedback',
          sourceKind: triggerKind,
          sourceKey: originSourceKey,
          sourceLabel,
          dataSources: toolsUsed.slice(0, 5),
          actions: [],
          feedbackState: 'active',
          createdAt: nowMs,
        }
      : undefined;

  if (isHeartbeat) {
    store.transaction(() => {
      const cfg = getConfig(botId);
      store.put<ProactiveConfigRecord>(proactiveConfigsTable, {
        ...cfg,
        version: cfg.version + 1,
        lastReachOutAt: nowMs,
        consecutiveFailures: 0,
        updatedAt: nowMs,
      });
    });
  }

  recordAudit({
    botId,
    runId: run.id,
    triggerKind,
    sourceLabel: staged?.sourceLabel ?? sourceLabel,
    outcome: 'emitted',
    ...(staged?.intent ? { intent: staged.intent } : {}),
    ...(staged?.reason ? { innerNote: staged.reason, reason: staged.reason } : {}),
    toolsUsed,
    dataSources: feedbackBlock?.dataSources ?? [],
    tokensUsed,
  });

  return {
    feedbackBlock,
    urgent,
  };
}
