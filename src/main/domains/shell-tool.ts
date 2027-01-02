import { spawn } from 'node:child_process';
import { realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, isAbsolute, join, relative, resolve } from 'node:path';
import { z } from 'zod';
import { HostError, type Data, type Execution, type Store } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import {
  buildDesktopInputShellBlockedDetails,
  detectDesktopInputShellBypass,
} from '../capabilities/desktop-input-guard';
import {
  buildMacosHeadlessChromeBlockedDetails,
  detectMacosHeadlessChromeShell,
} from '../capabilities/macos-headless-chrome-guard';
import { limitProcessOutputDrain } from '../models/process';
import {
  shellReferencesHardProtectedHostAsset,
  shellReferencesHostStateDir,
  shellTargetsDirectory,
} from '../policy/host-state-guard';
import { isReadOnlySkillScriptExecution } from '../policy/skill-script-readonly-guard';
import { shellReferencesKeychain } from '../policy/keychain-shell-guard';
import { isPathInExcludedSubdir } from '../policy/project-scope';
import {
  buildVisibleProjectProtectedTargets,
  canAllowInteractiveOwnerProjectMetadataRead,
  collectActiveProjectProtections,
  type ProjectProtectedTargetSummary,
} from '../policy/project-shell-guard';
import { RUNTIME_TOKEN_SHELL_RE, SENSITIVE_SHELL_RE } from '../policy/sensitive-paths';
import {
  assessShellCommand,
  shellSegmentsReferenceOutsideWorkspace,
  shellTouchesWorkspaceSkillPath,
  type ShellRiskAssessment,
} from '../policy/shell-guard';
import { canAutoAllowSandboxedWorkspaceShell, isShellAllowed } from '../policy/shell-policy';
import { isNonOwnerTrustedAllowed, resolveEffectiveShellAccess, type PrincipalAclPolicy } from '../remote/acl';
import { DEFAULT_FS_READ_TIMEOUT_MS, withFsTimeout } from './fs-async-guard';
import { resolveSandboxTempDir, wrapWithProcessSandbox, type SandboxedSpawnPlan } from './process-sandbox';
import { within } from './skills';
import { defineBuiltinTool, parseToolArguments, type BuiltinToolSpec } from './tool-registry';
import { collectActiveManagedSkillDirs } from '../policy/skill-paths';
import {
  isForcedStrictExecutionRun,
  isInternalMetaExecutionRun,
  shouldFailClosedOnApproval,
} from '../policy/run-origin';
import {
  isExternalGroupChannel,
  isInteractiveTrustedOwnerRun,
  isNativeGroupChatRun,
  isNonOwnerRun,
  isPrivateOwnerNativeGroupChat,
  isTrustedOwnerBypass,
} from './trusted-policy';
import type { Vault } from './vault';
import { redactVaultSecrets, type RedactableVaultSecret } from './vault-redactor';
import { snapshotProjectDirectories } from './projects/guarded-read';
import { assertShellProjectBinding, prepareProjectContextRead } from './projects/project-context-read';
import { resolveExecutorWorkspace } from './workspace-tools';
import type { ToolApprovalOptions } from '../tools/types';

/**
 * Builds unified `approve()` options for controlled workspace shell & terminal requests,
 * keeping inherited `trusted` network capability distinct from explicit/inferred network risk
 * and suppressing session/rule reuse on project-protected approvals.
 */
export function buildShellApprovalOptions(req: ShellApprovalRequest): ToolApprovalOptions {
  const usesVault = req.vaultEnv.length > 0;
  const isUnsandboxed = !req.sandboxed;
  const isProjectProtected = req.projectProtectedApproval === true;
  const hasExplicitOrInferredNetwork =
    req.networkRequested === true ||
    (!req.trustedOwnerBypass && req.allowNetwork) ||
    req.assessment.hasNetworkIntent === true;
  const isDangerous =
    req.assessment.risk === 'dangerous_blocked' ||
    req.assessment.promptEachTime === true ||
    hasExplicitOrInferredNetwork ||
    usesVault;
  const isHighRiskShell = isDangerous || isUnsandboxed || isProjectProtected;
  const shellRiskLevel: 'low' | 'medium' | 'high' = isHighRiskShell
    ? 'high'
    : req.assessment.risk === 'safe_readonly'
      ? 'low'
      : 'medium';
  const projectReasonCode = isProjectProtected
    ? req.assessment.projectProtection?.hasMutationOrUnverified
      ? req.assessment.projectProtection.mutationReasonCodes[0]
      : req.assessment.projectProtection?.readReasonCodes[0]
    : undefined;
  return {
    approvalType: 'controlled_shell',
    destinationOverride: req.sandboxed
      ? `Workspace Shell (${req.cwd} · Sandboxed)`
      : `Workspace Shell (${req.cwd} · Unsandboxed)`,
    destructive: isDangerous,
    riskLevel: shellRiskLevel,
    sensitiveReason:
      req.assessment.risk === 'dangerous_blocked'
        ? 'SHELL_DANGEROUS_COMMAND_REVIEW'
        : projectReasonCode
          ? projectReasonCode
          : req.assessment.promptEachTime === true
            ? 'ENV_DUMP_CONFIRM'
            : usesVault
              ? 'SHELL_VAULT_ENV_REVIEW'
              : req.networkRequested
                ? 'SHELL_NETWORK_ACCESS_REVIEW'
                : !req.sandboxed
                  ? 'SHELL_UNSANDBOXED_REVIEW'
                  : 'TOOL_APPROVAL_REQUIRED',
    sessionScopeKey: isHighRiskShell ? undefined : req.assessment.prefixKey,
    sessionScopeLabel: isHighRiskShell ? undefined : req.assessment.prefixLabel,
    ...(isProjectProtected ? { disableRulePersistence: true } : {}),
    extraDetails: {
      shellRisk: req.assessment.risk,
      networkRequested: req.networkRequested === true,
      hasNetworkIntent: req.assessment.hasNetworkIntent === true,
      shellCatastrophic: req.assessment.catastrophic,
      shellReasons: req.assessment.catastrophic ? req.assessment.catastrophicReasons : req.assessment.reasons,
      ...(req.projectProtectedTargets?.length ? { projectProtectedTargets: req.projectProtectedTargets } : {}),
      sandboxed: req.sandboxed,
      sandboxEngine: req.sandboxEngine,
      ...(usesVault ? { vaultEnv: req.vaultEnv } : {}),
    },
  };
}

