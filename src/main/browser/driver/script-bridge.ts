import type { Locator, Page } from 'playwright-core';
import { HostError, type Data } from '../../../shared/host';
import {
  classifyElementSensitivity,
  inspectNavigationUrl,
  parseBrowserElementRef,
  type SecretTaintTracker,
} from '../safety';
import { runSandboxedBrowserScript } from '../script-runner';
import type { BrowserRunContext, ResolvedBrowserProfile } from '../types';
import { probeElement } from './chromium-detect';
import { ACTION_TIMEOUT_MS, EVAL_TIMEOUT_MS, NAV_TIMEOUT_MS, type ProfileRuntimeSession } from './session-types';
import { withTimeout } from './timeout';

export interface BrowserScriptBridgeDeps {
  taint: SecretTaintTracker;
  getSettings: () => { enabled: boolean; headless: boolean; allowLocalhost: boolean; allowedDomains: string[] };
  effectiveAllowlist: (profile: ResolvedBrowserProfile) => string[];
  resolvePage: (sess: ProfileRuntimeSession, requestedTabId?: string) => Promise<{ tabId: string; page: Page }>;
  resolveLocator: (
    sess: ProfileRuntimeSession,
    page: Page,
    input: Data,
  ) => Promise<{ locator: Locator; displayTarget: string }>;
  advanceSessionRevision: (sess: ProfileRuntimeSession) => number;
}

