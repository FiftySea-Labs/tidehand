import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';

export interface LoginItemState {
  supported: boolean;
  enabled: boolean;
  requiresApproval?: boolean;
}

export interface LoginItemServiceOptions {
  isPackaged: boolean;
  platform?: NodeJS.Platform;
  appName?: string;
  executablePath?: string;
  xdgConfigHome?: string;
  getElectronOpenAtLogin?: () => boolean;
  getElectronLoginItemStatus?: () => { openAtLogin: boolean; requiresApproval?: boolean };
  setElectronOpenAtLogin?: (enabled: boolean) => void;
}

function isAutostartDesktopEnabled(contents: string): boolean {
  let group = '';
  for (const line of contents.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.startsWith('[')) {
      group = trimmed;
      continue;
    }
    if (group !== '[Desktop Entry]') continue;
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    const value = trimmed.slice(eq + 1).trim();
    if ((key === 'Hidden' && value === 'true') || (key === 'X-GNOME-Autostart-enabled' && value === 'false')) {
      return false;
    }
  }
  return true;
}

function formatDesktopExec(executablePath: string): string {
  if (/[\r\n]/.test(executablePath)) throw new Error('INVALID_EXECUTABLE_PATH');
  const escaped = executablePath.replace(/["`$\\]/g, (ch) => `\\${ch}`);
  return `"${escaped}"`.replace(/\\/g, '\\\\').replace(/%/g, '%%');
}

/**
 * Cross-platform launch-at-login controller:
 * - macOS / Windows: delegates to Electron's native `app.getLoginItemSettings` / `setLoginItemSettings`;
 * - Linux: writes or removes `~/.config/autostart/tidehand.desktop`;
 * - Unpackaged development builds: reports `supported: false` so dev binaries never register login items.
 */
export function createLoginItemService(options: LoginItemServiceOptions) {
  const platform = options.platform ?? process.platform;
  const appName = options.appName ?? 'TideHand';

  function linuxDesktopFilePath(): string {
    const base =
      options.xdgConfigHome && isAbsolute(options.xdgConfigHome) ? options.xdgConfigHome : join(homedir(), '.config');
    return join(base, 'autostart', 'tidehand.desktop');
  }

  function getState(): LoginItemState {
    if (!options.isPackaged) {
      return { supported: false, enabled: false };
    }
    if (platform === 'linux') {
      const desktopFile = linuxDesktopFilePath();
      if (!existsSync(desktopFile)) return { supported: true, enabled: false };
      try {
        return { supported: true, enabled: isAutostartDesktopEnabled(readFileSync(desktopFile, 'utf8')) };
      } catch {
        return { supported: true, enabled: false };
      }
    }
    if ((!options.getElectronLoginItemStatus && !options.getElectronOpenAtLogin) || !options.setElectronOpenAtLogin) {
      return { supported: false, enabled: false };
    }
    try {
      if (options.getElectronLoginItemStatus) {
        const info = options.getElectronLoginItemStatus();
        return {
          supported: true,
          enabled: Boolean(info.openAtLogin),
          ...(info.requiresApproval ? { requiresApproval: true } : {}),
        };
      }
      return { supported: true, enabled: Boolean(options.getElectronOpenAtLogin!()) };
    } catch {
      return { supported: false, enabled: false };
    }
  }

  function setEnabled(enabled: boolean): LoginItemState {
    if (!options.isPackaged) {
      return { supported: false, enabled: false };
    }
    if (platform === 'linux') {
      const desktopFile = linuxDesktopFilePath();
      if (!enabled) {
        rmSync(desktopFile, { force: true });
        return { supported: true, enabled: false };
      }
      const exe = options.executablePath || process.env.APPIMAGE || process.execPath;
      mkdirSync(join(desktopFile, '..'), { recursive: true, mode: 0o700 });
      const content = [
        '[Desktop Entry]',
        'Type=Application',
        `Name=${appName}`,
        `Exec=${formatDesktopExec(exe)}`,
        'Terminal=false',
        'X-GNOME-Autostart-enabled=true',
        '',
      ].join('\n');
      writeFileSync(desktopFile, content, { encoding: 'utf8', mode: 0o600 });
      return { supported: true, enabled: true };
    }
    if (!options.setElectronOpenAtLogin) {
      return { supported: false, enabled: false };
    }
    options.setElectronOpenAtLogin(enabled);
    return getState();
  }

  return { getState, setEnabled };
}

export type LoginItemService = ReturnType<typeof createLoginItemService>;