export const DEFAULT_SHELL_TIMEOUT_MS = 30_000;
export const MAX_SHELL_TIMEOUT_MS = 600_000;
export const MAX_SHELL_COMMAND_CHARS = 32_000;
export const MAX_SHELL_INPUT_CHARS = 65_536;
const MAX_STREAM_BYTES = 32 * 1024;
const SAFE_ENV_VAR_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{1,95}$/;
const RESERVED_SHELL_ENV_NAMES = new Set([
  'PATH',
  'HOME',
  'TMPDIR',
  'PWD',
  'SHELL',
  'IFS',
  'ENV',
  'BASH_ENV',
  'ZDOTDIR',
  'CDPATH',
  'GLOBIGNORE',
  'NODE_OPTIONS',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
  'LANG',
  'LC_ALL',
  'TERM',
  'CI',
  'NO_COLOR',
]);
const RESERVED_SHELL_ENV_PREFIXES = ['LD_', 'DYLD_', 'PYTHON', 'PERL', 'RUBY', 'NODE_'] as const;

export function isReservedShellEnvName(name: string): boolean {
  const upper = name.toUpperCase();
  if (RESERVED_SHELL_ENV_NAMES.has(upper)) return true;
  return RESERVED_SHELL_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix));
}

export function normalizeRunShellInput(rawInput: Data): Data {
  if (!rawInput || typeof rawInput !== 'object') return rawInput;
  const rawTimeout = rawInput.timeoutMs;
  if (typeof rawTimeout === 'number' && Number.isSafeInteger(rawTimeout) && rawTimeout > MAX_SHELL_TIMEOUT_MS) {
    return { ...rawInput, timeoutMs: MAX_SHELL_TIMEOUT_MS };
  }
  if (typeof rawTimeout === 'string') {
    const trimmed = rawTimeout.trim();
    if (/^\d+$/u.test(trimmed)) {
      const numeric = Number(trimmed);
      if (Number.isSafeInteger(numeric) && numeric > MAX_SHELL_TIMEOUT_MS) {
        return { ...rawInput, timeoutMs: MAX_SHELL_TIMEOUT_MS };
      }
    }
  }
  return rawInput;
}

export const runShellSchema = z.strictObject({
  command: z.string().trim().min(1).max(MAX_SHELL_COMMAND_CHARS).describe('Shell command (<=32000 chars).'),
  cwd: z.string().trim().min(1).max(4096).optional().describe('Subdir.'),
  timeoutMs: z
    .number()
    .int()
    .min(1000, 'timeoutMs must be in milliseconds (>= 1000, max 600000).')
    .max(MAX_SHELL_TIMEOUT_MS)
    .optional()
    .describe('Timeout ms (1000-600000, def 30000).'),
  requireShell: z
    .boolean()
    .optional()
    .describe(
      'Set only when exact terminal output is required. Scoped project memory reads otherwise use project tools without starting a shell.',
    ),
  allowNetwork: z.boolean().optional().describe('Allow network.'),
  vaultEnv: z.array(z.string()).optional().describe('Vault env keys.'),
});

export const RUN_SHELL_SPEC: BuiltinToolSpec = defineBuiltinTool({
  name: 'run_shell',
  domain: 'workspace',
  description: 'Run workspace shell command (unsandboxed in Trusted mode).',
  guidance: 'Use for builds, tests, git, or scripts; pass Vault keys via vaultEnv.',
  schema: runShellSchema,
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: true,
  },
  approvalTier: 'L2_confirm',
  exposure: 'direct',
  maxInputChars: MAX_SHELL_INPUT_CHARS,
});

export interface ShellApprovalRequest {
  networkRequested?: boolean;
  trustedOwnerBypass?: boolean;
  projectProtectedApproval?: boolean;
  projectProtectedTargets?: readonly ProjectProtectedTargetSummary[];
  command: string;
  cwd: string;
  sandboxed: boolean;
  sandboxEngine: 'macos-seatbelt' | 'none';
  allowNetwork: boolean;
  vaultEnv: string[];
  assessment: ShellRiskAssessment;
}

export interface VaultEnvBinding {
  envName: string;
  vaultKey: string;
}

export type ShellVaultEnvInput = readonly string[] | Readonly<Record<string, string>>;

export interface ShellAccessContext {
  nonOwner: boolean;
  isGroupChannel: boolean;
  ws: ReturnType<typeof resolveExecutorWorkspace> & { workspacePath: string };
}

export interface ShellExecutionPreparation {
  assertProjectCurrent?: () => void;
  networkRequested?: boolean;
  projectProtectedApproval?: boolean;
  projectProtectedTargets?: readonly ProjectProtectedTargetSummary[];
  command: string;
  realWorkspace: string;
  realCwd: string;
  displayCwd: string;
  assessment: ShellRiskAssessment;
  plan: SandboxedSpawnPlan;
  allowNetwork: boolean;
  trustedOwnerBypass: boolean;
  requestedVaultEnv: string[];
  vaultEnvBindings: VaultEnvBinding[];
  mustApprove: boolean;
}

export interface ResolvedShellEnv {
  env: NodeJS.ProcessEnv;
  resolvedVaultSecrets: RedactableVaultSecret[];
  scrubInjectedEnv: () => void;
}

export function redactShellOutput(text: string, secrets?: readonly RedactableVaultSecret[]): string {
  return redactVaultSecrets(text, secrets);
}

