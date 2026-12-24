import { z } from 'zod';
import {
  cadenceToRhythm,
  computeNextRhythmWakeMs,
  rhythmToCadence,
  type ProactiveCadence,
  type ProactiveProposalAction,
  type ProactiveRhythm,
  type ProactiveTriggerKind,
} from '@tidehand/remote-protocol';
import { HostError, type Data, type Execution, type Store } from '../../shared/host';
import { shouldRequireToolApproval } from '../tools/approval-middleware';
import { id } from './common';
import {
  PROACTIVE_AUDIT_LOGS_TABLE,
  PROACTIVE_CONFIGS_TABLE,
  type ProactiveAuditLogRecord,
  type ProactiveConfigRecord,
  type ProactiveDomain,
  type ProactiveLoopUpdate,
} from './proactive';
import {
  DEFAULT_OPEN_LOOP_TTL_MS,
  earliestOpenLoopRevisitAt,
  MAX_CHECKLIST_ITEMS,
  MAX_OPEN_LOOP_TTL_MS,
  normalizeRhythm,
  pruneOpenLoops,
} from './proactive/helpers';
import { defineBuiltinTool, parseToolArguments, type BuiltinToolSpec } from './tool-registry';
import { isInteractiveOwnerTurn, isNonOwnerRun } from './trusted-policy';
import type { PrincipalAclPolicy } from '../remote/acl';
import { STORE_TABLES } from '../../shared/store-tables';

const proposalActionSchema = z.strictObject({
  id: z.string().trim().min(1).max(64).optional(),
  label: z.string().trim().min(1).max(80).describe('Short action button label (e.g. "Draft reply").'),
  prompt: z.string().trim().min(1).max(2000).describe('Interactive prompt sent when the user clicks this button.'),
  style: z.enum(['primary', 'secondary']).optional(),
});

const loopUpdateSchema = z.strictObject({
  id: z.string().trim().min(1).max(80).describe('Open loop ID to update.'),
  status: z.enum(['resolved', 'dismissed']).describe('New closed status for this open loop.'),
  reason: z.string().trim().min(1).max(160).optional().describe('Short reason this open loop is closed.'),
});

export const proactiveEmitFeedbackSchema = z.strictObject({
  title: z.string().trim().min(1).max(140).describe('Short headline summarizing the proactive finding.'),
  summary: z
    .string()
    .trim()
    .min(1)
    .max(600)
    .describe(
      'Brief, conclusion-first human message (2-5 short lines, <=180 CJK chars). Never include internal UUIDs, raw snake_case tool names, or raw error codes.',
    ),
  intent: z
    .enum(['alert', 'follow_up', 'insight', 'check_in'])
    .optional()
    .describe('Tone/purpose of this proactive reach-out.'),
  reason: z.string().trim().min(1).max(240).optional().describe('Why this warrants interrupting the user right now.'),
  dataSources: z
    .array(z.string().trim().min(1).max(60))
    .min(1)
    .max(8)
    .describe('Transparent list of tools or sources consulted (e.g. ["GitHub", "Workspace", "Recent chat"]).'),
  actions: z
    .array(proposalActionSchema)
    .max(3)
    .optional()
    .describe('Optional 1-3 one-click proposal actions for the user to execute interactively.'),
  urgent: z.boolean().optional().describe('Set true only for critical outages or time-sensitive alerts.'),
  sourceKey: z
    .string()
    .trim()
    .min(1)
    .max(120)
    .optional()
    .describe('Optional stable focus item, open loop, or rule key.'),
  nextDigest: z.string().trim().min(1).max(1500).optional().describe('Compact state snapshot for the next wakeup.'),
  innerJournal: z
    .string()
    .trim()
    .min(1)
    .max(1500)
    .optional()
    .describe('Brief personal note for your future self so you do not repeat the same update next wakeup.'),
  loopUpdates: z.array(loopUpdateSchema).max(6).optional().describe('Open loops resolved or closed during this check.'),
});

