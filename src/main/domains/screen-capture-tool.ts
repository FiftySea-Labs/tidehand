/**
 * Lightweight desktop screen & window capture tool (`capture_screen`) without
 * requiring Computer Use (`cua-driver`) or macOS Accessibility permission.
 *
 * Uses Electron `desktopCapturer`, `screen`, and `nativeImage` via dynamic
 * runtime loading (zero static `electron` import), guarded by owner-only
 * interactive run checks, macOS Screen Recording TCC preflight, sensitive
 * frontmost app detection, and L2 user confirmation.
 */

import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { z } from 'zod';
import { HostError, type Data, type Execution, type Run } from '../../shared/host';
import { isSensitiveDesktopApp, type FrontmostAppInfo } from '../integrations/computer-use';
import type { DetectedTccRequirement } from '../platform/system-permissions/tcc-error-classifier';
import {
  isExternalGroupChannel,
  isNativeGroupChatRun,
  isNonOwnerRun,
  isUnattendedFailClosedRun,
} from '../policy/trusted-policy';
import { resolveRunPrincipalId } from '../remote/acl/grants';
import type { ToolApprovalOptions } from '../tools/types';
import { defineBuiltinTool, parseToolArguments, type BuiltinToolSpec } from './tool-registry';
import { OS_PERMISSION_REMEDIATION_HINT, runTccPreflightGate, type TccGuardHooks } from './tools/tcc-guard';

const execFileAsync = promisify(execFile);

export const MAX_CAPTURE_PIXELS = 4_194_304;
const DEFAULT_CAPTURE_DIMENSION = 2048;
const FRONTMOST_PROBE_TIMEOUT_MS = 500;

const JXA_FRONTMOST_APP_SCRIPT =
  'ObjC.import("AppKit"); const a = $.NSWorkspace.sharedWorkspace.frontmostApplication; JSON.stringify({ name: a ? ObjC.unwrap(a.localizedName) : "", bundleId: a ? ObjC.unwrap(a.bundleIdentifier) : "" })';

const SCREEN_RECORDING_TCC_REQUIREMENT: DetectedTccRequirement = {
  permissionId: 'screenRecording',
  settingsArea: 'screen',
  targetApp: 'Screen Recording',
  highStallRisk: false,
};

export const captureRegionSchema = z.strictObject({
  x: z.number().finite().min(0),
  y: z.number().finite().min(0),
  width: z.number().finite().positive(),
  height: z.number().finite().positive(),
});

export const captureScreenSchema = z.strictObject({
  target: z
    .enum(['screen', 'window', 'list'])
    .default('screen')
    .describe('Capture a screen, a specific window, or list available sources.'),
  displayId: z.string().trim().min(1).max(120).optional().describe('Target display ID when target="screen".'),
  windowId: z.string().trim().min(1).max(120).optional().describe('Target window ID when target="window".'),
  region: captureRegionSchema.optional().describe('Optional pixel crop rectangle { x, y, width, height }.'),
});

export const CAPTURE_SCREEN_SPEC: BuiltinToolSpec = defineBuiltinTool({
  name: 'capture_screen',
  domain: 'workspace',
  description: 'Capture a screenshot of a screen or window, or list capture sources.',
  guidance:
    'Use capture_screen to inspect the current desktop screen or a window without enabling Computer Use. Call target="list" first when you need a specific displayId or windowId.',
  searchAlias: 'capture_screen screenshot screen window display desktop snapshot',
  schema: captureScreenSchema,
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  approvalTier: 'L2_confirm',
  exposure: 'deferred',
});

export interface ScreenCaptureDisplayInfo {
  id: string;
  name: string;
  width: number;
  height: number;
  scaleFactor?: number;
  primary?: boolean;
}

export interface ScreenCaptureWindowInfo {
  id: string;
  name: string;
  displayId?: string;
}