export function buildSanitizedEnv(
  workspacePath: string,
  options?: { preserveSshAgent?: boolean; platform?: NodeJS.Platform },
): NodeJS.ProcessEnv {
  const targetPlatform = options?.platform ?? process.platform;
  const basePath = process.env.PATH?.trim()
    ? process.env.PATH
    : '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin';
  const sshAuthSock =
    options?.preserveSshAgent && typeof process.env.SSH_AUTH_SOCK === 'string' && process.env.SSH_AUTH_SOCK.trim()
      ? process.env.SSH_AUTH_SOCK
      : undefined;
  return {
    PATH: basePath,
    HOME: homedir(),
    TMPDIR: resolveSandboxTempDir(),
    LANG: process.env.LANG || 'en_US.UTF-8',
    TERM: 'dumb',
    PWD: workspacePath,
    CI: '1',
    NO_COLOR: '1',
    ...(targetPlatform === 'win32' ? { WSL_UTF8: '1' } : {}),
    ...(sshAuthSock ? { SSH_AUTH_SOCK: sshAuthSock } : {}),
  };
}

export async function resolveShellCwd(
  workspacePath: string,
  requestedCwd?: string,
  signal?: AbortSignal,
): Promise<{ realWorkspace: string; realCwd: string; displayCwd: string }> {
  let realWorkspace: string;
  try {
    realWorkspace = await withFsTimeout(() => realpath(workspacePath), {
      targetPath: workspacePath,
      timeoutMs: DEFAULT_FS_READ_TIMEOUT_MS,
      signal,
    });
    const wsInfo = await withFsTimeout(() => stat(realWorkspace), {
      targetPath: realWorkspace,
      timeoutMs: DEFAULT_FS_READ_TIMEOUT_MS,
      signal,
    });
    if (!wsInfo.isDirectory()) throw new HostError('INVALID_DIRECTORY');
  } catch (err) {
    if (err instanceof HostError) throw err;
    throw new HostError('INVALID_DIRECTORY');
  }

  if (!requestedCwd) {
    return { realWorkspace, realCwd: realWorkspace, displayCwd: '.' };
  }
  const candidate = isAbsolute(requestedCwd) ? resolve(requestedCwd) : resolve(realWorkspace, requestedCwd);
  if (!within(realWorkspace, candidate)) throw new HostError('RESOURCE_OUT_OF_SCOPE');
  let realCwd: string;
  try {
    realCwd = await withFsTimeout(() => realpath(candidate), {
      targetPath: candidate,
      timeoutMs: DEFAULT_FS_READ_TIMEOUT_MS,
      signal,
    });
    const cwdInfo = await withFsTimeout(() => stat(realCwd), {
      targetPath: realCwd,
      timeoutMs: DEFAULT_FS_READ_TIMEOUT_MS,
      signal,
    });
    if (!cwdInfo.isDirectory()) throw new HostError('INVALID_DIRECTORY', { field: 'cwd' });
  } catch (err) {
    if (err instanceof HostError) throw err;
    throw new HostError('INVALID_DIRECTORY', { field: 'cwd' });
  }
  if (!within(realWorkspace, realCwd)) throw new HostError('RESOURCE_OUT_OF_SCOPE');
  const rel = relative(realWorkspace, realCwd).replace(/\\/g, '/') || '.';
  return { realWorkspace, realCwd, displayCwd: rel };
}

/**
 * Single source of truth for controlled shell availability:
 * - Both BOTs and Flows default ON (opt-out: enabled unless explicitly `false`).
 * - Imported Flows and non-owner remote creations persist explicit `allowShell: false`.
 */
export { isShellAllowed };

/**
 * Normalizes `vaultEnv` passed as either an array of Vault entry names (env name === vault key)
 * or a map of `{ ENV_VAR: vaultKey }`, enforcing the 16-entry ceiling.
 */
export function normalizeVaultEnvBindings(raw?: ShellVaultEnvInput): {
  bindings: VaultEnvBinding[];
  requestedVaultEnv: string[];
} {
  if (!raw) {
    return { bindings: [], requestedVaultEnv: [] };
  }
  if (Array.isArray(raw)) {
    const trimmed = raw.map((item) => item.trim());
    if (trimmed.length > 16) {
      throw new HostError('INVALID_FIELD', { field: 'vaultEnv', reason: 'At most 16 Vault env keys are allowed.' });
    }
    const unique = [...new Set(trimmed)];
    return {
      bindings: unique.map((name) => ({ envName: name, vaultKey: name })),
      requestedVaultEnv: unique,
    };
  }
  const entries = Object.entries(raw);
  if (entries.length > 16) {
    throw new HostError('INVALID_FIELD', { field: 'vaultEnv', reason: 'At most 16 Vault env keys are allowed.' });
  }
  const seenEnv = new Set<string>();
  const bindings: VaultEnvBinding[] = [];
  for (const [rawEnv, rawKey] of entries) {
    const envName = rawEnv.trim();
    const vaultKey = rawKey.trim();
    if (!vaultKey) {
      throw new HostError('INVALID_FIELD', {
        field: 'vaultEnv',
        reason: `Vault key for environment variable "${envName}" must not be empty.`,
      });
    }
    if (seenEnv.has(envName)) continue;
    seenEnv.add(envName);
    bindings.push({ envName, vaultKey });
  }
  const requestedVaultEnv = [...new Set(bindings.map((item) => item.vaultKey))];
  return { bindings, requestedVaultEnv };
}

/**
 * Enforces SEC-03 (owner-only, no external groups), executor `allowShell`,
 * and bound workspace preconditions shared across shell and background terminal tools.
 */