export const proactiveQueueBriefingSchema = z.strictObject({
  title: z.string().trim().min(1).max(140).describe('Short headline for the briefing item.'),
  summary: z.string().trim().min(1).max(2000).describe('Concise summary to bundle into the next calm briefing.'),
  reason: z
    .string()
    .trim()
    .min(1)
    .max(240)
    .optional()
    .describe('Why this is worth bundling later instead of interrupting now.'),
  dataSources: z
    .array(z.string().trim().min(1).max(60))
    .min(1)
    .max(8)
    .describe('Transparent list of tools or sources consulted.'),
  actions: z
    .array(proposalActionSchema)
    .max(3)
    .optional()
    .describe('Optional one-click actions to attach to the briefing.'),
  sourceKey: z.string().trim().min(1).max(120).optional().describe('Optional stable focus item or open loop key.'),
  innerJournal: z.string().trim().min(1).max(1500).optional().describe('Brief personal note for your next wakeup.'),
  loopUpdates: z.array(loopUpdateSchema).max(6).optional().describe('Open loops resolved or closed during this check.'),
});

export const proactiveStaySilentSchema = z.strictObject({
  reason: z.string().trim().min(1).max(300).describe('Brief explanation recorded in the 7-day log for staying silent.'),
  nextDigest: z.string().trim().min(1).max(1500).optional().describe('Compact state snapshot for the next wakeup.'),
  innerJournal: z
    .string()
    .trim()
    .min(1)
    .max(1500)
    .optional()
    .describe('Updated inner journal capturing what you noticed and why you decided not to interrupt.'),
  loopUpdates: z.array(loopUpdateSchema).max(6).optional().describe('Open loops resolved or closed during this check.'),
});

export const proactiveRecentActivitySchema = z.strictObject({
  limit: z.number().int().min(1).max(50).optional().describe('Maximum recent log entries to return (default 15).'),
});

export const proactiveChecklistManageSchema = z.strictObject({
  action: z.enum([
    'list',
    'add',
    'remove',
    'set_enabled',
    'set_cadence',
    'set_rhythm',
    'add_loop',
    'dismiss_loop',
    'resolve_loop',
    'promote_loop',
  ]),
  text: z
    .string()
    .trim()
    .min(1)
    .max(400)
    .optional()
    .describe('Focus item text (action="add") or loop title (action="add_loop").'),
  context: z.string().trim().min(1).max(500).optional().describe('Context for a new open loop (action="add_loop").'),
  revisitHours: z
    .number()
    .min(1)
    .max(168)
    .optional()
    .describe('Hours from now to revisit an open loop (action="add_loop").'),
  itemId: z
    .string()
    .trim()
    .min(1)
    .max(80)
    .optional()
    .describe('Focus item ID (action="remove") or open loop ID (loop actions).'),
  enabled: z.boolean().optional().describe('Enable/disable Initiative (action="set_enabled").'),
  cadence: z.enum(['1h', '2h', '4h', 'twice_daily']).optional().describe('Legacy cadence (action="set_cadence").'),
  rhythm: z.enum(['light', 'balanced', 'frequent']).optional().describe('Human rhythm preset (action="set_rhythm").'),
});

export const PROACTIVE_EMIT_FEEDBACK_SPEC: BuiltinToolSpec = defineBuiltinTool({
  name: 'proactive_emit_feedback',
  domain: 'proactive',
  description:
    'Reach out proactively to the user with a natural, persona-true message and structured action card during a background Initiative, schedule, webhook, or watcher run.',
  guidance:
    'Call proactive_emit_feedback ONLY when there is a substantive, timely delta or due follow-up worth interrupting the user now. Keep summary brief and conclusion-first (2-5 short lines), never expose internal UUIDs, raw tool names, or error codes in prose, use human-readable dataSources (e.g. ["Schedules", "Notion"]), and offer safe one-click proposal actions instead of mutating state unattended.',
  searchAlias: 'proactive_emit_feedback proactive_reach_out notify user initiative suggestion card proposal',
  schema: proactiveEmitFeedbackSchema,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  approvalTier: 'L0_auto',
  exposure: 'direct',
});

