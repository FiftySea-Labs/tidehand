import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DEFAULT_BROWSER_PROFILE_ID,
  type BrowserDockState,
  type BrowserProfileBinding,
  type BrowserSettingsState,
} from '../../shared/browser';
import { HostError, type Data, type Handlers, type Item, type ObjectRef, type Store } from '../../shared/host';
import { bool, optionalText, text } from '../domains/common';
import type { TrackProcess } from '../runtime/process-registry';
import { normalizeDockNavigationUrl, parseDockBoundsInput } from './electron-dock-math';
import { createElectronBrowserController } from './electron-views';
import {
  discoverHostCookieSources,
  importSingleSiteCookies,
  normalizeImportSite,
  parseCookiePayload,
  readHostChromiumSiteCookies,
} from './cookie-import';
import { BrowserLaneManager } from './lanes';
import {
  chromiumBinaryCandidates,
  createPlaywrightBrowserDriver,
  detectLocalChromiumBinary,
} from './playwright-driver';
import {
  createProfileRecord,
  deleteProfileRecord,
  ensureDefaultBrowserProfile,
  listBrowserProfileRecords,
  normalizeAllowedDomains,
  resolveExecutorBrowserProfile,
  resolveProfileByKey,
  toProfileSummary,
  updateProfileRecord,
} from './profiles';
import { isOAuthNavigationUrl, parseBrowserElementRef, validateBrowserUrl } from './safety';
import type { BrowserRunContext, BrowserSettingsRecord, BrowserWindowController } from './types';
import { STORE_TABLES } from '../../shared/store-tables';

const SETTINGS_TABLE = 'browser_settings';
const SETTINGS_ID = 'controlled-browser';

export interface CreateBuiltInBrowserOptions {
  /** Inject a custom controller in tests; defaults to auto-detected Electron `WebContentsView` controller. */
  windowController?: BrowserWindowController | null;
  onChange?: () => void;
}

/**
 * TideHand built-in browser service (F25).
 *
 * - On desktop Electron, uses native `WebContentsView` + per-profile loopback CDP relay
 *   + `playwright-core` (zero external Chromium download, enabled by default).
 * - In headless Node tests without Electron, automatically falls back to `playwright-core`
 *   persistent Chromium contexts while preserving the exact same Profile & F10 contracts.
 */
