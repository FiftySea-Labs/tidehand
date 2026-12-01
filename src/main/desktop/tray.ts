import { existsSync } from 'node:fs';
import { Menu, nativeImage, Tray, type NativeImage } from 'electron';

export interface DesktopTrayStatus {
  language: 'en' | 'zh-CN';
  activeRunCount: number;
  scheduleRunning: boolean;
  remoteConnectedCount: number;
  todayTokens?: number;
  todayApiCostUsd?: number;
  lowestQuotaRemainingPercent?: number;
}

export interface DesktopTrayOptions {
  iconPaths: readonly string[];
  onOpen: () => void;
  onToggleSchedules: () => void;
  onCheckUpdates: () => void;
  onQuit: () => void;
}

function loadTrayIcon(iconPaths: readonly string[]): NativeImage {
  for (const path of iconPaths) {
    if (!existsSync(path)) continue;
    const raw = nativeImage.createFromPath(path);
    if (raw.isEmpty()) continue;

    // On macOS, honor native *Template.png assets so the menu bar adapts automatically
    // to light/dark wallpaper and vibrancy (Electron auto-loads paired @2x images).
    if (process.platform === 'darwin' && /Template(@2x)?\.png$/i.test(path)) {
      raw.setTemplateImage(true);
      return raw;
    }

    const size = process.platform === 'win32' ? 16 : 18;
    const resized = raw.resize({ width: size, height: size, quality: 'best' });
    resized.addRepresentation({
      scaleFactor: 2,
      buffer: raw.resize({ width: size * 2, height: size * 2, quality: 'best' }).toPNG(),
    });
    return resized;
  }
  return nativeImage.createEmpty();
}

/**
 * Lightweight OS tray / menu bar controller keeping background schedules, IM channels,
 * and remote mobile connections observable and reachable when the main window is closed.
 */
export function createDesktopTray(options: DesktopTrayOptions) {
  let tray: Tray | null = null;
  let visible = false;
  let status: DesktopTrayStatus = {
    language: 'en',
    activeRunCount: 0,
    scheduleRunning: true,
    remoteConnectedCount: 0,
  };

  function rebuildMenu(): void {
    if (!tray) return;
    const zh = status.language === 'zh-CN';
    const appTitle = zh ? '搭把手' : 'TideHand';
    const summaryParts: string[] = [];
    if (status.activeRunCount > 0) {
      summaryParts.push(zh ? `${status.activeRunCount} 项运行中` : `${status.activeRunCount} running`);
    }
    summaryParts.push(
      status.scheduleRunning ? (zh ? '定时运行中' : 'Schedules active') : zh ? '定时已暂停' : 'Schedules paused',
    );
    if (status.remoteConnectedCount > 0) {
      summaryParts.push(
        zh ? `${status.remoteConnectedCount} 台手机在线` : `${status.remoteConnectedCount} phone connected`,
      );
    }
    const summaryLine = summaryParts.join(' · ');
    const usageParts: string[] = [];
    if (typeof status.todayTokens === 'number' && status.todayTokens > 0) {
      const tok =
        status.todayTokens >= 1_000_000
          ? `${(status.todayTokens / 1_000_000).toFixed(2)}M`
          : status.todayTokens >= 1_000
            ? `${(status.todayTokens / 1_000).toFixed(1)}K`
            : String(status.todayTokens);
      usageParts.push(zh ? `今日 ${tok} tok` : `Today ${tok} tok`);
    }
    if (typeof status.todayApiCostUsd === 'number' && status.todayApiCostUsd > 0) {
      usageParts.push(`$${status.todayApiCostUsd.toFixed(2)}`);
    }
    if (typeof status.lowestQuotaRemainingPercent === 'number') {
      usageParts.push(
        zh ? `额度剩余 ${status.lowestQuotaRemainingPercent}%` : `Quota ${status.lowestQuotaRemainingPercent}% left`,
      );
    }

    tray.setToolTip(`${appTitle} — ${summaryLine}`);
    tray.setContextMenu(
      Menu.buildFromTemplate([
        { label: `${appTitle} · ${summaryLine}`, enabled: false },
        ...(usageParts.length > 0 ? [{ label: usageParts.join(' · '), enabled: false }] : []),
        { type: 'separator' },
        { label: zh ? '打开搭把手' : 'Open TideHand', click: options.onOpen },
        {
          label: status.scheduleRunning
            ? zh
              ? '暂停后台调度'
              : 'Pause background schedules'
            : zh
              ? '恢复后台调度'
              : 'Resume background schedules',
          click: options.onToggleSchedules,
        },
        { label: zh ? '检查更新…' : 'Check for Updates…', click: options.onCheckUpdates },
        { type: 'separator' },
        { label: zh ? '退出搭把手' : 'Quit TideHand', click: options.onQuit },
      ]),
    );
  }

  function ensureCreated(): void {
    if (tray) return;
    try {
      tray = new Tray(loadTrayIcon(options.iconPaths));
      tray.on('double-click', options.onOpen);
      if (process.platform !== 'darwin') {
        tray.on('click', options.onOpen);
      }
      rebuildMenu();
    } catch {
      tray = null;
    }
  }

  function destroy(): void {
    if (!tray) return;
    try {
      tray.destroy();
    } catch {
      // Ignore teardown errors when OS tray is already gone.
    }
    tray = null;
  }

  return {
    setVisible(nextVisible: boolean): void {
      visible = nextVisible;
      if (visible) ensureCreated();
      else destroy();
    },
    updateStatus(patch: Partial<DesktopTrayStatus>): void {
      const next: DesktopTrayStatus = { ...status, ...patch };
      if (
        next.language === status.language &&
        next.activeRunCount === status.activeRunCount &&
        next.scheduleRunning === status.scheduleRunning &&
        next.remoteConnectedCount === status.remoteConnectedCount &&
        next.todayTokens === status.todayTokens &&
        next.todayApiCostUsd === status.todayApiCostUsd &&
        next.lowestQuotaRemainingPercent === status.lowestQuotaRemainingPercent
      ) {
        return;
      }
      status = next;
      if (visible) rebuildMenu();
    },
    isVisible(): boolean {
      return Boolean(tray);
    },
    destroy(): void {
      visible = false;
      destroy();
    },
  };
}

export type DesktopTray = ReturnType<typeof createDesktopTray>;
