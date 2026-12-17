import { existsSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import type { Locator, Page } from 'playwright-core';
import { HostError } from '../../../shared/host';
import { parseBrowserElementRef, type ElementSensitivityProbe } from '../safety';
import { PROBE_TIMEOUT_MS } from './session-types';
import { withTimeout } from './timeout';

export function chromiumBinaryCandidates(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  if (platform === 'darwin') {
    return [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
    ];
  }
  if (platform === 'win32') {
    const pf = env.PROGRAMFILES ?? 'C:\\Program Files';
    const pf86 = env['PROGRAMFILES(X86)'] ?? 'C:\\Program Files (x86)';
    const local = env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local');
    return [
      join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      join(local, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      join(pf, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'),
    ];
  }
  return [
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/snap/bin/chromium',
    '/usr/bin/microsoft-edge',
    '/usr/bin/brave-browser',
  ];
}

export interface DetectLocalChromiumOptions {
  /** When true on macOS, prefer Playwright headless shell / Chrome for Testing over desktop `.app` Chrome. */
  headless?: boolean;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  pwCacheDir?: string;
  candidates?: readonly string[];
}

function defaultPlaywrightCacheDir(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): string {
  if (platform === 'darwin') return join(homedir(), 'Library', 'Caches', 'ms-playwright');
  if (platform === 'win32') {
    return join(env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'), 'ms-playwright');
  }
  return join(homedir(), '.cache', 'ms-playwright');
}

function findPlaywrightChromiumBinary(
  pwCache: string,
  platform: NodeJS.Platform,
  preferHeadlessShell: boolean,
): string | null {
  if (!existsSync(pwCache)) return null;
  try {
    const entries = readdirSync(pwCache).sort().reverse();
    if (preferHeadlessShell) {
      const headlessDirs = entries.filter((name) => name.startsWith('chromium_headless_shell-'));
      for (const dir of headlessDirs) {
        const candidates =
          platform === 'darwin'
            ? [
                join(pwCache, dir, 'chrome-headless-shell-mac-arm64', 'chrome-headless-shell'),
                join(pwCache, dir, 'chrome-headless-shell-mac-x64', 'chrome-headless-shell'),
                join(pwCache, dir, 'chrome-mac', 'headless_shell'),
              ]
            : platform === 'win32'
              ? [join(pwCache, dir, 'chrome-headless-shell-win64', 'chrome-headless-shell.exe')]
              : [join(pwCache, dir, 'chrome-headless-shell-linux64', 'chrome-headless-shell')];
        for (const bin of candidates) {
          if (existsSync(bin)) return bin;
        }
      }
    }

    const chromiumDirs = entries.filter((name) => name.startsWith('chromium-'));
    for (const dir of chromiumDirs) {
      const candidates =
        platform === 'darwin'
          ? [
              join(
                pwCache,
                dir,
                'chrome-mac-arm64',
                'Google Chrome for Testing.app',
                'Contents',
                'MacOS',
                'Google Chrome for Testing',
              ),
              join(
                pwCache,
                dir,
                'chrome-mac-x64',
                'Google Chrome for Testing.app',
                'Contents',
                'MacOS',
                'Google Chrome for Testing',
              ),
              join(pwCache, dir, 'chrome-mac', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'),
            ]
          : platform === 'win32'
            ? [join(pwCache, dir, 'chrome-win', 'chrome.exe')]
            : [join(pwCache, dir, 'chrome-linux', 'chrome')];
      for (const bin of candidates) {
        if (existsSync(bin)) return bin;
      }
    }
  } catch {
    // Ignore unreadable Playwright cache.
  }
  return null;
}

export function detectLocalChromiumBinary(options?: DetectLocalChromiumOptions): string | null {
  const platform = options?.platform ?? process.platform;
  const env = options?.env ?? process.env;
  const pwCache = options?.pwCacheDir ?? defaultPlaywrightCacheDir(platform, env);
  const preferHeadlessShell = options?.headless === true;

  // On macOS headless invocations, prefer Playwright's dedicated headless shell or
  // Chrome for Testing over user-installed `.app` bundles to avoid Dock bounces and profile lock races.
  if (platform === 'darwin' && preferHeadlessShell) {
    const pwHeadless = findPlaywrightChromiumBinary(pwCache, platform, true);
    if (pwHeadless) return pwHeadless;
  }

  const systemCandidates = options?.candidates ?? chromiumBinaryCandidates(platform, env);
  for (const candidate of systemCandidates) {
    if (existsSync(candidate)) return candidate;
  }

  return findPlaywrightChromiumBinary(pwCache, platform, preferHeadlessShell);
}

export async function loadPlaywrightChromium() {
  const mod = await import('playwright-core');
  const chromium =
    mod.chromium ?? (mod as unknown as { default?: { chromium?: typeof mod.chromium } }).default?.chromium;
  if (!chromium) throw new HostError('BROWSER_START_FAILED', { reason: 'playwright-core chromium export missing' });
  return chromium;
}

export function rewriteRefsWithRevision(yaml: string, revision: number): string {
  return yaml.replace(/\[ref=(e\d+)\]/g, `[ref=r${revision}:$1]`);
}

export function toPlaywrightAriaRef(rawRef: string, currentRevision: number): string {
  const parsed = parseBrowserElementRef(rawRef);
  if (!parsed) throw new HostError('BROWSER_REF_INVALID', { ref: rawRef });
  if (parsed.revision !== currentRevision) {
    throw new HostError('BROWSER_STALE_REF', { ref: rawRef, currentRevision });
  }
  return `e${parsed.index}`;
}

const PDF_PAPER_SIZES: Record<string, { w: number; h: number }> = {
  A4: { w: 8.27, h: 11.69 },
  Letter: { w: 8.5, h: 11 },
  Legal: { w: 8.5, h: 14 },
};

export function resolvePdfPaperSize(format: string): { w: number; h: number } {
  return Object.hasOwn(PDF_PAPER_SIZES, format) ? PDF_PAPER_SIZES[format]! : PDF_PAPER_SIZES.A4!;
}

export function sanitizeBrowserExportPdfName(rawFileName: string | undefined, fallbackId: string): string {
  const trimmed = rawFileName?.trim() ?? '';
  const rawName = trimmed ? basename(trimmed) : `browser-export-${fallbackId}.pdf`;
  return (
    (rawName.replace(/[^a-zA-Z0-9._\-\u4e00-\u9fff]/g, '_') || `browser-export-${fallbackId}`).replace(/\.pdf$/i, '') +
    '.pdf'
  );
}

/**
 * Pure string JS expression evaluated in Chromium to probe genuinely visible
 * password or payment form controls. Passing a string instead of a TS callback
 * guarantees transpilers such as `tsx`/esbuild never inject runtime helpers
 * (like `__name(...)`) that throw `ReferenceError` in the browser context.
 */
export const PROBE_VISIBLE_SENSITIVE_FORMS_EXPR = `(() => {
    var isVisibleNode = function (el, doc) {
      if (!el) return false;
      if (el.disabled) return false;
      if (el.closest && el.closest('[hidden], [inert], [aria-hidden="true"]')) return false;
      var win = doc.defaultView || window;
      var cur = el;
      while (cur && cur.nodeType === 1) {
        var st = win.getComputedStyle(cur);
        if (
          st.display === 'none' ||
          st.visibility === 'hidden' ||
          st.visibility === 'collapse' ||
          parseFloat(st.opacity || '1') <= 0
        ) {
          return false;
        }
        if (
          cur !== el &&
          (st.overflow === 'hidden' || st.overflow === 'clip' || st.overflowX === 'hidden' || st.overflowY === 'hidden')
        ) {
          var curRect = cur.getBoundingClientRect();
          if (curRect.width <= 1 || curRect.height <= 1) return false;
        }
        cur = cur.parentElement;
      }
      var rect = el.getBoundingClientRect();
      if (rect.width <= 1 || rect.height <= 1) return false;
      var docRight = rect.right + (win.scrollX || 0);
      var docBottom = rect.bottom + (win.scrollY || 0);
      if (docRight <= 0 || docBottom <= 0) return false;
      return true;
    };

    var docs = [document];
    var frames = document.querySelectorAll('iframe');
    for (var f = 0; f < frames.length; f++) {
      var frame = frames[f];
      if (!isVisibleNode(frame, document)) continue;
      try {
        if (frame.contentDocument) docs.push(frame.contentDocument);
      } catch (e) {
        // Cross-origin iframe; handled via hosted payment iframe src check below.
      }
    }

    var hasVisiblePasswordInput = false;
    var hasVisiblePaymentInput = false;
    var paymentNameRe = /\\b(?:card[-_]?number|credit[-_]?card|cvv|cvc|security[-_]?code|pan)\\b/i;
    var paymentIframeRe = /(?:js\\.stripe\\.com|checkout\\.stripe\\.com|paypal\\.com\\/checkout|checkout\\.adyen\\.com|pay\\.google\\.com|checkout\\.alipay\\.com)/i;

    for (var d = 0; d < docs.length; d++) {
      var doc = docs[d];
      if (!hasVisiblePasswordInput) {
        var pwds = doc.querySelectorAll('input[type="password"]');
        for (var p = 0; p < pwds.length; p++) {
          if (isVisibleNode(pwds[p], doc)) {
            hasVisiblePasswordInput = true;
            break;
          }
        }
      }
      if (!hasVisiblePaymentInput) {
        var inputs = doc.querySelectorAll('input');
        for (var i = 0; i < inputs.length; i++) {
          var input = inputs[i];
          var ac = (input.getAttribute('autocomplete') || '').toLowerCase();
          var nameOrId = (input.getAttribute('name') || '') + ' ' + (input.getAttribute('id') || '');
          if ((ac.indexOf('cc-') === 0 || paymentNameRe.test(nameOrId)) && isVisibleNode(input, doc)) {
            hasVisiblePaymentInput = true;
            break;
          }
        }
      }
      if (!hasVisiblePaymentInput) {
        var iframes = doc.querySelectorAll('iframe[src]');
        for (var k = 0; k < iframes.length; k++) {
          var iframe = iframes[k];
          var src = iframe.getAttribute('src') || '';
          if (paymentIframeRe.test(src) && isVisibleNode(iframe, doc)) {
            hasVisiblePaymentInput = true;
            break;
          }
        }
      }
    }
    return {
      hasVisiblePasswordInput: hasVisiblePasswordInput,
      hasVisiblePaymentInput: hasVisiblePaymentInput,
    };
  })()`;

/**
 * Probes the current page for genuinely visible password or payment form controls
 * (excluding hidden, inert, aria-hidden, zero-opacity, or offscreen SPA modals)
 * so neither login-wall detection nor payment-page guardrails fire on dormant DOM nodes.
 */
export async function probeVisibleSensitiveForms(
  page: Page,
  timeoutMs = PROBE_TIMEOUT_MS,
): Promise<{
  hasVisiblePasswordInput: boolean;
  hasVisiblePaymentInput: boolean;
}> {
  return withTimeout(
    page.evaluate<{ hasVisiblePasswordInput: boolean; hasVisiblePaymentInput: boolean }>(
      PROBE_VISIBLE_SENSITIVE_FORMS_EXPR,
    ),
    timeoutMs,
    'probeVisibleSensitiveForms',
  ).catch(() => ({ hasVisiblePasswordInput: false, hasVisiblePaymentInput: false }));
}

export async function probeElement(
  locator: Locator,
  pageUrl: string,
  timeoutMs = PROBE_TIMEOUT_MS,
): Promise<ElementSensitivityProbe> {
  try {
    const info = await withTimeout(
      locator.evaluate((el) => {
        const htmlEl = el as HTMLElement & { value?: string };
        return {
          tag: (el.tagName || '').toLowerCase(),
          type: (el.getAttribute('type') || '').toLowerCase(),
          role: (el.getAttribute('role') || '').toLowerCase(),
          autocomplete: (el.getAttribute('autocomplete') || '').toLowerCase(),
          name: el.getAttribute('name') || el.getAttribute('id') || '',
          label: (
            el.getAttribute('aria-label') ||
            htmlEl.innerText ||
            htmlEl.value ||
            el.getAttribute('placeholder') ||
            el.getAttribute('title') ||
            ''
          )
            .trim()
            .slice(0, 120),
          href: el.getAttribute('href') || '',
          hasDownload: el.hasAttribute('download'),
        };
      }),
      timeoutMs,
      'probeElement',
    );
    return { ...info, pageUrl };
  } catch {
    return { pageUrl };
  }
}
