import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { BrowserContext, Locator, Page } from 'playwright-core';
import { HostError, type Data } from '../../../shared/host';
import { id } from '../../domains/common';
import { getActiveImageEncoder } from '../../platform/image-encoder';
import {
  describeBrowserActionError,
  ensureBackgroundFocusEmulation,
  normalizeBrowserKey,
  waitTwoAnimationFrames,
  type FocusEmulationSessionMap,
} from '../background-input';
import { detectPageSignals, inspectNavigationUrl, type SecretTaintTracker } from '../safety';
import type { BrowserActAction, BrowserRunContext, ResolvedBrowserProfile } from '../types';
import {
  probeElement,
  probeVisibleSensitiveForms,
  resolvePdfPaperSize,
  rewriteRefsWithRevision,
  sanitizeBrowserExportPdfName,
} from './chromium-detect';
import {
  ACTION_TIMEOUT_MS,
  EVAL_TIMEOUT_MS,
  MAX_SNAPSHOT_CHARS,
  NAV_TIMEOUT_MS,
  PDF_TIMEOUT_MS,
  SCREENSHOT_FALLBACK_TIMEOUT_MS,
  type ProfileRuntimeSession,
} from './session-types';
import { BrowserTimeoutError, isBrowserTimeoutError, withTimeout } from './timeout';

export interface BrowserPageToolsDeps {
  profileRoot: string;
  focusEmulatedPages: FocusEmulationSessionMap;
  taint: SecretTaintTracker;
  effectiveAllowlist: (profile: ResolvedBrowserProfile) => string[];
  trackPage: (sess: ProfileRuntimeSession, page: Page) => string;
  resolvePage: (sess: ProfileRuntimeSession, requestedTabId?: string) => Promise<{ tabId: string; page: Page }>;
  resolveLocator: (
    sess: ProfileRuntimeSession,
    page: Page,
    input: Data,
  ) => Promise<{ locator: Locator; displayTarget: string }>;
  advanceSessionRevision: (sess: ProfileRuntimeSession) => number;
}