export const PROACTIVE_QUEUE_BRIEFING_SPEC: BuiltinToolSpec = defineBuiltinTool({
  name: 'proactive_queue_briefing',
  domain: 'proactive',
  description:
    'Bundle a minor, non-urgent proactive finding into the next calm briefing window instead of interrupting the user immediately.',
  guidance:
    'Call proactive_queue_briefing when you found a useful small update or when the user already has an unread proactive message from you, so updates arrive calmly together without double-pinging.',
  searchAlias: 'proactive_queue_briefing defer briefing morning digest bundle quiet update',
  schema: proactiveQueueBriefingSchema,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  approvalTier: 'L0_auto',
  exposure: 'direct',
  terminalHint: true,
});

export const PROACTIVE_STAY_SILENT_SPEC: BuiltinToolSpec = defineBuiltinTool({
  name: 'proactive_stay_silent',
  domain: 'proactive',
  description:
    'End a background Initiative or automated run silently without notifying or messaging the user when nothing warrants an interruption.',
  guidance:
    'Call proactive_stay_silent whenever no item requires user attention right now, and pass innerJournal/loopUpdates to remember what you saw and close resolved open loops.',
  searchAlias: 'proactive_stay_silent heartbeat_ok no_update silent skip quiet',
  schema: proactiveStaySilentSchema,
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  approvalTier: 'L0_auto',
  exposure: 'direct',
  terminalHint: true,
});

export const PROACTIVE_RECENT_ACTIVITY_SPEC: BuiltinToolSpec = defineBuiltinTool({
  name: 'proactive_recent_activity',
  domain: 'proactive',
  description:
    "Inspect this BOT's transparent background Initiative and proactive activity log from the past 7 days (including silent checks and consulted sources).",
  guidance:
    'Always call proactive_recent_activity when the user asks what you checked in the background, when you last woke up, or which sources you read.',
  searchAlias: 'proactive_recent_activity audit log background reads initiative history',
  schema: proactiveRecentActivitySchema,
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  approvalTier: 'L0_auto',
  exposure: 'deferred',
});

export const PROACTIVE_CHECKLIST_MANAGE_SPEC: BuiltinToolSpec = defineBuiltinTool({
  name: 'proactive_checklist_manage',
  domain: 'proactive',
  description:
    "View or update this BOT's Initiative focus items, open loops, enabled state, and rhythm from natural conversation.",
  guidance:
    'Use this when the user asks you to keep an eye on something periodically, remember an open follow-up, drop a topic, adjust your rhythm, or pause Initiative.',
  searchAlias: 'proactive_checklist_manage proactive_focus_manage initiative focus open loops rhythm',
  schema: proactiveChecklistManageSchema,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  approvalTier: 'L2_confirm',
  exposure: 'deferred',
});

export const PROACTIVE_TOOL_SPECS: readonly BuiltinToolSpec[] = [
  PROACTIVE_EMIT_FEEDBACK_SPEC,
  PROACTIVE_QUEUE_BRIEFING_SPEC,
  PROACTIVE_STAY_SILENT_SPEC,
  PROACTIVE_RECENT_ACTIVITY_SPEC,
  PROACTIVE_CHECKLIST_MANAGE_SPEC,
];

export const PROACTIVE_TOOL_NAMES = new Set(PROACTIVE_TOOL_SPECS.map((s) => s.name));

export function isBackgroundProactiveEligibleRun(run: Execution['run']): boolean {
  const trig = run.request.trigger;
  const originKind = run.request.origin?.kind;
  if (originKind === 'heartbeat_bootstrap' || originKind === 'loop_capture') {
    return false;
  }
  return (
    run.request.executor.kind === 'bot' &&
    (trig === 'proactive' || trig === 'schedule' || originKind === 'webhook' || originKind === 'watcher')
  );
}

