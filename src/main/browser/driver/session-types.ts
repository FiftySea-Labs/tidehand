import type { Browser, BrowserContext, Page } from 'playwright-core';
import type { ResolvedBrowserProfile } from '../types';

export const ACTION_TIMEOUT_MS = 10_000;
export const NAV_TIMEOUT_MS = 20_000;
export const IDLE_FALLBACK_TIMEOUT_MS = 10 * 60_000;
export const MAX_SNAPSHOT_CHARS = 20_000;
export const MAX_CONSOLE_ENTRIES = 50;
export const MAX_NETWORK_ENTRIES = 50;
export const MAX_EVAL_RESULT_CHARS = 32_000;
export const MAX_CONCURRENT_DOWNLOADS = 4;
export const MAX_DOWNLOAD_BYTES = 200 * 1024 * 1024;
export const MAX_RECENT_DOWNLOADS = 20;

export interface ConsoleLogItem {
  ts: number;
  type: string;
  text: string;
}

export interface NetworkLogItem {
  ts: number;
  method: string;
  url: string;
  status?: number;
  failed?: boolean;
  failureText?: string;
}

export interface DialogRecord {
  ts: number;
  type: string;
  message: string;
  handled: 'accepted' | 'dismissed';
}

export interface DownloadRecord {
  ts: number;
  name: string;
  url: string;
  path?: string;
  bytes?: number;
  status: 'saved' | 'cancelled' | 'failed';
  reason?: string;
}

export interface ProfileRuntimeSession {
  profile: ResolvedBrowserProfile;
  browser?: Browser;
  context: BrowserContext;
  pagesById: Map<string, Page>;
  idByPage: WeakMap<Page, string>;
  activeTabId?: string;
  snapshotRevision: number;
  consoleByTab: Map<string, ConsoleLogItem[]>;
  networkByTab: Map<string, NetworkLogItem[]>;
  recentDialogs: DialogRecord[];
  recentDownloads: DownloadRecord[];
  activeDownloads: number;
  nextDialogPolicy?: { accept: boolean; promptText?: string };
  idleTimer?: ReturnType<typeof setTimeout>;
  closed: boolean;
}