export async function executeBrowserSnapshot(
  deps: BrowserPageToolsDeps,
  sess: ProfileRuntimeSession,
  input: Data,
  ctx: BrowserRunContext,
): Promise<Data> {
  const { tabId, page } = await deps.resolvePage(sess, typeof input.tabId === 'string' ? input.tabId : undefined);
  const rev = deps.advanceSessionRevision(sess);
  const maxChars = typeof input.maxChars === 'number' ? Math.min(MAX_SNAPSHOT_CHARS, input.maxChars) : 16_000;

  // Capture Playwright's native AI ARIA snapshot (crosses shadow DOM and iframes cleanly).
  let aiTree = '';
  try {
    const maybePageAria = page as Page & {
      ariaSnapshot?: (opts?: { mode?: string }) => Promise<string>;
      _snapshotForAI?: () => Promise<{ full?: string } | string>;
    };
    if (typeof maybePageAria.ariaSnapshot === 'function') {
      const rawAria = await maybePageAria.ariaSnapshot({ mode: 'ai' });
      aiTree = rewriteRefsWithRevision(rawAria, rev);
    } else if (typeof maybePageAria._snapshotForAI === 'function') {
      const rawRes = await maybePageAria._snapshotForAI();
      const rawAria = typeof rawRes === 'string' ? rawRes : (rawRes?.full ?? '');
      aiTree = rewriteRefsWithRevision(rawAria, rev);
    } else {
      aiTree = await page.locator(':root').ariaSnapshot();
    }
  } catch {
    try {
      aiTree = await page.locator(':root').ariaSnapshot();
    } catch {
      aiTree = '';
    }
  }

  // Collect bounded redacted text, password redaction check, and legacy selector list.
  let domInfo: {
    url: string;
    title: string;
    text: string;
    elements: Array<{
      ref: string;
      role: string;
      tag: string;
      type: string | undefined;
      selector: string;
      label: string;
      value: string | undefined;
    }>;
    pwdValues: string[];
  };
  try {
    domInfo = await withTimeout(
      page.evaluate((revNum: number) => {
        const rawText = (document.body?.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 10_000);
        const pwdValues: string[] = [];
        const nodes = Array.from(
          document.querySelectorAll(
            'a, button, input, textarea, select, [role="button"], [role="link"], [role="textbox"], [contenteditable="true"]',
          ),
        ).slice(0, 80);
        const elements = nodes.map((el, idx) => {
          const ref = `r${revNum}:e${idx + 1}`;
          el.setAttribute('data-tidehand-ref', ref);
          const tag = el.tagName.toLowerCase();
          const role =
            el.getAttribute('role') ||
            (tag === 'a' ? 'link' : tag === 'button' ? 'button' : tag === 'select' ? 'combobox' : 'textbox');
          const type = (el.getAttribute('type') || '').toLowerCase();
          const ac = (el.getAttribute('autocomplete') || '').toLowerCase();
          const isSecret = type === 'password' || ac.startsWith('cc-') || ac.includes('password');
          const idAttr = el.getAttribute('id');
          const nameAttr = el.getAttribute('name');
          const selector = idAttr
            ? `#${CSS.escape(idAttr)}`
            : nameAttr
              ? `${tag}[name=${JSON.stringify(nameAttr)}]`
              : `[data-tidehand-ref="${ref}"]`;
          const rawVal = 'value' in el ? String((el as HTMLInputElement).value || '') : undefined;
          if (isSecret && rawVal && rawVal.length >= 2) pwdValues.push(rawVal);
          return {
            ref,
            role,
            tag,
            type: type || undefined,
            selector,
            label: (el.textContent || el.getAttribute('aria-label') || el.getAttribute('placeholder') || '')
              .trim()
              .slice(0, 120),
            value: isSecret ? '[REDACTED]' : rawVal?.slice(0, 120),
          };
        });
        return {
          url: location.href,
          title: document.title,
          text: rawText,
          elements,
          pwdValues,
        };
      }, rev),
      EVAL_TIMEOUT_MS,
      'browser_snapshot',
    );
  } catch (err) {
    if (err instanceof BrowserTimeoutError) {
      throw new HostError('BROWSER_ACTION_FAILED', {
        action: 'snapshot',
        reason: err.message,
        timedOut: true,
        timeoutMs: err.timeoutMs,
      });
    }
    throw err;
  }

  // Guarantee password values never leak into ARIA tree text either.
  let safeTree = aiTree;
  for (const secretVal of domInfo.pwdValues) {
    if (secretVal) safeTree = safeTree.split(secretVal).join('[REDACTED]');
  }
  const truncated = safeTree.length > maxChars;
  if (truncated) safeTree = safeTree.slice(0, maxChars);

  const visibleForms = await probeVisibleSensitiveForms(page);
  const signals = detectPageSignals({
    url: domInfo.url,
    title: domInfo.title,
    text: domInfo.text,
    hasPasswordInput: visibleForms.hasVisiblePasswordInput,
  });

  return {
    revision: rev,
    tabId,
    profileName: ctx.profile.name,
    url: domInfo.url,
    title: domInfo.title,
    tree: safeTree,
    truncated,
    text: domInfo.text,
    elements: domInfo.elements,
    ...(Object.keys(signals).length > 0 ? { signals } : {}),
  };
}