export interface ScreenCaptureRegion {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ScreenCaptureImageResult {
  png: Buffer;
  width: number;
  height: number;
  sourceId: string;
  sourceName: string;
}

export interface ScreenCaptureHost {
  listSources(): Promise<{
    displays: ScreenCaptureDisplayInfo[];
    windows: ScreenCaptureWindowInfo[];
  }>;
  capture(params: {
    target: 'screen' | 'window';
    displayId?: string;
    windowId?: string;
    region?: ScreenCaptureRegion;
    maxPixels: number;
  }): Promise<ScreenCaptureImageResult>;
}

export interface CaptureScreenDeps {
  host?: ScreenCaptureHost | null;
  nonOwnerRun?: boolean;
  trustedAutoApprove?: boolean;
  tccGuard?: TccGuardHooks;
  getFrontmostApp?: () => Promise<FrontmostAppInfo | undefined>;
  approve?: (toolName: string, previewPayload: Data, options?: ToolApprovalOptions) => Promise<void>;
  intent?: () => void;
  platform?: NodeJS.Platform;
}

interface ElectronNativeImageLike {
  isEmpty(): boolean;
  getSize(): { width: number; height: number };
  crop(rect: { x: number; y: number; width: number; height: number }): ElectronNativeImageLike;
  resize(options: { width?: number; height?: number; quality?: 'good' | 'better' | 'best' }): ElectronNativeImageLike;
  toPNG(): Buffer;
}

interface ElectronDesktopCapturerSourceLike {
  id: string;
  name: string;
  display_id?: string;
  thumbnail: ElectronNativeImageLike;
}

interface ElectronDisplayLike {
  id: number;
  label?: string;
  bounds: { x: number; y: number; width: number; height: number };
  scaleFactor?: number;
}

interface ElectronScreenCaptureRuntime {
  desktopCapturer?: {
    getSources(options: {
      types: Array<'screen' | 'window'>;
      thumbnailSize?: { width: number; height: number };
      fetchWindowIcons?: boolean;
    }): Promise<ElectronDesktopCapturerSourceLike[]>;
  };
  screen?: {
    getAllDisplays(): ElectronDisplayLike[];
    getPrimaryDisplay(): ElectronDisplayLike;
  };
}

function loadElectronScreenCaptureRuntime(): ElectronScreenCaptureRuntime | null {
  if (!process.versions.electron) return null;
  try {
    const anchor =
      typeof __filename === 'string' && __filename
        ? __filename
        : pathToFileURL(process.argv[1] || `${process.cwd()}/index.js`).href;
    const runtimeRequire = createRequire(anchor);
    const specifier = ['elec', 'tron'].join('');
    return runtimeRequire(specifier) as ElectronScreenCaptureRuntime;
  } catch {
    // Electron runtime unavailable in headless Node environments.
    return null;
  }
}

/**
 * Computes aspect-preserving integer dimensions whose pixel area does not exceed `maxPixels`.
 */
export function computeBoundedDimensions(
  width: number,
  height: number,
  maxPixels = MAX_CAPTURE_PIXELS,
): { width: number; height: number } {
  const safeW = Math.max(1, Math.round(width));
  const safeH = Math.max(1, Math.round(height));
  if (safeW * safeH <= maxPixels) {
    return { width: safeW, height: safeH };
  }
  const scale = Math.sqrt(maxPixels / (safeW * safeH));
  let boundedW = Math.max(1, Math.floor(safeW * scale));
  let boundedH = Math.max(1, Math.floor(safeH * scale));
  while (boundedW * boundedH > maxPixels && (boundedW > 1 || boundedH > 1)) {
    if (boundedW >= boundedH && boundedW > 1) boundedW -= 1;
    else if (boundedH > 1) boundedH -= 1;
  }
  return { width: boundedW, height: boundedH };
}

/**
 * Validates a crop rectangle against source bounds (throwing `INVALID_FIELD` when
 * out-of-bounds or non-positive instead of clamping to a 1px strip) and scales
 * logical DIP coordinates into the captured thumbnail's pixel space.
 */
export function resolveCaptureCropRect(
  region: ScreenCaptureRegion,
  imageSize: { width: number; height: number },
  logicalSize?: { width: number; height: number },
): { x: number; y: number; width: number; height: number } {
  const coordW = logicalSize && logicalSize.width > 0 ? logicalSize.width : imageSize.width;
  const coordH = logicalSize && logicalSize.height > 0 ? logicalSize.height : imageSize.height;
  if (
    !Number.isFinite(region.x) ||
    !Number.isFinite(region.y) ||
    !Number.isFinite(region.width) ||
    !Number.isFinite(region.height) ||
    region.x < 0 ||
    region.y < 0 ||
    region.width <= 0 ||
    region.height <= 0 ||
    region.x >= coordW ||
    region.y >= coordH
  ) {
    throw new HostError('INVALID_FIELD', {
      field: 'region',
      reason: `Crop region (${region.x}, ${region.y}, ${region.width}x${region.height}) falls outside source bounds (${coordW}x${coordH}).`,
    });
  }
  const scaleX = imageSize.width / coordW;
  const scaleY = imageSize.height / coordH;
  const x = Math.floor(region.x * scaleX);
  const y = Math.floor(region.y * scaleY);
  if (x >= imageSize.width || y >= imageSize.height) {
    throw new HostError('INVALID_FIELD', {
      field: 'region',
      reason: `Crop region falls outside captured image bounds (${imageSize.width}x${imageSize.height}).`,
    });
  }
  const width = Math.min(Math.max(1, Math.round(region.width * scaleX)), imageSize.width - x);
  const height = Math.min(Math.max(1, Math.round(region.height * scaleY)), imageSize.height - y);
  if (width <= 0 || height <= 0) {
    throw new HostError('INVALID_FIELD', {
      field: 'region',
      reason: 'Crop region dimensions must be positive.',
    });
  }
  return { x, y, width, height };
}

/**
 * Creates the default Electron-backed `ScreenCaptureHost` using `desktopCapturer`,
 * `screen`, and `nativeImage`. Returns `null` when running outside Electron.
 */
export function createElectronScreenCaptureHost(): ScreenCaptureHost | null {
  const electron = loadElectronScreenCaptureRuntime();
  if (!electron?.desktopCapturer || !electron?.screen) return null;
  const { desktopCapturer, screen } = electron;

  return {
    async listSources() {
      const allDisplays = screen.getAllDisplays();
      const primaryDisplay = screen.getPrimaryDisplay();
      const sources = await desktopCapturer.getSources({
        types: ['screen', 'window'],
        thumbnailSize: { width: 1, height: 1 },
        fetchWindowIcons: false,
      });

      const screenSourcesByDisplayId = new Map<string, ElectronDesktopCapturerSourceLike>();
      const windows: ScreenCaptureWindowInfo[] = [];
      for (const src of sources) {
        if (src.id.startsWith('window:')) {
          windows.push({
            id: src.id,
            name: src.name,
            ...(src.display_id ? { displayId: src.display_id } : {}),
          });
        } else if (src.display_id) {
          screenSourcesByDisplayId.set(src.display_id, src);
        }
      }

      const displays: ScreenCaptureDisplayInfo[] = allDisplays.map((display, index) => {
        const displayIdStr = String(display.id);
        const matchingSource = screenSourcesByDisplayId.get(displayIdStr);
        const label =
          (typeof display.label === 'string' && display.label.trim()) || matchingSource?.name || `Display ${index + 1}`;
        return {
          id: displayIdStr,
          name: label,
          width: Math.round(display.bounds.width),
          height: Math.round(display.bounds.height),
          ...(typeof display.scaleFactor === 'number' ? { scaleFactor: display.scaleFactor } : {}),
          primary: display.id === primaryDisplay.id,
        };
      });

      return { displays, windows };
    },

    async capture(params) {
      const maxPixels = Math.max(1, Math.min(params.maxPixels, MAX_CAPTURE_PIXELS));
      const allDisplays = screen.getAllDisplays();
      const primaryDisplay = screen.getPrimaryDisplay();

      let thumbnailSize = { width: DEFAULT_CAPTURE_DIMENSION, height: DEFAULT_CAPTURE_DIMENSION };
      if (params.target === 'screen') {
        const matchedDisplay =
          (params.displayId ? allDisplays.find((d) => String(d.id) === params.displayId) : undefined) ?? primaryDisplay;
        if (matchedDisplay) {
          const factor =
            typeof matchedDisplay.scaleFactor === 'number' && matchedDisplay.scaleFactor > 0
              ? matchedDisplay.scaleFactor
              : 1;
          thumbnailSize = computeBoundedDimensions(
            matchedDisplay.bounds.width * factor,
            matchedDisplay.bounds.height * factor,
            maxPixels,
          );
        }
      }

      const sources = await desktopCapturer.getSources({
        types: [params.target],
        thumbnailSize,
        fetchWindowIcons: false,
      });

      let selected: ElectronDesktopCapturerSourceLike | undefined;
      if (params.target === 'screen') {
        if (params.displayId) {
          selected = sources.find((s) => s.display_id === params.displayId || s.id === params.displayId);
          if (!selected) {
            throw new HostError('NOT_FOUND', {
              toolName: CAPTURE_SCREEN_SPEC.name,
              reason: `Display "${params.displayId}" was not found.`,
            });
          }
        } else {
          const primaryId = String(primaryDisplay.id);
          selected = sources.find((s) => s.display_id === primaryId) ?? sources[0];
        }
      } else {
        if (params.windowId) {
          selected = sources.find((s) => s.id === params.windowId);
          if (!selected) {
            throw new HostError('NOT_FOUND', {
              toolName: CAPTURE_SCREEN_SPEC.name,
              reason: `Window "${params.windowId}" was not found.`,
            });
          }
        } else {
          selected = sources[0];
        }
      }

      if (!selected) {
        throw new HostError('NOT_FOUND', {
          toolName: CAPTURE_SCREEN_SPEC.name,
          reason: `No ${params.target} capture source is currently available.`,
        });
      }

      let image = selected.thumbnail;
      if (!image || image.isEmpty()) {
        throw new HostError('TOOL_EXECUTION_FAILED', {
          toolName: CAPTURE_SCREEN_SPEC.name,
          reason: 'Captured image was empty. Verify OS Screen Recording permission is granted.',
        });
      }

      if (params.region) {
        const currentSize = image.getSize();
        const selectedDisplay =
          params.target === 'screen'
            ? ((selected.display_id ? allDisplays.find((d) => String(d.id) === selected.display_id) : undefined) ??
              (params.displayId ? allDisplays.find((d) => String(d.id) === params.displayId) : undefined) ??
              primaryDisplay)
            : undefined;
        const logicalSize = selectedDisplay
          ? { width: Math.round(selectedDisplay.bounds.width), height: Math.round(selectedDisplay.bounds.height) }
          : undefined;
        const cropRect = resolveCaptureCropRect(params.region, currentSize, logicalSize);
        image = image.crop(cropRect);
      }

      const currentSize = image.getSize();
      if (currentSize.width * currentSize.height > maxPixels) {
        const bounded = computeBoundedDimensions(currentSize.width, currentSize.height, maxPixels);
        image = image.resize({ width: bounded.width, height: bounded.height, quality: 'good' });
      }

      const png = image.toPNG();
      const finalSize = image.getSize();
      return {
        png,
        width: finalSize.width,
        height: finalSize.height,
        sourceId: selected.id,
        sourceName: selected.name,
      };
    },
  };
}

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
    // Best-effort frontmost app detection; treat failures as unavailable.
    return undefined;
  }
}