export function createBuiltInBrowser(
  store: Store,
  profileRoot: string,
  _track?: TrackProcess,
  options?: CreateBuiltInBrowserOptions,
) {
  let driver!: ReturnType<typeof createPlaywrightBrowserDriver>;
  let controller: BrowserWindowController | null = null;

  const lanes = new BrowserLaneManager({
    onTakeoverChanged: (profileKey, state) => {
      if (!state.active) {
        driver?.bumpRevision(profileKey);
      }
      controller?.notifyTakeoverState(profileKey, state);
      options?.onChange?.();
    },
  });

  controller =
    options?.windowController !== undefined
      ? options.windowController
      : createElectronBrowserController({
          onTakeoverToggle: (profileKey, active) => {
            lanes.setTakeover(profileKey, active, { by: 'user' });
          },
          onStateChanged: () => options?.onChange?.(),
        });

  function readSettings(): BrowserSettingsRecord {
    const stored = store.get<BrowserSettingsRecord>(SETTINGS_TABLE, SETTINGS_ID);
    if (stored) {
      return {
        ...stored,
        allowLocalhost: stored.allowLocalhost === true,
        allowedDomains: Array.isArray(stored.allowedDomains) ? stored.allowedDomains : [],
      };
    }
    // Built-in Electron browser is enabled out of the box on desktop; non-Electron tests
    // default to enabled too so Bots & Flows work without hidden double toggles.
    return {
      id: SETTINGS_ID,
      version: 0,
      enabled: true,
      headless: true,
      allowLocalhost: false,
      allowedDomains: [],
      updatedAt: 0,
    };
  }

  driver = createPlaywrightBrowserDriver({
    profileRoot,
    lanes,
    electronController: controller,
    getSettings: () => {
      const s = readSettings();
      return {
        enabled: s.enabled,
        headless: s.headless,
        allowLocalhost: s.allowLocalhost,
        allowedDomains: s.allowedDomains,
      };
    },
    onActivity: (profileKey) => {
      const rec =
        profileKey === DEFAULT_BROWSER_PROFILE_ID
          ? store.get<Item & { lastUsedAt?: number }>(STORE_TABLES.browser_profiles, DEFAULT_BROWSER_PROFILE_ID)
          : profileKey.startsWith('named:')
            ? store.get<Item & { lastUsedAt?: number }>(
                STORE_TABLES.browser_profiles,
                profileKey.slice('named:'.length),
              )
            : undefined;
      if (rec) {
        store.put(STORE_TABLES.browser_profiles, { ...rec, lastUsedAt: Date.now() });
      }
    },
  });

  function buildSettingsView(): BrowserSettingsState {
    const current = readSettings();
    const records = listBrowserProfileRecords(store);
    const profiles = records.map((rec) => {
      const key = rec.id === DEFAULT_BROWSER_PROFILE_ID ? DEFAULT_BROWSER_PROFILE_ID : `named:${rec.id}`;
      return toProfileSummary(store, rec, {
        openTabCount: controller?.listTabs(key).length ?? 0,
        running: driver.isProfileRunning(key),
        humanTakeover: lanes.getTakeover(key).active,
      });
    });

    return {
      id: current.id,
      version: current.version,
      enabled: current.enabled,
      headless: current.headless,
      allowLocalhost: current.allowLocalhost,
      allowedDomains: current.allowedDomains,
      engine: controller ? 'electron' : 'playwright_chromium',
      detectedBinary: controller ? 'TideHand Built-in Chromium (Electron)' : detectLocalChromiumBinary(),
      running: driver.isAnyRunning(),
      humanTakeover: lanes.isAnyTakeoverActive(),
      snapshotRevision: driver.getSnapshotRevision(),
      activeWindowProfileKey: controller?.activeWindowProfileKey() ?? null,
      profiles,
    };
  }

  function defaultContext(): BrowserRunContext {
    const def = ensureDefaultBrowserProfile(store);
    return {
      profile: {
        key: DEFAULT_BROWSER_PROFILE_ID,
        name: def.name,
        color: def.color,
        partition: def.partition,
        persistent: true,
        profileId: def.id,
        proxyUrl: def.proxyUrl,
        allowedDomains: def.allowedDomains ?? [],
      },
    };
  }

  function resolveTargetProfileFromInput(input: Data) {
    const profileKey = optionalText(input.profileKey ?? input.profileId ?? input.id, 'profileKey', 160);
    if (profileKey) {
      const found = resolveProfileByKey(store, profileKey);
      if (!found) throw new HostError('BROWSER_PROFILE_NOT_FOUND', { profileKey });
      return found;
    }
    if (input.executor && typeof input.executor === 'object' && !Array.isArray(input.executor)) {
      const rawExec = input.executor as Record<string, unknown>;
      if ((rawExec.kind === 'bot' || rawExec.kind === 'flow') && typeof rawExec.id === 'string') {
        const resolved = resolveExecutorBrowserProfile(store, { kind: rawExec.kind, id: rawExec.id });
        if (resolved) return resolved;
      }
    }
    return defaultContext().profile;
  }

  function unavailableDockState(): BrowserDockState {
    const def = defaultContext().profile;
    return {
      open: false,
      visible: false,
      hostMode: 'parked',
      profileKey: null,
      profileName: def.name,
      profileColor: def.color,
      activeTabId: null,
      url: '',
      title: '',
      loading: false,
      canGoBack: false,
      canGoForward: false,
      takeover: { active: false },
      tabs: [],
      detachedWindowOpen: false,
      available: false,
    };
  }

  function requireDockController(): BrowserWindowController {
    if (!controller?.attachDock) {
      throw new HostError('BROWSER_WINDOW_UNAVAILABLE', {
        reason: 'Embedded browser dock requires the TideHand desktop app.',
      });
    }
    return controller;
  }

  const handlers: Handlers = {
    'browser.settings': () => buildSettingsView(),

    'browser.saveSettings': async (input) => {
      const current = readSettings();
      const enabled = input.enabled === undefined ? current.enabled : bool(input.enabled, 'enabled');
      const headless = input.headless === undefined ? current.headless : bool(input.headless, 'headless');
      const allowLocalhost =
        input.allowLocalhost === undefined ? current.allowLocalhost : bool(input.allowLocalhost, 'allowLocalhost');
      const allowedDomains =
        input.allowedDomains === undefined ? current.allowedDomains : normalizeAllowedDomains(input.allowedDomains);

      store.put<BrowserSettingsRecord>(SETTINGS_TABLE, {
        ...current,
        enabled,
        headless,
        allowLocalhost,
        allowedDomains,
        version: current.version + 1,
        updatedAt: Date.now(),
      });
      if (!enabled || (!controller && headless !== current.headless)) {
        await driver.closeAll();
      }
      options?.onChange?.();
      return buildSettingsView();
    },

    'browser.setHumanTakeover': (input) => {
      const active = bool(input.active, 'active');
      const profileKey = optionalText(input.profileKey, 'profileKey', 160);
      const state = lanes.setTakeover(profileKey, active, { by: 'user' });
      return {
        humanTakeover: state.active,
        profileKey: profileKey ?? null,
        running: driver.isAnyRunning(),
        snapshotRevision: driver.getSnapshotRevision(),
      };
    },

    'browser.profiles.list': () => buildSettingsView().profiles,

    'browser.profiles.create': (input) => {
      const created = createProfileRecord(store, input);
      options?.onChange?.();
      return toProfileSummary(store, created, { openTabCount: 0, running: false, humanTakeover: false });
    },

    'browser.profiles.update': async (input) => {
      const updated = updateProfileRecord(store, input);
      const key = updated.id === DEFAULT_BROWSER_PROFILE_ID ? DEFAULT_BROWSER_PROFILE_ID : `named:${updated.id}`;
      // Reconnect next call if proxy settings changed.
      if (Object.hasOwn(input, 'proxyUrl')) {
        await driver.closeProfileSession(key);
      }
      options?.onChange?.();
      return toProfileSummary(store, updated, {
        openTabCount: controller?.listTabs(key).length ?? 0,
        running: driver.isProfileRunning(key),
        humanTakeover: lanes.getTakeover(key).active,
      });
    },

    'browser.profiles.delete': async (input) => {
      const { deleted, unboundCount } = deleteProfileRecord(store, input);
      const key = `named:${deleted.id}`;
      await driver.closeProfileSession(key);
      await controller?.destroyProfile(key);
      lanes.clearProfile(key);
      options?.onChange?.();
      return { id: deleted.id, deleted: true, unboundCount };
    },

    'browser.profiles.clearData': async (input) => {
      const profile = resolveTargetProfileFromInput(input);
      await driver.closeProfileSession(profile.key);
      await controller?.clearProfileStorage(profile);
      options?.onChange?.();
      return { cleared: true, profileKey: profile.key };
    },

    'browser.openWindow': async (input) => {
      const profile = resolveTargetProfileFromInput(input);
      const url = optionalText(input.url, 'url', 4096);
      if (url) validateBrowserUrl(url, []);
      if (!controller) {
        throw new HostError('BROWSER_WINDOW_UNAVAILABLE', {
          reason: 'Built-in browser window requires the TideHand desktop app.',
        });
      }
      if (!lanes.isBusy(profile.key)) {
        // Ensure idle CDP debuggers are detached when opening the built-in browser window
        // for manual browsing or account sign-in.
        controller.detachDebuggers?.(profile.key);
      }
      await controller.openWindow(profile, {
        ...(url ? { url } : {}),
        focus: true,
        takeover: lanes.getTakeover(profile.key),
      });
      return { opened: true, profileKey: profile.key, profileName: profile.name };
    },

    'browser.attachDock': async (input) => {
      const ctrl = requireDockController();
      const profile = resolveTargetProfileFromInput(input);
      const rawUrl = optionalText(input.url, 'url', 4096);
      const url = rawUrl ? normalizeDockNavigationUrl(rawUrl) : undefined;
      if (url) validateBrowserUrl(url, []);
      const bounds = parseDockBoundsInput(input.bounds);
      const visible = input.visible === undefined ? true : bool(input.visible, 'visible');
      if (!lanes.isBusy(profile.key)) {
        ctrl.detachDebuggers?.(profile.key);
      }
      return ctrl.attachDock!(profile, {
        ...(bounds ? { bounds } : {}),
        ...(url ? { url } : {}),
        visible,
        takeover: lanes.getTakeover(profile.key),
      });
    },

    'browser.updateDockBounds': (input) => {
      const bounds = parseDockBoundsInput(input.bounds ?? input);
      if (!bounds) throw new HostError('INVALID_FIELD', { field: 'bounds' });
      if (!controller?.updateDockBounds) return unavailableDockState();
      return controller.updateDockBounds(bounds);
    },

    'browser.setDockVisible': (input) => {
      const visible = bool(input.visible, 'visible');
      if (!controller?.setDockVisible) return unavailableDockState();
      return controller.setDockVisible(visible);
    },

    'browser.detachDock': async (input) => {
      const ctrl = requireDockController();
      const hasExplicitProfile = Boolean(input.profileKey || input.profileId || input.id || input.executor);
      const fallbackProfile = hasExplicitProfile ? resolveTargetProfileFromInput(input) : defaultContext().profile;
      return ctrl.detachDock!(fallbackProfile);
    },

    'browser.closeDock': () => {
      if (!controller?.closeDock) return unavailableDockState();
      return controller.closeDock();
    },

    'browser.captureDockSnapshot': async () => {
      if (!controller?.captureDockSnapshot) return { dataUrl: null };
      const dataUrl = await controller.captureDockSnapshot();
      return { dataUrl };
    },

    'browser.getDockState': () => {
      if (!controller?.getDockState) return unavailableDockState();
      return controller.getDockState(defaultContext().profile);
    },

    'browser.dockNavigate': (input) => {
      const ctrl = requireDockController();
      const action = optionalText(input.action, 'action', 32) ?? (input.url ? 'url' : '');
      if (!['url', 'back', 'forward', 'reload', 'newTab'].includes(action)) {
        throw new HostError('INVALID_FIELD', { field: 'action' });
      }
      const rawUrl = optionalText(input.url, 'url', 4096);
      const normalized = rawUrl ? normalizeDockNavigationUrl(rawUrl) : undefined;
      if (action === 'url') {
        if (!normalized) throw new HostError('INVALID_FIELD', { field: 'url' });
        validateBrowserUrl(normalized, []);
      }
      return ctrl.dockNavigate!(action as 'url' | 'back' | 'forward' | 'reload' | 'newTab', normalized);
    },

    'browser.dockSelectTab': (input) => {
      const ctrl = requireDockController();
      const tabId = text(input.tabId, 'tabId', 160);
      return ctrl.dockSelectTab!(tabId);
    },

    'browser.dockCloseTab': (input) => {
      const ctrl = requireDockController();
      const tabId = text(input.tabId, 'tabId', 160);
      return ctrl.dockCloseTab!(tabId);
    },

    'browser.dockSetTakeover': (input) => {
      const active = bool(input.active, 'active');
      const dockState = controller?.getDockState?.(defaultContext().profile);
      const profileKey = optionalText(input.profileKey, 'profileKey', 160) ?? dockState?.profileKey ?? undefined;
      lanes.setTakeover(profileKey, active, { by: 'user' });
      return controller?.getDockState ? controller.getDockState(defaultContext().profile) : unavailableDockState();
    },

    'browser.setExecutorProfile': (input) => {
      const rawExec = input.executor as Record<string, unknown> | undefined;
      if (!rawExec || (rawExec.kind !== 'bot' && rawExec.kind !== 'flow') || typeof rawExec.id !== 'string') {
        throw new HostError('INVALID_FIELD', { field: 'executor' });
      }
      const executor: ObjectRef = { kind: rawExec.kind, id: rawExec.id };
      const table = executor.kind === 'bot' ? 'bots' : 'flows';
      const entity = store.get<Item & { version: number; browserProfile?: BrowserProfileBinding }>(table, executor.id);
      if (!entity) throw new HostError(executor.kind === 'bot' ? 'BOT_NOT_FOUND' : 'FLOW_NOT_FOUND');

      const rawBinding = input.binding as Record<string, unknown> | undefined;
      if (!rawBinding || typeof rawBinding !== 'object') {
        throw new HostError('INVALID_FIELD', { field: 'binding' });
      }
      let nextBinding: BrowserProfileBinding;
      if (rawBinding.mode === 'default' || rawBinding.mode === 'own' || rawBinding.mode === 'disabled') {
        nextBinding = { mode: rawBinding.mode };
      } else if (rawBinding.mode === 'named') {
        const profileId = text(rawBinding.profileId, 'binding.profileId', 120);
        if (profileId !== DEFAULT_BROWSER_PROFILE_ID && !store.get(STORE_TABLES.browser_profiles, profileId)) {
          throw new HostError('BROWSER_PROFILE_NOT_FOUND', { profileId });
        }
        nextBinding = profileId === DEFAULT_BROWSER_PROFILE_ID ? { mode: 'default' } : { mode: 'named', profileId };
      } else {
        throw new HostError('INVALID_FIELD', { field: 'binding.mode' });
      }

      const saved = store.put(table, {
        ...entity,
        version: (entity.version ?? 0) + 1,
        browserProfile: nextBinding,
        updatedAt: Date.now(),
      });
      options?.onChange?.();
      return { executor, browserProfile: nextBinding, version: saved.version };
    },

    'browser.cookies.sources': () => ({
      sources: discoverHostCookieSources().map((s) => ({
        id: s.id,
        browser: s.browser,
        profileName: s.profileName,
      })),
    }),

    'browser.cookies.import': async (input) => {
      const profile = resolveTargetProfileFromInput(input);
      const rawSite = text(input.site, 'site', 255);
      const site = normalizeImportSite(rawSite);
      const sourceId = optionalText(input.sourceId, 'sourceId', 200);
      const payload = optionalText(input.payload, 'payload', 1_000_000);

      if (!sourceId && !payload) {
        throw new HostError('INVALID_FIELD', {
          field: 'payload',
          reason: 'Select a local browser profile or paste JSON / Netscape cookies.',
        });
      }

      let rawCookies;
      let initialSkipped: Record<string, number>;
      let sourceLabel: string;

      if (sourceId) {
        const found = discoverHostCookieSources().find((s) => s.id === sourceId);
        if (!found) {
          throw new HostError('BROWSER_COOKIE_READ_FAILED', { reason: 'Selected browser profile was not found.' });
        }
        const extracted = await readHostChromiumSiteCookies(found, site);
        rawCookies = extracted.cookies;
        initialSkipped = extracted.skipped;
        sourceLabel = `${found.browser} (${found.profileName})`;
      } else {
        const parsed = parseCookiePayload(payload ?? '');
        rawCookies = parsed.cookies;
        initialSkipped = parsed.skipped;
        sourceLabel = 'pasted-cookies';
      }

      const summary = await importSingleSiteCookies({
        site,
        sourceLabel,
        rawCookies,
        initialSkipped,
        sink: {
          writeCookies: (cookies) => driver.writeProfileCookies(profile, cookies),
        },
      });
      options?.onChange?.();
      return {
        ...summary,
        profileKey: profile.key,
        profileName: profile.name,
      };
    },
  };

  return {
    handlers,
    isEnabled: () => readSettings().enabled,
    settingsView: buildSettingsView,
    setDockHostWindow: (win: Electron.BrowserWindow | null) => {
      controller?.setDockHostWindow?.(win);
    },
    closeDock: (opts?: { includeDetached?: boolean }) => {
      controller?.closeDock?.(opts);
    },
    inspectSensitivity: (toolName: string, input: Data, ctx?: BrowserRunContext) =>
      driver.inspectSensitivity(toolName, input, ctx ?? defaultContext()),
    executeTool: (toolName: string, input: Data, ctx?: BrowserRunContext) =>
      driver.executeTool(toolName, input, ctx ?? defaultContext()),
    async close() {
      await driver.closeAll();
      await controller?.close();
    },
  };
}

