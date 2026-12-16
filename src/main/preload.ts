import { contextBridge, ipcRenderer, webUtils } from 'electron';
import type { Data, TideHandBridge } from '../shared/host';
import type { OverlayStateSnapshot } from '../shared/overlay';
import type { PtyPushEvent } from '../shared/terminals';

type ChangeEvent = Parameters<Parameters<TideHandBridge['subscribe']>[0]>[0];
type ChangeListener = (event: ChangeEvent) => void;
type PtyListener = (event: PtyPushEvent) => void;
type OverlayListener = (state: OverlayStateSnapshot) => void;

// Multiplex all renderer subscriptions over a single `ipcRenderer.on` channel
// to avoid MaxListeners warnings and redundant IPC event fan-out.
const listeners = new Set<ChangeListener>();
let ipcAttached = false;
const ptyListeners = new Set<PtyListener>();
let ptyIpcAttached = false;
const overlayListeners = new Set<OverlayListener>();
let overlayIpcAttached = false;

function onHostChanged(_event: Electron.IpcRendererEvent, detail: ChangeEvent) {
  for (const listener of listeners) {
    try {
      listener(detail);
    } catch {
      // Isolate individual listener errors.
    }
  }
}

function onPtyData(_event: Electron.IpcRendererEvent, detail: PtyPushEvent) {
  for (const listener of ptyListeners) {
    try {
      listener(detail);
    } catch {
      // Isolate individual PTY listener errors.
    }
  }
}

function onOverlayState(_event: Electron.IpcRendererEvent, state: OverlayStateSnapshot) {
  for (const listener of overlayListeners) {
    try {
      listener(state);
    } catch {
      // Isolate individual overlay listener errors.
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
  getPathForFile: (file) => {
    try {
      return typeof webUtils?.getPathForFile === 'function' ? webUtils.getPathForFile(file) : '';
    } catch {
      return '';
    }
  },
  subscribePty(listener) {
    ptyListeners.add(listener);
    if (!ptyIpcAttached) {
      ipcRenderer.on('tidehand:pty-data', onPtyData);
      ptyIpcAttached = true;
    }
    return () => {
      ptyListeners.delete(listener);
      if (ptyListeners.size === 0 && ptyIpcAttached) {
        ipcRenderer.removeListener('tidehand:pty-data', onPtyData);
        ptyIpcAttached = false;
      }
    };
  },
  subscribeOverlay(listener) {
    overlayListeners.add(listener);
    if (!overlayIpcAttached) {
      ipcRenderer.on('tidehand:overlay-state', onOverlayState);
      overlayIpcAttached = true;
    }
    return () => {
      overlayListeners.delete(listener);
      if (overlayListeners.size === 0 && overlayIpcAttached) {
        ipcRenderer.removeListener('tidehand:overlay-state', onOverlayState);
        overlayIpcAttached = false;
      }
    };
  },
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
