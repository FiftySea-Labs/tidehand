import { HostError } from '../../../shared/host';
import { ANDROID_TOOL_SPECS, CODE_NAV_SPECS, executeEngineeringTool, SSH_TOOL_SPECS } from '../engineering-tools';
import {
  executeProactiveTool,
  PROACTIVE_CHECKLIST_MANAGE_SPEC,
  PROACTIVE_RECENT_ACTIVITY_SPEC,
  PROACTIVE_TOOL_NAMES,
} from '../proactive-tools';
import { isVaultExecutorAllowed } from '../vault';
import { WAIT_TOOL_NAMES, WAIT_TOOL_SPECS } from '../waits';
import { WATCHER_TOOL_NAMES, WATCHER_TOOL_SPECS } from '../watchers';
import { WEBHOOK_TOOL_NAMES, WEBHOOK_TOOL_SPECS } from '../webhooks';
import type { DomainToolDispatchDeps } from './dispatch-domain-tools';
import { createToolModuleRegistry } from './module-registry';

export interface OwnerToolModuleEnableContext {
  readonly proactive?: boolean;
  readonly waits?: boolean;
  readonly watchers?: boolean;
  readonly webhooks?: boolean;
}

async function runEngineeringModule(name: string, deps: DomainToolDispatchDeps): Promise<unknown> {
  if (deps.ctx.isGroupChannel) {
    throw new HostError('TOOL_NOT_AVAILABLE', { toolName: name });
  }
  const vault = deps.extras?.vault;
  return executeEngineeringTool({
    store: deps.store,
    execution: deps.execution,
    activeGrants: deps.effectiveReadGrants,
    name,
    input: deps.input,
    intent: deps.intent,
    principalPolicy: deps.ctx.principalPolicy,
    nonOwnerRun: deps.ctx.nonOwnerRun,
    trustedAutoApprove: deps.ctx.trustedAutoApprove,
    dataRoot: deps.extras?.dataRoot,
    capabilities: deps.extras?.getEngineeringCapabilities?.(),
    commandRunner: deps.extras?.engineeringCommandRunner,
    sshConfigDiscover: deps.extras?.sshConfigDiscover,
    resolveVaultSecret: vault
      ? async (vaultName) => {
          const meta = vault.getEntryMeta(vaultName);
          if (!meta) return undefined;
          if (!isVaultExecutorAllowed(meta, deps.execution.run.request.executor)) {
            throw new HostError('VAULT_ACCESS_DENIED', {
              name: meta.name,
              reason: 'This Vault credential is restricted to specific BOTs.',
            });
          }
          return vault.resolveSecret(vaultName);
        }
      : undefined,
    getVaultEntryMeta: vault ? (vaultName) => vault.getEntryMeta(vaultName) : undefined,
    approve: async (toolName, previewPayload, options) => {
      await deps.approve(deps.execution, toolName, previewPayload, undefined, options);
    },
  });
}

/**
 * Single static registry unifying registration specs, CapabilitySnapshot gating, and
 * execution dispatch for owner-scoped built-in domain tool modules.
 */
export const OWNER_BUILTIN_TOOL_MODULES = createToolModuleRegistry<
  OwnerToolModuleEnableContext,
  DomainToolDispatchDeps
>();

const CODE_NAV_TOOL_NAMES = new Set(CODE_NAV_SPECS.map((s) => s.name));

OWNER_BUILTIN_TOOL_MODULES.register({
  id: 'engineering_code_nav',
  specs: [],
  isEnabled: () => false,
  handles: (toolName) => CODE_NAV_TOOL_NAMES.has(toolName),
  execute: runEngineeringModule,
});

OWNER_BUILTIN_TOOL_MODULES.register({
  id: 'engineering_ssh',
  specs: SSH_TOOL_SPECS,
  isEnabled: (snap) => snap.byId.ssh.ready,
  execute: runEngineeringModule,
});

OWNER_BUILTIN_TOOL_MODULES.register({
  id: 'engineering_android',
  specs: ANDROID_TOOL_SPECS,
  isEnabled: (snap) => snap.byId.android.ready,
  execute: runEngineeringModule,
});

OWNER_BUILTIN_TOOL_MODULES.register({
  id: 'proactive_owner',
  specs: [PROACTIVE_RECENT_ACTIVITY_SPEC, PROACTIVE_CHECKLIST_MANAGE_SPEC],
  isEnabled: (snap, c) => snap.byId.schedule.ready && Boolean(c.proactive),
  handles: (toolName) => PROACTIVE_TOOL_NAMES.has(toolName),
  execute: async (name, deps) => {
    if (!deps.extras?.proactive) throw new HostError('TOOL_NOT_AVAILABLE', { toolName: name });
    return executeProactiveTool({
      store: deps.store,
      proactive: deps.extras.proactive,
      execution: deps.execution,
      name,
      input: deps.input,
      intent: deps.intent,
      principalPolicy: deps.ctx.principalPolicy,
      trustedAutoApprove: deps.ctx.trustedAutoApprove,
      approve: async (toolName, previewPayload, options) => {
        await deps.approve(deps.execution, toolName, previewPayload, undefined, options);
      },
    });
  },
});

OWNER_BUILTIN_TOOL_MODULES.register({
  id: 'automation_waits',
  specs: WAIT_TOOL_SPECS,
  isEnabled: (snap, c) => snap.byId.schedule.ready && Boolean(c.waits),
  handles: (toolName) => WAIT_TOOL_NAMES.has(toolName),
  execute: async (name, deps) => {
    if (!deps.extras?.waits) throw new HostError('TOOL_NOT_AVAILABLE', { toolName: name });
    return deps.extras.waits.executeTool({
      execution: deps.execution,
      name,
      input: deps.input,
      intent: deps.intent,
      principalPolicy: deps.ctx.principalPolicy,
    });
  },
});

OWNER_BUILTIN_TOOL_MODULES.register({
  id: 'automation_watchers',
  specs: WATCHER_TOOL_SPECS,
  isEnabled: (snap, c) => snap.byId.schedule.ready && Boolean(c.watchers),
  handles: (toolName) => WATCHER_TOOL_NAMES.has(toolName),
  execute: async (name, deps) => {
    if (!deps.extras?.watchers) throw new HostError('TOOL_NOT_AVAILABLE', { toolName: name });
    return deps.extras.watchers.executeTool({
      execution: deps.execution,
      name,
      input: deps.input,
      intent: deps.intent,
      principalPolicy: deps.ctx.principalPolicy,
      trustedAutoApprove: deps.ctx.trustedAutoApprove,
      approve: async (toolName, previewPayload) => {
        await deps.approve(deps.execution, toolName, previewPayload);
      },
    });
  },
});

OWNER_BUILTIN_TOOL_MODULES.register({
  id: 'automation_webhooks',
  specs: WEBHOOK_TOOL_SPECS,
  isEnabled: (snap, c) => snap.byId.schedule.ready && Boolean(c.webhooks),
  handles: (toolName) => WEBHOOK_TOOL_NAMES.has(toolName),
  execute: async (name, deps) => {
    if (!deps.extras?.webhooks) throw new HostError('TOOL_NOT_AVAILABLE', { toolName: name });
    return deps.extras.webhooks.executeTool({
      execution: deps.execution,
      name,
      input: deps.input,
      intent: deps.intent,
      principalPolicy: deps.ctx.principalPolicy,
      trustedAutoApprove: deps.ctx.trustedAutoApprove,
      approve: async (toolName, previewPayload) => {
        await deps.approve(deps.execution, toolName, previewPayload);
      },
    });
  },
});
