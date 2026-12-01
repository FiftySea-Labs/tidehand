// Real Electron live smoke probe for TideHand built-in browser:
// 1. Local loopback identity, GREASE Sec-CH-UA == navigator.userAgentData.brands parity,
//    Accept-CH same-origin high-entropy Client Hints, page-preload chrome/geometry shims,
//    and native window.open popup adoption preserving window.opener + window.close focus return.
// 2. Live Google Sign-In identifier probe against https://accounts.google.com/ServiceLogin
//    verifying no /signin/rejected or "browser or app may not be secure" rejection.

import { equal, ok } from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createElectronBrowserController } from '../src/main/browser/electron-views.ts';
import { computeLinuxLanguageEnv, sessionBrowserUserAgent } from '../src/main/browser/identity.ts';

const require = createRequire(import.meta.url);
const { app, session, webContents } = require('electron');

const WORKTREE = resolve(import.meta.dirname, '..');
const PRELOAD_PATH = join(WORKTREE, 'out', 'main', 'browser-page-preload.cjs');
const TEMP_USER_DATA = mkdtempSync(join(tmpdir(), 'tidehand-google-live-probe-'));

app.setName('TideHand');
app.setPath('userData', TEMP_USER_DATA);

function delay(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function evalWithTimeout(wc, code, userGesture = false, timeoutMs = 4_000) {
  return Promise.race([
    wc.executeJavaScript(code, userGesture),
    new Promise((_, reject) => setTimeout(() => reject(new Error('executeJavaScript timeout')), timeoutMs)),
  ]);
}

async function waitFor(check, label, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await check().catch(() => null);
    if (val) return val;
    await delay(250);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function run() {
  await app.whenReady();
  if (process.platform === 'linux') {
    const sanitized = computeLinuxLanguageEnv(app.getPreferredSystemLanguages(), app.getLocale());
    if (sanitized) process.env.LANGUAGE = sanitized;
  }
  app.userAgentFallback = sessionBrowserUserAgent(app.userAgentFallback);

  const capturedHeaders = {};
  const server = createServer((req, res) => {
    const path = (req.url || '/').split('?')[0];
    console.log(`[HTTP] ${req.method} ${req.url}`);
    capturedHeaders[path] = { ...req.headers };

    if (path === '/identity') {
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Accept-CH': 'Sec-CH-UA-Arch, Sec-CH-UA-Full-Version-List, Sec-CH-UA-Platform-Version',
      });
      res.end(`<!doctype html><html><head><title>Identity Probe</title></head><body>
        <div id="status">loading</div>
        <script>
          (async () => {
            await fetch('/identity-sub');
            window.__probeResult = {
              ua: navigator.userAgent,
              brands: navigator.userAgentData ? navigator.userAgentData.brands : null,
              hasChrome: Boolean(window.chrome && typeof window.chrome.loadTimes === 'function' && typeof window.chrome.csi === 'function'),
              loadTimesNative: window.chrome && typeof window.chrome.loadTimes === 'function' ? Function.prototype.toString.call(window.chrome.loadTimes) : '',
              outerGtInner: window.outerHeight > window.innerHeight,
              screenX: window.screenX,
              screenY: window.screenY,
            };
            document.getElementById('status').textContent = 'ready';
          })();
        </script>
      </body></html>`);
      return;
    }

    if (path === '/identity-sub') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    if (path === '/popup-parent') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head><title>Popup Parent</title></head><body>
        <button id="open-oauth">Continue with Google</button>
        <div id="result">waiting</div>
        <script>
          window.addEventListener('message', (ev) => {
            if (ev.data === 'oauth-callback-ok') {
              document.getElementById('result').textContent = 'oauth-callback-ok';
            }
          });
          document.getElementById('open-oauth').addEventListener('click', () => {
            window.open('/popup-child', 'google-oauth', 'width=500,height=600');
          });
        </script>
      </body></html>`);
      return;
    }

    if (path === '/popup-child') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head><title>Popup Child</title></head><body>
        <script>
          if (window.opener) {
            window.opener.postMessage('oauth-callback-ok', '*');
            setTimeout(() => window.close(), 150);
          }
        </script>
      </body></html>`);
      return;
    }

    res.writeHead(404).end('not found');
  });

  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;

  const controller = createElectronBrowserController({ pagePreloadPath: PRELOAD_PATH });
  if (!controller) throw new Error('Failed to create Electron browser controller');

  const profile = {
    key: 'probe-default',
    name: 'Probe',
    color: 'slate',
    partition: 'tidehand-probe-ephemeral',
    persistent: false,
    allowedDomains: [],
  };

  try {
    // --- Part 1: Local loopback identity, Client Hints parity, preload, and OAuth popup adoption ---
    await controller.openWindow(profile, { url: `${baseUrl}/identity`, focus: false });
    const getWebContents = async () => {
      return webContents.getAllWebContents().filter((wc) => {
        const u = wc.getURL();
        return u.startsWith(baseUrl) || u.startsWith('https://accounts.google.com');
      });
    };

    const identityWc = await waitFor(async () => {
      const all = await getWebContents();
      const target = all.find((wc) => wc.getURL().startsWith(`${baseUrl}/identity`));
      if (!target) return null;
      const done = await target.executeJavaScript('Boolean(window.__probeResult)').catch(() => false);
      return done ? target : null;
    }, 'local identity page ready');

    const probe = await identityWc.executeJavaScript('window.__probeResult');
    const initialHeaders = capturedHeaders['/identity'];
    const subHeaders = capturedHeaders['/identity-sub'];

    console.log('[Probe 1] Page JS identity:', JSON.stringify(probe));
    console.log('[Probe 1] Initial HTTP Sec-CH-UA:', initialHeaders['sec-ch-ua']);
    console.log(
      '[Probe 1] Subresource high-entropy headers:',
      JSON.stringify({
        arch: subHeaders['sec-ch-ua-arch'],
        fullVersionList: subHeaders['sec-ch-ua-full-version-list'],
        platformVersion: subHeaders['sec-ch-ua-platform-version'],
      }),
    );

    ok(!probe.ua.includes('Electron/'), `Page navigator.userAgent leaked Electron: ${probe.ua}`);
    ok(!probe.ua.includes('TideHand/'), `Page navigator.userAgent leaked TideHand: ${probe.ua}`);
    ok(/Chrome\/\d+\.0\.0\.0/.test(probe.ua), `Expected reduced Chrome version in UA: ${probe.ua}`);
    ok(probe.hasChrome, 'Expected window.chrome.loadTimes and window.chrome.csi from preload');
    equal(probe.loadTimesNative, 'function loadTimes() { [native code] }');
    ok(probe.outerGtInner, 'Expected outerHeight > innerHeight from preload');
    ok(
      !String(initialHeaders['sec-ch-ua'] || '').includes('Google Chrome'),
      'Must not spoof Google Chrome in Sec-CH-UA',
    );

    // Verify HTTP Sec-CH-UA brands strictly match Electron's native navigator.userAgentData.brands
    const expectedSecChUa = probe.brands.map((b) => `"${b.brand}";v="${b.version}"`).join(', ');
    equal(
      initialHeaders['sec-ch-ua'],
      expectedSecChUa,
      `HTTP Sec-CH-UA (${initialHeaders['sec-ch-ua']}) must strictly match navigator.userAgentData.brands (${expectedSecChUa})`,
    );
    ok(subHeaders['sec-ch-ua-arch'], 'Expected Accept-CH high-entropy Sec-CH-UA-Arch on same-origin subresource');
    ok(subHeaders['sec-ch-ua-full-version-list'], 'Expected Accept-CH high-entropy Sec-CH-UA-Full-Version-List');

    // Verify native popup adoption (window.open -> window.opener.postMessage -> window.close -> focus returns)
    console.log('[Probe 1] Loading /popup-parent ...');
    await identityWc.loadURL(`${baseUrl}/popup-parent`);
    console.log('[Probe 1] /popup-parent loaded, clicking #open-oauth ...');
    await waitFor(
      async () => {
        const ready = await identityWc
          .executeJavaScript('Boolean(document.getElementById("open-oauth"))')
          .catch(() => false);
        return ready ? true : null;
      },
      'popup parent loaded',
      10_000,
    );

    // Trigger click with userGesture=true so window.open is permitted even without OS window focus
    await identityWc.executeJavaScript(`document.getElementById('open-oauth').click()`, true);
    console.log('[Probe 1] Clicked #open-oauth, tabs now:', JSON.stringify(controller.listTabs(profile.key)));

    // Wait first for popup to finish and auto-close (returning focus to opener)
    await waitFor(
      async () => {
        const tabs = controller.listTabs(profile.key);
        return tabs.length === 1 &&
          tabs[0].active &&
          tabs[0].url.includes('/popup-parent') &&
          Boolean(capturedHeaders['/popup-child'])
          ? true
          : null;
      },
      'popup load + auto-close + focus return to opener',
      10_000,
    );

    const callbackText = await waitFor(
      async () => {
        const text = await evalWithTimeout(identityWc, 'document.getElementById("result")?.textContent').catch(
          () => '',
        );
        return text === 'oauth-callback-ok' ? text : null;
      },
      'OAuth popup postMessage callback to opener',
      10_000,
    );
    equal(callbackText, 'oauth-callback-ok');
    console.log('[Probe 1] Native popup adoption (window.opener + postMessage + auto-close focus return): PASS');

    // --- Part 2: Live Google Sign-In probe (accounts.google.com/ServiceLogin) ---
    // Also spy on what outbound User-Agent header is actually sent to accounts.google.com
    let observedGoogleUa = '';
    const ses = session.fromPartition(profile.partition, { cache: false });
    ses.webRequest.onSendHeaders((details) => {
      if (details.url.startsWith('https://accounts.google.com/') && details.resourceType === 'mainFrame') {
        observedGoogleUa = details.requestHeaders['User-Agent'] || details.requestHeaders['user-agent'] || '';
      }
    });

    const googleUrl = 'https://accounts.google.com/ServiceLogin?continue=https%3A%2F%2Fwww.google.com%2F&hl=en';
    await identityWc.loadURL(googleUrl);

    await waitFor(async () => {
      const hasInput = await evalWithTimeout(
        identityWc,
        `(() => {
        const el = document.querySelector('input[type="email"], input#identifierId');
        return Boolean(el && !el.disabled && el.offsetParent !== null);
      })()`,
      ).catch(() => false);
      return hasInput ? true : null;
    }, 'Google identifier input field');

    console.log('[Probe 2] Outbound accounts.google.com User-Agent:', observedGoogleUa);
    ok(
      observedGoogleUa.includes(`Electron/${process.versions.electron}`),
      'Expected Electron/ token on accounts.google.com request header',
    );

    // Focus identifier input, type test email via native input, and click Next
    identityWc.focus();
    const inputRect = await evalWithTimeout(
      identityWc,
      `(() => {
      const el = document.querySelector('input[type="email"], input#identifierId');
      el.focus();
      const r = el.getBoundingClientRect();
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
    })()`,
    );
    identityWc.sendInputEvent({ type: 'mouseDown', x: inputRect.x, y: inputRect.y, button: 'left', clickCount: 1 });
    identityWc.sendInputEvent({ type: 'mouseUp', x: inputRect.x, y: inputRect.y, button: 'left', clickCount: 1 });
    await delay(150);
    await identityWc.insertText('tidehand-google-probe@example.com');
    await delay(150);
    const typedValue = await evalWithTimeout(
      identityWc,
      `document.querySelector('input[type="email"], input#identifierId')?.value || ''`,
    );
    console.log('[Probe 2] Typed identifier value:', typedValue);
    const nextBtnInfo = await evalWithTimeout(
      identityWc,
      `(() => {
        const candidates = Array.from(document.querySelectorAll('button, input[type="submit"], [role="button"]'));
        const btn =
          document.querySelector('#identifierNext button') ||
          candidates.find((el) => /^(next|下一步)$/i.test((el.innerText || el.value || el.getAttribute('aria-label') || '').trim()));
        if (!btn) return null;
        const r = btn.getBoundingClientRect();
        return { tag: btn.tagName, text: (btn.innerText || btn.value || '').trim(), x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
      })()`,
    );
    console.log('[Probe 2] Next button:', JSON.stringify(nextBtnInfo));
    if (nextBtnInfo) {
      identityWc.sendInputEvent({ type: 'mouseMove', x: nextBtnInfo.x, y: nextBtnInfo.y });
      identityWc.sendInputEvent({
        type: 'mouseDown',
        x: nextBtnInfo.x,
        y: nextBtnInfo.y,
        button: 'left',
        clickCount: 1,
      });
      identityWc.sendInputEvent({ type: 'mouseUp', x: nextBtnInfo.x, y: nextBtnInfo.y, button: 'left', clickCount: 1 });
      await delay(150);
      await evalWithTimeout(
        identityWc,
        `(() => {
          const candidates = Array.from(document.querySelectorAll('button, input[type="submit"], [role="button"]'));
          const btn =
            document.querySelector('#identifierNext button') ||
            candidates.find((el) => /^(next|下一步)$/i.test((el.innerText || el.value || el.getAttribute('aria-label') || '').trim()));
          if (btn) btn.click();
        })()`,
        true,
      );
    }

    let lastGoogleState = null;
    const outcome = await waitFor(
      async () => {
        const state = await evalWithTimeout(
          identityWc,
          `({
        url: location.href,
        text: (document.body?.innerText || '').replace(/\\s+/g, ' ').trim()
      })`,
        ).catch(() => null);
        if (!state) return null;
        lastGoogleState = state;
        const lower = state.text.toLowerCase();
        if (
          state.url.includes('/signin/rejected') ||
          lower.includes('browser or app may not be secure') ||
          lower.includes('此浏览器或应用可能不安全') ||
          lower.includes('couldn’t find your google account') ||
          lower.includes("couldn't find your google account") ||
          lower.includes('couldn’t find this account') ||
          lower.includes("couldn't find this account") ||
          lower.includes('找不到您的 google 账号') ||
          lower.includes('找不到此账号')
        ) {
          return state;
        }
        return null;
      },
      'Google account identifier outcome',
      25_000,
    ).catch((err) => {
      console.error('[Probe 2] Last observed Google page state:', JSON.stringify(lastGoogleState));
      throw err;
    });

    console.log('[Probe 2] Google outcome URL:', outcome.url);
    console.log('[Probe 2] Google outcome excerpt:', outcome.text.slice(0, 260));

    const lowerOutcome = outcome.text.toLowerCase();
    if (
      outcome.url.includes('/signin/rejected') ||
      lowerOutcome.includes('browser or app may not be secure') ||
      lowerOutcome.includes('此浏览器或应用可能不安全')
    ) {
      throw new Error(`Google REJECTED the embedded browser: ${outcome.url} :: ${outcome.text.slice(0, 300)}`);
    }

    console.log('[Probe 2] Google live identifier probe PASSED without /signin/rejected or insecure-browser error!');
  } finally {
    await controller.close().catch(() => {});
    server.close();
    try {
      rmSync(TEMP_USER_DATA, { recursive: true, force: true });
    } catch {
      // Ignore busy Chromium profile files before Electron exits.
    }
  }
}

run()
  .then(() => app.exit(0))
  .catch((err) => {
    console.error('[Probe FAILED]', err);
    app.exit(1);
  });
