import { basename } from 'node:path';
import type { Locator, Page } from 'playwright-core';
import { HostError, type Data } from '../../../shared/host';
import {
  classifyBrowserEvaluateSensitivity,
  classifyElementSensitivity,
  inspectNavigationUrl,
  parseBrowserElementRef,
  type ScriptedDocumentGuard,
  type SecretTaintTracker,
} from '../safety';
import type { BrowserActAction, BrowserInspection, BrowserRunContext, ResolvedBrowserProfile } from '../types';
import { probeElement, probeVisibleSensitiveForms } from './chromium-detect';
import { ACTION_TIMEOUT_MS, PROBE_TIMEOUT_MS, type ProfileRuntimeSession } from './session-types';
import { BrowserTimeoutError, withTimeoutAndSignal } from './timeout';

export interface BrowserSensitivityDeps {
  sessions: Map<string, ProfileRuntimeSession>;
  taint: SecretTaintTracker;
  scriptedGuard: ScriptedDocumentGuard;
  getSettings: () => { enabled: boolean; headless: boolean; allowLocalhost: boolean; allowedDomains: string[] };
  effectiveAllowlist: (profile: ResolvedBrowserProfile) => string[];
  currentNavGeneration: (tabId: string) => number;
  ensureSession: (profile: ResolvedBrowserProfile) => Promise<ProfileRuntimeSession>;
  resolvePage: (sess: ProfileRuntimeSession, requestedTabId?: string) => Promise<{ tabId: string; page: Page }>;
  resolveLocator: (
    sess: ProfileRuntimeSession,
    page: Page,
    input: Data,
  ) => Promise<{ locator: Locator; displayTarget: string }>;
  probeTimeoutMs?: number;
  onProbeInterrupted?: (profileKey: string, reason: 'timeout' | 'abort') => void;
}