export async function executeProactiveTool(deps: {
  store: Store;
  proactive: ProactiveDomain;
  execution: Execution;
  name: string;
  input: Data;
  intent: () => void;
  principalPolicy?: PrincipalAclPolicy;
  trustedAutoApprove?: boolean;
  approve: (
    toolName: string,
    previewPayload: Data,
    options?: { riskLevel?: 'low' | 'medium' | 'high' },
  ) => Promise<void>;
}): Promise<Data> {
  const { store, proactive, execution, name, input, intent, principalPolicy, trustedAutoApprove, approve } = deps;
  const run = execution.run;
  if (run.request.executor.kind !== 'bot') {
    throw new HostError('TOOL_NOT_AVAILABLE', { toolName: name, reason: 'Proactive tools require a BOT executor.' });
  }
  const botId = run.request.executor.id;
  if (isNonOwnerRun(run, principalPolicy)) {
    throw new HostError('TOOL_NOT_AVAILABLE', {
      toolName: name,
      reason: 'Only the host owner may access Initiative tools.',
    });
  }

  const resolveOriginMeta = (): {
    sourceKind: Exclude<ProactiveTriggerKind, 'briefing'>;
    sourceLabel: string;
  } => {
    const originKind = run.request.origin?.kind;
    const sourceKind: Exclude<ProactiveTriggerKind, 'briefing'> =
      originKind === 'heartbeat'
        ? 'heartbeat'
        : originKind === 'watcher'
          ? 'watcher'
          : originKind === 'webhook'
            ? 'webhook'
            : 'schedule';
    const sourceLabel =
      typeof run.request.origin?.sourceLabel === 'string' && run.request.origin.sourceLabel.trim()
        ? run.request.origin.sourceLabel.trim()
        : sourceKind === 'heartbeat'
          ? 'Initiative'
          : sourceKind === 'watcher'
            ? 'Workspace watcher'
            : sourceKind === 'webhook'
              ? 'Webhook'
              : 'Schedule';
    return { sourceKind, sourceLabel };
  };

  if (name === PROACTIVE_EMIT_FEEDBACK_SPEC.name) {
    if (!isBackgroundProactiveEligibleRun(run)) {
      throw new HostError('TOOL_NOT_AVAILABLE', {
        toolName: name,
        reason:
          'proactive_emit_feedback is only available during background Initiative, scheduled, webhook, or watcher runs.',
      });
    }
    const parsed = parseToolArguments(
      name,
      proactiveEmitFeedbackSchema,
      input,
      PROACTIVE_EMIT_FEEDBACK_SPEC.inputSchema,
    );
    const { sourceKind, sourceLabel } = resolveOriginMeta();
    const actions: ProactiveProposalAction[] = (parsed.actions ?? []).map((a) => ({
      id: a.id || `act_${id().slice(0, 8)}`,
      label: a.label,
      prompt: a.prompt,
      style: a.style === 'primary' ? 'primary' : 'secondary',
    }));
    const loopUpdates: ProactiveLoopUpdate[] | undefined = parsed.loopUpdates?.map((u) => ({
      id: u.id,
      status: u.status,
      ...(u.reason ? { reason: u.reason } : {}),
    }));
    intent();
    proactive.stageFeedback({
      id: run.id,
      botId,
      sourceKind,
      sourceKey: parsed.sourceKey ?? `${sourceKind}:${botId}`,
      sourceLabel,
      ...(parsed.intent ? { intent: parsed.intent } : {}),
      title: parsed.title,
      summary: parsed.summary,
      ...(parsed.reason ? { reason: parsed.reason } : {}),
      dataSources: parsed.dataSources,
      actions,
      ...(parsed.urgent ? { urgent: true } : {}),
      ...(parsed.nextDigest ? { nextDigest: parsed.nextDigest } : {}),
      ...(parsed.innerJournal ? { innerJournal: parsed.innerJournal } : {}),
      ...(loopUpdates?.length ? { loopUpdates } : {}),
      stagedAt: Date.now(),
    });
    return {
      staged: true,
      title: parsed.title,
      actionCount: actions.length,
      guidance:
        'Write a natural, persona-true message matching your summary; the subtle action footer will be attached automatically.',
    };
  }

  if (name === PROACTIVE_QUEUE_BRIEFING_SPEC.name) {
    if (!isBackgroundProactiveEligibleRun(run)) {
      throw new HostError('TOOL_NOT_AVAILABLE', {
        toolName: name,
        reason:
          'proactive_queue_briefing is only available during background Initiative, scheduled, webhook, or watcher runs.',
      });
    }
    const parsed = parseToolArguments(
      name,
      proactiveQueueBriefingSchema,
      input,
      PROACTIVE_QUEUE_BRIEFING_SPEC.inputSchema,
    );
    const { sourceKind, sourceLabel } = resolveOriginMeta();
    const actions: ProactiveProposalAction[] = (parsed.actions ?? []).map((a) => ({
      id: a.id || `act_${id().slice(0, 8)}`,
      label: a.label,
      prompt: a.prompt,
      style: a.style === 'primary' ? 'primary' : 'secondary',
    }));
    const loopUpdates: ProactiveLoopUpdate[] | undefined = parsed.loopUpdates?.map((u) => ({
      id: u.id,
      status: u.status,
      ...(u.reason ? { reason: u.reason } : {}),
    }));
    intent();
    proactive.stageBriefingQueue({
      id: run.id,
      botId,
      sourceKind,
      sourceKey: parsed.sourceKey ?? `${sourceKind}:${botId}`,
      sourceLabel,
      title: parsed.title,
      summary: parsed.summary,
      ...(parsed.reason ? { reason: parsed.reason } : {}),
      dataSources: parsed.dataSources,
      actions,
      ...(parsed.innerJournal ? { innerJournal: parsed.innerJournal } : {}),
      ...(loopUpdates?.length ? { loopUpdates } : {}),
      stagedAt: Date.now(),
    });
    return { queued: true, title: parsed.title };
  }

  if (name === PROACTIVE_STAY_SILENT_SPEC.name) {
    if (!isBackgroundProactiveEligibleRun(run)) {
      throw new HostError('TOOL_NOT_AVAILABLE', {
        toolName: name,
        reason:
          'proactive_stay_silent is only available during background Initiative, scheduled, webhook, or watcher runs.',
      });
    }
    const parsed = parseToolArguments(name, proactiveStaySilentSchema, input, PROACTIVE_STAY_SILENT_SPEC.inputSchema);
    const journalText = parsed.innerJournal ?? parsed.nextDigest;
    const loopUpdates: ProactiveLoopUpdate[] | undefined = parsed.loopUpdates?.map((u) => ({
      id: u.id,
      status: u.status,
      ...(u.reason ? { reason: u.reason } : {}),
    }));
    intent();
    store.put(STORE_TABLES.flow_no_update_stage, {
      id: run.id,
      reason: parsed.reason,
      ...(parsed.nextDigest ? { nextDigest: parsed.nextDigest } : {}),
      ...(journalText ? { innerJournal: journalText } : {}),
      ...(loopUpdates?.length ? { loopUpdates } : {}),
      stagedAt: Date.now(),
    });
    if (journalText && run.request.origin?.kind === 'heartbeat') {
      store.transaction(() => {
        const cfg = proactive.getConfig(botId);
        store.put<ProactiveConfigRecord>(PROACTIVE_CONFIGS_TABLE, {
          ...cfg,
          version: cfg.version + 1,
          innerJournal: journalText.slice(0, 1500),
          lastCheckDigest: journalText.slice(0, 1500),
          updatedAt: Date.now(),
        });
      });
    }
    return { silent: true, reason: parsed.reason };
  }

  if (name === PROACTIVE_RECENT_ACTIVITY_SPEC.name) {
    const parsed = parseToolArguments(
      name,
      proactiveRecentActivitySchema,
      input,
      PROACTIVE_RECENT_ACTIVITY_SPEC.inputSchema,
    );
    const limit = parsed.limit ?? 15;
    intent();
    const entries = store
      .list<ProactiveAuditLogRecord>(PROACTIVE_AUDIT_LOGS_TABLE)
      .filter((row) => row.botId === botId)
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, limit);
    return {
      botId,
      count: entries.length,
      entries: entries.map((e) => ({
        at: new Date(e.createdAt).toISOString(),
        triggerKind: e.triggerKind,
        sourceLabel: e.sourceLabel,
        outcome: e.outcome,
        ...(e.intent ? { intent: e.intent } : {}),
        ...(e.innerNote ? { innerNote: e.innerNote } : {}),
        reason: e.reason,
        toolsUsed: e.toolsUsed,
        dataSources: e.dataSources,
        tokensUsed: e.tokensUsed,
      })),
    };
  }

  // proactive_checklist_manage (interactive owner 1:1 only)
  if (!isInteractiveOwnerTurn(run, principalPolicy)) {
    throw new HostError('TOOL_NOT_AVAILABLE', {
      toolName: name,
      reason: 'proactive_checklist_manage is only available in interactive user conversations.',
    });
  }
  const parsed = parseToolArguments(
    name,
    proactiveChecklistManageSchema,
    input,
    PROACTIVE_CHECKLIST_MANAGE_SPEC.inputSchema,
  );
  if (parsed.action === 'list') {
    const cfg = proactive.getConfig(botId);
    intent();
    return {
      enabled: cfg.enabled,
      rhythm: normalizeRhythm(cfg.rhythm, cfg.cadence),
      cadence: cfg.cadence,
      checklistItems: cfg.checklistItems,
      openLoops: (cfg.openLoops ?? []).filter((l) => l.status === 'open'),
      dailyNotificationCap: cfg.dailyNotificationCap,
      dailyTokenBudget: cfg.dailyTokenBudget,
    };
  }

  if (shouldRequireToolApproval({ approvalTier: PROACTIVE_CHECKLIST_MANAGE_SPEC.approvalTier, trustedAutoApprove })) {
    await approve(name, {
      action: parsed.action,
      ...(parsed.text ? { text: parsed.text } : {}),
      ...(parsed.context ? { context: parsed.context } : {}),
      ...(parsed.enabled !== undefined ? { enabled: parsed.enabled } : {}),
      ...(parsed.cadence ? { cadence: parsed.cadence } : {}),
      ...(parsed.rhythm ? { rhythm: parsed.rhythm } : {}),
      ...(parsed.itemId ? { itemId: parsed.itemId } : {}),
    });
  }

  intent();
  let shouldBootstrap = false;
  const saved = store.transaction(() => {
    const freshCfg = proactive.getConfig(botId);
    const nowMs = Date.now();
    let nextItems = [...freshCfg.checklistItems];
    let nextLoops = [...(freshCfg.openLoops ?? [])];
    let nextEnabled = freshCfg.enabled;
    let nextCadence: ProactiveCadence = freshCfg.cadence;
    let nextRhythm: ProactiveRhythm = normalizeRhythm(freshCfg.rhythm, freshCfg.cadence);

    if (parsed.action === 'add') {
      if (!parsed.text) throw new HostError('INVALID_FIELD', { field: 'text' });
      if (nextItems.length >= MAX_CHECKLIST_ITEMS) throw new HostError('PROACTIVE_CHECKLIST_LIMIT');
      nextItems.push({
        id: id(),
        text: parsed.text,
        enabled: true,
        origin: 'user',
        createdAt: nowMs,
        updatedAt: nowMs,
      });
    } else if (parsed.action === 'remove') {
      if (!parsed.itemId) throw new HostError('INVALID_FIELD', { field: 'itemId' });
      nextItems = nextItems.filter((item) => item.id !== parsed.itemId);
    } else if (parsed.action === 'set_enabled') {
      if (typeof parsed.enabled !== 'boolean') throw new HostError('INVALID_FIELD', { field: 'enabled' });
      nextEnabled = parsed.enabled;
    } else if (parsed.action === 'set_cadence') {
      if (!parsed.cadence) throw new HostError('INVALID_FIELD', { field: 'cadence' });
      nextCadence = parsed.cadence;
      nextRhythm = cadenceToRhythm(parsed.cadence);
    } else if (parsed.action === 'set_rhythm') {
      if (!parsed.rhythm) throw new HostError('INVALID_FIELD', { field: 'rhythm' });
      nextRhythm = parsed.rhythm;
      nextCadence = rhythmToCadence(parsed.rhythm);
    } else if (parsed.action === 'add_loop') {
      if (!parsed.text) throw new HostError('INVALID_FIELD', { field: 'text' });
      const revisitMs = (parsed.revisitHours ?? 12) * 3_600_000;
      const expiresMs = Math.min(MAX_OPEN_LOOP_TTL_MS, Math.max(DEFAULT_OPEN_LOOP_TTL_MS, revisitMs + 24 * 3_600_000));
      nextLoops.push({
        id: id(),
        title: parsed.text.slice(0, 140),
        context: (parsed.context || parsed.text).slice(0, 500),
        origin: 'conversation',
        ...(run.request.target.sessionId ? { sourceSessionId: run.request.target.sessionId } : {}),
        revisitAt: nowMs + Math.min(revisitMs, expiresMs),
        expiresAt: nowMs + expiresMs,
        status: 'open',
        createdAt: nowMs,
        updatedAt: nowMs,
      });
    } else if (parsed.action === 'dismiss_loop' || parsed.action === 'resolve_loop') {
      if (!parsed.itemId) throw new HostError('INVALID_FIELD', { field: 'itemId' });
      const nextStatus = parsed.action === 'dismiss_loop' ? ('dismissed' as const) : ('resolved' as const);
      nextLoops = nextLoops.map((l) => (l.id === parsed.itemId ? { ...l, status: nextStatus, updatedAt: nowMs } : l));
    } else if (parsed.action === 'promote_loop') {
      if (!parsed.itemId) throw new HostError('INVALID_FIELD', { field: 'itemId' });
      const target = nextLoops.find((l) => l.id === parsed.itemId);
      if (!target) throw new HostError('PROACTIVE_LOOP_NOT_FOUND');
      const alreadyExists = nextItems.some((i) => i.text.trim().toLowerCase() === target.title.trim().toLowerCase());
      if (!alreadyExists) {
        if (nextItems.length >= MAX_CHECKLIST_ITEMS) throw new HostError('PROACTIVE_CHECKLIST_LIMIT');
        nextItems.push({
          id: id(),
          text: target.title,
          enabled: true,
          origin: 'promoted',
          createdAt: nowMs,
          updatedAt: nowMs,
        });
      }
      nextLoops = nextLoops.map((l) =>
        l.id === parsed.itemId ? { ...l, status: 'resolved' as const, updatedAt: nowMs } : l,
      );
    }

    const prunedLoops = pruneOpenLoops(nextLoops, nowMs);
    const hasFocus = nextItems.some((i) => i.enabled) || prunedLoops.some((l) => l.status === 'open');
    shouldBootstrap = Boolean(nextEnabled && !freshCfg.enabled && !hasFocus && !freshCfg.bootstrappedAt);
    const nextCheckAt =
      nextEnabled && hasFocus
        ? computeNextRhythmWakeMs({
            nowMs,
            rhythm: nextRhythm,
            quietHours: proactive.effectiveQuietHours(botId),
            earliestLoopRevisitAt: earliestOpenLoopRevisitAt({ openLoops: prunedLoops }, nowMs),
          })
        : undefined;
    const nextBootstrapStatus = !nextEnabled
      ? 'idle'
      : hasFocus && freshCfg.bootstrapStatus === 'failed'
        ? 'ready'
        : freshCfg.bootstrapStatus;
    const nextBootstrapError =
      !nextEnabled || (hasFocus && freshCfg.bootstrapStatus === 'failed') ? undefined : freshCfg.bootstrapError;

    return store.put<ProactiveConfigRecord>(PROACTIVE_CONFIGS_TABLE, {
      ...freshCfg,
      version: freshCfg.version + 1,
      enabled: nextEnabled,
      rhythm: nextRhythm,
      cadence: nextCadence,
      checklistItems: nextItems,
      openLoops: prunedLoops,
      ...(nextBootstrapStatus ? { bootstrapStatus: nextBootstrapStatus } : {}),
      bootstrapError: nextBootstrapError,
      ...(nextCheckAt ? { nextCheckAt } : { nextCheckAt: undefined }),
      updatedAt: nowMs,
    });
  });

  if (shouldBootstrap) {
    proactive.startBootstrap(botId, false);
  }

  return {
    saved: true,
    enabled: saved.enabled,
    rhythm: saved.rhythm,
    cadence: saved.cadence,
    checklistCount: saved.checklistItems.length,
    checklistItems: saved.checklistItems,
    openLoops: (saved.openLoops ?? []).filter((l) => l.status === 'open'),
  };
}