export function assertShellAccessAndWorkspace(
  store: Store,
  execution: Execution,
  toolName: string,
  principalPolicy?: PrincipalAclPolicy,
  dataRoot?: string,
): ShellAccessContext {
  // SEC-03: Non-owner principals and external IM group chats may never execute host shell commands.
  const nonOwner = isNonOwnerRun(execution.run, principalPolicy);
  const isGroupChannel = isExternalGroupChannel(execution.run);
  const shellAccess = resolveEffectiveShellAccess(principalPolicy);
  if (isGroupChannel || (nonOwner && shellAccess === 'none')) {
    throw new HostError('TOOL_NOT_AVAILABLE', { toolName });
  }

  const entityTable = execution.run.request.executor.kind === 'bot' ? STORE_TABLES.bots : STORE_TABLES.flows;
  const entity = store.get<{ id: string; allowShell?: boolean }>(entityTable, execution.run.request.executor.id);
  if (!isShellAllowed(execution.run.request.executor.kind, entity)) {
    throw new HostError('SHELL_DISABLED', {
      toolName,
      currentState: { allowShell: false },
      requiredState: { allowShell: true },
      reason: 'Shell execution is disabled for this executor.',
      next: 'Call open_settings_link({ scope: "executor_inspector", section: "shell" }) so the user can enable Shell Execution.',
      suggestedLink: {
        scope: 'executor_inspector',
        section: 'shell',
        reason: 'Enable Shell Execution in the inspector.',
      },
    });
  }

  const ws = resolveExecutorWorkspace(store, execution.run, principalPolicy, dataRoot);
  assertShellProjectBinding(store, execution, ws.projectId);
  if (!ws.workspacePath) {
    throw new HostError('WORKSPACE_NOT_BOUND', {
      currentState: { workspaceBound: false },
      requiredState: { workspaceBound: true },
      reason: 'No workspace directory is bound to this executor.',
      next: 'Call open_settings_link({ scope: "executor_inspector", section: "workspace" }) so the user can bind a workspace folder.',
      suggestedLink: {
        scope: 'executor_inspector',
        section: 'workspace',
        reason: 'Bind a workspace directory in the inspector.',
      },
    });
  }

  return {
    nonOwner,
    isGroupChannel,
    ws: ws as ReturnType<typeof resolveExecutorWorkspace> & { workspacePath: string },
  };
}

/**
 * Runs the complete pre-approval shell security pipeline:
 * desktop-input guard, CWD containment, command risk assessment, sandbox planning,
 * internal dataRoot isolation, Phase 1 Vault env preflight, and approval policy evaluation.
 */