/**
 * Single source of truth for `capture_screen` run eligibility shared by tool
 * registration (`register-tools.ts`) and runtime enforcement (`executeCaptureScreen`).
 * Allows only interactive owner 1:1 BOT conversations (excluding Flows, external IM
 * channels, group chats, non-owner runs, webhooks, detached async, and unattended runs).
 */
export function isCaptureScreenEligibleRun(run: Run, nonOwnerRun?: boolean): boolean {
  const isOwnerPrincipal = resolveRunPrincipalId(run) === 'owner';
  const isExternalChannel = run.request.origin?.kind === 'channel';
  const hasWebhookOrigin =
    typeof run.request.origin?.webhookId === 'string' && run.request.origin.webhookId.trim().length > 0;
  const isDetachedAsync = run.request.origin?.asyncTask === true || run.request.detachFromParent === true;
  return !(
    nonOwnerRun === true ||
    !isOwnerPrincipal ||
    isNonOwnerRun(run) ||
    isExternalChannel ||
    isExternalGroupChannel(run) ||
    isNativeGroupChatRun(run) ||
    isUnattendedFailClosedRun(run) ||
    hasWebhookOrigin ||
    isDetachedAsync ||
    run.request.executor.kind !== 'bot' ||
    run.request.trigger !== 'bot_message'
  );
}