export async function inspectBrowserToolSensitivity(
  deps: BrowserSensitivityDeps,
  toolName: string,
  input: Data,
  ctx: BrowserRunContext,
): Promise<BrowserInspection> {
  if (ctx.signal?.aborted) throw new HostError('RUN_CANCELLED');

  const settings = deps.getSettings();
  const allowlist = deps.effectiveAllowlist(ctx.profile);
  const quickProbeTimeoutMs = deps.probeTimeoutMs ?? PROBE_TIMEOUT_MS;
  const fullProbeTimeoutMs = deps.probeTimeoutMs ?? ACTION_TIMEOUT_MS;

  if (
    toolName === 'browser_open' ||
    toolName === 'browser_navigate' ||
    (toolName === 'browser_tabs' && input.action === 'new' && typeof input.url === 'string')
  ) {
    const rawUrl = String(input.url ?? '');
    const navResult = inspectNavigationUrl(rawUrl, {
      allowedDomains: allowlist,
      allowLocalhost: settings.allowLocalhost,
    });
    return { ...navResult, pageUrl: navResult.url };
  }

  if (toolName === 'browser_upload') {
    const paths = Array.isArray(input.paths) ? input.paths.map((p) => basename(String(p))) : [];
    let pageUrl: string | undefined;
    const existing = deps.sessions.get(ctx.profile.key);
    if (existing) {
      try {
        const { page } = await withTimeoutAndSignal(
          deps.resolvePage(existing, typeof input.tabId === 'string' ? input.tabId : undefined),
          { timeoutMs: quickProbeTimeoutMs, signal: ctx.signal, operation: 'inspect_upload_page' },
        );
        pageUrl = page.url();
      } catch (err) {
        if (err instanceof HostError && err.code === 'RUN_CANCELLED') throw err;
        // Best-effort page URL lookup for approval presentation.
      }
    }
    return {
      sensitive: false,
      requiresApproval: true,
      reason: 'BROWSER_FILE_UPLOAD',
      targetDescription: paths.length > 0 ? `Upload ${paths.join(', ')}` : 'Upload local files',
      ...(pageUrl ? { pageUrl } : {}),
    };
  }

  if (toolName === 'browser_fill_secret') {
    const vaultName = typeof input.vaultName === 'string' ? input.vaultName.trim() : '';
    let pageUrl: string | undefined;
    const existing = deps.sessions.get(ctx.profile.key);
    if (existing) {
      try {
        const { tabId, page } = await withTimeoutAndSignal(
          deps.resolvePage(existing, typeof input.tabId === 'string' ? input.tabId : undefined),
          { timeoutMs: quickProbeTimeoutMs, signal: ctx.signal, operation: 'inspect_fill_secret_page' },
        );
        pageUrl = page.url();
        if (deps.scriptedGuard.isScripted(tabId, deps.currentNavGeneration(tabId))) {
          return {
            sensitive: true,
            requiresApproval: false,
            hardBlockCode: 'BROWSER_SCRIPTED_PAGE_SECRET_BLOCKED',
            reason: 'BROWSER_SCRIPTED_PAGE_SECRET_BLOCKED',
            pageUrl,
            targetDescription: 'Reload page before injecting a Vault secret after page script evaluation',
          };
        }
      } catch (err) {
        if (err instanceof HostError && err.code === 'RUN_CANCELLED') throw err;
        // Best-effort page URL and scripted-document guard check.
      }
    }
    return {
      sensitive: true,
      requiresApproval: true,
      reason: 'VAULT_SECRET_FILL',
      targetDescription: vaultName ? `Vault secret "${vaultName}"` : 'Vault secret',
      ...(pageUrl ? { pageUrl } : {}),
    };
  }

  if (toolName === 'browser_run_script') {
    let pageUrl: string | undefined;
    const existing = deps.sessions.get(ctx.profile.key);
    if (existing) {
      try {
        const { tabId, page } = await withTimeoutAndSignal(
          deps.resolvePage(existing, typeof input.tabId === 'string' ? input.tabId : undefined),
          { timeoutMs: quickProbeTimeoutMs, signal: ctx.signal, operation: 'inspect_run_script_page' },
        );
        pageUrl = page.url();
        if (deps.taint.isTainted(tabId, pageUrl)) {
          return {
            sensitive: true,
            requiresApproval: false,
            hardBlockCode: 'BROWSER_SECRET_TAINT_BLOCKED',
            reason: 'BROWSER_SECRET_TAINT_BLOCKED',
            pageUrl,
            targetDescription: 'Browser script blocked on password-tainted page',
          };
        }
      } catch (err) {
        if (err instanceof HostError && err.code === 'RUN_CANCELLED') throw err;
        // Best-effort page URL lookup.
      }
    }
    return {
      sensitive: false,
      requiresApproval: true,
      reason: 'BROWSER_SCRIPT_REVIEW',
      targetDescription: 'Sandboxed browser script',
      ...(pageUrl ? { pageUrl } : {}),
    };
  }

  if (toolName === 'browser_evaluate') {
    const expr = String(input.expression ?? '');
    let pageContext: { url?: string; hasPasswordInput?: boolean; hasPaymentInput?: boolean; isTainted?: boolean } = {};
    const existing = deps.sessions.get(ctx.profile.key);
    if (existing) {
      try {
        const { tabId, page } = await withTimeoutAndSignal(
          deps.resolvePage(existing, typeof input.tabId === 'string' ? input.tabId : undefined),
          { timeoutMs: quickProbeTimeoutMs, signal: ctx.signal, operation: 'inspect_evaluate_page' },
        );
        const url = page.url();
        const isTainted = deps.taint.isTainted(tabId, url);
        if (isTainted) {
          pageContext = { url, isTainted: true };
        } else {
          const domFlags = await withTimeoutAndSignal(probeVisibleSensitiveForms(page, quickProbeTimeoutMs), {
            timeoutMs: quickProbeTimeoutMs,
            signal: ctx.signal,
            operation: 'inspect_evaluate_forms',
          });
          pageContext = {
            url,
            isTainted: false,
            hasPasswordInput: domFlags.hasVisiblePasswordInput,
            hasPaymentInput: domFlags.hasVisiblePaymentInput,
          };
        }
      } catch (err) {
        if (err instanceof HostError && err.code === 'RUN_CANCELLED') throw err;
        // Fall back to expression-only inspection if the tab is not ready.
      }
    }
    return classifyBrowserEvaluateSensitivity(expr, pageContext);
  }

  const action =
    toolName === 'browser_click'
      ? 'click'
      : toolName === 'browser_type'
        ? 'type'
        : toolName === 'browser_act'
          ? (String(input.action ?? '') as BrowserActAction)
          : undefined;

  if (!action) return { sensitive: false };
  if (action === 'scroll' || action === 'wait' || action === 'hover') {
    return { sensitive: false };
  }

  // Validate ref revision upfront before touching browser state (ensures stale refs fail fast).
  if (typeof input.ref === 'string' && input.ref.trim()) {
    const parsed = parseBrowserElementRef(input.ref);
    if (!parsed) throw new HostError('BROWSER_REF_INVALID', { ref: input.ref });
    const existing = deps.sessions.get(ctx.profile.key);
    const expectedRev = existing?.snapshotRevision ?? 0;
    if (parsed.revision !== expectedRev) {
      throw new HostError('BROWSER_STALE_REF', { ref: input.ref, currentRevision: expectedRev });
    }
  }

  try {
    return await withTimeoutAndSignal(
      (async (): Promise<BrowserInspection> => {
        const sess = await deps.ensureSession(ctx.profile);
        const { tabId, page } = await deps.resolvePage(sess, typeof input.tabId === 'string' ? input.tabId : undefined);
        if (action === 'press' && !input.ref && !input.selector) {
          return { sensitive: false };
        }
        const { locator } = await deps.resolveLocator(sess, page, input);
        const pageUrl = page.url();
        const probe = await probeElement(locator, pageUrl, quickProbeTimeoutMs);
        const verdict = classifyElementSensitivity(action, probe);
        if (verdict.reason === 'PASSWORD_FIELD') {
          deps.taint.mark(tabId, pageUrl);
        }
        return { ...verdict, pageUrl };
      })(),
      { timeoutMs: fullProbeTimeoutMs, signal: ctx.signal, operation: 'inspectBrowserToolSensitivity' },
    );
  } catch (err) {
    if (err instanceof HostError && err.code === 'RUN_CANCELLED') {
      deps.onProbeInterrupted?.(ctx.profile.key, 'abort');
      throw err;
    }
    if (err instanceof BrowserTimeoutError) {
      deps.onProbeInterrupted?.(ctx.profile.key, 'timeout');
      return { sensitive: false };
    }
    if (err instanceof HostError && (err.code === 'BROWSER_STALE_REF' || err.code === 'BROWSER_REF_INVALID')) {
      throw err;
    }
    return { sensitive: false };
  }
}
