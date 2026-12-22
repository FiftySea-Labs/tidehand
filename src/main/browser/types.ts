import type {
  BrowserDockBounds,
  BrowserDockHostMode,
  BrowserDockState,
  BrowserProfileBinding,
  BrowserProfileColor,
  BrowserProfileRecord,
  BrowserProfileSummary,
  BrowserSettingsState,
  BrowserTabSummary,
  BrowserTakeoverState,
} from '../../shared/browser';
import type { AttachmentMeta, Data, Item, ObjectRef } from '../../shared/host';
import type { NormalizedImportCookie } from './cookie-import';

export type {
  BrowserDockBounds,
  BrowserDockHostMode,
  BrowserDockState,
  BrowserProfileBinding,
  BrowserProfileColor,
  BrowserProfileRecord,
  BrowserProfileSummary,
  BrowserSettingsState,
  BrowserTabSummary,
  BrowserTakeoverState,
};

export interface BrowserSettingsRecord extends Item {
  version: number;
  enabled: boolean;
  headless: boolean;
  allowLocalhost: boolean;
  allowedDomains: string[];
  updatedAt: number;
}

export interface ResolvedBrowserProfile {
  /** Stable internal runtime key: `default`, `own:<kind>:<id>`, `named:<profileId>`, or `ephemeral:<runId>`. */
  key: string;
  /** Human-readable display name shown in browser window chrome and logs. */
  name: string;
  color: BrowserProfileColor;
  /** Electron session partition (e.g. `persist:tidehand-bp-default` or ephemeral `tidehand-bp-temp-...`). */
  partition: string;
  /** True for persistent profiles; false for non-owner ephemeral guest sessions. */
  persistent: boolean;
  /** Named/default profile ID if backed by `browser_profiles` table. */
  profileId?: string;
  /** Optional profile-specific proxy URL. */
  proxyUrl?: string;
  /** Optional profile-specific domain allowlist (empty inherits global). */
  allowedDomains: string[];
}

export type BrowserHardBlockCode = 'BROWSER_SECRET_TAINT_BLOCKED' | 'BROWSER_SCRIPTED_PAGE_SECRET_BLOCKED';

export interface BrowserInspection {
  sensitive: boolean;
  reason?: string;
  requiresApproval?: boolean;
  targetDescription?: string;
  pageUrl?: string;
  hardBlockCode?: BrowserHardBlockCode;
}

export interface BrowserPageSignals {
  loginWall?: boolean;
  challenge?: string;
}

export interface BrowserRunContext {
  profile: ResolvedBrowserProfile;
  executor?: ObjectRef;
  runId?: string;
  sessionId?: string;
  unattended?: boolean;
  signal?: AbortSignal;
  stageAttachment?: (params: { name: string; mimeType: string; bytes: Buffer }) => AttachmentMeta;
  recordDeliverableAttachment?: (meta: AttachmentMeta) => void;
  resolveUploadPaths?: (paths: string[]) => Promise<string[]> | string[];
  resolveVaultSecret?: (
    vaultName: string,
    pageUrl?: string,
  ) => Promise<{ value: string; maskedHint: string } | undefined>;
  waitForHandoffResume?: (params: {
    reason: 'login' | 'captcha' | 'payment' | 'other';
    note: string;
    url: string;
    title: string;
    profileName: string;
  }) => Promise<'resumed' | 'cancelled'>;
}

export interface BrowserWindowController {
  readonly kind: 'electron';
  getCdpEndpoint(profile: ResolvedBrowserProfile): Promise<string>;
  openWindow(
    profile: ResolvedBrowserProfile,
    options?: { url?: string; focus?: boolean; takeover?: BrowserTakeoverState },
  ): Promise<void>;
  setDockHostWindow?(win: Electron.BrowserWindow | null): void;
  attachDock?(
    profile: ResolvedBrowserProfile,
    options?: {
      bounds?: BrowserDockBounds;
      url?: string;
      visible?: boolean;
      takeover?: BrowserTakeoverState;
    },
  ): Promise<BrowserDockState>;
  updateDockBounds?(bounds: BrowserDockBounds): BrowserDockState;
  setDockVisible?(visible: boolean): BrowserDockState;
  detachDock?(profile?: ResolvedBrowserProfile): Promise<BrowserDockState>;
  closeDock?(options?: { includeDetached?: boolean }): BrowserDockState;
  captureDockSnapshot?(): Promise<string | null>;
  getDockState?(fallbackProfile?: ResolvedBrowserProfile): BrowserDockState;
  dockNavigate?(action: 'url' | 'back' | 'forward' | 'reload' | 'newTab', url?: string): BrowserDockState;
  dockSelectTab?(tabId: string): BrowserDockState;
  dockCloseTab?(tabId: string): BrowserDockState;
  notifyTakeoverState(profileKey: string, state: BrowserTakeoverState): void;
  detachDebuggers?(profileKey: string): void;
  listTabs(profileKey: string): BrowserTabSummary[];
  countLiveTabs(profileKey: string): number;
  activeWindowProfileKey(): string | null;
  writeProfileCookies?(
    profile: ResolvedBrowserProfile,
    cookies: NormalizedImportCookie[],
  ): Promise<{ written: number; refused: number }>;
  clearProfileStorage(profile: ResolvedBrowserProfile): Promise<void>;
  destroyProfile(profileKey: string): Promise<void>;
  close(): Promise<void>;
}

export type BrowserActAction = 'click' | 'type' | 'fill' | 'press' | 'select' | 'check' | 'hover' | 'scroll' | 'wait';

export interface BrowserActionAuditMeta {
  url?: string;
  title?: string;
  tabId?: string;
  revision?: number;
  details?: Data;
}
