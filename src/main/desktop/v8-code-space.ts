/**
 * Early V8 `code_space` flags, Crashpad pre-`whenReady()` bootstrap, and ARM64
 * executable heap space monitor.
 *
 * Keeps zero `'electron'` runtime imports so `sampleV8CodeSpaceStats()` and
 * `startV8CodeSpaceMonitor()` run identically in Electron Desktop, Headless Server,
 * and Node unit tests.
 */

import v8, { type HeapSpaceInfo } from 'node:v8';
import { parseSentryDsn } from '@tidehand/telemetry';

export const V8_CODE_SPACE_HIGH_PRESSURE_RATIO = 0.55;
const DEFAULT_MONITOR_INTERVAL_MS = 5 * 60 * 1000;
const DEFAULT_MIN_WARN_USED_BYTES = 16 * 1024 * 1024;

export interface EarlyCommandLineAppLike {
  readonly commandLine: {
    hasSwitch?(name: string): boolean;
    getSwitchValue(name: string): string;
    appendSwitch(name: string, value?: string): void;
  };
}

export interface EarlyCrashReporterLike {
  start(options: {
    submitURL: string;
    uploadToServer: boolean;
    compress: boolean;
    ignoreSystemCrashHandler: boolean;
  }): void;
}

export interface V8CodeSpaceStats {
  readonly usedBytes: number;
  readonly capacityBytes: number;
  readonly availableBytes: number;
  readonly codeSpaceUsedBytes: number;
  readonly codeLargeObjectUsedBytes: number;
  readonly usageRatio: number;
  readonly highPressure: boolean;
}

function extractArgvJsFlags(argv: readonly string[]): string[] {
  const collected: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg.startsWith('--js-flags=')) {
      const val = arg.slice('--js-flags='.length).trim();
      if (val) collected.push(val);
    } else if (arg === '--js-flags' && argv[i + 1]) {
      const val = argv[i + 1]!.trim();
      if (val) collected.push(val);
      i += 1;
    }
  }
  return collected;
}

/**
 * Appends `--flush-baseline-code` into Chromium/Electron `--js-flags` before `app.whenReady()`,
 * preserving any caller-supplied V8 flags and skipping mutation when `--jitless` or an explicit
 * `--flush-baseline-code` / `--no-flush-baseline-code` flag is already present.
 *
 * Never calls `v8.setFlagsFromString('--regexp-interpret-all')` at runtime.
 */
export function applyEarlyV8CodeSpaceFlags(
  app: EarlyCommandLineAppLike,
  argv: readonly string[] = process.argv,
): { applied: boolean; jsFlags: string } {
  const switchValue = app.commandLine.getSwitchValue('js-flags')?.trim() ?? '';
  const argvValues = switchValue ? [] : extractArgvJsFlags(argv);
  const combinedExisting = [switchValue, ...argvValues].filter(Boolean).join(' ').trim();
  const tokens = combinedExisting
    .split(/[\s,]+/)
    .map((t) => t.trim())
    .filter(Boolean);

  if (
    tokens.some(
      (token) =>
        token === '--flush-baseline-code' ||
        token === '--no-flush-baseline-code' ||
        token === '--jitless' ||
        token.startsWith('--flush-baseline-code='),
    )
  ) {
    return { applied: false, jsFlags: combinedExisting };
  }

  const merged = combinedExisting ? `${combinedExisting} --flush-baseline-code` : '--flush-baseline-code';
  app.commandLine.appendSwitch('js-flags', merged);
  return { applied: true, jsFlags: merged };
}

/**
 * Starts Electron Crashpad minidump capture once before `app.whenReady()` with
 * `uploadToServer: false` (zero outbound bytes until explicit user telemetry opt-in).
 */