export async function executeBrowserInteraction(
  deps: BrowserPageToolsDeps,
  sess: ProfileRuntimeSession,
  toolName: string,
  input: Data,
): Promise<Data> {
  const action: BrowserActAction =
    toolName === 'browser_click'
      ? 'click'
      : toolName === 'browser_type'
        ? 'type'
        : (String(input.action ?? '') as BrowserActAction);
  const { tabId, page } = await deps.resolvePage(sess, typeof input.tabId === 'string' ? input.tabId : undefined);

  if (action === 'scroll') {
    await ensureBackgroundFocusEmulation(page, deps.focusEmulatedPages);
    const dir = typeof input.direction === 'string' ? input.direction : 'down';
    const amount = typeof input.amount === 'number' ? input.amount : 700;
    try {
      await withTimeout(
        page.evaluate(
          ({ d, amt }) => {
            if (d === 'top') window.scrollTo(0, 0);
            else if (d === 'bottom') window.scrollTo(0, document.body.scrollHeight);
            else window.scrollBy(0, d === 'up' ? -amt : amt);
          },
          { d: dir, amt: amount },
        ),
        EVAL_TIMEOUT_MS,
        'browser_act_scroll',
      );
    } catch (err) {
      if (err instanceof BrowserTimeoutError) {
        throw new HostError('BROWSER_ACTION_FAILED', {
          action: 'scroll',
          reason: err.message,
          timedOut: true,
          timeoutMs: err.timeoutMs,
        });
      }
      throw err;
    }
    const pos = await waitTwoAnimationFrames(page).catch(() => ({ scrollX: 0, scrollY: 0 }));
    return {
      ok: true,
      action,
      tabId,
      scrollX: pos.scrollX,
      scrollY: pos.scrollY,
      url: page.url(),
      title: await page.title().catch(() => ''),
    };
  }

  if (action === 'wait') {
    if (typeof input.waitForText === 'string' && input.waitForText.trim()) {
      await page
        .getByText(input.waitForText.trim())
        .first()
        .waitFor({
          state: 'visible',
          timeout: typeof input.waitMs === 'number' ? input.waitMs : 5000,
        });
    } else {
      await page.waitForTimeout(typeof input.waitMs === 'number' ? input.waitMs : 1000);
    }
    return { ok: true, action, tabId, url: page.url(), title: await page.title().catch(() => '') };
  }

  if (action === 'press' && !input.ref && !input.selector) {
    await ensureBackgroundFocusEmulation(page, deps.focusEmulatedPages);
    const key = normalizeBrowserKey(String(input.key ?? 'Enter'));
    try {
      await page.keyboard.press(key);
    } catch (err) {
      throw new HostError('BROWSER_ACTION_FAILED', { action, reason: describeBrowserActionError(action, err) });
    }
    await page.waitForTimeout(150);
    return { ok: true, action, key, tabId, url: page.url(), title: await page.title().catch(() => '') };
  }

  const { locator, displayTarget } = await deps.resolveLocator(sess, page, input);
  const probe = await probeElement(locator, page.url());
  if (probe.type === 'password' || probe.autocomplete?.includes('password')) {
    deps.taint.mark(tabId, page.url());
  }

  if (action !== 'hover') {
    await ensureBackgroundFocusEmulation(page, deps.focusEmulatedPages);
  }

  try {
    if (action === 'click') {
      await locator.click({ timeout: ACTION_TIMEOUT_MS });
    } else if (action === 'hover') {
      await locator.hover({ timeout: ACTION_TIMEOUT_MS });
    } else if (action === 'fill') {
      await locator.fill(String(input.text ?? ''), { timeout: ACTION_TIMEOUT_MS });
    } else if (action === 'type') {
      const value = String(input.text ?? '');
      // Use Playwright's trusted fill first for inputs/textareas/contenteditable, fallback to click + keyboard.type.
      try {
        await locator.fill(value, { timeout: ACTION_TIMEOUT_MS });
      } catch {
        await locator.click({ timeout: ACTION_TIMEOUT_MS });
        await page.keyboard.type(value, { delay: 12 });
      }
    } else if (action === 'press') {
      await locator.press(normalizeBrowserKey(String(input.key ?? 'Enter')), { timeout: ACTION_TIMEOUT_MS });
    } else if (action === 'select') {
      await locator.selectOption(String(input.value ?? ''), { timeout: ACTION_TIMEOUT_MS });
    } else if (action === 'check') {
      if (input.checked === false) await locator.uncheck({ timeout: ACTION_TIMEOUT_MS });
      else await locator.check({ timeout: ACTION_TIMEOUT_MS });
    } else {
      throw new HostError('INVALID_TOOL_ARGUMENTS', {
        field: 'action',
        reason: `Unsupported browser action: ${action}`,
      });
    }
  } catch (err) {
    if (err instanceof HostError) throw err;
    throw new HostError('BROWSER_ACTION_FAILED', {
      action,
      target: displayTarget,
      reason: describeBrowserActionError(action, err),
    });
  }

  await page.waitForTimeout(150);
  const title = await page.title().catch(() => '');
  return {
    ok: true,
    action,
    target: displayTarget,
    tabId,
    url: page.url(),
    title,
  };
}

