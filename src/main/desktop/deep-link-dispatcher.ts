/**
 * Main-process coordinator for pending deep-link payloads (navigation, pairing,
 * prefill-only `ask`, project file navigation, and `mcp/install` review) with
 * Desktop App Lock deferral.
 */

import type { McpInstallLinkResult } from '../../shared/mcp-install-link';
import { parseTideHandDeepLink } from './deep-link';

export interface AskPrefillPayload {
  prompt?: string;
  botId?: string;
  projectId?: string;
}

export interface PendingRendererDeepLinkPayload {
  navigate?: string;
  pairUri?: string;
  askPrefill?: AskPrefillPayload;
  mcpInstall?: McpInstallLinkResult;
}

export interface DeepLinkDispatcherDeps {
  isAppReady: () => boolean;
  isAppLocked: () => boolean;
  ensureAndFocusMainWindow: () => void;
  openMiniDockWithAsk: (prompt?: string, botId?: string) => void;
  selectRemoteHost: (hostId: string) => void;
  hasRemoteHost: (hostId: string) => boolean;
  notifyRenderer: () => void;
}

export function createDeepLinkDispatcher(deps: DeepLinkDispatcherDeps) {
  let pendingNavigation: string | undefined;
  let pendingPairUri: string | undefined;
  let pendingHostSelectId: string | undefined;
  let pendingAskPrefill: AskPrefillPayload | undefined;
  let pendingMiniDockAsk: { prompt?: string; botId?: string } | undefined;
  let pendingMcpInstall: McpInstallLinkResult | undefined;

  function clearAllPendingIntents() {
    pendingNavigation = undefined;
    pendingPairUri = undefined;
    pendingHostSelectId = undefined;
    pendingAskPrefill = undefined;
    pendingMiniDockAsk = undefined;
    pendingMcpInstall = undefined;
  }

  function ensureLocalHostScope() {
    if (deps.isAppLocked()) {
      pendingHostSelectId = 'local';
    } else {
      deps.selectRemoteHost('local');
    }
  }

  function setNavigation(path: string) {
    pendingNavigation = path;
    if (deps.isAppReady()) deps.ensureAndFocusMainWindow();
    deps.notifyRenderer();
  }

  function openDeepLink(rawUrl: string): boolean {
    const link = parseTideHandDeepLink(rawUrl);
    if (!link) return false;

    // Clear mutually exclusive pending deep-link intents so overwriting while locked
    // never fires stale pairing, prefill, host-switch, or MCP install payloads together.
    clearAllPendingIntents();

    if (link.kind === 'pair') {
      pendingPairUri = link.uri;
      if (deps.isAppReady()) deps.ensureAndFocusMainWindow();
      deps.notifyRenderer();
      return true;
    }

    if (link.kind === 'host_navigate') {
      if (deps.hasRemoteHost(link.hostId)) {
        if (deps.isAppLocked()) {
          pendingHostSelectId = link.hostId;
        } else {
          deps.selectRemoteHost(link.hostId);
        }
      }
      setNavigation(link.path);
      return true;
    }

    if (link.kind === 'project') {
      ensureLocalHostScope();
      const targetPath = link.filePath
        ? `projects/${link.projectId}?file=${encodeURIComponent(link.filePath)}`
        : `projects/${link.projectId}`;
      setNavigation(targetPath);
      return true;
    }

    if (link.kind === 'ask') {
      if (link.projectId) {
        ensureLocalHostScope();
        pendingAskPrefill = {
          ...(link.prompt !== undefined ? { prompt: link.prompt } : {}),
          projectId: link.projectId,
        };
        setNavigation(`projects/${link.projectId}`);
        return true;
      }
      if (link.botId) {
        ensureLocalHostScope();
        pendingAskPrefill = {
          ...(link.prompt !== undefined ? { prompt: link.prompt } : {}),
          botId: link.botId,
        };
        setNavigation(`bots/${link.botId}`);
        return true;
      }
      if (deps.isAppLocked() || !deps.isAppReady()) {
        pendingMiniDockAsk = { ...(link.prompt !== undefined ? { prompt: link.prompt } : {}) };
        if (deps.isAppReady()) deps.ensureAndFocusMainWindow();
        return true;
      }
      deps.openMiniDockWithAsk(link.prompt);
      return true;
    }

    if (link.kind === 'mcp_install') {
      ensureLocalHostScope();
      pendingMcpInstall = link.request;
      setNavigation('settings/mcp');
      return true;
    }

    setNavigation(link.path);
    return true;
  }

  function onUnlocked() {
    if (pendingHostSelectId) {
      const hostId = pendingHostSelectId;
      pendingHostSelectId = undefined;
      deps.selectRemoteHost(hostId);
    }
    if (pendingMiniDockAsk) {
      const ask = pendingMiniDockAsk;
      pendingMiniDockAsk = undefined;
      deps.openMiniDockWithAsk(ask.prompt, ask.botId);
    }
    if (hasPendingRendererPayload()) {
      deps.notifyRenderer();
    }
  }

  function hasPendingRendererPayload(): boolean {
    return Boolean(pendingNavigation || pendingPairUri || pendingAskPrefill || pendingMcpInstall);
  }

  function peekRendererPayload(): PendingRendererDeepLinkPayload {
    return {
      ...(pendingNavigation ? { navigate: pendingNavigation } : {}),
      ...(pendingPairUri ? { pairUri: pendingPairUri } : {}),
      ...(pendingAskPrefill ? { askPrefill: pendingAskPrefill } : {}),
      ...(pendingMcpInstall ? { mcpInstall: pendingMcpInstall } : {}),
    };
  }

  function clearRendererPayload(): void {
    pendingNavigation = undefined;
    pendingPairUri = undefined;
    pendingAskPrefill = undefined;
    pendingMcpInstall = undefined;
  }

  function flushPendingMiniDockAsk(): void {
    if (deps.isAppLocked() || !deps.isAppReady() || !pendingMiniDockAsk) return;
    const ask = pendingMiniDockAsk;
    pendingMiniDockAsk = undefined;
    deps.openMiniDockWithAsk(ask.prompt, ask.botId);
  }

  return {
    openDeepLink,
    openPath: setNavigation,
    onUnlocked,
    flushPendingMiniDockAsk,
    hasPendingRendererPayload,
    peekRendererPayload,
    clearRendererPayload,
  };
}