export function startEarlyDesktopCrashReporter(params: {
  isPackaged: boolean;
  crashReporter: EarlyCrashReporterLike;
  bundledSentryDsn: string;
  env?: NodeJS.ProcessEnv;
}): void {
  try {
    const env = params.env ?? process.env;
    const allowLoopbackDev = !params.isPackaged && env.TIDEHAND_TELEMETRY_DEV === '1';
    const rawDsn =
      allowLoopbackDev && env.TIDEHAND_SENTRY_DSN_DESKTOP ? env.TIDEHAND_SENTRY_DSN_DESKTOP : params.bundledSentryDsn;
    const initialDsn = parseSentryDsn(rawDsn, { allowLoopbackDev });
    params.crashReporter.start({
      submitURL: initialDsn?.minidumpUrl ?? '',
      uploadToServer: false,
      compress: true,
      ignoreSystemCrashHandler: false,
    });
  } catch {
    // Non-fatal in headless or unsupported test environments.
  }
}

/**
 * Samples V8 `code_space` and `code_large_object_space` executable heap utilization.
 */
export function sampleV8CodeSpaceStats(
  getHeapSpaces: () => readonly HeapSpaceInfo[] = () => v8.getHeapSpaceStatistics(),
): V8CodeSpaceStats {
  let codeSpaceUsedBytes = 0;
  let codeLargeObjectUsedBytes = 0;
  let committedCapacityBytes = 0;
  let availableBytes = 0;

  for (const space of getHeapSpaces()) {
    if (space.space_name === 'code_space') {
      codeSpaceUsedBytes += Math.max(0, space.space_used_size);
      committedCapacityBytes += Math.max(0, space.space_size);
      availableBytes += Math.max(0, space.space_available_size);
    } else if (space.space_name === 'code_large_object_space') {
      codeLargeObjectUsedBytes += Math.max(0, space.space_used_size);
      committedCapacityBytes += Math.max(0, space.space_size);
      availableBytes += Math.max(0, space.space_available_size);
    }
  }

  const usedBytes = codeSpaceUsedBytes + codeLargeObjectUsedBytes;
  const capacityBytes = Math.max(committedCapacityBytes, usedBytes + availableBytes);
  const rawRatio = capacityBytes > 0 ? usedBytes / capacityBytes : 0;
  const usageRatio = Math.round(rawRatio * 10_000) / 10_000;
  const highPressure = rawRatio >= V8_CODE_SPACE_HIGH_PRESSURE_RATIO;

  return {
    usedBytes,
    capacityBytes,
    availableBytes,
    codeSpaceUsedBytes,
    codeLargeObjectUsedBytes,
    usageRatio,
    highPressure,
  };
}

export interface V8CodeSpaceLoggerLike {
  debug?(msg: string, data?: Record<string, unknown>): void;
  warn(msg: string, data?: Record<string, unknown>): void;
}

/**
 * Periodically samples V8 `code_space` utilization and logs a warning whenever
 * executable code pressure crosses 55% above a meaningful committed footprint.
 */
export function startV8CodeSpaceMonitor(
  logger: V8CodeSpaceLoggerLike,
  options: {
    intervalMs?: number;
    minWarnUsedBytes?: number;
    sample?: () => V8CodeSpaceStats;
  } = {},
): { checkNow: () => V8CodeSpaceStats; stop: () => void } {
  const intervalMs = options.intervalMs ?? DEFAULT_MONITOR_INTERVAL_MS;
  const minWarnUsedBytes = options.minWarnUsedBytes ?? DEFAULT_MIN_WARN_USED_BYTES;
  const sample = options.sample ?? (() => sampleV8CodeSpaceStats());
  let warnedWhileHigh = false;

  const checkNow = (): V8CodeSpaceStats => {
    const stats = sample();
    if (stats.highPressure && stats.usedBytes >= minWarnUsedBytes) {
      if (!warnedWhileHigh) {
        warnedWhileHigh = true;
        logger.warn('V8 code_space high pressure detected', { ...stats });
      }
    } else if (!stats.highPressure) {
      warnedWhileHigh = false;
    }
    return stats;
  };

  try {
    const initial = checkNow();
    logger.debug?.('Sampled initial V8 code_space metrics', { ...initial });
  } catch {
    // Ignore unexpected V8 statistics failure during bootstrap.
  }

  const timer = setInterval(() => {
    try {
      checkNow();
    } catch {
      // Ignore periodic V8 statistics sampling errors.
    }
  }, intervalMs);
  timer.unref?.();

  return {
    checkNow,
    stop() {
      clearInterval(timer);
    },
  };
}