export async function executeBrowserRead(
  deps: BrowserPageToolsDeps,
  sess: ProfileRuntimeSession,
  input: Data,
  options?: { evalTimeoutMs?: number },
): Promise<Data> {
  const { tabId, page } = await deps.resolvePage(sess, typeof input.tabId === 'string' ? input.tabId : undefined);
  const offset = typeof input.offset === 'number' ? input.offset : 0;
  const maxChars = typeof input.maxChars === 'number' ? Math.min(32_000, input.maxChars) : 16_000;
  const evalTimeoutMs = options?.evalTimeoutMs ?? EVAL_TIMEOUT_MS;
  let extracted: { url: string; title: string; text: string };
  try {
    extracted = await withTimeout(
      page.evaluate(() => {
        const root = document.querySelector('main, article, [role="main"]') ?? document.body;
        const text = ((root as HTMLElement | null)?.innerText || root?.textContent || '')
          .replace(/\n{3,}/g, '\n\n')
          .trim();
        return { url: location.href, title: document.title, text };
      }),
      evalTimeoutMs,
      'browser_read',
    );
  } catch (err) {
    if (err instanceof BrowserTimeoutError) {
      throw new HostError('BROWSER_ACTION_FAILED', {
        action: 'read',
        reason: err.message,
        timedOut: true,
        timeoutMs: err.timeoutMs,
      });
    }
    throw err;
  }
  const totalChars = extracted.text.length;
  const safeOffset = Math.min(offset, totalChars);
  const end = Math.min(safeOffset + maxChars, totalChars);
  const hasMore = end < totalChars;
  const visibleForms = await probeVisibleSensitiveForms(page);
  const signals = detectPageSignals({
    url: extracted.url,
    title: extracted.title,
    text: extracted.text.slice(0, 10_000),
    hasPasswordInput: visibleForms.hasVisiblePasswordInput,
  });
  return {
    tabId,
    url: extracted.url,
    title: extracted.title,
    content: extracted.text.slice(safeOffset, end),
    offset: safeOffset,
    endOffset: end,
    totalChars,
    hasMore,
    ...(hasMore ? { nextOffset: end } : {}),
    ...(Object.keys(signals).length > 0 ? { signals } : {}),
  };
}

export const TARGET_BROWSER_SCREENSHOT_BYTES = Math.floor(4.5 * 1024 * 1024);
export const MAX_RAW_BROWSER_SCREENSHOT_BYTES = 24 * 1024 * 1024;

const SCREENSHOT_COMPRESSION_STEPS: ReadonlyArray<{ maxEdge: number; quality: number }> = [
  { maxEdge: 2560, quality: 85 },
  { maxEdge: 2048, quality: 80 },
  { maxEdge: 1568, quality: 72 },
  { maxEdge: 1280, quality: 62 },
];

