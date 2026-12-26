import { HostError } from '../../shared/host';
import {
  shellReferencesHardProtectedHostAsset,
  shellReferencesHostStateDir,
  shellReferencesOwnerTrustedForbiddenTarget,
  shellTargetsDirectory,
} from '../policy/host-state-guard';
import { shellReferencesKeychain } from '../policy/keychain-shell-guard';
import { RUNTIME_TOKEN_SHELL_RE } from '../policy/sensitive-paths';
import { isReadOnlySkillScriptExecution } from '../policy/skill-script-readonly-guard';
import { listMigratedLegacyAssetAliasDirs } from '../policy/storage-layout';

/**
 * Enforces zero-floor host-state, Keychain, OAuth token, and read-only managed Skill
 * stdin guards for interactive background terminal sessions.
 */
export function assertTerminalStdinHostStateGuards(params: {
  payloads: readonly string[];
  dataRoot?: string;
  trackedCwd: string;
  realWorkspace: string;
  runReadFilePaths?: readonly string[];
  ownBotSandboxPath?: string;
  allowedSkillDirs?: readonly string[];
  canMutateOwnerSkillAndSandbox?: boolean;
  currentTrustedOwnerBypass: boolean;
}): void {
  const {
    payloads,
    dataRoot,
    trackedCwd,
    realWorkspace,
    runReadFilePaths,
    ownBotSandboxPath,
    allowedSkillDirs,
    canMutateOwnerSkillAndSandbox,
    currentTrustedOwnerBypass,
  } = params;

  if (payloads.some((p) => RUNTIME_TOKEN_SHELL_RE.test(p))) {
    throw new HostError('SENSITIVE_PATH_BLOCKED', {
      reason: 'Terminal stdin cannot access protected runtime OAuth or ACP token files.',
    });
  }
  if (payloads.some((p) => shellReferencesKeychain(p, trackedCwd))) {
    throw new HostError('SENSITIVE_PATH_BLOCKED', {
      reason: 'Terminal stdin cannot access macOS Keychains.',
    });
  }
  if (payloads.some((p) => shellReferencesHardProtectedHostAsset(p))) {
    throw new HostError('SENSITIVE_PATH_BLOCKED', {
      reason: 'Terminal stdin cannot access TideHand internal database or secret key files.',
    });
  }

  const migratedLegacyReadAliases = canMutateOwnerSkillAndSandbox
    ? listMigratedLegacyAssetAliasDirs(dataRoot, [realWorkspace, ownBotSandboxPath, ...(allowedSkillDirs ?? [])])
    : [];
  const secondaryReadDirs = [...(ownBotSandboxPath ? [ownBotSandboxPath] : []), ...migratedLegacyReadAliases];
  const terminalWritableDirs = [
    ...(canMutateOwnerSkillAndSandbox && ownBotSandboxPath ? [ownBotSandboxPath] : []),
    ...(canMutateOwnerSkillAndSandbox && allowedSkillDirs?.length ? allowedSkillDirs : []),
  ];
  const baseGuardOptions = {
    ...(runReadFilePaths?.length ? { allowedReadFiles: runReadFilePaths } : {}),
    ...(secondaryReadDirs.length ? { allowedReadDirs: secondaryReadDirs } : {}),
    ...(terminalWritableDirs.length ? { allowedWritableDirs: terminalWritableDirs } : {}),
    ...(migratedLegacyReadAliases.length ? { migratedLegacyReadAliases } : {}),
  };

  const interactiveTrustedTerminal = currentTrustedOwnerBypass && Boolean(canMutateOwnerSkillAndSandbox);
  let verifiedReadOnlySkillStdin = false;
  if (
    !canMutateOwnerSkillAndSandbox &&
    allowedSkillDirs?.length &&
    payloads.some(
      (p) => p.trim().length > 0 && allowedSkillDirs.some((dir) => shellTargetsDirectory(p, trackedCwd, dir)),
    )
  ) {
    const violatesReadOnly = payloads.some(
      (p) =>
        p.trim().length > 0 &&
        allowedSkillDirs.some((dir) => shellTargetsDirectory(p, trackedCwd, dir)) &&
        !isReadOnlySkillScriptExecution(p, trackedCwd, allowedSkillDirs),
    );
    if (violatesReadOnly) {
      throw new HostError('SENSITIVE_PATH_BLOCKED', {
        reason: 'Managed Skill directories are read-only for this run.',
      });
    }
    verifiedReadOnlySkillStdin = true;
  }

  const effectiveOptions =
    verifiedReadOnlySkillStdin && allowedSkillDirs?.length
      ? {
          ...baseGuardOptions,
          allowedWritableDirs: [...(baseGuardOptions.allowedWritableDirs ?? []), ...allowedSkillDirs],
        }
      : baseGuardOptions;

  const refsHostState = payloads.some((p) =>
    interactiveTrustedTerminal
      ? shellReferencesOwnerTrustedForbiddenTarget(p, dataRoot, trackedCwd, realWorkspace, effectiveOptions)
      : shellReferencesHostStateDir(p, dataRoot, trackedCwd, realWorkspace, effectiveOptions),
  );
  if (refsHostState) {
    throw new HostError('SENSITIVE_PATH_BLOCKED', {
      reason: 'Terminal stdin cannot access TideHand internal data storage or database files.',
    });
  }
}
