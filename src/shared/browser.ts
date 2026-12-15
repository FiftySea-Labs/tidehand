/**
 * Shared types for TideHand's built-in browser and isolated Profile system (F25).
 * Pure type definitions with zero Node.js or Electron imports so both main and
 * renderer bundles can consume them cleanly.
 */

export type BrowserProfileColor = 'coral' | 'slate' | 'sage' | 'amber' | 'ink';

export type BrowserProfileBinding =
  | { mode: 'default' }
  | { mode: 'own' }
  | { mode: 'named'; profileId: string }
  | { mode: 'disabled' };

export interface BrowserProfileRecord {
  id: string;
  version: number;
  name: string;
  color: BrowserProfileColor;
  partition: string;
  proxyUrl?: string;
  allowedDomains?: string[];
  lastUsedAt?: number;
  createdAt: number;
  updatedAt: number;
}

export interface BrowserProfileSummary {
  id: string;
  version: number;
  name: string;
  color: BrowserProfileColor;
  isDefault: boolean;
  partition: string;
  proxyUrl?: string;
  allowedDomains: string[];
  openTabCount: number;
  running: boolean;
  humanTakeover: boolean;
  boundExecutorCount: number;
  lastUsedAt?: number;
  createdAt: number;
  updatedAt: number;
}

export interface BrowserTabSummary {
  tabId: string;
  profileKey: string;
  url: string;
  title: string;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  active: boolean;
}

export interface BrowserTakeoverState {
  active: boolean;
  by?: 'user' | 'bot';
  reason?: 'login' | 'captcha' | 'payment' | 'other';
  note?: string;
  since?: number;
}

export type BrowserDockHostMode = 'parked' | 'docked' | 'detached';

export interface BrowserDockBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface BrowserDockState {
  open: boolean;
  visible: boolean;
  hostMode: BrowserDockHostMode;
  profileKey: string | null;
  profileName: string;
  profileColor: BrowserProfileColor;
  activeTabId: string | null;
  url: string;
  title: string;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  takeover: BrowserTakeoverState;
  tabs: BrowserTabSummary[];
  detachedWindowOpen: boolean;
  available: boolean;
}

export interface BrowserSettingsState {
  id: string;
  version: number;
  enabled: boolean;
  headless: boolean;
  allowLocalhost: boolean;
  allowedDomains: string[];
  engine: 'electron' | 'playwright_chromium';
  detectedBinary: string | null;
  running: boolean;
  humanTakeover: boolean;
  snapshotRevision: number;
  activeWindowProfileKey?: string | null;
  profiles: BrowserProfileSummary[];
}

export const DEFAULT_BROWSER_PROFILE_ID = 'default';
export const BROWSER_PROFILE_COLORS: readonly BrowserProfileColor[] = ['coral', 'slate', 'sage', 'amber', 'ink'];

export function normalizeBrowserProfileBinding(raw: unknown): BrowserProfileBinding | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  if (typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const mode = obj.mode;
  if (mode === 'default' || mode === 'own' || mode === 'disabled') {
    return { mode };
  }
  if (mode === 'named' && typeof obj.profileId === 'string' && obj.profileId.trim()) {
    return { mode: 'named', profileId: obj.profileId.trim().slice(0, 120) };
  }
  return undefined;
}