export async function executeBrowserScreenshot(
  deps: BrowserPageToolsDeps,
  sess: ProfileRuntimeSession,
  input: Data,
  ctx: BrowserRunContext,
): Promise<Data> {
  const { tabId, page } = await deps.resolvePage(sess, typeof input.tabId === 'string' ? input.tabId : undefined);
  const fullPage = input.fullPage === true;
  const requestedFormat = input.format === 'jpeg' ? 'jpeg' : 'png';
  const requestedQuality =
    typeof input.quality === 'number' && Number.isFinite(input.quality)
      ? Math.max(40, Math.min(95, Math.round(input.quality)))
      : 82;
  let fullPageFallback = false;
  let rawBytes: Buffer;
  let mimeType: 'image/png' | 'image/jpeg' = requestedFormat === 'jpeg' ? 'image/jpeg' : 'image/png';
  try {
    rawBytes =
      requestedFormat === 'jpeg'
        ? await page.screenshot({ type: 'jpeg', quality: requestedQuality, fullPage })
        : await page.screenshot({ type: 'png', fullPage });
  } catch (err) {
    if (fullPage && isBrowserTimeoutError(err)) {
      try {
        rawBytes =
          requestedFormat === 'jpeg'
            ? await page.screenshot({
                type: 'jpeg',
                quality: requestedQuality,
                fullPage: false,
                timeout: SCREENSHOT_FALLBACK_TIMEOUT_MS,
              })
            : await page.screenshot({ type: 'png', fullPage: false, timeout: SCREENSHOT_FALLBACK_TIMEOUT_MS });
        fullPageFallback = true;
      } catch (fallbackErr) {
        throw new HostError('BROWSER_ACTION_FAILED', {
          action: 'screenshot',
          reason: describeBrowserActionError('screenshot', fallbackErr),
          timedOut: isBrowserTimeoutError(fallbackErr),
        });
      }
    } else {
      throw new HostError('BROWSER_ACTION_FAILED', {
        action: 'screenshot',
        reason: describeBrowserActionError('screenshot', err),
        timedOut: isBrowserTimeoutError(err),
      });
    }
  }

  const originalBytes = rawBytes.byteLength;
  let finalBytes: Buffer = rawBytes;
  let compressed = false;

  if (finalBytes.byteLength > TARGET_BROWSER_SCREENSHOT_BYTES) {
    if (finalBytes.byteLength > MAX_RAW_BROWSER_SCREENSHOT_BYTES) {
      // Try direct Playwright JPEG re-capture before giving up on huge full-page PNGs.
      const directJpeg = await page
        .screenshot({ type: 'jpeg', quality: 80, fullPage: !fullPageFallback && fullPage })
        .catch(() => null);
      if (directJpeg && directJpeg.byteLength <= MAX_RAW_BROWSER_SCREENSHOT_BYTES) {
        finalBytes = directJpeg;
        mimeType = 'image/jpeg';
        compressed = true;
      } else {
        throw new HostError('BROWSER_SCREENSHOT_TOO_LARGE', {
          bytes: originalBytes,
          maxBytes: MAX_RAW_BROWSER_SCREENSHOT_BYTES,
          hint: 'Retry with format="jpeg", fullPage=false, or a smaller viewport.',
        });
      }
    }

    if (finalBytes.byteLength > TARGET_BROWSER_SCREENSHOT_BYTES) {
      const encoder = getActiveImageEncoder();
      let encoded: Buffer | null = null;
      for (const step of SCREENSHOT_COMPRESSION_STEPS) {
        const candidate = await encoder
          .resizeAndEncode(finalBytes, { maxLongEdgePx: step.maxEdge, quality: step.quality })
          .catch(() => null);
        if (candidate && candidate.bytes.byteLength > 0) {
          encoded = candidate.bytes;
          if (candidate.bytes.byteLength <= TARGET_BROWSER_SCREENSHOT_BYTES) break;
        }
      }
      if (encoded && encoded.byteLength <= TARGET_BROWSER_SCREENSHOT_BYTES) {
        finalBytes = encoded;
        mimeType = 'image/jpeg';
        compressed = true;
      } else {
        // Headless fallback (when nativeImage encoder is unavailable) or still-oversized capture.
        for (const quality of [82, 65]) {
          const jpegTry = await page
            .screenshot({
              type: 'jpeg',
              quality,
              fullPage: !fullPageFallback && fullPage,
              timeout: SCREENSHOT_FALLBACK_TIMEOUT_MS,
            })
            .catch(() => null);
          if (jpegTry && jpegTry.byteLength <= TARGET_BROWSER_SCREENSHOT_BYTES) {
            finalBytes = jpegTry;
            mimeType = 'image/jpeg';
            compressed = true;
            break;
          }
        }
        if (finalBytes.byteLength > TARGET_BROWSER_SCREENSHOT_BYTES && fullPage && !fullPageFallback) {
          const viewportJpeg = await page
            .screenshot({ type: 'jpeg', quality: 75, fullPage: false, timeout: SCREENSHOT_FALLBACK_TIMEOUT_MS })
            .catch(() => null);
          if (viewportJpeg && viewportJpeg.byteLength <= TARGET_BROWSER_SCREENSHOT_BYTES) {
            finalBytes = viewportJpeg;
            mimeType = 'image/jpeg';
            compressed = true;
            fullPageFallback = true;
          }
        }
        if (finalBytes.byteLength > TARGET_BROWSER_SCREENSHOT_BYTES) {
          throw new HostError('BROWSER_SCREENSHOT_TOO_LARGE', {
            bytes: finalBytes.byteLength,
            maxBytes: TARGET_BROWSER_SCREENSHOT_BYTES,
            hint: 'Retry with format="jpeg", fullPage=false, or a smaller viewport.',
          });
        }
      }
    }
  }

  const title = await page.title().catch(() => '');
  const url = page.url();

  const outDir = join(deps.profileRoot, 'browser-screenshots');
  mkdirSync(outDir, { recursive: true, mode: 0o700 });
  const ext = mimeType === 'image/jpeg' ? 'jpg' : 'png';
  const fileName = `browser-shot-${id().slice(0, 8)}.${ext}`;
  const filePath = join(outDir, fileName);
  writeFileSync(filePath, finalBytes, { mode: 0o600 });

  const staged = ctx.stageAttachment?.({ name: fileName, mimeType, bytes: finalBytes });
  if (staged) ctx.recordDeliverableAttachment?.(staged);
  return {
    tabId,
    url,
    title,
    bytes: finalBytes.byteLength,
    ...(compressed ? { compressed: true, originalBytes } : {}),
    path: filePath,
    ...(fullPageFallback ? { fullPageFallback: true } : {}),
    ...(staged ? { attachmentId: staged.id, attachmentName: staged.name, mimeType: staged.mimeType } : {}),
  };
}

