import { spawn } from 'node:child_process';
import { realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, relative, resolve } from 'node:path';
import { z } from 'zod';
import { HostError, type Data, type Execution, type Store } from '../../shared/host';
import {
  buildDesktopInputShellBlockedDetails,
  detectDesktopInputShellBypass,
} from '../capabilities/desktop-input-guard';
import { limitProcessOutputDrain } from '../models/process';
import type { PrincipalAclPolicy } from '../remote/acl';
import { DEFAULT_FS_READ_TIMEOUT_MS, withFsTimeout } from './fs-async-guard';
import { resolveSandboxTempDir, wrapWithProcessSandbox, type SandboxedSpawnPlan } from './process-sandbox';
import { shellReferencesDataRoot } from '../policy/data-root-shell-guard';
import { SENSITIVE_SHELL_RE } from '../policy/sensitive-paths';
import {
  assessShellCommand,
  shellSegmentsReferenceOutsideWorkspace,
  shellTouchesWorkspaceSkillPath,
  type ShellRiskAssessment,
} from '../policy/shell-guard';
import { canAutoAllowSandboxedWorkspaceShell } from '../policy/shell-policy';
import { within } from './skills';
import { defineBuiltinTool, parseToolArguments, type BuiltinToolSpec } from './tool-registry';
import { isExternalGroupChannel, isNativeGroupChatRun, isNonOwnerRun, isTrustedOwnerBypass } from './trusted-policy';
import type { Vault } from './vault';
import { redactVaultSecrets, type RedactableVaultSecret } from './vault-redactor';
import { resolveExecutorWorkspace } from './workspace-tools';

const DEFAULT_SHELL_TIMEOUT_MS = 30_000;
const MAX_SHELL_TIMEOUT_MS = 120_000;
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

function isReservedShellEnvName(name: string): boolean {
  const upper = name.toUpperCase();
  if (RESERVED_SHELL_ENV_NAMES.has(upper)) return true;
  return RESERVED_SHELL_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix));
}

export const runShellSchema = z.strictObject({
  command: z.string().trim().min(1).max(4000).describe('Shell command.'),
  cwd: z.string().trim().min(1).max(4096).optional().describe('Subdir.'),
  timeoutMs: z.number().int().min(1000).max(MAX_SHELL_TIMEOUT_MS).optional().describe('Timeout ms.'),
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
});

export interface ShellApprovalRequest {
  command: string;
  cwd: string;
  sandboxed: boolean;
  sandboxEngine: 'macos-seatbelt' | 'none';
  allowNetwork: boolean;
  vaultEnv: string[];
  assessment: ShellRiskAssessment;
}

function redactShellOutput(text: string, secrets?: readonly RedactableVaultSecret[]): string {
  return redactVaultSecrets(text, secrets);
}

function buildSanitizedEnv(workspacePath: string, options?: { preserveSshAgent?: boolean }): NodeJS.ProcessEnv {
  const basePath =
    process.env.PATH && process.env.PATH.trim()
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
    ...(sshAuthSock ? { SSH_AUTH_SOCK: sshAuthSock } : {}),
  };
}

