import { execFile } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { HostError, type Data, type Handlers, type Item, type Store, type ToolDefinition } from '../../shared/host';
import { bool } from '../domains/common';
import { destructiveToolPattern } from '../policy/tool-risk';
import type { RuntimeFetch } from '../models/runtimes/download';
import type { TrackProcess } from '../runtime/process-registry';
import type { CuaDriverPinnedAsset } from './cua-driver-lock';
import { CuaDriverRuntime, type CuaDriverSnapshot, type CuaPermissionsState } from './cua-driver-runtime';
import { buildMacPermissionGuidance, createCuaSafetyGuard, type CuaSafetyGuardOptions } from './cua-safety';

const execFileAsync = promisify(execFile);

export const COMPUTER_USE_GRANT_NAME = 'computer_use:*';

export const SENSITIVE_DESKTOP_APPS: readonly string[] = [
  'Keychain Access',
  '1Password',
  'Bitwarden',
  'Passwords',
  'System Settings',
  'System Preferences',
  'SecurityAgent',
  'LastPass',
  'Dashlane',
  // Localized macOS app display names (Keychain Access, System Settings, System Preferences, Passwords)
  '\u94a5\u5319\u4e32\u8bbf\u95ee',
  '\u7cfb\u7edf\u8bbe\u7f6e',
  '\u7cfb\u7edf\u504f\u597d\u8bbe\u7f6e',
  '\u5bc6\u7801',
];

export const SENSITIVE_DESKTOP_BUNDLE_IDS: ReadonlySet<string> = new Set([
  'com.apple.systempreferences',
  'com.apple.keychainaccess',
  'com.apple.passwords',
  'com.apple.securityagent',
  'com.1password.1password',
  'com.agilebits.onepassword7',
  'com.bitwarden.desktop',
  'com.lastpass.lastpassmacdesktop',
  'com.dashlane.dashlanephonefinal',
]);

const FRONTMOST_PROBE_TIMEOUT_MS = 500;
const FRONTMOST_CACHE_TTL_MS = 250;

export interface FrontmostAppInfo {
  appName?: string;
  bundleId?: string;
  windowTitle?: string;
}

const READ_ONLY_EXACT_TOOLS = new Set([
  'check_permissions',
  'health_report',
  'windows',
  'apps',
  'screens',
  'displays',
  'frontmost',
  'zoom',
  'verify_state',
  'clipboard_read',
  'parse_visual_regions',
  'check_for_update',
  'accessibility_tree',
  'ax_tree',
  'ui_tree',
]);

const READ_ONLY_TOOL_PREFIX_PATTERN =
  /^(?:screenshot|capture|snapshot|list_|get_|read_|inspect_|find_|query_|describe_)/i;

const READ_ONLY_PAGE_ACTIONS = new Set(['get_text', 'query_dom']);

export interface ComputerUseSettings extends Item {
  version: number;
  enabled: boolean;
  updatedAt: number;
}

export type MacPermissionsSnapshot = CuaPermissionsState;

export interface ComputerUseInspection {
  readOnly: boolean;
  sensitive: boolean;
  reason?: string;
  targetApp?: string;
  frontmostUnverified?: boolean;
}

export interface CreateComputerUseOptions {
  track?: TrackProcess;
  fetchAsset?: RuntimeFetch;
  assetOverride?: CuaDriverPinnedAsset;
  overrideBinaryPath?: string;
  socketParentDir?: string;
  callTimeoutMs?: number;
  probePermissions?: () => MacPermissionsSnapshot;
  getFrontmostApp?: () => Promise<FrontmostAppInfo | undefined>;
  safety?: CuaSafetyGuardOptions;
  onChange?: () => void;
}

export function isSensitiveDesktopApp(appName: string | undefined, extraText?: string, bundleId?: string): boolean {
  if (typeof bundleId === 'string' && SENSITIVE_DESKTOP_BUNDLE_IDS.has(bundleId.trim().toLowerCase())) {
    return true;
  }
  if (typeof appName === 'string' && SENSITIVE_DESKTOP_BUNDLE_IDS.has(appName.trim().toLowerCase())) {
    return true;
  }
  const hay = `${appName ?? ''} ${extraText ?? ''} ${bundleId ?? ''}`.toLowerCase();
  if (!hay.trim()) return false;
  if (SENSITIVE_DESKTOP_APPS.some((name) => hay.includes(name.toLowerCase()))) return true;
  return /\b(password|passcode|keychain|authenticate|sudo)\b/i.test(hay);
}

