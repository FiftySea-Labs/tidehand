import { z } from 'zod';
import { HostError, type Data, type Execution, type Store } from '../../../shared/host';
import type { PrincipalAclPolicy } from '../../remote/acl';
import { shouldRequireToolApproval } from '../../tools/approval-middleware';
import { defineBuiltinTool, parseToolArguments, type BuiltinToolSpec } from '../tool-registry';
import { isInteractiveOwnerTurn, isNonOwnerRun } from '../trusted-policy';
import { WEBHOOKS_TABLE, type InboundWebhookPublic, type InboundWebhookRecord } from './types';

export const webhookListSchema = z.strictObject({});
export const webhookCreateSchema = z.strictObject({
  name: z.string().trim().min(1).max(120),
  eventTypeFilter: z.string().trim().max(120).optional(),
  cooldownSeconds: z.number().int().min(0).max(86_400).optional(),
  maxRuns: z.number().int().min(1).max(1000).optional(),
  silentByDefault: z.boolean().optional(),
});
export const webhookSetEnabledSchema = z.strictObject({
  webhookId: z.string().trim().min(1).max(200),
  enabled: z.boolean(),
});

export const WEBHOOK_LIST_SPEC: BuiltinToolSpec = defineBuiltinTool({
  name: 'webhook_list',
  domain: 'proactive',
  description: 'List configured inbound webhooks targeting this BOT (read-only, signing secrets redacted).',
  searchAlias: 'webhook_list inbound webhooks triggers external callback',
  schema: webhookListSchema,
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  approvalTier: 'L0_auto',
  exposure: 'deferred',
});

export const WEBHOOK_CREATE_SPEC: BuiltinToolSpec = defineBuiltinTool({
  name: 'webhook_create',
  domain: 'proactive',
  description:
    'Create an HMAC-signed inbound webhook trigger for this BOT with deduplication, debounce batching, cooldown, and maxRuns guardrails.',
  searchAlias: 'webhook_create create webhook trigger external event',
  schema: webhookCreateSchema,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  approvalTier: 'L2_confirm',
  exposure: 'deferred',
});

export const WEBHOOK_SET_ENABLED_SPEC: BuiltinToolSpec = defineBuiltinTool({
  name: 'webhook_set_enabled',
  domain: 'proactive',
  description: 'Enable or pause an existing inbound webhook for this BOT.',
  searchAlias: 'webhook_set_enabled pause resume webhook',
  schema: webhookSetEnabledSchema,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  approvalTier: 'L2_confirm',
  exposure: 'deferred',
});

export const WEBHOOK_TOOL_SPECS: readonly BuiltinToolSpec[] = [
  WEBHOOK_LIST_SPEC,
  WEBHOOK_CREATE_SPEC,
  WEBHOOK_SET_ENABLED_SPEC,
];
export const WEBHOOK_TOOL_NAMES = new Set(WEBHOOK_TOOL_SPECS.map((s) => s.name));

export interface WebhookToolRuntime {
  store: Store;
  get: (webhookId: string) => InboundWebhookRecord;
  projectPublic: (row: InboundWebhookRecord) => InboundWebhookPublic;
  createWebhookRecord: (
    input: Data,
  ) => Promise<{ webhook: InboundWebhookPublic; signingSecret?: string; secretSource: 'generated' | 'provided' }>;
  setEnabled: (input: Data) => unknown;
}

export async function executeWebhookTool(
  runtime: WebhookToolRuntime,
  deps: {
    execution: Execution;
    name: string;
    input: Data;
    intent: () => void;
    principalPolicy?: PrincipalAclPolicy;
    trustedAutoApprove?: boolean;
    approve: (toolName: string, previewPayload: Data) => Promise<void>;
  },
): Promise<Data> {
  const { execution, name, input, intent, principalPolicy, trustedAutoApprove, approve } = deps;
  const run = execution.run;
  if (run.request.executor.kind !== 'bot' || isNonOwnerRun(run, principalPolicy)) {
    throw new HostError('TOOL_NOT_AVAILABLE', { toolName: name, reason: 'Webhook tools require owner BOT context.' });
  }
  const botId = run.request.executor.id;
  if (name === WEBHOOK_LIST_SPEC.name) {
    intent();
    const items = runtime.store
      .list<InboundWebhookRecord>(WEBHOOKS_TABLE)
      .filter((w) => w.target.kind === 'bot' && w.target.id === botId)
      .map(runtime.projectPublic);
    return { count: items.length, webhooks: items };
  }
  if (!isInteractiveOwnerTurn(run, principalPolicy)) {
    throw new HostError('TOOL_NOT_AVAILABLE', {
      toolName: name,
      reason: 'Webhooks may only be created or modified from interactive owner conversations.',
    });
  }
  if (name === WEBHOOK_CREATE_SPEC.name) {
    const parsed = parseToolArguments(name, webhookCreateSchema, input, WEBHOOK_CREATE_SPEC.inputSchema);
    if (shouldRequireToolApproval({ approvalTier: WEBHOOK_CREATE_SPEC.approvalTier, trustedAutoApprove })) {
      await approve(name, {
        name: parsed.name,
        ...(parsed.eventTypeFilter ? { eventTypeFilter: parsed.eventTypeFilter } : {}),
      });
    }
    intent();
    const created = await runtime.createWebhookRecord({
      name: parsed.name,
      target: { kind: 'bot', id: botId },
      sessionId: run.request.target.sessionId,
      eventTypeFilter: parsed.eventTypeFilter,
      cooldownSeconds: parsed.cooldownSeconds,
      maxRuns: parsed.maxRuns,
      silentByDefault: parsed.silentByDefault,
    });
    return {
      created: true,
      webhook: created.webhook,
      endpointPath: `/webhooks/${created.webhook.id}`,
      note: 'Signing secret is stored securely in the host vault; view or rotate it in Automation settings.',
    };
  }
  // webhook_set_enabled
  const parsed = parseToolArguments(name, webhookSetEnabledSchema, input, WEBHOOK_SET_ENABLED_SPEC.inputSchema);
  const existing = runtime.get(parsed.webhookId);
  if (existing.target.kind !== 'bot' || existing.target.id !== botId) throw new HostError('WEBHOOK_NOT_FOUND');
  if (shouldRequireToolApproval({ approvalTier: WEBHOOK_SET_ENABLED_SPEC.approvalTier, trustedAutoApprove })) {
    await approve(name, { webhookId: existing.id, name: existing.name, enabled: parsed.enabled });
  }
  intent();
  const updated = runtime.setEnabled({ id: existing.id, enabled: parsed.enabled });
  return { updated: true, webhook: updated };
}