export async function executeBrowserTabs(
  deps: BrowserPageToolsDeps,
  sess: ProfileRuntimeSession,
  input: Data,
  ctx: BrowserRunContext,
): Promise<Data> {
  const action = String(input.action ?? 'list');
  if (action === 'list') {
    const tabs = await Promise.all(
      [...sess.pagesById.entries()]
        .filter(([, p]) => !p.isClosed())
        .map(async ([tid, p]) => ({
          tabId: tid,
          url: p.url(),
          title: await p.title().catch(() => ''),
          active: tid === sess.activeTabId,
        })),
    );
    return { profileName: ctx.profile.name, tabs };
  }
  if (action === 'new') {
    const page = await sess.context.newPage();
    const tid = deps.trackPage(sess, page);
    sess.activeTabId = tid;
    if (typeof input.url === 'string' && input.url.trim()) {
      const check = inspectNavigationUrl(input.url, {
        allowedDomains: deps.effectiveAllowlist(ctx.profile),
        allowLocalhost: true,
      });
      await page.goto(check.url, { waitUntil: 'domcontentloaded', timeout: NAV_TIMEOUT_MS });
    }
    return { tabId: tid, url: page.url(), title: await page.title().catch(() => '') };
  }
  if (action === 'select') {
    const tid = String(input.tabId ?? '');
    const page = sess.pagesById.get(tid);
    if (!page || page.isClosed()) throw new HostError('BROWSER_TAB_NOT_FOUND', { tabId: tid });
    sess.activeTabId = tid;
    await page.bringToFront().catch(() => {});
    return { tabId: tid, url: page.url(), title: await page.title().catch(() => '') };
  }
  if (action === 'close') {
    const rawBatchIds = Array.isArray(input.tabIds)
      ? input.tabIds.filter((idVal): idVal is string => typeof idVal === 'string' && idVal.trim().length > 0)
      : [];
    if (rawBatchIds.length > 0) {
      const targetIds = new Set<string>(rawBatchIds.map((idVal) => idVal.trim()));
      if (typeof input.tabId === 'string' && input.tabId.trim()) {
        targetIds.add(input.tabId.trim());
      }
      const closedTabIds: string[] = [];
      const notFoundTabIds: string[] = [];
      const failedTabIds: string[] = [];
      for (const tid of targetIds) {
        const page = sess.pagesById.get(tid);
        if (!page || page.isClosed()) {
          notFoundTabIds.push(tid);
          continue;
        }
        try {
          await withTimeout(page.close(), 5_000, 'browser_tabs.close');
          closedTabIds.push(tid);
        } catch {
          failedTabIds.push(tid);
        }
      }
      let remainingCount = 0;
      for (const page of sess.pagesById.values()) {
        if (!page.isClosed()) remainingCount += 1;
      }
      return {
        closed: closedTabIds.length > 0,
        action: 'close',
        closedTabIds,
        ...(notFoundTabIds.length > 0 ? { notFoundTabIds } : {}),
        ...(failedTabIds.length > 0 ? { failedTabIds } : {}),
        remainingCount,
      };
    }
    const { tabId, page } = await deps.resolvePage(sess, typeof input.tabId === 'string' ? input.tabId : undefined);
    await page.close();
    return { closed: true, tabId };
  }
  const { tabId, page } = await deps.resolvePage(sess, typeof input.tabId === 'string' ? input.tabId : undefined);
  if (action === 'back') await page.goBack({ waitUntil: 'domcontentloaded' }).catch(() => null);
  else if (action === 'forward') await page.goForward({ waitUntil: 'domcontentloaded' }).catch(() => null);
  else if (action === 'reload') await page.reload({ waitUntil: 'domcontentloaded' });
  else throw new HostError('INVALID_TOOL_ARGUMENTS', { field: 'action' });
  const revision = deps.advanceSessionRevision(sess);
  return {
    action,
    tabId,
    url: page.url(),
    title: await page.title().catch(() => ''),
    revision,
  };
}

