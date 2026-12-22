import { createHash } from 'node:crypto';
import type { SkillAccessMode } from '@tidehand/remote-protocol';
import type { ExecutorPermissionPolicy } from '../../shared/host';
import type { ExecutorInspectorSection, SettingsPlaceId } from '../../shared/settings-places';
import type { SuggestedCapabilityLink } from '../../shared/tool-errors';

export type CapabilityId =
  | 'app_control'
  | 'memory'
  | 'schedule'
  | 'session'
  | 'skill_runtime'
  | 'workspace'
  | 'shell'
  | 'web'
  | 'browser'
  | 'docs'
  | 'code_nav'
  | 'bot_collab'
  | 'computer_use'
  | 'ssh'
  | 'android';

export type CapabilityPolicyTier = 'essential' | 'default_on_opt_out' | 'machine_opt_in';
export type CapabilityScope = 'machine' | 'executor';

export type CapabilityReadinessCode =
  | 'ready'
  | 'disabled_globally'
  | 'opted_out_for_executor'
  | 'missing_workspace'
  | 'driver_not_installed'
  | 'driver_not_running'
  | 'missing_os_permission'
  | 'unsupported_platform'
  | 'blocked_by_plan_mode'
  | 'blocked_by_origin';

export type CapabilityLinkTarget =
  | { scope: 'settings'; page: SettingsPlaceId; target?: string }
  | { scope: 'executor_inspector'; section: ExecutorInspectorSection };

export interface CapabilitySpec {
  id: CapabilityId;
  title: string;
  tier: CapabilityPolicyTier;
  scope: CapabilityScope;
  /** Associated built-in System Skill slug aligned 1:1 with `resources/system-skills/`. */
  systemSkillId?: string;
}

export interface CapabilityEvaluation extends CapabilitySpec {
  ready: boolean;
  status: CapabilityReadinessCode;
  reason?: string;
  missingOsPermissions?: Array<'screenRecording' | 'accessibility'>;
  fixLink?: CapabilityLinkTarget;
}

export interface ComputerUseRuntimeProbe {
  enabled: boolean;
  installed: boolean;
  running: boolean;
  optedOutForExecutor: boolean;
  hasExplicitFlowGrant?: boolean;
  platform: NodeJS.Platform;
  permissions?: {
    screenRecording?: string;
    accessibility?: string;
  };
}

export interface CapabilityEvaluationContext {
  executorKind: 'bot' | 'flow';
  executorId: string;
  trigger: string;
  permissionPolicy: ExecutorPermissionPolicy;
  trustedEffective: boolean;
  planMode: boolean;
  nonOwner: boolean;
  isGroupChannel: boolean;
  isNativeGroupChat: boolean;
  isReadOnlyHeartbeat: boolean;
  workspaceBound: boolean;
  hasWorkspaceRead: boolean;
  hasWorkspaceWrite: boolean;
  hasRunOutputDir: boolean;
  allowShell: boolean;
  memoryAllowed: boolean;
  allowHostMcpAndCua: boolean;
  allowBrowser?: boolean;
  skillAccess?: SkillAccessMode;
  canManagePersonalSchedules?: boolean;
  browserEnabled: boolean;
  browserProfileAvailable: boolean;
  computerUse?: ComputerUseRuntimeProbe;
  engineeringCapabilities?: { ssh?: boolean; android?: boolean };
  platform?: NodeJS.Platform;
}

export interface CapabilitySnapshot {
  executorKind: 'bot' | 'flow';
  executorId: string;
  permissionPolicy: ExecutorPermissionPolicy;
  trustedEffective: boolean;
  planMode: boolean;
  workspaceBound: boolean;
  allowShell: boolean;
  nonOwner: boolean;
  isGroupChannel: boolean;
  capabilities: CapabilityEvaluation[];
  byId: Readonly<Record<CapabilityId, CapabilityEvaluation>>;
  fingerprint: string;
}

/**
 * Single authoritative declaration of all built-in TideHand capabilities.
 * Tool gating, system prompt blocks, runtime diagnostics, and settings deep-links
 * all derive from this registry to prevent drift.
 */
