import { z } from 'zod';
import {
  cadenceToIntervalMs,
  type ProactiveCadence,
  type ProactiveProposalAction,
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
} from './proactive';
import { defineBuiltinTool, parseToolArguments, type BuiltinToolSpec } from './tool-registry';
import { isInteractiveOwnerTurn, isNonOwnerRun } from './trusted-policy';
import type { PrincipalAclPolicy } from '../remote/acl';

const proposalActionSchema = z.strictObject({
  id: z.string().trim().min(1).max(64).optional(),
  label: z.string().trim().min(1).max(80).describe('Short action button label (e.g. "Draft reply").'),
  prompt: z.string().trim().min(1).max(2000).describe('Interactive prompt sent when the owner clicks this button.'),
  style: z.enum(['primary', 'secondary']).optional(),
});

export const proactiveEmitFeedbackSchema = z.strictObject({
  title: z.string().trim().min(1).max(140).describe('Short headline summarizing the proactive finding.'),
  summary: z.string().trim().min(1).max(2000).describe('Concise, high-signal explanation of what changed.'),
  reason: z.string().trim().min(1).max(240).optional().describe('Why this warrants interrupting the owner right now.'),
  dataSources: z
    .array(z.string().trim().min(1).max(60))
    .min(1)
    .max(8)
    .describe('Transparent list of tools or sources consulted (e.g. ["GitHub", "Workspace"]).'),
  actions: z
    .array(proposalActionSchema)
    .max(3)
    .optional()
    .describe('Optional 1-3 one-click proposal actions for the owner to execute interactively.'),
  urgent: z.boolean().optional().describe('Set true only for critical outages or time-sensitive alerts.'),
  sourceKey: z.string().trim().min(1).max(120).optional().describe('Optional stable checklist item or rule key.'),
  nextDigest: z.string().trim().min(1).max(1500).optional().describe('Compact state snapshot for the next check.'),
});

export const proactiveStaySilentSchema = z.strictObject({
  reason: z.string().trim().min(1).max(300).describe('Brief explanation recorded in the audit log for staying silent.'),
  nextDigest: z.string().trim().min(1).max(1500).optional().describe('Compact state snapshot for the next check.'),
});

export const proactiveRecentActivitySchema = z.strictObject({
  limit: z.number().int().min(1).max(50).optional().describe('Maximum recent audit entries to return (default 15).'),
});

export const proactiveChecklistManageSchema = z.strictObject({
  action: z.enum(['list', 'add', 'remove', 'set_enabled', 'set_cadence']),
  text: z.string().trim().min(1).max(400).optional().describe('Checklist item text (for action="add").'),
  itemId: z.string().trim().min(1).max(80).optional().describe('Checklist item ID (for action="remove").'),
  enabled: z.boolean().optional().describe('Enable/disable proactive check-ins (for action="set_enabled").'),
  cadence: z.enum(['1h', '2h', '4h', 'twice_daily']).optional().describe('Cadence (for action="set_cadence").'),
});

export const PROACTIVE_EMIT_FEEDBACK_SPEC: BuiltinToolSpec = defineBuiltinTool({
  name: 'proactive_emit_feedback',
  domain: 'proactive',
  description:
    'Emit a structured proactive feedback card to the owner during a background check-in, schedule, webhook, or watcher run.',
  guidance:
    'Call proactive_emit_feedback ONLY when there is a substantive, actionable delta worth interrupting the owner. Always list the exact dataSources you inspected and provide safe one-click proposal actions instead of mutating state unattended.',
  searchAlias: 'proactive_emit_feedback notify owner proactive suggestion card proposal',
  schema: proactiveEmitFeedbackSchema,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  approvalTier: 'L0_auto',
  exposure: 'direct',
});

export const PROACTIVE_STAY_SILENT_SPEC: BuiltinToolSpec = defineBuiltinTool({
  name: 'proactive_stay_silent',
  domain: 'proactive',
  description:
    'End a proactive check-in or background run silently without notifying or messaging the owner when nothing substantive changed.',
  guidance:
    'Call proactive_stay_silent whenever no item requires user attention, and pass nextDigest to remember what you already saw for the next run.',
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
    "Inspect this BOT's transparent background check-in and proactive audit log from the past 7 days (including silent checks and consulted sources).",
  guidance:
    'Always call proactive_recent_activity when the user asks what you checked in the background, when you last ran a proactive check, or which sources you read.',
  searchAlias: 'proactive_recent_activity audit log background reads check history',
  schema: proactiveRecentActivitySchema,
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  approvalTier: 'L0_auto',
  exposure: 'deferred',
});

export const PROACTIVE_CHECKLIST_MANAGE_SPEC: BuiltinToolSpec = defineBuiltinTool({
  name: 'proactive_checklist_manage',
  domain: 'proactive',
  description:
    "View or update this BOT's proactive check-in checklist items, enabled state, and cadence from natural language.",
  guidance:
    'Use this when the owner asks you to keep an eye on something periodically, adjust how often you check in, or pause proactive check-ins.',
  searchAlias: 'proactive_checklist_manage heartbeat checklist cadence proactive check-in',
  schema: proactiveChecklistManageSchema,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  approvalTier: 'L2_confirm',
  exposure: 'deferred',
});

export const PROACTIVE_TOOL_SPECS: readonly BuiltinToolSpec[] = [
  PROACTIVE_EMIT_FEEDBACK_SPEC,
  PROACTIVE_STAY_SILENT_SPEC,
  PROACTIVE_RECENT_ACTIVITY_SPEC,
  PROACTIVE_CHECKLIST_MANAGE_SPEC,
];

export const PROACTIVE_TOOL_NAMES = new Set(PROACTIVE_TOOL_SPECS.map((s) => s.name));

