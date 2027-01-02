import type { Data, ExecutorPermissionPolicy, Item, ObjectRef, Run, Store } from '../../shared/host';
import { resolveRunBrowserProfile } from '../browser/profiles';
import { isShellAllowed } from '../policy/shell-policy';
import {
  isExternalGroupChannel,
  isNativeGroupChatRun,
  isNonOwnerRun,
  isPrivateOwnerNativeGroupChat,
  isTrustedOwnerBypass,
} from '../policy/trusted-policy';
import { hasWorkspaceReadAccess, resolveExecutorWorkspace } from '../policy/workspace-scope';
import { COMPUTER_USE_GRANT_NAME, isComputerToolName } from '../integrations/computer-use';
import {
  isNonOwnerTrustedAllowed,
  isRunMemoryAllowed,
  resolveEffectiveShellAccess,
  resolveEffectiveSkillAccess,
  type PrincipalAclPolicy,
} from '../remote/acl';
import { evaluateCapabilities, type CapabilitySnapshot, type ComputerUseRuntimeProbe } from './registry';
import { STORE_TABLES } from '../../shared/store-tables';

function compareCodeUnit(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Deduplicates and lexicographically sorts path/identifier lists by UTF-16 code unit
 * so directory mount ordering never mutates prompt-cache prefixes across restarts.
 */
export function sortDeterministicStrings(values: readonly string[] | undefined): string[] {
  if (!values || values.length === 0) return [];
  const unique = new Set<string>();
  for (const raw of values) {
    if (typeof raw === 'string' && raw.length > 0) unique.add(raw);
  }
  return [...unique].sort(compareCodeUnit);
}
const COMPUTER_USE_OPTOUTS_TABLE = 'computer_use_optouts';
const GRANTS_TABLE = 'grants';

export interface RunCapabilityProbes {
  browser?: {
    isEnabled(): boolean;
  };
  computer?: {
    isEnabled(): boolean;
    isReady(): boolean;
    handlers?: Record<string, (input: Data) => unknown>;
  };
  getEngineeringCapabilities?: () => { ssh?: boolean; android?: boolean } | undefined;
  dataRoot?: string;
}

export interface EvaluateRunCapabilitiesParams {
  store: Store;
  run: Run;
  principalPolicy?: PrincipalAclPolicy;
  planMode?: boolean;
  runOutputDir?: string;
  runDirectoryPaths?: readonly string[];
  hasExplicitReadGrant?: boolean;
  runReadFilePaths?: readonly string[];
  probes?: RunCapabilityProbes;
}

function isComputerUseOptedOut(store: Store, executor: ObjectRef): boolean {
  return Boolean(store.get(COMPUTER_USE_OPTOUTS_TABLE, `${executor.kind}:${executor.id}`));
}

function hasExplicitComputerGrant(store: Store, executor: ObjectRef): boolean {
  return store
    .list<Item & { executor?: ObjectRef; toolName?: string; revoked?: boolean }>(GRANTS_TABLE)
    .some(
      (grant) =>
        !grant.revoked &&
        grant.executor?.kind === executor.kind &&
        grant.executor?.id === executor.id &&
        (grant.toolName === COMPUTER_USE_GRANT_NAME ||
          (typeof grant.toolName === 'string' && isComputerToolName(grant.toolName))),
    );
}

function probeComputerUse(store: Store, run: Run, computer: RunCapabilityProbes['computer']): ComputerUseRuntimeProbe {
  const executor = run.request.executor;
  const optedOutForExecutor = isComputerUseOptedOut(store, executor);
  const hasExplicitFlowGrant = executor.kind === 'flow' ? hasExplicitComputerGrant(store, executor) : false;

  if (!computer) {
    const stored = store.get<Item & { enabled?: boolean }>(STORE_TABLES.computer_use_settings, 'computer-use');
    return {
      enabled: stored?.enabled === true,
      installed: false,
      running: false,
      optedOutForExecutor,
      hasExplicitFlowGrant,
      platform: process.platform,
    };
  }

  let view: Data | undefined;
  try {
    const raw = computer.handlers?.['computer.settings']?.({});
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      view = raw as Data;
    }
  } catch {
    // Fall back to lightweight probes if settings view cannot be inspected.
  }

  const driver =
    view?.driver && typeof view.driver === 'object' && !Array.isArray(view.driver) ? (view.driver as Data) : undefined;
  const perms =
    view?.permissions && typeof view.permissions === 'object' && !Array.isArray(view.permissions)
      ? (view.permissions as Data)
      : undefined;

  const enabled = computer.isEnabled();
  const running = computer.isReady();
  const driverStatus =
    typeof driver?.status === 'string' ? driver.status : typeof driver?.state === 'string' ? driver.state : undefined;
  const installed =
    typeof driver?.installed === 'boolean'
      ? driver.installed
      : running || Boolean(driverStatus && driverStatus !== 'not_installed' && driverStatus !== 'downloading');

  return {
    enabled,
    installed,
    running,
    optedOutForExecutor,
    hasExplicitFlowGrant,
    platform: typeof view?.platform === 'string' ? (view.platform as NodeJS.Platform) : process.platform,
    ...(perms
      ? {
          permissions: {
            screenRecording: typeof perms.screenRecording === 'string' ? perms.screenRecording : undefined,
            accessibility: typeof perms.accessibility === 'string' ? perms.accessibility : undefined,
          },
        }
      : {}),
  };
}