export const CAPABILITY_SPECS: readonly CapabilitySpec[] = [
  {
    id: 'app_control',
    title: 'Product Settings & Control',
    tier: 'essential',
    scope: 'executor',
    systemSkillId: 'tidehand-theme-author',
  },
  { id: 'memory', title: 'Long-Term Memory', tier: 'essential', scope: 'executor' },
  {
    id: 'schedule',
    title: 'Schedules & Proactive Automation',
    tier: 'essential',
    scope: 'executor',
    systemSkillId: 'tidehand-automation-triggers',
  },
  { id: 'session', title: 'Session Lifecycle', tier: 'essential', scope: 'executor' },
  {
    id: 'skill_runtime',
    title: 'Skills Runtime & Lifecycle',
    tier: 'essential',
    scope: 'executor',
    systemSkillId: 'tidehand-skill-manager',
  },
  { id: 'workspace', title: 'Workspace Files', tier: 'default_on_opt_out', scope: 'executor' },
  { id: 'shell', title: 'Controlled Shell', tier: 'default_on_opt_out', scope: 'executor' },
  {
    id: 'web',
    title: 'Web Search, Fetch & HTTP APIs',
    tier: 'default_on_opt_out',
    scope: 'executor',
    systemSkillId: 'tidehand-secrets-and-integrations',
  },
  {
    id: 'browser',
    title: 'Built-in Browser',
    tier: 'default_on_opt_out',
    scope: 'machine',
    systemSkillId: 'tidehand-browser-automation',
  },
  {
    id: 'docs',
    title: 'Office Documents & Deliverables',
    tier: 'default_on_opt_out',
    scope: 'executor',
    systemSkillId: 'tidehand-office-and-deliverables',
  },
  { id: 'code_nav', title: 'Code Navigation', tier: 'default_on_opt_out', scope: 'executor' },
  {
    id: 'bot_collab',
    title: 'BOT Orchestration & Delegation',
    tier: 'default_on_opt_out',
    scope: 'executor',
    systemSkillId: 'tidehand-bot-orchestrator',
  },
  {
    id: 'computer_use',
    title: 'Computer Use',
    tier: 'machine_opt_in',
    scope: 'machine',
    systemSkillId: 'tidehand-computer-use',
  },
  { id: 'ssh', title: 'SSH Remote Tools', tier: 'machine_opt_in', scope: 'machine' },
  { id: 'android', title: 'Android ADB Tools', tier: 'machine_opt_in', scope: 'machine' },
] as const;

export function toSuggestedCapabilityLink(link: CapabilityLinkTarget | undefined): SuggestedCapabilityLink | undefined {
  if (!link) return undefined;
  if (link.scope === 'settings') {
    return { scope: 'settings', page: link.page, ...(link.target ? { target: link.target } : {}) };
  }
  return { scope: 'executor_inspector', section: link.section };
}