const JXA_FRONTMOST_APP_SCRIPT =
  'ObjC.import("AppKit"); const a = $.NSWorkspace.sharedWorkspace.frontmostApplication; JSON.stringify({ name: a ? ObjC.unwrap(a.localizedName) : "", bundleId: a ? ObjC.unwrap(a.bundleIdentifier) : "" })';

async function probeMacFrontmostApp(): Promise<FrontmostAppInfo | undefined> {
  if (process.platform !== 'darwin') return undefined;
  try {
    const { stdout } = await execFileAsync('osascript', ['-l', 'JavaScript', '-e', JXA_FRONTMOST_APP_SCRIPT], {
      timeout: FRONTMOST_PROBE_TIMEOUT_MS,
      encoding: 'utf8',
    });
    const trimmed = stdout.trim();
    if (!trimmed) return undefined;
    const parsed = JSON.parse(trimmed) as { name?: unknown; bundleId?: unknown };
    const appName = typeof parsed.name === 'string' && parsed.name.trim() ? parsed.name.trim() : undefined;
    const bundleId = typeof parsed.bundleId === 'string' && parsed.bundleId.trim() ? parsed.bundleId.trim() : undefined;
    if (!appName && !bundleId) return undefined;
    return { appName, bundleId };
  } catch {
    return undefined;
  }
}

export function isCuaReadOnlyTool(
  rawName: string,
  input?: Data,
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean },
): boolean {
  const normalized = rawName.trim().toLowerCase();
  if (!normalized) return false;
  if (normalized === 'page') {
    const action = typeof input?.action === 'string' ? input.action.trim().toLowerCase() : '';
    return READ_ONLY_PAGE_ACTIONS.has(action);
  }
  if (normalized === 'browser_dialog') {
    return typeof input?.action === 'string' && input.action.trim().toLowerCase() === 'inspect';
  }
  if (annotations?.destructiveHint === true || annotations?.readOnlyHint === false) {
    return false;
  }
  if (annotations?.readOnlyHint === true) {
    return true;
  }
  if (destructiveToolPattern.test(normalized)) {
    return false;
  }
  return READ_ONLY_EXACT_TOOLS.has(normalized) || READ_ONLY_TOOL_PREFIX_PATTERN.test(normalized);
}

export function isComputerToolName(name: string): boolean {
  return name.startsWith('cua_');
}

const SETTINGS_ID = 'computer-use';
const SETTINGS_TABLE = 'computer_use_settings';

/**
 * Open-source `trycua/cua` (`cua-driver`, MIT) powered macOS Computer Use domain (F27).
 * Provides on-demand verified driver installation, direct-spawn daemon management,
 * dynamic Accessibility-first MCP tool exposure, and F10 sensitivity classification.
 */