function assertOwnerInteractiveRun(run: Run, nonOwnerRun?: boolean): void {
  if (!isCaptureScreenEligibleRun(run, nonOwnerRun)) {
    throw new HostError('TOOL_NOT_AVAILABLE', {
      toolName: CAPTURE_SCREEN_SPEC.name,
      reason: 'capture_screen is only available in interactive owner 1:1 BOT conversations.',
    });
  }
}

async function checkScreenRecordingTcc(
  execution: Execution,
  target: 'screen' | 'window' | 'list',
  tccGuard?: TccGuardHooks,
): Promise<void> {
  const service = tccGuard?.systemPermissions;
  if (!service) return;

  if (target === 'list') {
    const status = service.probeForPreflight({ permissionId: 'screenRecording' });
    if (status === 'denied') {
      throw new HostError('OS_PERMISSION_REQUIRED', {
        toolName: CAPTURE_SCREEN_SPEC.name,
        reason: 'macOS Screen Recording permission is denied. Open macOS System Settings to grant access, then retry.',
        hint: OS_PERMISSION_REMEDIATION_HINT,
        osPermission: {
          permissionId: 'screenRecording',
          settingsArea: 'screen',
          status: 'denied',
          targetApp: 'Screen Recording',
        },
      });
    }
    return;
  }

  await runTccPreflightGate({
    execution,
    toolName: CAPTURE_SCREEN_SPEC.name,
    requirement: SCREEN_RECORDING_TCC_REQUIREMENT,
    hooks: tccGuard,
  });
}