function evalOne(spec: CapabilitySpec, ctx: CapabilityEvaluationContext): CapabilityEvaluation {
  const interactiveOwnerBot =
    ctx.executorKind === 'bot' &&
    ctx.trigger === 'bot_message' &&
    !ctx.nonOwner &&
    !ctx.isGroupChannel &&
    !ctx.isNativeGroupChat;
  const platform = ctx.platform ?? process.platform;

  const ready = (extra?: Partial<CapabilityEvaluation>): CapabilityEvaluation => ({
    ...spec,
    ready: true,
    status: 'ready',
    ...extra,
  });

  const blocked = (
    status: Exclude<CapabilityReadinessCode, 'ready'>,
    reason: string,
    fixLink?: CapabilityLinkTarget,
    extra?: Partial<CapabilityEvaluation>,
  ): CapabilityEvaluation => ({
    ...spec,
    ready: false,
    status,
    reason,
    ...(fixLink ? { fixLink } : {}),
    ...extra,
  });

  switch (spec.id) {
    case 'app_control': {
      if (ctx.executorKind !== 'bot' || ctx.trigger !== 'bot_message') {
        return blocked('blocked_by_origin', 'Product settings tools are only available in interactive BOT chats.');
      }
      if (ctx.nonOwner || ctx.isGroupChannel || ctx.isNativeGroupChat) {
        return blocked('blocked_by_origin', 'Product settings mutations require a direct 1:1 owner conversation.', {
          scope: 'settings',
          page: 'general',
        });
      }
      return ready();
    }

    case 'memory': {
      if (ctx.executorKind !== 'bot') {
        return blocked('blocked_by_origin', 'Long-term memory applies to BOT conversations.');
      }
      if (!ctx.memoryAllowed) {
        return blocked('blocked_by_origin', 'Memory access is restricted for this caller policy.', {
          scope: 'settings',
          page: 'remote',
        });
      }
      return ready();
    }

    case 'schedule': {
      if (!interactiveOwnerBot) {
        if (
          ctx.executorKind === 'bot' &&
          ctx.trigger === 'bot_message' &&
          !ctx.isGroupChannel &&
          !ctx.isNativeGroupChat &&
          ctx.canManagePersonalSchedules === true
        ) {
          return ready();
        }
        return blocked(
          'blocked_by_origin',
          'Creating or managing schedules requires a direct 1:1 owner BOT conversation.',
          { scope: 'executor_inspector', section: 'automation' },
        );
      }
      return ready();
    }

    case 'session': {
      if (!interactiveOwnerBot) {
        return blocked(
          'blocked_by_origin',
          'Session lifecycle management requires a direct 1:1 owner BOT conversation.',
        );
      }
      return ready();
    }

    case 'skill_runtime': {
      if (ctx.isGroupChannel || (ctx.nonOwner && (ctx.skillAccess ?? 'none') === 'none')) {
        return blocked(
          'blocked_by_origin',
          'Host and workspace Skills are hidden from non-owner principals and external IM group chats.',
          {
            scope: 'settings',
            page: 'skills',
          },
        );
      }
      return ready();
    }

    case 'workspace': {
      if (!ctx.hasWorkspaceRead && !ctx.hasWorkspaceWrite) {
        return blocked('missing_workspace', 'No workspace folder is bound to this executor.', {
          scope: 'executor_inspector',
          section: 'workspace',
        });
      }
      return ready();
    }

    case 'shell': {
      if (ctx.isGroupChannel || ctx.isReadOnlyHeartbeat || (ctx.nonOwner && !ctx.allowShell)) {
        return blocked(
          'blocked_by_origin',
          'Shell execution is unavailable in non-owner, external IM group, or read-only heartbeat runs.',
        );
      }
      if (ctx.planMode) {
        return blocked('blocked_by_plan_mode', 'Shell execution is paused while Plan Mode is active.');
      }
      if (!ctx.workspaceBound) {
        return blocked('missing_workspace', 'Bind a workspace folder to enable controlled shell commands.', {
          scope: 'executor_inspector',
          section: 'workspace',
        });
      }
      if (!ctx.allowShell) {
        return blocked('opted_out_for_executor', 'Shell execution is turned off for this executor.', {
          scope: 'executor_inspector',
          section: 'shell',
        });
      }
      return ready();
    }

    case 'web': {
      if (ctx.trigger === 'follow_up') {
        return blocked('blocked_by_origin', 'Web tools are disabled during follow-up evaluations.');
      }
      return ready();
    }

    case 'browser': {
      const browserAllowed = ctx.allowBrowser ?? ctx.allowHostMcpAndCua;
      if (!browserAllowed) {
        return blocked('blocked_by_origin', 'Built-in Browser is restricted for non-owner principals.');
      }
      if (!ctx.browserEnabled) {
        return blocked('disabled_globally', 'Built-in Browser is disabled in Settings -> Apps -> Local.', {
          scope: 'settings',
          page: 'browser',
          target: 'local.browser',
        });
      }
      if (!ctx.browserProfileAvailable) {
        return blocked('opted_out_for_executor', 'Built-in Browser is turned off or unbound for this executor.', {
          scope: 'executor_inspector',
          section: 'capabilities',
        });
      }
      return ready();
    }

    case 'docs': {
      if (!ctx.hasWorkspaceRead && !ctx.hasWorkspaceWrite && !ctx.hasRunOutputDir) {
        return blocked('missing_workspace', 'Bind a workspace folder to inspect or generate Office documents.', {
          scope: 'executor_inspector',
          section: 'workspace',
        });
      }
      return ready();
    }

    case 'code_nav': {
      if (!ctx.hasWorkspaceRead) {
        return blocked('missing_workspace', 'Bind a workspace folder to use code outline and reference navigation.', {
          scope: 'executor_inspector',
          section: 'workspace',
        });
      }
      return ready();
    }

    case 'bot_collab': {
      const allowedCollabTrigger =
        ctx.trigger === 'bot_message' ||
        ctx.trigger === 'object_call' ||
        ctx.trigger === 'schedule' ||
        ctx.trigger === 'schedule_trial';
      if (ctx.isReadOnlyHeartbeat || ctx.isGroupChannel || !allowedCollabTrigger) {
        return blocked(
          'blocked_by_origin',
          'Cross-BOT orchestration is only available in interactive BOT turns, object calls, and schedules.',
        );
      }
      return ready();
    }

    case 'computer_use': {
      const probe = ctx.computerUse;
      if (platform !== 'darwin' && !probe?.running) {
        return blocked('unsupported_platform', 'Computer Use is currently supported on macOS only.');
      }
      if (!ctx.allowHostMcpAndCua || ctx.isReadOnlyHeartbeat) {
        return blocked('blocked_by_origin', 'Computer Use is unavailable for non-owner or read-only heartbeat runs.');
      }
      if (!probe?.enabled) {
        return blocked('disabled_globally', 'Computer Use is turned off in Settings -> Apps -> Local.', {
          scope: 'settings',
          page: 'browser',
          target: 'local.computerUse',
        });
      }
      if (ctx.executorKind === 'bot' && probe.optedOutForExecutor) {
        return blocked('opted_out_for_executor', 'Computer Use is turned off for this BOT.', {
          scope: 'executor_inspector',
          section: 'capabilities',
        });
      }
      if (
        ctx.executorKind === 'flow' &&
        !probe.hasExplicitFlowGrant &&
        (!ctx.trustedEffective || probe.optedOutForExecutor)
      ) {
        return blocked('opted_out_for_executor', 'Computer Use is not granted to this Flow.', {
          scope: 'executor_inspector',
          section: 'capabilities',
        });
      }
      if (!probe.installed) {
        return blocked(
          'driver_not_installed',
          'Computer Use is enabled, but the desktop driver has not been installed yet.',
          { scope: 'settings', page: 'browser', target: 'local.computerUse' },
        );
      }
      const missingPerms: Array<'screenRecording' | 'accessibility'> = [];
      if (probe.permissions?.accessibility && probe.permissions.accessibility !== 'granted') {
        missingPerms.push('accessibility');
      }
      if (probe.permissions?.screenRecording && probe.permissions.screenRecording !== 'granted') {
        missingPerms.push('screenRecording');
      }
      if (missingPerms.length > 0) {
        return blocked(
          'missing_os_permission',
          `Computer Use is enabled, but macOS permissions are missing: ${missingPerms.join(', ')}.`,
          { scope: 'settings', page: 'browser', target: 'local.computerUse' },
          { missingOsPermissions: missingPerms },
        );
      }
      if (!probe.running) {
        return blocked('driver_not_running', 'Computer Use driver is installed but not currently running.', {
          scope: 'settings',
          page: 'browser',
          target: 'local.computerUse',
        });
      }
      return ready();
    }

    case 'ssh': {
      if (!interactiveOwnerBot) {
        return blocked('blocked_by_origin', 'SSH tools require a direct 1:1 owner BOT conversation.');
      }
      if (ctx.engineeringCapabilities?.ssh !== true) {
        return blocked('disabled_globally', 'Controlled SSH tools are disabled in Settings -> Permissions.', {
          scope: 'settings',
          page: 'permissions',
          target: 'permissions.sshTools',
        });
      }
      return ready();
    }

    case 'android': {
      if (!interactiveOwnerBot) {
        return blocked('blocked_by_origin', 'Android ADB tools require a direct 1:1 owner BOT conversation.');
      }
      if (ctx.engineeringCapabilities?.android !== true) {
        return blocked('disabled_globally', 'Controlled Android ADB tools are currently disabled.', {
          scope: 'settings',
          page: 'browser',
          target: 'local.android',
        });
      }
      return ready();
    }
  }
}

