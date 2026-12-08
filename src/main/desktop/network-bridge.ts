import type { IpcMain, IpcMainEvent } from 'electron';
import type { MobileNetworkKind } from '@tidehand/remote-protocol';
import type { RendererLogEntry } from '../../shared/diagnostics';

/**
 * Registers renderer -> main IPC bridges for structured logs and OS network
 * online/offline transitions (notifying the desktop remote client pool and
 * reconnecting IM channels on network recovery).
 */
export function registerDesktopRendererEventBridges(params: {
  ipcMain: IpcMain;
  allowedSender: (event: IpcMainEvent) => boolean;
  onLogs: (entries: RendererLogEntry[]) => void;
  onNetworkChange: (kind: MobileNetworkKind) => void | Promise<void>;
  onOnlineResume?: () => void;
}): void {
  params.ipcMain.on('tidehand:log', (event, entries: unknown) => {
    if (!params.allowedSender(event) || !Array.isArray(entries)) return;
    params.onLogs(entries as RendererLogEntry[]);
  });
  params.ipcMain.on('tidehand:network-change', (event, online: unknown) => {
    if (!params.allowedSender(event) || typeof online !== 'boolean') return;
    void Promise.resolve()
      .then(() => params.onNetworkChange(online ? 'wifi' : 'none'))
      .catch(() => {});
    if (online) {
      void Promise.resolve()
        .then(() => params.onOnlineResume?.())
        .catch(() => {});
    }
  });
}