async function resolveShellCwd(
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
import { isShellAllowed } from '../policy/shell-policy';
export { isShellAllowed };

export async function executeRunShell(
  store: Store,
  execution: Execution,
  rawInput: Data,
  intent: () => void,
  approveShell: (req: ShellApprovalRequest) => Promise<void>,
  principalPolicy?: PrincipalAclPolicy,
  dataRoot?: string,
  vault?: Vault,
  options?: { computerUseEnabled?: boolean; beforeExecute?: () => Promise<void> },
): Promise<Data> {
  // SEC-03: Non-owner principals and external IM group chats may never execute host shell commands.
  const nonOwner = isNonOwnerRun(execution.run, principalPolicy);
  const isGroupChannel = isExternalGroupChannel(execution.run);
  if (nonOwner || isGroupChannel) {
    throw new HostError('TOOL_NOT_AVAILABLE', { toolName: RUN_SHELL_SPEC.name });
  }

  const entityTable = execution.run.request.executor.kind === 'bot' ? 'bots' : 'flows';
  const entity = store.get<{ id: string; allowShell?: boolean }>(entityTable, execution.run.request.executor.id);
  if (!isShellAllowed(execution.run.request.executor.kind, entity)) {
    throw new HostError('SHELL_DISABLED', {
      toolName: RUN_SHELL_SPEC.name,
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

  const parsed = parseToolArguments(RUN_SHELL_SPEC.name, runShellSchema, rawInput, RUN_SHELL_SPEC.inputSchema);
  const computerUseEnabled = options?.computerUseEnabled ?? execution.prepared.metadata?.computerUseEnabled === true;
  if (!computerUseEnabled) {
    const bypassMatch = detectDesktopInputShellBypass(parsed.command);
    if (bypassMatch) {
      throw new HostError('DESKTOP_INPUT_SHELL_BLOCKED', buildDesktopInputShellBlockedDetails(bypassMatch));
    }
  }
  const { realWorkspace, realCwd, displayCwd } = await resolveShellCwd(ws.workspacePath, parsed.cwd, execution.signal);
  const assessment = assessShellCommand(parsed.command, realWorkspace);
  const isNativeGroupChat = isNativeGroupChatRun(execution.run);
  const trustedOwnerBypass = isTrustedOwnerBypass(ws.policy, {
    isGroupChannel,
    nonOwnerRun: nonOwner,
    isNativeGroupChat,
  });
  const allowNetwork = trustedOwnerBypass ? true : parsed.allowNetwork === true;
  const timeoutMs = parsed.timeoutMs ?? DEFAULT_SHELL_TIMEOUT_MS;

  const shellBin = process.platform === 'win32' ? 'cmd.exe' : '/bin/sh';
  const shellArgs = process.platform === 'win32' ? ['/d', '/s', '/c', parsed.command] : ['-c', parsed.command];

  const runReadFilePaths = Array.isArray(execution.prepared.metadata?.runReadFilePaths)
    ? (execution.prepared.metadata.runReadFilePaths as string[]).filter((p): p is string => typeof p === 'string')
    : undefined;

  // Under owner 1:1 `trusted` mode, run directly in the host environment without process sandboxing
  // so host SSH config/agent, git, rsync, and local ops scripts work seamlessly while preserving
  // SEC-03 group/non-owner isolation.
  const plan: SandboxedSpawnPlan = trustedOwnerBypass
    ? { command: shellBin, args: shellArgs, sandboxed: false, engine: 'none' }
    : wrapWithProcessSandbox(shellBin, shellArgs, {
        workspacePath: realWorkspace,
        ...(runReadFilePaths?.length ? { extraReadFilePaths: runReadFilePaths } : {}),
        allowNetwork,
        dataRoot,
      });

  // Hard self-protection invariant: unsandboxed shell commands (including owner `trusted` mode)
  // may never access TideHand's internal dataRoot / SQLite database files.
  if (!plan.sandboxed && shellReferencesDataRoot(parsed.command, dataRoot, realCwd, realWorkspace, runReadFilePaths)) {
    throw new HostError('SENSITIVE_PATH_BLOCKED', {
      reason: 'Shell commands cannot access TideHand internal data storage or database files.',
    });
  }

  const rawVaultEnv = (parsed.vaultEnv ?? []).map((item) => item.trim());
  if (rawVaultEnv.length > 16) {
    throw new HostError('INVALID_FIELD', { field: 'vaultEnv', reason: 'At most 16 Vault env keys are allowed.' });
  }
  const requestedVaultEnv = [...new Set(rawVaultEnv)];
  // Phase 1 (Pre-approval): validate env var names and Vault metadata/ACLs ONLY.
  // Never decrypt OS Keychain plaintext before human approval completes.
  if (requestedVaultEnv.length > 0) {
    if (isGroupChannel || nonOwner) {
      throw new HostError('VAULT_ACCESS_DENIED', {
        reason: 'Vault environment injection is unavailable in non-owner or external group runs.',
      });
    }
    if (!vault) {
      throw new HostError('VAULT_SECRET_STORE_UNAVAILABLE');
    }
    for (const envName of requestedVaultEnv) {
      if (!SAFE_ENV_VAR_NAME_RE.test(envName) || isReservedShellEnvName(envName)) {
        throw new HostError('INVALID_FIELD', {
          field: 'vaultEnv',
          reason: `Vault entry "${envName}" is not permitted as a shell environment variable name.`,
        });
      }
      vault.preflightForExecution({
        name: envName,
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
  const touchesSensitiveTarget =
    SENSITIVE_SHELL_RE.test(parsed.command) ||
    shellReferencesDataRoot(parsed.command, dataRoot, realCwd, realWorkspace, runReadFilePaths) ||
    shellTouchesWorkspaceSkillPath(parsed.command, realCwd) ||
    shellTouchesWorkspaceSkillPath(displayCwd);
  const touchesOutsideWorkspace = shellSegmentsReferenceOutsideWorkspace(assessment.segments, realCwd, realWorkspace, [
    sandboxTempDir,
  ]);
  const autoAllowSandboxedWorkspace = canAutoAllowSandboxedWorkspaceShell({
    permissionPolicy: ws.policy,
    nonOwnerRun: nonOwner,
    isGroupChannel,
    isNativeGroupChat,
    planMode: execution.prepared.metadata?.planMode === true,
    osOfflineSandboxActive,
    allowNetwork,
    hasVaultEnv: requestedVaultEnv.length > 0,
    assessmentRisk: assessment.risk,
    touchesOutsideWorkspace,
    touchesSensitiveTarget,
    hasNetworkIntent: assessment.hasNetworkIntent === true,
  });

  const mustApprove = isGroupChannel
    ? true
    : trustedOwnerBypass
      ? false
      : autoAllowSandboxedWorkspace
        ? false
        : assessment.risk === 'dangerous_blocked' ||
          allowNetwork ||
          requestedVaultEnv.length > 0 ||
          !plan.sandboxed ||
          (assessment.risk === 'safe_readonly' ? ws.policy === 'ask' : true);

  if (mustApprove) {
    await approveShell({
      command: parsed.command,
      cwd: displayCwd,
      sandboxed: plan.sandboxed,
      sandboxEngine: plan.engine,
      allowNetwork,
      vaultEnv: requestedVaultEnv,
      assessment,
    });
  }

  // Phase 2 (Post-approval): decrypt Vault secrets just-in-time and re-check ACL/host rules.
  const resolvedVaultSecrets: RedactableVaultSecret[] = [];
  const injectedEnv: Record<string, string> = {};
  const scrubInjectedEnv = () => {
    for (const key of Object.keys(injectedEnv)) {
      delete injectedEnv[key];
    }
  };
  if (requestedVaultEnv.length > 0 && vault) {
    try {
      for (const envName of requestedVaultEnv) {
        const resolved = await vault.resolveForExecution({
          name: envName,
          purpose: 'shell',
          executor: execution.run.request.executor,
        });
        injectedEnv[envName] = resolved.value;
        resolvedVaultSecrets.push({ name: envName, value: resolved.value });
      }
    } catch (error) {
      scrubInjectedEnv();
      resolvedVaultSecrets.length = 0;
      throw error;
    }
  }

  if (options?.beforeExecute) {
    await options.beforeExecute();
  }

  intent();

  return new Promise<Data>((resolvePromise, rejectPromise) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(plan.command, plan.args, {
        cwd: realCwd,
        env: { ...buildSanitizedEnv(realCwd, { preserveSshAgent: trustedOwnerBypass }), ...injectedEnv },
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
      });
    } catch (error) {
      scrubInjectedEnv();
      resolvedVaultSecrets.length = 0;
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

    const killProcessTree = (sig: NodeJS.Signals) => {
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
          /* already exited */
        }
      }
    };

    const forceTerminate = () => {
      killProcessTree('SIGTERM');
      setTimeout(() => killProcessTree('SIGKILL'), 1500).unref();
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