async function resolveFrontmostInfo(deps: CaptureScreenDeps): Promise<FrontmostAppInfo | undefined> {
  if (deps.getFrontmostApp) {
    try {
      return await deps.getFrontmostApp();
    } catch {
      // Best-effort injected frontmost app probe.
      return undefined;
    }
  }
  if (deps.host !== undefined) {
    return undefined;
  }
  const effectivePlatform = deps.platform ?? process.platform;
  if (effectivePlatform !== 'darwin') return undefined;
  return probeMacFrontmostApp();
}

export async function executeCaptureScreen(
  deps: CaptureScreenDeps,
  execution: Execution,
  rawArgs: unknown,
): Promise<Data> {
  assertOwnerInteractiveRun(execution.run, deps.nonOwnerRun);

  const parsed = parseToolArguments(
    CAPTURE_SCREEN_SPEC.name,
    captureScreenSchema,
    rawArgs,
    CAPTURE_SCREEN_SPEC.inputSchema,
  );

  await checkScreenRecordingTcc(execution, parsed.target, deps.tccGuard);

  const host = deps.host !== undefined ? deps.host : createElectronScreenCaptureHost();
  if (!host) {
    throw new HostError('TOOL_NOT_AVAILABLE', {
      toolName: CAPTURE_SCREEN_SPEC.name,
      reason: 'capture_screen requires the TideHand Desktop runtime.',
    });
  }

  if (parsed.target === 'list') {
    deps.intent?.();
    const { displays, windows } = await host.listSources();
    return {
      ok: true,
      displays,
      windows,
    };
  }

  let listedSources: { displays: ScreenCaptureDisplayInfo[]; windows: ScreenCaptureWindowInfo[] } | undefined;
  if (parsed.target === 'window' || (parsed.target === 'screen' && parsed.region)) {
    try {
      listedSources = await host.listSources();
    } catch {
      // Best-effort source lookup for region bounds and window sensitivity checks.
    }
  }

  if (parsed.target === 'screen' && parsed.region && listedSources) {
    const matchedDisplay = parsed.displayId
      ? listedSources.displays.find((d) => d.id === parsed.displayId)
      : (listedSources.displays.find((d) => d.primary) ?? listedSources.displays[0]);
    if (matchedDisplay && matchedDisplay.width > 0 && matchedDisplay.height > 0) {
      resolveCaptureCropRect(parsed.region, { width: matchedDisplay.width, height: matchedDisplay.height });
    }
  }

  const selectedWindow =
    parsed.target === 'window' && listedSources
      ? parsed.windowId
        ? listedSources.windows.find((w) => w.id === parsed.windowId)
        : listedSources.windows[0]
      : undefined;

  const frontmost = await resolveFrontmostInfo(deps);
  const sensitiveFrontmost = Boolean(
    frontmost && isSensitiveDesktopApp(frontmost.appName, frontmost.windowTitle, frontmost.bundleId),
  );
  const sensitiveTargetWindow = Boolean(selectedWindow?.name && isSensitiveDesktopApp(selectedWindow.name));
  const isSensitive = sensitiveFrontmost || sensitiveTargetWindow;
  const frontmostLabel = frontmost?.appName ?? frontmost?.bundleId ?? frontmost?.windowTitle ?? 'Sensitive application';
  const sensitiveAppName = sensitiveTargetWindow
    ? selectedWindow!.name
    : sensitiveFrontmost
      ? frontmostLabel
      : undefined;

  const requestCaptureApproval = async (
    sensitive: boolean,
    appLabel?: string,
    targetWindowSensitive = false,
  ): Promise<void> => {
    const previewPayload: Data = {
      target: parsed.target,
      ...(parsed.displayId ? { displayId: parsed.displayId } : {}),
      ...(parsed.windowId ? { windowId: parsed.windowId } : {}),
      ...(parsed.region ? { region: parsed.region } : {}),
    };
    const warningText = targetWindowSensitive
      ? `Target window "${appLabel}" belongs to a sensitive application. Confirm before capturing this window.`
      : `Sensitive application "${appLabel}" is frontmost. Confirm before capturing your screen.`;
    const approvalOptions: ToolApprovalOptions = {
      riskLevel: sensitive ? 'high' : 'medium',
      ...(sensitive
        ? {
            sensitiveReason: 'SENSITIVE_DESKTOP_APP',
            destructive: true,
            nonBypassableOnTrustedUpgrade: true,
            redactText: true,
          }
        : {
            disableRulePersistence: true,
          }),
      destinationOverride: sensitive
        ? targetWindowSensitive
          ? `Screen capture (Warning: sensitive window "${appLabel}")`
          : `Screen capture (Warning: sensitive app "${appLabel}" is frontmost)`
        : parsed.target === 'window'
          ? `Screen capture (window${parsed.windowId ? `: ${parsed.windowId}` : ''})`
          : `Screen capture (screen${parsed.displayId ? `: ${parsed.displayId}` : ''})`,
      extraDetails: {
        target: parsed.target,
        ...(parsed.displayId ? { displayId: parsed.displayId } : {}),
        ...(parsed.windowId ? { windowId: parsed.windowId } : {}),
        ...(parsed.region ? { region: parsed.region } : {}),
        ...(sensitive
          ? {
              warning: warningText,
              ...(targetWindowSensitive ? { targetWindowName: appLabel } : { frontmostApp: appLabel }),
            }
          : {}),
      },
    };
    if (deps.approve) {
      await deps.approve(CAPTURE_SCREEN_SPEC.name, previewPayload, approvalOptions);
    } else {
      const decision = await execution.ask('approval', {
        toolName: CAPTURE_SCREEN_SPEC.name,
        riskLevel: approvalOptions.riskLevel,
        ...(approvalOptions.sensitiveReason ? { reason: approvalOptions.sensitiveReason } : {}),
        ...(approvalOptions.destructive ? { destructive: true } : {}),
        ...(approvalOptions.nonBypassableOnTrustedUpgrade ? { nonBypassableOnTrustedUpgrade: true } : {}),
        destination: approvalOptions.destinationOverride,
        ...(approvalOptions.extraDetails ?? {}),
      });
      if (decision?.decision !== 'allow') {
        throw new HostError('APPROVAL_DENIED', {
          toolName: CAPTURE_SCREEN_SPEC.name,
          reason: 'Screen capture was declined by the user.',
        });
      }
    }
  };

  const requiresConfirmation = isSensitive || deps.trustedAutoApprove !== true;
  if (requiresConfirmation) {
    await requestCaptureApproval(isSensitive, sensitiveAppName, sensitiveTargetWindow);
  }

  deps.intent?.();
  const captured = await host.capture({
    target: parsed.target,
    displayId: parsed.displayId,
    windowId: parsed.windowId,
    region: parsed.region,
    maxPixels: MAX_CAPTURE_PIXELS,
  });

  if (!requiresConfirmation && parsed.target === 'window' && isSensitiveDesktopApp(captured.sourceName)) {
    await requestCaptureApproval(true, captured.sourceName, true);
  }

  if (!Buffer.isBuffer(captured.png) || captured.png.byteLength === 0) {
    throw new HostError('TOOL_EXECUTION_FAILED', {
      toolName: CAPTURE_SCREEN_SPEC.name,
      reason: 'Captured screen image was empty.',
    });
  }
  if (captured.width <= 0 || captured.height <= 0 || captured.width * captured.height > MAX_CAPTURE_PIXELS) {
    throw new HostError('TOOL_EXECUTION_FAILED', {
      toolName: CAPTURE_SCREEN_SPEC.name,
      reason: `Captured image (${captured.width}x${captured.height}) exceeds the 4 MP limit.`,
    });
  }

  const meta = {
    ok: true,
    target: parsed.target,
    width: captured.width,
    height: captured.height,
    bytes: captured.png.byteLength,
    sourceName: captured.sourceName,
  };

  return {
    content: [
      { type: 'text', text: JSON.stringify(meta) },
      { type: 'image', data: captured.png.toString('base64'), mimeType: 'image/png' },
    ],
  };
}