export function createComputerUse(store: Store, profileRoot: string, options?: CreateComputerUseOptions) {
  const runtime = new CuaDriverRuntime({
    profileRoot,
    track: options?.track,
    fetchAsset: options?.fetchAsset,
    assetOverride: options?.assetOverride,
    overrideBinaryPath: options?.overrideBinaryPath,
    socketParentDir: options?.socketParentDir,
    callTimeoutMs: options?.callTimeoutMs,
    onStateChange: options?.onChange,
  });
  let cachedFrontmost: { at: number; info: FrontmostAppInfo | undefined } | undefined;

  async function resolveFrontmostApp(bypassCache = false): Promise<FrontmostAppInfo | undefined> {
    const now = Date.now();
    if (!bypassCache && cachedFrontmost && now - cachedFrontmost.at < FRONTMOST_CACHE_TTL_MS) {
      return cachedFrontmost.info;
    }
    const probeFn = options?.getFrontmostApp ?? probeMacFrontmostApp;
    let info: FrontmostAppInfo | undefined;
    try {
      info = await Promise.race<FrontmostAppInfo | undefined>([
        probeFn(),
        new Promise<undefined>((resolveTimeout) => {
          const timer = setTimeout(() => resolveTimeout(undefined), FRONTMOST_PROBE_TIMEOUT_MS);
          timer.unref?.();
        }),
      ]);
    } catch {
      info = undefined;
    }
    cachedFrontmost = { at: Date.now(), info };
    return info;
  }

  const safetyGuard = createCuaSafetyGuard({
    checkFrontmostSensitive: async () => {
      const frontmost = await resolveFrontmostApp(true);
      if (!frontmost || (!frontmost.appName && !frontmost.bundleId && !frontmost.windowTitle)) {
        return { sensitive: true, reason: 'FRONTMOST_APP_UNVERIFIED' };
      }
      if (isSensitiveDesktopApp(frontmost.appName, frontmost.windowTitle, frontmost.bundleId)) {
        return { sensitive: true, app: frontmost.appName ?? frontmost.bundleId };
      }
      return { sensitive: false };
    },
    ...options?.safety,
  });

  function settings(): ComputerUseSettings {
    return (
      store.get<ComputerUseSettings>(SETTINGS_TABLE, SETTINGS_ID) ?? {
        id: SETTINGS_ID,
        version: 0,
        enabled: false,
        updatedAt: 0,
      }
    );
  }

  function permissions(): MacPermissionsSnapshot {
    const fromDriver = runtime.getDriverPermissions();
    if (fromDriver) return fromDriver;
    if (options?.probePermissions) return options.probePermissions();
    if (process.platform !== 'darwin') {
      return { screenRecording: 'unsupported', accessibility: 'unsupported' };
    }
    return { screenRecording: 'not-determined', accessibility: 'denied' };
  }

  function settingsView() {
    const current = settings();
    const driver: CuaDriverSnapshot = runtime.snapshot();
    const perms = permissions();
    return {
      ...current,
      platform: process.platform,
      driver,
      permissions: perms,
      permissionSteps: buildMacPermissionGuidance(perms),
      activeAutomationCount: safetyGuard.getActiveCount(),
      displayWakeLocked: safetyGuard.hasWakeLock(),
      tools: runtime.listTools().map((tool) => ({
        name: tool.rawName,
        qualifiedName: tool.qualifiedName,
        description: tool.description,
        readOnly: isCuaReadOnlyTool(tool.rawName, undefined, tool.annotations),
      })),
    };
  }

  function inspectToolCall(qualifiedName: string, input: Data): ComputerUseInspection {
    const found = runtime.findTool(qualifiedName);
    const rawName = found?.rawName ?? qualifiedName.replace(/^cua_/, '');
    const readOnly = isCuaReadOnlyTool(rawName, input, found?.annotations);

    const appCandidate =
      typeof input.app === 'string'
        ? input.app
        : typeof input.appName === 'string'
          ? input.appName
          : typeof input.application === 'string'
            ? input.application
            : undefined;
    const bundleIdCandidate = typeof input.bundle_id === 'string' ? input.bundle_id : undefined;
    const titleCandidate =
      typeof input.window === 'string' ? input.window : typeof input.title === 'string' ? input.title : undefined;

    if (isSensitiveDesktopApp(appCandidate, titleCandidate, bundleIdCandidate)) {
      return {
        readOnly,
        sensitive: true,
        reason: 'SENSITIVE_DESKTOP_APP',
        targetApp: appCandidate ?? bundleIdCandidate ?? titleCandidate,
      };
    }
    return {
      readOnly,
      sensitive: false,
      targetApp: appCandidate ?? bundleIdCandidate,
    };
  }

  async function inspectToolCallAsync(qualifiedName: string, input: Data): Promise<ComputerUseInspection> {
    const base = inspectToolCall(qualifiedName, input);
    if (base.sensitive) return base;
    const frontmost = await resolveFrontmostApp(false);
    if (!frontmost || (!frontmost.appName && !frontmost.bundleId && !frontmost.windowTitle)) {
      // Fail closed: never trust caller-supplied `input.app` to bypass frontmost verification
      // or populate `targetApp`, and mark read-only CUA tools unverified so screenshots/AX tree
      // require explicit high-risk approval.
      return {
        readOnly: base.readOnly,
        sensitive: false,
        reason: 'FRONTMOST_APP_UNVERIFIED',
        targetApp: undefined,
        frontmostUnverified: true,
      };
    }
    if (isSensitiveDesktopApp(frontmost.appName, frontmost.windowTitle, frontmost.bundleId)) {
      return {
        readOnly: base.readOnly,
        sensitive: true,
        reason: 'SENSITIVE_DESKTOP_APP',
        targetApp: base.targetApp ?? frontmost.appName ?? frontmost.bundleId ?? frontmost.windowTitle,
      };
    }
    return {
      readOnly: base.readOnly,
      sensitive: false,
      targetApp: base.targetApp ?? frontmost.appName ?? frontmost.bundleId,
    };
  }

  async function executeTool(
    qualifiedName: string,
    input: Data,
    execOptions?: { allowSensitiveOnce?: boolean },
  ): Promise<Data> {
    if (!settings().enabled) {
      throw new HostError('COMPUTER_DISABLED', {
        currentState: { computerUseEnabled: false },
        requiredState: { computerUseEnabled: true },
        reason: 'Computer Use is currently disabled in TideHand Settings.',
        next: 'Call open_settings_link({ scope: "settings", page: "browser", target: "local.computerUse" }) so the user can enable Computer Use.',
        suggestedLink: {
          scope: 'settings',
          page: 'browser',
          target: 'local.computerUse',
          reason: 'Enable Computer Use in Settings → Local Capabilities.',
        },
      });
    }
    const inspection = inspectToolCall(qualifiedName, input);
    return safetyGuard.runGuarded(
      !inspection.readOnly,
      async () => {
        let result: Data;
        try {
          result = await runtime.callTool(qualifiedName, input);
        } catch (err) {
          if (inspection.readOnly && err instanceof HostError && err.code === 'MCP_RESULT_UNKNOWN') {
            // Read-only desktop inspection cannot produce unverified side effects; avoid
            // permanently tainting the entire run attempt as `unknown`.
            const { needsVerification: _drop, ...safeDetails } = (err.details ?? {}) as Data & {
              needsVerification?: unknown;
            };
            const mappedCode = safeDetails.rpcCode !== undefined ? 'MCP_TOOL_ERROR' : 'MCP_TIMEOUT';
            throw new HostError(mappedCode, { toolName: qualifiedName, ...safeDetails });
          }
          throw err;
        }
        if (result.isError === true) {
          if (inspection.readOnly) {
            throw new HostError('MCP_TOOL_ERROR', { toolName: qualifiedName });
          }
          throw new HostError('MCP_RESULT_UNKNOWN', { needsVerification: true });
        }
        return result;
      },
      { allowSensitiveOnce: execOptions?.allowSensitiveOnce === true },
    );
  }

  async function startIfEnabled(): Promise<void> {
    if (!settings().enabled) return;
    if (!runtime.resolveBinary()) return;
    await runtime.ensureRunning().catch(() => {});
  }

  const handlers: Handlers = {
    'computer.settings': () => settingsView(),

    'computer.installDriver': async () => {
      await runtime.installDriver();
      if (settings().enabled) {
        await runtime.ensureRunning().catch(() => {});
      }
      return settingsView();
    },

    'computer.cancelInstall': () => {
      runtime.cancelInstall();
      return settingsView();
    },

    'computer.saveSettings': async (input) => {
      const current = settings();
      const enabled = input.enabled === undefined ? current.enabled : bool(input.enabled, 'enabled');
      store.put<ComputerUseSettings>(SETTINGS_TABLE, {
        ...current,
        enabled,
        version: current.version + 1,
        updatedAt: Date.now(),
      });
      if (!enabled) {
        await runtime.stop();
      } else if (runtime.resolveBinary()) {
        await runtime.ensureRunning().catch(() => {});
      }
      return settingsView();
    },

    'computer.refresh': async () => {
      if (settings().enabled && runtime.resolveBinary()) {
        await runtime.ensureRunning().catch(() => {});
      }
      return settingsView();
    },
  };

  return {
    handlers,
    isEnabled: () => settings().enabled,
    isReady: () => settings().enabled && runtime.isRunning(),
    listToolDefinitions: (): ToolDefinition[] =>
      settings().enabled && runtime.isRunning() ? runtime.toToolDefinitions() : [],
    hasTool: (qualifiedName: string) => Boolean(runtime.findTool(qualifiedName)),
    inspectToolCall,
    inspectToolCallAsync,
    executeTool,
    startIfEnabled,
    close: () => runtime.stop(),
  };
}

export function defaultComputerProfileRoot(): string {
  return join(tmpdir(), 'tidehand-computer');
}