export async function prepareShellExecution(params: {
  store: Store;
  execution: Execution;
  toolName: string;
  command: string;
  cwd?: string;
  allowNetwork?: boolean;
  vaultEnv?: ShellVaultEnvInput;
  principalPolicy?: PrincipalAclPolicy;
  dataRoot?: string;
  vault?: Vault;
  computerUseEnabled?: boolean;
  access?: ShellAccessContext;
}): Promise<ShellExecutionPreparation> {
  const { store, execution, toolName, command, principalPolicy, dataRoot, vault } = params;
  const { nonOwner, isGroupChannel, ws } =
    params.access ?? assertShellAccessAndWorkspace(store, execution, toolName, principalPolicy, dataRoot);

  const computerUseEnabled = params.computerUseEnabled ?? execution.prepared.metadata?.computerUseEnabled === true;
  if (!computerUseEnabled) {
    const bypassMatch = detectDesktopInputShellBypass(command);
    if (bypassMatch) {
      throw new HostError('DESKTOP_INPUT_SHELL_BLOCKED', buildDesktopInputShellBlockedDetails(bypassMatch));
    }
  }
  const headlessChromeMatch = detectMacosHeadlessChromeShell(command);
  if (headlessChromeMatch) {
    throw new HostError('MACOS_HEADLESS_CHROME_BLOCKED', buildMacosHeadlessChromeBlockedDetails(headlessChromeMatch));
  }
  const projectRoot = ws.projectId && ws.projectRootPath ? ws.projectRootPath : undefined;
  const verifyRoot = projectRoot ? snapshotProjectDirectories(projectRoot) : undefined;
  const { realWorkspace, realCwd, displayCwd } = await resolveShellCwd(ws.workspacePath, params.cwd, execution.signal);
  if (
    ws.excludedSubdirs &&
    ws.excludedSubdirs.length > 0 &&
    isPathInExcludedSubdir(ws.projectRootPath ?? realWorkspace, realCwd, ws.excludedSubdirs)
  ) {
    throw new HostError('FILE_NOT_FOUND', { path: displayCwd });
  }
  const isNativeGroupChat = isNativeGroupChatRun(execution.run);
  const privateOwnerGroup = isNativeGroupChat
    ? isPrivateOwnerNativeGroupChat(store, execution.run, principalPolicy)
    : false;
  const isOwnerSkillEligible = !nonOwner && !isGroupChannel && (!isNativeGroupChat || privateOwnerGroup);
  const allowedSkillDirs = isOwnerSkillEligible
    ? collectActiveManagedSkillDirs(store, execution.run.request.executor, dataRoot)
    : [];
  verifyRoot?.();
  const verifyDirectories = projectRoot ? snapshotProjectDirectories(projectRoot, realCwd) : undefined;
  const assertProjectCurrent = projectRoot
    ? () => {
        assertShellProjectBinding(store, execution, ws.projectId);
        const current = resolveExecutorWorkspace(store, execution.run, principalPolicy, dataRoot);
        if (
          current.projectId !== ws.projectId ||
          current.projectRootPath !== projectRoot ||
          current.policy !== ws.policy
        )
          throw new HostError('RESOURCE_OUT_OF_SCOPE');
        verifyDirectories?.();
      }
    : undefined;
  const projectProtections = collectActiveProjectProtections(store, realWorkspace);
  const assessment = assessShellCommand(
    command,
    realWorkspace,
    allowedSkillDirs.length ? allowedSkillDirs : undefined,
    {
      cwd: realCwd,
      projectProtections,
    },
  );
  const shellAccess = resolveEffectiveShellAccess(principalPolicy);
  const trustedOwnerBypass = isTrustedOwnerBypass(ws.policy, {
    isGroupChannel,
    nonOwnerRun: nonOwner,
    isNativeGroupChat,
    privateOwnerGroup,
    allowNonOwnerTrusted: isNonOwnerTrustedAllowed(principalPolicy),
  });
  const allowNetwork = trustedOwnerBypass ? true : params.allowNetwork === true;

  const shellBin = process.platform === 'win32' ? 'cmd.exe' : '/bin/sh';
  const shellArgs = process.platform === 'win32' ? ['/d', '/s', '/c', command] : ['-c', command];

  const runReadFilePaths = Array.isArray(execution.prepared.metadata?.runReadFilePaths)
    ? (execution.prepared.metadata.runReadFilePaths as string[]).filter((p): p is string => typeof p === 'string')
    : undefined;

  // Under Owner 1:1 `trusted` mode, or when a non-owner is explicitly granted `shellAccess: 'unsandboxed'`,
  // run directly in the host environment without process sandboxing.
  // Enabling `allowTrustedMode` alone NEVER disables `macos-seatbelt` when `shellAccess === 'sandboxed'`.
  const canMutateOwnerSkillAndSandbox =
    isOwnerSkillEligible &&
    execution.prepared.metadata?.planMode !== true &&
    !shouldFailClosedOnApproval(execution.run) &&
    !isInternalMetaExecutionRun(execution.run) &&
    !isForcedStrictExecutionRun(execution.run, execution.prepared.metadata) &&
    ws.allowWorkspaceWrite !== false;
  const hostStateWritableDirs = [
    ...(canMutateOwnerSkillAndSandbox && ws.ownBotSandboxPath ? [ws.ownBotSandboxPath] : []),
    ...(canMutateOwnerSkillAndSandbox && allowedSkillDirs.length ? allowedSkillDirs : []),
  ];
  const secondaryReadDirs = ws.ownBotSandboxPath ? [ws.ownBotSandboxPath] : undefined;
  const hostStateGuardOptions = {
    ...(runReadFilePaths?.length ? { allowedReadFiles: runReadFilePaths } : {}),
    ...(secondaryReadDirs?.length ? { allowedReadDirs: secondaryReadDirs } : {}),
    ...(hostStateWritableDirs.length ? { allowedWritableDirs: hostStateWritableDirs } : {}),
  };
  const readonlyHostStateGuardOptions = {
    ...(runReadFilePaths?.length ? { allowedReadFiles: runReadFilePaths } : {}),
    ...(secondaryReadDirs?.length ? { allowedReadDirs: secondaryReadDirs } : {}),
  };
  const seatbeltExtraReadDirs = [...(secondaryReadDirs ?? []), ...allowedSkillDirs];
  const skipProcessSandbox = (!nonOwner && trustedOwnerBypass) || (nonOwner && shellAccess === 'unsandboxed');
  const buildSandboxPlan = (ownerApprovedWriteDirs?: readonly string[]): SandboxedSpawnPlan =>
    skipProcessSandbox
      ? { command: shellBin, args: shellArgs, sandboxed: false, engine: 'none' }
      : wrapWithProcessSandbox(shellBin, shellArgs, {
          workspacePath: realWorkspace,
          ...(seatbeltExtraReadDirs.length ? { extraReadDirs: seatbeltExtraReadDirs } : {}),
          ...(ownerApprovedWriteDirs?.length ? { ownerApprovedDataRootWriteDirs: ownerApprovedWriteDirs } : {}),
          ...(runReadFilePaths?.length ? { extraReadFilePaths: runReadFilePaths } : {}),
          ...(ws.immutableDirs?.length ? { immutableDirs: ws.immutableDirs } : {}),
          ...(ws.excludedSubdirs?.length ? { excludedSubdirs: ws.excludedSubdirs } : {}),
          allowNetwork,
          dataRoot,
        });
  let plan: SandboxedSpawnPlan = buildSandboxPlan();

  // Fail closed when a non-owner holds `shellAccess === 'sandboxed'` on a host without a verified Seatbelt sandbox.
  if (nonOwner && shellAccess === 'sandboxed' && (!plan.sandboxed || plan.engine !== 'macos-seatbelt')) {
    throw new HostError('SHELL_SANDBOX_REQUIRED', {
      reason: 'OS process sandbox (macos-seatbelt) is required for sandboxed non-owner Shell execution.',
    });
  }

  // Interactive Owner Full Access (`trusted`) passes straight through without
  // application-layer path/shell security blacklists (aligned with native CLI engines).
  // All other contexts (non-owner, external/shared groups, unattended schedules/Flows,
  // Plan Mode, read-only Flows, `ask`, `workspace_auto`) keep strict zero-floor guards
  // and OS Seatbelt confinement enforced.
  const interactiveTrustedOwner = isInteractiveTrustedOwnerRun({
    store,
    run: execution.run,
    policy: ws.policy,
    principalPolicy,
    metadata: execution.prepared.metadata,
    allowWorkspaceWrite: ws.allowWorkspaceWrite,
  });
  let verifiedReadOnlySkillExec = false;
  if (!interactiveTrustedOwner) {
    if (RUNTIME_TOKEN_SHELL_RE.test(command)) {
      throw new HostError('SENSITIVE_PATH_BLOCKED', {
        reason: 'Shell commands cannot access protected runtime OAuth or ACP token files.',
      });
    }
    if (shellReferencesKeychain(command, realCwd)) {
      throw new HostError('SENSITIVE_PATH_BLOCKED', {
        reason: 'Shell commands cannot access macOS Keychains.',
      });
    }
    if (shellReferencesHardProtectedHostAsset(command)) {
      throw new HostError('SENSITIVE_PATH_BLOCKED', {
        reason: 'Shell commands cannot access TideHand internal database or secret key files.',
      });
    }
    if (
      !canMutateOwnerSkillAndSandbox &&
      allowedSkillDirs.length > 0 &&
      allowedSkillDirs.some((dir) => shellTargetsDirectory(command, realCwd, dir))
    ) {
      if (!isReadOnlySkillScriptExecution(command, realCwd, allowedSkillDirs)) {
        throw new HostError('SENSITIVE_PATH_BLOCKED', {
          reason: 'Managed Skill directories are read-only for unattended, Plan Mode, or read-only runs.',
        });
      }
      verifiedReadOnlySkillExec = true;
    }
    if (!plan.sandboxed) {
      const effectiveShellGuardOptions =
        verifiedReadOnlySkillExec && allowedSkillDirs.length > 0
          ? {
              ...hostStateGuardOptions,
              allowedWritableDirs: [...(hostStateGuardOptions.allowedWritableDirs ?? []), ...allowedSkillDirs],
            }
          : hostStateGuardOptions;
      if (shellReferencesHostStateDir(command, dataRoot, realCwd, realWorkspace, effectiveShellGuardOptions)) {
        const referencesLegacyBotDir =
          Boolean(dataRoot) &&
          !within(dataRoot!, realWorkspace) &&
          shellTargetsDirectory(command, realCwd, join(dataRoot!, 'bots'));
        throw new HostError('SENSITIVE_PATH_BLOCKED', {
          reason: referencesLegacyBotDir
            ? 'Shell commands cannot access TideHand internal data storage or database files. BOT workspaces were migrated out of TideHand internal storage; use your current working directory or workspace path instead.'
            : 'Shell commands cannot access TideHand internal data storage or database files.',
        });
      }
    }
  }

  const { bindings: vaultEnvBindings, requestedVaultEnv } = normalizeVaultEnvBindings(params.vaultEnv);
  // Phase 1 (Pre-approval): validate env var names and Vault metadata/ACLs ONLY.
  // Never decrypt OS Keychain plaintext before human approval completes.
  if (vaultEnvBindings.length > 0) {
    if (isGroupChannel || nonOwner) {
      throw new HostError('VAULT_ACCESS_DENIED', {
        reason: 'Vault environment injection is unavailable in non-owner or external group runs.',
      });
    }
    if (!vault) {
      throw new HostError('VAULT_SECRET_STORE_UNAVAILABLE');
    }
    for (const { envName, vaultKey } of vaultEnvBindings) {
      if (!SAFE_ENV_VAR_NAME_RE.test(envName) || isReservedShellEnvName(envName)) {
        throw new HostError('INVALID_FIELD', {
          field: 'vaultEnv',
          reason: `Vault entry "${envName}" is not permitted as a shell environment variable name.`,
        });
      }
      vault.preflightForExecution({
        name: vaultKey,
        purpose: 'shell',
        executor: execution.run.request.executor,
      });
    }
  }

  // Under owner `trusted` mode, run shell commands without interactive approval,
  // while preserving SEC-03 external group and non-owner isolation.
  // Under owner `workspace_auto` mode with a verified OS offline Seatbelt sandbox,
  // allow safe workspace-scoped non-network commands without interactive approval.
  const osOfflineSandboxActive = plan.sandboxed === true && plan.engine === 'macos-seatbelt' && !allowNetwork;
  const sandboxTempDir = resolveSandboxTempDir();
  const projectProtection = assessment.projectProtection;
  const sessionId =
    typeof execution.run.request.target?.sessionId === 'string' ? execution.run.request.target.sessionId : undefined;
  const currentBotSession = sessionId
    ? store.get<{ id: string; visibility?: string; ownerPrincipalId?: string; purpose?: string }>(
        STORE_TABLES.bot_sessions,
        sessionId,
      )
    : undefined;
  const allowMetadataReadOnly = canAllowInteractiveOwnerProjectMetadataRead({
    interactiveTrustedOwner,
    explicitNetworkRequested: params.allowNetwork === true,
    excludedSubdirs: ws.excludedSubdirs,
    origin: execution.run.request.origin,
    session: currentBotSession,
  });
  const touchesSensitiveProjectPath = Boolean(
    projectProtection && (projectProtection.hasMutationOrUnverified || projectProtection.hasMetadataReadOnly),
  );
  const touchesSensitiveTarget =
    assessment.promptEachTime === true ||
    SENSITIVE_SHELL_RE.test(command) ||
    touchesSensitiveProjectPath ||
    shellReferencesHostStateDir(command, dataRoot, realCwd, realWorkspace, readonlyHostStateGuardOptions) ||
    shellTouchesWorkspaceSkillPath(command, realCwd) ||
    shellTouchesWorkspaceSkillPath(displayCwd);
  const touchesOutsideWorkspace = shellSegmentsReferenceOutsideWorkspace(assessment.segments, realCwd, realWorkspace, [
    sandboxTempDir,
  ]);
  const autoAllowSandboxedWorkspace = canAutoAllowSandboxedWorkspaceShell({
    permissionPolicy: ws.policy,
    nonOwnerRun: nonOwner,
    isGroupChannel,
    isNativeGroupChat,
    privateOwnerGroup,
    planMode: execution.prepared.metadata?.planMode === true,
    osOfflineSandboxActive,
    allowNetwork,
    hasVaultEnv: vaultEnvBindings.length > 0,
    assessmentRisk: assessment.risk,
    touchesOutsideWorkspace,
    touchesSensitiveTarget,
    hasNetworkIntent: assessment.hasNetworkIntent === true,
  });

  // Never let `trustedOwnerBypass` silently mutate/delete/run unverified commands on real project
  // `.tidehand/` metadata or `immutableDirs` source files; pure read-only metadata access is allowed
  // only for verified private interactive Owner `trusted` runs.
  const requiresProjectProtectedApproval = Boolean(
    projectProtection &&
      (projectProtection.hasMutationOrUnverified || (projectProtection.hasMetadataReadOnly && !allowMetadataReadOnly)),
  );
  if (requiresProjectProtectedApproval && projectProtection && !projectProtection.hasMutationOrUnverified) {
    for (const code of projectProtection.readReasonCodes) {
      if (!assessment.reasons.includes(code)) assessment.reasons.push(code);
    }
  }
  const projectProtectedTargets = requiresProjectProtectedApproval
    ? buildVisibleProjectProtectedTargets(projectProtection, {
        nonOwner,
        canSeeProjectId: (pid) => {
          const explicit = principalPolicy?.projects?.grants?.[pid];
          const mode = explicit ?? principalPolicy?.projects?.defaultMode ?? 'none';
          return mode !== 'none';
        },
      })
    : undefined;
  const mustApprove = isGroupChannel
    ? true
    : requiresProjectProtectedApproval
      ? true
      : trustedOwnerBypass
        ? false
        : autoAllowSandboxedWorkspace
          ? false
          : assessment.risk === 'dangerous_blocked' ||
            allowNetwork ||
            vaultEnvBindings.length > 0 ||
            !plan.sandboxed ||
            (assessment.risk === 'safe_readonly' ? ws.policy === 'ask' : true);

  // Once an eligible Owner interactive run requires explicit approval (`mustApprove === true`)
  // for a non-readonly command, identify the exact Skill dir(s) or own BOT sandbox targeted by
  // this command (never unrelated enabled skills), unlock Seatbelt write access strictly for those
  // directories when sandboxed, and surface them in the approval reasons shown to the user across
  // all platforms (macOS, Linux, Windows).
  if (
    mustApprove &&
    canMutateOwnerSkillAndSandbox &&
    assessment.risk !== 'safe_readonly' &&
    seatbeltExtraReadDirs.length > 0 &&
    !shellReferencesHostStateDir(command, dataRoot, realCwd, realWorkspace, hostStateGuardOptions)
  ) {
    const targetedApprovedWriteDirs = seatbeltExtraReadDirs.filter((dir) =>
      shellTargetsDirectory(command, realCwd, dir),
    );
    if (targetedApprovedWriteDirs.length > 0) {
      if (plan.sandboxed) {
        plan = buildSandboxPlan(targetedApprovedWriteDirs);
      }
      const dirLabels = targetedApprovedWriteDirs.map((dir) => basename(dir) || dir).join(', ');
      assessment.reasons.push(`Approving unlocks write access to targeted Skill/BOT directory: ${dirLabels}.`);
    }
  }

  return {
    command,
    realWorkspace,
    realCwd,
    displayCwd,
    assertProjectCurrent,
    assessment,
    plan,
    allowNetwork,
    trustedOwnerBypass,
    networkRequested: params.allowNetwork === true,
    ...(requiresProjectProtectedApproval ? { projectProtectedApproval: true } : {}),
    ...(projectProtectedTargets ? { projectProtectedTargets } : {}),
    requestedVaultEnv,
    vaultEnvBindings,
    mustApprove,
  };
}

