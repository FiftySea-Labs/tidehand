/**
 * macOS `.app` bundle custom icon persistence helper.
 *
 * Uses macOS system JXA (`osascript -l JavaScript`) to invoke
 * `NSWorkspace.sharedWorkspace.setIconForFileOptions` directly against the
 * enclosing `.app` bundle root (`Icon\r` resource fork + `FinderInfo`), leaving
 * `Contents/` and all sealed resources untouched so Gatekeeper and
 * `SecStaticCodeCheckValidity` remain valid. Passing `iconPath: null` removes
 * the custom icon metadata and restores the pristine signed bundle state.
 */

import { execFile } from 'node:child_process';
import { constants, existsSync } from 'node:fs';
import { access, utimes } from 'node:fs/promises';
import { join, normalize } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const LSREGISTER_PATH =
  '/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister';

const JXA_SET_ICON_SCRIPT = `
function run(argv) {
  ObjC.import('AppKit');
  var bundlePath = argv[0];
  var iconPath = argv[1] || '';
  var ws = $.NSWorkspace.sharedWorkspace;
  var image = iconPath ? $.NSImage.alloc.initWithContentsOfFile(iconPath) : $();
  if (iconPath && (!image || image.isNil())) {
    return 'false';
  }
  var ok = ws.setIconForFileOptions(image, bundlePath, 0);
  if (ok) {
    ws.noteFileSystemChanged(bundlePath);
  }
  return ok ? 'true' : 'false';
}
`.trim();

export type MacBundleIconExec = (
  file: string,
  args: readonly string[],
  options: { timeout: number; env: NodeJS.ProcessEnv },
) => Promise<{ stdout: string; stderr: string }>;

export interface PersistMacBundleIconOptions {
  bundlePath: string;
  /** Path to the Dock-ready icon PNG, or `null` to clear any custom icon and restore default. */
  iconPath: string | null;
  execImpl?: MacBundleIconExec;
  checkWritable?: (targetPath: string) => Promise<void>;
  touchBundle?: (targetPath: string) => Promise<void>;
}

/**
 * Resolves the enclosing `.app` bundle path from an Electron executable path.
 * Returns `undefined` for non-bundle dev paths, mounted DMG volumes, or
 * Gatekeeper App Translocation paths (which are read-only).
 */
export function resolveMacAppBundlePath(execPath: string): string | undefined {
  if (!execPath) return undefined;
  const normalized = normalize(execPath);
  if (normalized.startsWith('/Volumes/') || normalized.includes('/AppTranslocation/')) {
    return undefined;
  }
  const match = normalized.match(/^(.+\.app)\/Contents\/MacOS\/[^/]+$/u);
  return match?.[1];
}

/**
 * Returns true when the `.app` bundle root currently carries a macOS custom
 * Finder/Workspace icon file (`Icon\r`).
 */
export function hasMacCustomBundleIcon(bundlePath: string): boolean {
  return existsSync(join(bundlePath, 'Icon\r'));
}

const defaultExec: MacBundleIconExec = async (file, args, options) => {
  const result = await execFileAsync(file, [...args], {
    timeout: options.timeout,
    env: options.env,
    maxBuffer: 64 * 1024,
  });
  return { stdout: String(result.stdout ?? ''), stderr: String(result.stderr ?? '') };
};

/**
 * Persists or clears the custom icon on a writable macOS `.app` bundle.
 * Gracefully returns `false` on read-only bundles or missing write permissions.
 */
export async function persistMacBundleIcon(options: PersistMacBundleIconOptions): Promise<boolean> {
  const checkWritable = options.checkWritable ?? ((target) => access(target, constants.W_OK));
  try {
    await checkWritable(options.bundlePath);
  } catch {
    return false;
  }

  const runExec = options.execImpl ?? defaultExec;
  const env: NodeJS.ProcessEnv = { PATH: '/usr/bin:/bin' };
  const result = await runExec(
    '/usr/bin/osascript',
    ['-l', 'JavaScript', '-e', JXA_SET_ICON_SCRIPT, '--', options.bundlePath, options.iconPath ?? ''],
    { timeout: 5_000, env },
  );

  if (result.stdout.trim() !== 'true') {
    return false;
  }

  const touchBundle =
    options.touchBundle ??
    (async (target: string) => {
      const now = new Date();
      await utimes(target, now, now);
    });
  await touchBundle(options.bundlePath).catch(() => {});

  // Best-effort LaunchServices refresh so Finder/Dock/IconServices observe the updated icon
  // without forcefully killing Dock or disrupting the desktop session.
  await runExec(LSREGISTER_PATH, ['-f', options.bundlePath], { timeout: 3_000, env }).catch(() => {});
  return true;
}