export function defaultBrowserProfileRoot(): string {
  return join(tmpdir(), 'tidehand-browser');
}

export {
  chromiumBinaryCandidates,
  detectLocalChromiumBinary,
  isOAuthNavigationUrl,
  parseBrowserElementRef,
  validateBrowserUrl,
};
export {
  BROWSER_ACT_SPEC,
  BROWSER_CONSOLE_NETWORK_SPEC,
  BROWSER_DIALOG_SPEC,
  BROWSER_EVALUATE_SPEC,
  BROWSER_EXPORT_PDF_SPEC,
  BROWSER_FILL_SECRET_SPEC,
  BROWSER_HANDOFF_SPEC,
  BROWSER_OPEN_SPEC,
  BROWSER_READ_SPEC,
  BROWSER_RUN_SCRIPT_SPEC,
  BROWSER_SCREENSHOT_SPEC,
  BROWSER_SNAPSHOT_SPEC,
  BROWSER_TABS_SPEC,
  BROWSER_UPLOAD_SPEC,
  BUILTIN_BROWSER_SPECS,
  BUILTIN_BROWSER_TOOL_NAMES,
  isAnyBrowserToolName,
  LEGACY_BROWSER_TOOL_NAMES,
} from './browser-tools';
export {
  discoverHostCookieSources,
  importSingleSiteCookies,
  normalizeImportSite,
  parseCookiePayload,
} from './cookie-import';
export {
  BrowserHintRequests,
  browserClientHints,
  browserHighEntropyClientHints,
  browserRequestUserAgent,
  buildBrowserRequestHeaders,
  buildSessionUserAgent,
  computeLinuxLanguageEnv,
  expandPreferredLanguageCodes,
  sessionBrowserUserAgent,
  validLanguageTags,
} from './identity';
export { evaluatePopupRequest, selectNextActiveTabAfterClose } from './popup-policy';
export { resolveExecutorBrowserProfile, resolveRunBrowserProfile } from './profiles';
export type { BrowserRunContext, BrowserWindowController, ResolvedBrowserProfile } from './types';