/**
 * Runs interactive approval (when required), performs Phase 2 just-in-time Vault
 * decryption, runs optional pre-execute hooks, and returns a sanitized env + scrub helper.
 */
export async function authorizeAndResolveShellEnv(params: {
  preparation: ShellExecutionPreparation;
  execution: Execution;
  approveShell: (req: ShellApprovalRequest) => Promise<void>;
  vault?: Vault;
  beforeExecute?: () => Promise<void>;
}): Promise<ResolvedShellEnv> {
  const { preparation, execution, approveShell, vault, beforeExecute } = params;
  if (preparation.mustApprove) {
    await approveShell({
      command: preparation.command,
      cwd: preparation.displayCwd,
      sandboxed: preparation.plan.sandboxed,
      sandboxEngine: preparation.plan.engine,
      allowNetwork: preparation.allowNetwork,
      networkRequested: preparation.networkRequested,
      trustedOwnerBypass: preparation.trustedOwnerBypass,
      ...(preparation.projectProtectedApproval ? { projectProtectedApproval: true } : {}),
      ...(preparation.projectProtectedTargets ? { projectProtectedTargets: preparation.projectProtectedTargets } : {}),
      vaultEnv: preparation.requestedVaultEnv,
      assessment: preparation.assessment,
    });
  }

  // Phase 2 (Post-approval): decrypt Vault secrets just-in-time and re-check ACL/host rules.
  const resolvedVaultSecrets: RedactableVaultSecret[] = [];
  const injectedEnv: Record<string, string> = {};
  const env: NodeJS.ProcessEnv = buildSanitizedEnv(preparation.realCwd, {
    preserveSshAgent: preparation.trustedOwnerBypass,
  });
  const scrubInjectedEnv = () => {
    for (const key of Object.keys(injectedEnv)) {
      delete injectedEnv[key];
      delete env[key];
    }
  };
  if (preparation.vaultEnvBindings.length > 0 && vault) {
    try {
      for (const { envName, vaultKey } of preparation.vaultEnvBindings) {
        const resolved = await vault.resolveForExecution({
          name: vaultKey,
          purpose: 'shell',
          executor: execution.run.request.executor,
        });
        injectedEnv[envName] = resolved.value;
        env[envName] = resolved.value;
        resolvedVaultSecrets.push({ name: vaultKey, value: resolved.value });
      }
    } catch (error) {
      scrubInjectedEnv();
      resolvedVaultSecrets.length = 0;
      throw error;
    }
  }

  if (beforeExecute) {
    try {
      await beforeExecute();
    } catch (error) {
      scrubInjectedEnv();
      resolvedVaultSecrets.length = 0;
      throw error;
    }
  }

  return { env, resolvedVaultSecrets, scrubInjectedEnv };
}