export function evaluateCapabilities(ctx: CapabilityEvaluationContext): CapabilitySnapshot {
  const capabilities = CAPABILITY_SPECS.map((spec) => evalOne(spec, ctx));
  const byId = Object.fromEntries(capabilities.map((item) => [item.id, item])) as Record<
    CapabilityId,
    CapabilityEvaluation
  >;
  const fingerprintSource = {
    permissionPolicy: ctx.permissionPolicy,
    trustedEffective: ctx.trustedEffective,
    planMode: ctx.planMode,
    workspaceBound: ctx.workspaceBound,
    allowShell: ctx.allowShell,
    states: capabilities.map((c) => [c.id, c.status, c.missingOsPermissions ?? null]),
  };
  const fingerprint = createHash('sha256').update(JSON.stringify(fingerprintSource)).digest('hex').slice(0, 16);

  return {
    executorKind: ctx.executorKind,
    executorId: ctx.executorId,
    permissionPolicy: ctx.permissionPolicy,
    trustedEffective: ctx.trustedEffective,
    planMode: ctx.planMode,
    workspaceBound: ctx.workspaceBound,
    allowShell: ctx.allowShell,
    nonOwner: ctx.nonOwner,
    isGroupChannel: ctx.isGroupChannel,
    capabilities,
    byId,
    fingerprint,
  };
}