export async function executeBrowserRunScript(
  deps: BrowserScriptBridgeDeps,
  sess: ProfileRuntimeSession,
  input: Data,
  ctx: BrowserRunContext,
): Promise<Data> {
  const { tabId, page } = await deps.resolvePage(sess, typeof input.tabId === 'string' ? input.tabId : undefined);
  const currentUrl = page.url();
  if (deps.taint.isTainted(tabId, currentUrl)) {
    throw new HostError('BROWSER_SECRET_TAINT_BLOCKED', {
      url: currentUrl,
      reason:
        'Browser scripts are blocked on this page after a password or Vault secret interaction until navigation leaves this page or the 15-minute protection window expires.',
    });
  }
  const scriptCode = typeof input.script === 'string' ? input.script : '';
  const timeoutMs = typeof input.timeoutMs === 'number' ? input.timeoutMs : undefined;
  const allowlist = deps.effectiveAllowlist(ctx.profile);
  const allowLocalhost = deps.getSettings().allowLocalhost;

  const targetInput = (refOrSelector: string): Data =>
    parseBrowserElementRef(refOrSelector) ? { ref: refOrSelector } : { selector: refOrSelector };

  const runRes = await runSandboxedBrowserScript(
    scriptCode,
    {
      goto: async (url: string) => {
        const check = inspectNavigationUrl(url, { allowedDomains: allowlist, allowLocalhost });
        if (check.sensitive || check.requiresApproval) {
          throw new HostError('BROWSER_SCRIPT_SENSITIVE_ACTION_BLOCKED', {
            action: 'goto',
            reason: check.reason ?? 'NAVIGATION_REQUIRES_APPROVAL',
          });
        }
        const rev = deps.advanceSessionRevision(sess);
        await page.goto(check.url, { waitUntil: 'domcontentloaded', timeout: NAV_TIMEOUT_MS });
        return { url: page.url(), title: await page.title().catch(() => ''), revision: rev };
      },
      snapshot: async (opts) => {
        const rev = deps.advanceSessionRevision(sess);
        const maxChars = typeof opts?.maxChars === 'number' ? Math.min(12_000, opts.maxChars) : 8_000;
        const domInfo = await withTimeout(
          page.evaluate((revNum: number) => {
            const rawText = (document.body?.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 6_000);
            const nodes = Array.from(
              document.querySelectorAll(
                'a, button, input, textarea, select, [role="button"], [role="link"], [role="textbox"]',
              ),
            ).slice(0, 60);
            const elements = nodes.map((el, idx) => {
              const ref = `r${revNum}:e${idx + 1}`;
              el.setAttribute('data-tidehand-ref', ref);
              const tag = el.tagName.toLowerCase();
              const type = (el.getAttribute('type') || '').toLowerCase();
              const isSecret =
                type === 'password' || (el.getAttribute('autocomplete') || '').toLowerCase().includes('password');
              return {
                ref,
                tag,
                type: type || undefined,
                label: (el.textContent || el.getAttribute('aria-label') || el.getAttribute('placeholder') || '')
                  .trim()
                  .slice(0, 80),
                value: isSecret
                  ? '[REDACTED]'
                  : 'value' in el
                    ? String((el as HTMLInputElement).value || '').slice(0, 80)
                    : undefined,
              };
            });
            return { url: location.href, title: document.title, text: rawText, elements };
          }, rev),
          EVAL_TIMEOUT_MS,
          'browser_script_snapshot',
        );
        return {
          revision: rev,
          url: domInfo.url,
          title: domInfo.title,
          text: domInfo.text.slice(0, maxChars),
          elements: domInfo.elements,
        };
      },
      read: async (opts) => {
        const offset = typeof opts?.offset === 'number' ? opts.offset : 0;
        const maxChars = typeof opts?.maxChars === 'number' ? Math.min(16_000, opts.maxChars) : 8_000;
        const extracted = await withTimeout(
          page.evaluate(() => {
            const root = document.querySelector('main, article, [role="main"]') ?? document.body;
            const text = ((root as HTMLElement | null)?.innerText || root?.textContent || '')
              .replace(/\n{3,}/g, '\n\n')
              .trim();
            return { url: location.href, title: document.title, text };
          }),
          EVAL_TIMEOUT_MS,
          'browser_script_read',
        );
        const end = Math.min(offset + maxChars, extracted.text.length);
        return {
          url: extracted.url,
          title: extracted.title,
          content: extracted.text.slice(offset, end),
          offset,
          totalChars: extracted.text.length,
          hasMore: end < extracted.text.length,
        };
      },
      click: async (refOrSelector: string) => {
        const { locator } = await deps.resolveLocator(sess, page, targetInput(refOrSelector));
        const probe = await probeElement(locator, page.url());
        const verdict = classifyElementSensitivity('click', probe);
        if (verdict.sensitive || verdict.requiresApproval) {
          throw new HostError('BROWSER_SCRIPT_SENSITIVE_ACTION_BLOCKED', {
            action: 'click',
            reason: verdict.reason ?? 'SENSITIVE_ELEMENT',
          });
        }
        await locator.click({ timeout: ACTION_TIMEOUT_MS });
        await page.waitForTimeout(100);
        return { ok: true, url: page.url(), title: await page.title().catch(() => '') };
      },
      fill: async (refOrSelector: string, value: string) => {
        const { locator } = await deps.resolveLocator(sess, page, targetInput(refOrSelector));
        const probe = await probeElement(locator, page.url());
        const verdict = classifyElementSensitivity('fill', probe);
        if (verdict.sensitive || verdict.requiresApproval) {
          throw new HostError('BROWSER_SCRIPT_SENSITIVE_ACTION_BLOCKED', {
            action: 'fill',
            reason: verdict.reason ?? 'SENSITIVE_ELEMENT',
          });
        }
        await locator.fill(value, { timeout: ACTION_TIMEOUT_MS });
        await page.waitForTimeout(80);
        return { ok: true, url: page.url() };
      },
      press: async (key: string) => {
        await page.keyboard.press(key);
        await page.waitForTimeout(100);
        return { ok: true, key, url: page.url() };
      },
      scroll: async (direction = 'down', amount = 700) => {
        await withTimeout(
          page.evaluate(
            ({ d, amt }) => {
              if (d === 'top') window.scrollTo(0, 0);
              else if (d === 'bottom') window.scrollTo(0, document.body.scrollHeight);
              else window.scrollBy(0, d === 'up' ? -amt : amt);
            },
            { d: direction, amt: amount },
          ),
          EVAL_TIMEOUT_MS,
          'browser_script_scroll',
        );
        await page.waitForTimeout(100);
        return { ok: true, direction };
      },
      wait: async (ms: number) => {
        await page.waitForTimeout(ms);
        return { ok: true, waitedMs: ms };
      },
      url: async () => page.url(),
      title: async () => page.title().catch(() => ''),
    },
    { timeoutMs, signal: ctx.signal },
  );

  return {
    tabId,
    url: page.url(),
    title: await page.title().catch(() => ''),
    stepsUsed: runRes.stepsUsed,
    logs: runRes.logs,
    result: runRes.result,
    ...(runRes.truncated ? { truncated: true } : {}),
  };
}
