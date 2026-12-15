import { createSignal } from 'solid-js';
import type { BrowserDockState } from '../../../shared/browser';
import type { ObjectRef } from '../../../shared/host';
import { desktopBridge, invoke } from '../../app/host';

export const BROWSER_DOCK_DEFAULT_PCT = 42;
export const BROWSER_DOCK_MIN_PX = 360;
export const BROWSER_DOCK_MAX_PCT = 60;
const WIDTH_STORAGE_KEY = 'tidehand:browser-dock-width-pct';

export interface BrowserDockOpenRequest {
  profileKey?: string;
  executor?: ObjectRef;
  url?: string;
}

function readStoredWidthPct(): number {
  try {
    const raw = window.localStorage.getItem(WIDTH_STORAGE_KEY);
    if (!raw) return BROWSER_DOCK_DEFAULT_PCT;
    const num = Number.parseFloat(raw);
    if (Number.isFinite(num) && num >= 20 && num <= BROWSER_DOCK_MAX_PCT) return num;
  } catch {
    // Ignore storage read errors.
  }
  return BROWSER_DOCK_DEFAULT_PCT;
}

function persistWidthPct(pct: number): void {
  try {
    window.localStorage.setItem(WIDTH_STORAGE_KEY, String(Math.round(pct * 10) / 10));
  } catch {
    // Ignore storage write errors.
  }
}

const [dockOpen, setDockOpen] = createSignal(false);
const [dockRequest, setDockRequest] = createSignal<BrowserDockOpenRequest | undefined>(undefined);
const [dockRequestSeq, setDockRequestSeq] = createSignal(0);
const [dockState, setDockState] = createSignal<BrowserDockState | undefined>(undefined);
const [dockWidthPct, setDockWidthPctSignal] = createSignal<number>(
  typeof window === 'undefined' ? BROWSER_DOCK_DEFAULT_PCT : readStoredWidthPct(),
);

export function clampBrowserDockWidthPx(proposedPx: number, containerWidthPx: number): number {
  if (!Number.isFinite(containerWidthPx) || containerWidthPx <= 0) {
    return Math.max(BROWSER_DOCK_MIN_PX, Math.round(proposedPx));
  }
  const maxPx = Math.max(BROWSER_DOCK_MIN_PX, Math.floor((containerWidthPx * BROWSER_DOCK_MAX_PCT) / 100));
  return Math.max(BROWSER_DOCK_MIN_PX, Math.min(maxPx, Math.round(proposedPx)));
}

export function useBrowserDockOpen() {
  return dockOpen;
}

export function useBrowserDockState() {
  return dockState;
}

export function useBrowserDockRequest() {
  return { request: dockRequest, seq: dockRequestSeq };
}

export function useBrowserDockWidthPct() {
  return dockWidthPct;
}

export function setBrowserDockWidthPct(pct: number) {
  const clamped = Math.max(20, Math.min(BROWSER_DOCK_MAX_PCT, pct));
  setDockWidthPctSignal(clamped);
  persistWidthPct(clamped);
}

export function resetBrowserDockWidth() {
  setBrowserDockWidthPct(BROWSER_DOCK_DEFAULT_PCT);
}

export function syncBrowserDockState(next: BrowserDockState | undefined) {
  setDockState(next);
}

export function openBrowserDock(request: BrowserDockOpenRequest = {}) {
  setDockRequest(request);
  setDockRequestSeq((n) => n + 1);
  setDockOpen(true);
}

export async function closeBrowserDock(options?: { skipRpc?: boolean }) {
  setDockOpen(false);
  if (!options?.skipRpc && desktopBridge()) {
    try {
      const next = await invoke<BrowserDockState>('browser.closeDock', {});
      setDockState(next);
    } catch {
      // Ignore close errors when browser controller is unavailable.
    }
  }
}

export function toggleBrowserDock(request: BrowserDockOpenRequest = {}) {
  if (dockOpen()) {
    void closeBrowserDock();
  } else {
    openBrowserDock(request);
  }
}

export async function detachBrowserDock() {
  setDockOpen(false);
  if (desktopBridge()) {
    try {
      const req = dockRequest();
      const next = await invoke<BrowserDockState>('browser.detachDock', {
        ...(req?.profileKey ? { profileKey: req.profileKey } : {}),
        ...(req?.executor ? { executor: req.executor } : {}),
      });
      setDockState(next);
    } catch {
      // Ignore detach errors if browser window cannot be opened.
    }
  }
}

export async function refreshBrowserDockState() {
  if (!desktopBridge()) return undefined;
  try {
    const next = await invoke<BrowserDockState>('browser.getDockState', {});
    setDockState(next);
    return next;
  } catch {
    return undefined;
  }
}