/**
 * Evaluates a live `CapabilitySnapshot` for a BOT or Flow run using the exact
 * host store, ACL policy, workspace binding, browser/computer-use probes, and
 * engineering capability toggles.
 */
export function evaluateRunCapabilities(params: EvaluateRunCapabilitiesParams): CapabilitySnapshot {
  const { store, run, principalPolicy, probes } = params;
  const nonOwner = isNonOwnerRun(run, principalPolicy);
  const isGroupChannel = isExternalGroupChannel(run);
  const isNativeGroupChat = isNativeGroupChatRun(run);
  const isReadOnlyRun = run.request.origin?.readOnlyOnly === true;

  const ws = resolveExecutorWorkspace(store, run, principalPolicy, probes?.dataRoot, params.runOutputDir);
  const permissionPolicy: ExecutorPermissionPolicy = ws.policy;
  const privateOwnerGroup = isNativeGroupChat ? isPrivateOwnerNativeGroupChat(store, run, principalPolicy) : false;
  const trustedEffective = isTrustedOwnerBypass(permissionPolicy, {
    isGroupChannel,
    nonOwnerRun: nonOwner,
    isNativeGroupChat,
    privateOwnerGroup,
    allowNonOwnerTrusted: isNonOwnerTrustedAllowed(principalPolicy),
  });

  const entityTable = run.request.executor.kind === 'bot' ? 'bots' : 'flows';
  const entity = store.get<Item & { allowShell?: boolean }>(entityTable, run.request.executor.id);
  const shellAccess = resolveEffectiveShellAccess(principalPolicy);
  const allowShell =
    !isReadOnlyRun &&
    !isGroupChannel &&
    isShellAllowed(run.request.executor.kind, entity) &&
    (!nonOwner || shellAccess === 'sandboxed' || shellAccess === 'unsandboxed');

  const memoryAllowed = isRunMemoryAllowed(run, principalPolicy);
  const skillAccess = resolveEffectiveSkillAccess(principalPolicy);
  const canManagePersonalSchedules =
    !nonOwner ||
    principalPolicy?.flows.canManagePersonalSchedules === true ||
    principalPolicy?.capabilities.entityManagement?.schedules === true;
  const allowBrowser = !nonOwner || principalPolicy?.capabilities.allowHostMcpAndCua === true;
  const allowHostMcpAndCua = !isGroupChannel && allowBrowser;

  const browserEnabled = Boolean(probes?.browser?.isEnabled());
  const browserProfileAvailable = Boolean(browserEnabled && resolveRunBrowserProfile(store, run, nonOwner));
  const computerUse = probeComputerUse(store, run, probes?.computer);

  const sortedRunDirectoryPaths = sortDeterministicStrings(params.runDirectoryPaths);
  const sortedRunReadFilePaths = sortDeterministicStrings(params.runReadFilePaths);

  return evaluateCapabilities({
    executorKind: run.request.executor.kind,
    executorId: run.request.executor.id,
    trigger: run.request.trigger,
    permissionPolicy,
    trustedEffective,
    planMode: params.planMode === true,
    nonOwner,
    isGroupChannel,
    isNativeGroupChat,
    isReadOnlyHeartbeat: isReadOnlyRun,
    workspaceBound: Boolean(ws.workspacePath && !ws.isEphemeralOutput),
    hasWorkspaceRead: hasWorkspaceReadAccess(
      run,
      ws,
      params.hasExplicitReadGrant === true,
      sortedRunDirectoryPaths,
      sortedRunReadFilePaths,
      principalPolicy,
      store,
    ),
    hasWorkspaceWrite: ws.allowWorkspaceWrite && !isReadOnlyRun,
    hasRunOutputDir: Boolean(params.runOutputDir),
    allowShell,
    memoryAllowed,
    allowHostMcpAndCua,
    allowBrowser,
    skillAccess,
    canManagePersonalSchedules,
    browserEnabled,
    browserProfileAvailable,
    computerUse,
    engineeringCapabilities: probes?.getEngineeringCapabilities?.(),
    platform: computerUse.platform,
  });
}