export function isBackgroundProactiveEligibleRun(run: Execution['run']): boolean {
  const trig = run.request.trigger;
  const originKind = run.request.origin?.kind;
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
      reason: 'Only the host owner may access proactive check-in tools.',
    });
  }

  if (name === PROACTIVE_EMIT_FEEDBACK_SPEC.name) {
    if (!isBackgroundProactiveEligibleRun(run)) {
      throw new HostError('TOOL_NOT_AVAILABLE', {
        toolName: name,
        reason:
          'proactive_emit_feedback is only available during background proactive, scheduled, webhook, or watcher runs.',
      });
    }
    const parsed = parseToolArguments(
      name,
      proactiveEmitFeedbackSchema,
      input,
      PROACTIVE_EMIT_FEEDBACK_SPEC.inputSchema,
    );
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
          ? 'Proactive check-in'
          : sourceKind === 'watcher'
            ? 'Workspace watcher'
            : sourceKind === 'webhook'
              ? 'Webhook'
              : 'Schedule';
    const actions: ProactiveProposalAction[] = (parsed.actions ?? []).map((a) => ({
      id: a.id || `act_${id().slice(0, 8)}`,
      label: a.label,
      prompt: a.prompt,
      style: a.style === 'primary' ? 'primary' : 'secondary',
    }));
    intent();
    proactive.stageFeedback({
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
      ...(parsed.urgent ? { urgent: true } : {}),
      ...(parsed.nextDigest ? { nextDigest: parsed.nextDigest } : {}),
      stagedAt: Date.now(),
    });
    return {
      staged: true,
      title: parsed.title,
      actionCount: actions.length,
      guidance:
        'Write a concise final message matching your summary; the proposal card will be attached automatically.',
    };
  }

  if (name === PROACTIVE_STAY_SILENT_SPEC.name) {
    if (!isBackgroundProactiveEligibleRun(run)) {
      throw new HostError('TOOL_NOT_AVAILABLE', {
        toolName: name,
        reason:
          'proactive_stay_silent is only available during background proactive, scheduled, webhook, or watcher runs.',
      });
    }
    const parsed = parseToolArguments(name, proactiveStaySilentSchema, input, PROACTIVE_STAY_SILENT_SPEC.inputSchema);
    intent();
    store.put('flow_no_update_stage', {
      id: run.id,
      reason: parsed.reason,
      ...(parsed.nextDigest ? { nextDigest: parsed.nextDigest } : {}),
      stagedAt: Date.now(),
    });
    if (parsed.nextDigest && run.request.origin?.kind === 'heartbeat') {
      const cfg = proactive.getConfig(botId);
      store.put<ProactiveConfigRecord>(PROACTIVE_CONFIGS_TABLE, {
        ...cfg,
        lastCheckDigest: parsed.nextDigest.slice(0, 1500),
        updatedAt: Date.now(),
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
      reason: 'proactive_checklist_manage is only available in interactive owner conversations.',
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
      cadence: cfg.cadence,
      checklistItems: cfg.checklistItems,
      dailyNotificationCap: cfg.dailyNotificationCap,
      dailyTokenBudget: cfg.dailyTokenBudget,
    };
  }

  if (shouldRequireToolApproval({ approvalTier: PROACTIVE_CHECKLIST_MANAGE_SPEC.approvalTier, trustedAutoApprove })) {
    await approve(name, {
      action: parsed.action,
      ...(parsed.text ? { text: parsed.text } : {}),
      ...(parsed.enabled !== undefined ? { enabled: parsed.enabled } : {}),
      ...(parsed.cadence ? { cadence: parsed.cadence } : {}),
      ...(parsed.itemId ? { itemId: parsed.itemId } : {}),
    });
  }

  intent();
  // Re-read config inside transaction after approval so concurrent edits or lastCheckDigest are never clobbered.
  const saved = store.transaction(() => {
    const freshCfg = proactive.getConfig(botId);
    const nowMs = Date.now();
    let nextItems = [...freshCfg.checklistItems];
    let nextEnabled = freshCfg.enabled;
    let nextCadence: ProactiveCadence = freshCfg.cadence;

    if (parsed.action === 'add') {
      if (!parsed.text) throw new HostError('INVALID_FIELD', { field: 'text' });
      if (nextItems.length >= 20) throw new HostError('PROACTIVE_CHECKLIST_LIMIT');
      nextItems.push({ id: id(), text: parsed.text, enabled: true, updatedAt: nowMs });
    } else if (parsed.action === 'remove') {
      if (!parsed.itemId) throw new HostError('INVALID_FIELD', { field: 'itemId' });
      nextItems = nextItems.filter((item) => item.id !== parsed.itemId);
    } else if (parsed.action === 'set_enabled') {
      if (typeof parsed.enabled !== 'boolean') throw new HostError('INVALID_FIELD', { field: 'enabled' });
      nextEnabled = parsed.enabled;
    } else if (parsed.action === 'set_cadence') {
      if (!parsed.cadence) throw new HostError('INVALID_FIELD', { field: 'cadence' });
      nextCadence = parsed.cadence;
    }

    return store.put<ProactiveConfigRecord>(PROACTIVE_CONFIGS_TABLE, {
      ...freshCfg,
      version: freshCfg.version + 1,
      enabled: nextEnabled,
      cadence: nextCadence,
      checklistItems: nextItems,
      nextCheckAt: nextEnabled ? nowMs + cadenceToIntervalMs(nextCadence) : undefined,
      updatedAt: nowMs,
    });
  });
  return {
    saved: true,
    enabled: saved.enabled,
    cadence: saved.cadence,
    checklistCount: saved.checklistItems.length,
    checklistItems: saved.checklistItems,
  };
}