export async function executeBrowserExportPdf(
  deps: BrowserPageToolsDeps,
  sess: ProfileRuntimeSession,
  input: Data,
  ctx: BrowserRunContext,
): Promise<Data> {
  const { tabId, page } = await deps.resolvePage(sess, typeof input.tabId === 'string' ? input.tabId : undefined);
  const landscape = input.landscape === true;
  const printBackground = input.printBackground !== false;
  const format = typeof input.format === 'string' ? input.format : 'A4';
  const paper = resolvePdfPaperSize(format);

  let pdfBytes: Buffer;
  // Prefer CDP Page.printToPDF so PDF export works identically in Electron WebContentsView
  // AND headed/headless Chromium contexts (Playwright's page.pdf only runs in headless Chromium).
  let cdp: Awaited<ReturnType<BrowserContext['newCDPSession']>> | undefined;
  try {
    cdp = await withTimeout(sess.context.newCDPSession(page), PDF_TIMEOUT_MS, 'newCDPSession');
    const printed = (await withTimeout(
      cdp.send('Page.printToPDF', {
        landscape,
        printBackground,
        paperWidth: paper.w,
        paperHeight: paper.h,
        preferCSSPageSize: true,
      }),
      PDF_TIMEOUT_MS,
      'Page.printToPDF',
    )) as { data?: string };
    if (!printed?.data) throw new Error('Empty PDF payload');
    pdfBytes = Buffer.from(printed.data, 'base64');
  } catch (err) {
    if (err instanceof BrowserTimeoutError) {
      throw new HostError('BROWSER_ACTION_FAILED', {
        action: 'export_pdf',
        reason: err.message,
        timedOut: true,
        timeoutMs: err.timeoutMs,
      });
    }
    try {
      pdfBytes = await withTimeout(
        page.pdf({
          format: format as 'A4' | 'Letter' | 'Legal',
          landscape,
          printBackground,
        }),
        PDF_TIMEOUT_MS,
        'page.pdf',
      );
    } catch (fallbackErr) {
      if (fallbackErr instanceof BrowserTimeoutError) {
        throw new HostError('BROWSER_ACTION_FAILED', {
          action: 'export_pdf',
          reason: fallbackErr.message,
          timedOut: true,
          timeoutMs: fallbackErr.timeoutMs,
        });
      }
      throw fallbackErr;
    }
  } finally {
    if (cdp) {
      await withTimeout(cdp.detach(), 2_000, 'cdp.detach').catch(() => {});
    }
  }

  const title = await page.title().catch(() => '');
  const url = page.url();
  const rawFileName =
    typeof input.fileName === 'string' && input.fileName.trim()
      ? input.fileName.trim()
      : typeof input.filename === 'string' && input.filename.trim()
        ? input.filename.trim()
        : '';
  const cleanName = sanitizeBrowserExportPdfName(rawFileName, id().slice(0, 8));

  const outDir = join(deps.profileRoot, 'browser-exports');
  mkdirSync(outDir, { recursive: true, mode: 0o700 });
  const filePath = join(outDir, `${id().slice(0, 8)}-${cleanName}`);
  writeFileSync(filePath, pdfBytes, { mode: 0o600 });

  const staged = ctx.stageAttachment?.({ name: cleanName, mimeType: 'application/pdf', bytes: pdfBytes });
  if (staged) ctx.recordDeliverableAttachment?.(staged);

  return {
    tabId,
    url,
    title,
    name: cleanName,
    bytes: pdfBytes.byteLength,
    path: filePath,
    ...(staged ? { attachmentId: staged.id, attachmentName: staged.name, mimeType: staged.mimeType } : {}),
  };
}
