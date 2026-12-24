/**
 * Reactive renderer intake queue for main-process deep-link payloads:
 * - Prefill-only `tidehand://ask` prompts targeting a BOT or Project (NEVER auto-sends).
 * - Strict fail-closed `tidehand://mcp/install` review results routed to Settings -> MCP.
 */

import { createSignal } from 'solid-js';
import { isMcpInstallLinkResult, type McpInstallLinkResult } from '../../shared/mcp-install-link';
import { stageBotDraft } from '../shared/execution/run-detail/run-detail-utils';

const PENDING_PROJECT_DRAFT_PREFIX = 'tidehand:pending-project-draft:';

const [projectDraftVersion, setProjectDraftVersion] = createSignal(0);
const [pendingMcpInstall, setPendingMcpInstallSignal] = createSignal<McpInstallLinkResult | undefined>();

export function useProjectDraftVersion() {
  return projectDraftVersion;
}

/**
 * Stages a prefill-only composer draft for a target Project scoped to a host (default `'local'`, never auto-sends).
 */
export function stageProjectDraft(projectId: string, text: string, hostScope = 'local'): void {
  if (!projectId || !text.trim() || typeof sessionStorage === 'undefined') return;
  const scope = hostScope.trim() || 'local';
  try {
    sessionStorage.setItem(`${PENDING_PROJECT_DRAFT_PREFIX}${scope}:${projectId}`, text);
  } catch {
    // Ignore storage quota or private browsing errors.
  }
  setProjectDraftVersion((v) => v + 1);
}

/**
 * Consumes and clears any staged composer draft for the given Project and host scope.
 */
export function consumeProjectDraft(projectId: string, hostScope = 'local'): string | undefined {
  if (!projectId || typeof sessionStorage === 'undefined') return undefined;
  const scope = hostScope.trim() || 'local';
  const key = `${PENDING_PROJECT_DRAFT_PREFIX}${scope}:${projectId}`;
  try {
    const value = sessionStorage.getItem(key);
    if (!value) return undefined;
    sessionStorage.removeItem(key);
    return value;
  } catch {
    return undefined;
  }
}

export function usePendingMcpInstall() {
  return pendingMcpInstall;
}

export function setPendingMcpInstall(result: McpInstallLinkResult | undefined): void {
  setPendingMcpInstallSignal(result);
}

export function consumePendingMcpInstall(): McpInstallLinkResult | undefined {
  const current = pendingMcpInstall();
  if (current) setPendingMcpInstallSignal(undefined);
  return current;
}

/**
 * Processes deep-link sidecar fields (`askPrefill`, `mcpInstall`) received over `tidehand:changed`.
 */
export function handleRendererDeepLinkEvent(event: {
  askPrefill?: { prompt?: string; botId?: string; projectId?: string };
  mcpInstall?: McpInstallLinkResult;
}): void {
  if (event.askPrefill && typeof event.askPrefill === 'object') {
    const { prompt, botId, projectId } = event.askPrefill;
    if (typeof prompt === 'string' && prompt.trim()) {
      if (typeof projectId === 'string' && projectId.trim()) {
        stageProjectDraft(projectId.trim(), prompt, 'local');
      } else if (typeof botId === 'string' && botId.trim()) {
        stageBotDraft(botId.trim(), prompt, 'local');
      }
    }
  }
  if (event.mcpInstall !== undefined && isMcpInstallLinkResult(event.mcpInstall)) {
    setPendingMcpInstallSignal(event.mcpInstall);
  }
}
