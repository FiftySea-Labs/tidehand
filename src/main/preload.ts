import { contextBridge, ipcRenderer } from 'electron';
import type { Data, TideHandBridge } from '../shared/host';

type ChangeEvent = Parameters<Parameters<TideHandBridge['subscribe']>[0]>[0];
type ChangeListener = (event: ChangeEvent) => void;

// Multiplex all renderer subscriptions over a single `ipcRenderer.on` channel
// to avoid MaxListeners warnings and redundant IPC event fan-out.
const listeners = new Set<ChangeListener>();
let ipcAttached = false;

function onHostChanged(_event: Electron.IpcRendererEvent, detail: ChangeEvent) {
  for (const listener of listeners) {
    try {
      listener(detail);
    } catch {
      // Isolate individual listener errors.
    }
  }
}

const bridge: TideHandBridge = {
  setPresentation: (language, theme) => ipcRenderer.send('presentation:set', language, theme),
  getAppearanceBootstrap: () => {
    try {
      return ipcRenderer.sendSync('appearance:bootstrap') as ReturnType<TideHandBridge['getAppearanceBootstrap']>;
    } catch {
      return undefined;
    }
  },
  invoke: ((action: string, input?: Data) =>
    ipcRenderer.invoke('tidehand:invoke', action, input)) as TideHandBridge['invoke'],
  logBatch: (entries) => ipcRenderer.send('tidehand:log', entries),
  notifyNetworkChange: (online) => ipcRenderer.send('tidehand:network-change', online),
  subscribe(listener) {
    listeners.add(listener);
    if (!ipcAttached) {
      ipcRenderer.on('tidehand:changed', onHostChanged);
      ipcAttached = true;
    }
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0 && ipcAttached) {
        ipcRenderer.removeListener('tidehand:changed', onHostChanged);
        ipcAttached = false;
      }
    };
  },
};
contextBridge.exposeInMainWorld('tidehand', bridge);