/**
 * Signals a detached child process group on POSIX (falling back to direct kill),
 * or kills the child directly on Windows.
 */
export function killChildProcessTree(
  child: { pid?: number; kill: (signal?: NodeJS.Signals) => boolean },
  sig: NodeJS.Signals,
): void {
  if (!child.pid) return;
  try {
    if (process.platform !== 'win32') {
      process.kill(-child.pid, sig);
    } else {
      child.kill(sig);
    }
  } catch {
    try {
      child.kill(sig);
    } catch {
      // Already exited
    }
  }
}

export async function executeRunShell(
  store: Store,
  execution: Execution,
  rawInput: Data,
  intent: () => void,
  approveShell: (req: ShellApprovalRequest) => Promise<void>,
  principalPolicy?: PrincipalAclPolicy,
  dataRoot?: string,
  vault?: Vault,
  options?: { computerUseEnabled?: boolean; beforeExecute?: () => Promise<void>; onRoute?: (memory: boolean) => void },
): Promise<Data> {
  const access = assertShellAccessAndWorkspace(store, execution, RUN_SHELL_SPEC.name, principalPolicy, dataRoot);
  const parsed = parseToolArguments(
    RUN_SHELL_SPEC.name,
    runShellSchema,
    normalizeRunShellInput(rawInput),
    RUN_SHELL_SPEC.inputSchema,
  );
  const timeoutMs = parsed.timeoutMs ?? DEFAULT_SHELL_TIMEOUT_MS;

  const preparation = await prepareShellExecution({
    store,
    execution,
    toolName: RUN_SHELL_SPEC.name,
    command: parsed.command,
    cwd: parsed.cwd,
    allowNetwork: parsed.allowNetwork,
    vaultEnv: parsed.vaultEnv,
    principalPolicy,
    dataRoot,
    vault,
    computerUseEnabled: options?.computerUseEnabled,
    access,
  });

  const readContext =
    !parsed.requireShell && !parsed.allowNetwork && !parsed.vaultEnv?.length
      ? prepareProjectContextRead(store, execution, access, preparation, principalPolicy)
      : undefined;
  options?.onRoute?.(Boolean(readContext));
  assertShellProjectBinding(store, execution, access.ws.projectId);
  if (readContext) {
    await options?.beforeExecute?.();
    const live = assertShellAccessAndWorkspace(store, execution, RUN_SHELL_SPEC.name, principalPolicy, dataRoot);
    if (
      live.ws.projectId !== access.ws.projectId ||
      live.ws.policy !== 'trusted' ||
      !live.ws.allowWorkspaceWrite ||
      live.nonOwner ||
      live.isGroupChannel
    )
      throw new HostError('RESOURCE_OUT_OF_SCOPE');
    preparation.assertProjectCurrent?.();
    intent();
    return readContext();
  }

  const { env, resolvedVaultSecrets, scrubInjectedEnv } = await authorizeAndResolveShellEnv({
    preparation,
    execution,
    approveShell,
    vault,
    beforeExecute: async () => {
      await options?.beforeExecute?.();
      assertShellProjectBinding(store, execution, access.ws.projectId);
    },
  });

  const { plan, realCwd, displayCwd, assessment, requestedVaultEnv } = preparation;

  intent();

  return new Promise<Data>((resolvePromise, rejectPromise) => {
    let child: ReturnType<typeof spawn>;
    try {
      preparation.assertProjectCurrent?.();
      child = spawn(plan.command, plan.args, {
        cwd: realCwd,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
      });
    } catch (error) {
      scrubInjectedEnv();
      resolvedVaultSecrets.length = 0;
      if (error instanceof HostError) {
        rejectPromise(error);
        return;
      }
      rejectPromise(
        new HostError('TOOL_EXECUTION_FAILED', {
          reason: error instanceof Error ? error.message.slice(0, 200) : 'Failed to spawn shell process.',
        }),
      );
      return;
    } finally {
      // Scrub temporary env map references immediately after spawning the child process.
      scrubInjectedEnv();
    }

    limitProcessOutputDrain(child);

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let truncated = false;
    let timedOut = false;
    let settled = false;

    const forceTerminate = () => {
      killChildProcessTree(child, 'SIGTERM');
      setTimeout(() => killChildProcessTree(child, 'SIGKILL'), 1500).unref();
    };

    const timer = setTimeout(() => {
      timedOut = true;
      forceTerminate();
    }, timeoutMs);
    timer.unref();

    const onAbort = () => {
      forceTerminate();
    };
    if (execution.signal.aborted) {
      forceTerminate();
    } else {
      execution.signal.addEventListener('abort', onAbort, { once: true });
    }

    child.stdout?.on('data', (chunk: Buffer) => {
      if (stdoutBytes >= MAX_STREAM_BYTES) {
        truncated = true;
        return;
      }
      const remaining = MAX_STREAM_BYTES - stdoutBytes;
      if (chunk.length > remaining) {
        stdoutChunks.push(chunk.subarray(0, remaining));
        stdoutBytes += remaining;
        truncated = true;
      } else {
        stdoutChunks.push(chunk);
        stdoutBytes += chunk.length;
      }
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderrBytes >= MAX_STREAM_BYTES) {
        truncated = true;
        return;
      }
      const remaining = MAX_STREAM_BYTES - stderrBytes;
      if (chunk.length > remaining) {
        stderrChunks.push(chunk.subarray(0, remaining));
        stderrBytes += remaining;
        truncated = true;
      } else {
        stderrChunks.push(chunk);
        stderrBytes += chunk.length;
      }
    });

    const cleanup = () => {
      clearTimeout(timer);
      execution.signal.removeEventListener('abort', onAbort);
    };

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolvedVaultSecrets.length = 0;
      rejectPromise(new HostError('TOOL_EXECUTION_FAILED', { reason: err.message.slice(0, 200) }));
    });

    child.on('close', (code, signal) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (execution.signal.aborted) {
        resolvedVaultSecrets.length = 0;
        rejectPromise(new HostError('RUN_CANCELLED'));
        return;
      }
      const stdout = redactShellOutput(Buffer.concat(stdoutChunks).toString('utf8'), resolvedVaultSecrets);
      const stderr = redactShellOutput(Buffer.concat(stderrChunks).toString('utf8'), resolvedVaultSecrets);
      resolvedVaultSecrets.length = 0;
      resolvePromise({
        ok: !timedOut && code === 0,
        exitCode: code,
        ...(signal ? { signal } : {}),
        timedOut,
        sandboxed: plan.sandboxed,
        sandboxEngine: plan.engine,
        risk: assessment.risk,
        cwd: displayCwd,
        stdout,
        stderr,
        truncated,
        ...(requestedVaultEnv.length > 0 ? { vaultEnv: requestedVaultEnv } : {}),
      });
    });
  });
}
