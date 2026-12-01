import { deepEqual, equal, ok } from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createBuiltInBrowser } from './index';
import {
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
import { evaluatePopupRequest, selectNextActiveTabAfterClose } from './popup-policy';
import { buildChromeSpoofUserAgent } from './profiles';
import { validateBrowserUrl } from './safety';
import type { BrowserWindowController } from './types';
import { openWorkspace } from '../storage/sqlite';

test('sessionBrowserUserAgent strips TideHand/Electron tokens and reduces Chrome version to major.0.0.0', () => {
  const raw =
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) TideHand/0.1.0 Chrome/146.0.7680.153 Electron/45.5.0 Safari/537.36';
  equal(
    sessionBrowserUserAgent(raw),
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/146.0.0.0 Safari/537.36',
  );

  const devRaw =
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) TideHandDev/0.1.0 Chrome/145.12.34.56 Electron/45.5.0 Safari/537.36';
  equal(
    sessionBrowserUserAgent(devRaw),
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36',
  );

  equal(
    buildSessionUserAgent('146.0.7680.153', 'darwin'),
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/146.0.0.0 Safari/537.36',
  );
  equal(
    buildChromeSpoofUserAgent('146.0.7680.153', 'win32'),
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/146.0.0.0 Safari/537.36',
  );
  equal(
    buildSessionUserAgent('146.0.7680.153', 'linux'),
    'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/146.0.0.0 Safari/537.36',
  );
});

test('browserRequestUserAgent appends Electron token exclusively for accounts.google.com', () => {
  const baseUa =
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) TideHand/0.1.0 Chrome/146.0.7680.153 Electron/45.5.0 Safari/537.36';

  const googleUa = browserRequestUserAgent(
    'https://accounts.google.com/ServiceLogin?continue=https%3A%2F%2Fwww.google.com%2F',
    baseUa,
    '45.5.0',
  );
  equal(
    googleUa,
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/146.0.0.0 Electron/45.5.0 Safari/537.36',
  );

  // Trailing dot and mixed case should still match accounts.google.com.
  const trailingDotUa = browserRequestUserAgent('https://ACCOUNTS.GOOGLE.COM./v3/signin', baseUa, '45.5.0');
  ok(trailingDotUa.includes('Chrome/146.0.0.0 Electron/45.5.0'));

  // Other Google hosts and third-party hosts must NOT receive Electron/.
  for (const url of [
    'https://www.google.com/',
    'https://mail.google.com/mail/u/0/',
    'https://myaccount.google.com/',
    'https://accounts.google.com.evil.example/login',
    'https://x.com/i/flow/login',
  ]) {
    const ua = browserRequestUserAgent(url, baseUa, '45.5.0');
    ok(!ua.includes('Electron/'), `Expected no Electron token for ${url}, got ${ua}`);
    ok(!ua.includes('TideHand/'), `Expected no TideHand token for ${url}, got ${ua}`);
    ok(ua.includes('Chrome/146.0.0.0'), `Expected reduced Chrome version for ${url}, got ${ua}`);
  }
});

test('browserClientHints matches Chromium GREASE algorithm without spoofing Google Chrome', () => {
  // Major 146 (even): 146 % 11 = 3 ('-'), 147 % 11 = 4 ('.'), 146 % 3 = 2 ('24'), GREASE first.
  const evenHints = browserClientHints('146.0.7680.153', 'darwin');
  equal(evenHints['Sec-CH-UA'], '"Not-A.Brand";v="24", "Chromium";v="146"');
  equal(evenHints['Sec-CH-UA-Mobile'], '?0');
  equal(evenHints['Sec-CH-UA-Platform'], '"macOS"');
  ok(!evenHints['Sec-CH-UA'].includes('Google Chrome'));

  // Major 145 (odd): 145 % 11 = 2 (':'), 146 % 11 = 3 ('-'), 145 % 3 = 1 ('99'), Chromium first.
  const oddHints = browserClientHints('145.0.7600.1', 'win32');
  equal(oddHints['Sec-CH-UA'], '"Chromium";v="145", "Not:A-Brand";v="99"');
  equal(oddHints['Sec-CH-UA-Platform'], '"Windows"');

  const linuxHints = browserClientHints('136.0.0.0', 'linux');
  equal(linuxHints['Sec-CH-UA-Platform'], '"Linux"');
});

test('browserHighEntropyClientHints and BrowserHintRequests scope Accept-CH strictly by same origin', () => {
  const macHints = browserHighEntropyClientHints({
    chromeVersion: '146.0.7680.153',
    platform: 'darwin',
    arch: 'arm64',
    systemVersion: '15.4.1',
  });
  equal(macHints['Sec-CH-UA-Full-Version-List'], '"Not-A.Brand";v="24.0.0.0", "Chromium";v="146.0.7680.153"');
  equal(macHints['Sec-CH-UA-Full-Version'], '"146.0.7680.153"');
  equal(macHints['Sec-CH-UA-Arch'], '"arm"');
  equal(macHints['Sec-CH-UA-Bitness'], '"64"');
  equal(macHints['Sec-CH-UA-Platform-Version'], '"15.4.1"');
  equal(macHints['Sec-CH-UA-Form-Factors'], '"Desktop"');

  const linuxHints = browserHighEntropyClientHints({
    chromeVersion: '146.0.7680.153',
    platform: 'linux',
    arch: 'x64',
    systemVersion: '6.8.0',
  });
  equal(linuxHints['Sec-CH-UA-Arch'], '"x86"');
  equal(linuxHints['Sec-CH-UA-Platform-Version'], '""');

  const winHints = browserHighEntropyClientHints({
    chromeVersion: '146.0.7680.153',
    platform: 'win32',
    arch: 'x64',
    systemVersion: '10.0.22631',
  });
  equal(winHints['Sec-CH-UA-Platform-Version'], undefined);

  const tracker = new BrowserHintRequests();
  tracker.note('https://accounts.google.com/ServiceLogin', {
    'Accept-CH': ['Sec-CH-UA-Arch, Sec-CH-UA-Full-Version-List, Sec-CH-UA-Platform-Version'],
  });

  // Same-origin request receives recorded hints.
  const sameOrigin = tracker.requested(
    'https://accounts.google.com/_/signin/challenge',
    'https://accounts.google.com/ServiceLogin',
  );
  ok(sameOrigin?.has('sec-ch-ua-arch'));
  ok(sameOrigin?.has('sec-ch-ua-full-version-list'));

  // Cross-origin subresource request does NOT receive them.
  equal(
    tracker.requested('https://fonts.gstatic.com/s/roboto.woff2', 'https://accounts.google.com/ServiceLogin'),
    undefined,
  );
  equal(
    tracker.requested('https://accounts.google.com/ServiceLogin', 'https://example.com/'),
    undefined,
  );

  // Empty Accept-CH clears previously stored hints for that origin.
  tracker.note('https://accounts.google.com/ServiceLogin', { 'accept-ch': [''] });
  equal(
    tracker.requested('https://accounts.google.com/ServiceLogin', 'https://accounts.google.com/ServiceLogin'),
    undefined,
  );
});

test('buildBrowserRequestHeaders preserves Chromium hints, skips plain HTTP, and enforces Google UA rule', () => {
  const baseHeaders = {
    'user-agent':
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) TideHand/0.1.0 Chrome/146.0.7680.153 Electron/45.5.0 Safari/537.36',
  };

  // HTTPS request to accounts.google.com with requested high-entropy hints
  const googleHeaders = buildBrowserRequestHeaders('https://accounts.google.com/ServiceLogin', baseHeaders, {
    electronVersion: '45.5.0',
    chromeVersion: '146.0.7680.153',
    platform: 'darwin',
    arch: 'arm64',
    systemVersion: '15.4.1',
    requestedHints: new Set(['sec-ch-ua-arch', 'sec-ch-ua-platform-version']),
  });
  equal(googleHeaders['user-agent'], undefined);
  ok(googleHeaders['User-Agent']?.includes('Chrome/146.0.0.0 Electron/45.5.0'));
  equal(googleHeaders['Sec-CH-UA'], '"Not-A.Brand";v="24", "Chromium";v="146"');
  equal(googleHeaders['Sec-CH-UA-Arch'], '"arm"');
  equal(googleHeaders['Sec-CH-UA-Platform-Version'], '"15.4.1"');
  equal(googleHeaders['Sec-CH-UA-Full-Version'], undefined);

  // Preserves existing Chromium-provided Sec-CH-UA header (case-insensitive)
  const preserved = buildBrowserRequestHeaders(
    'https://example.com/',
    { ...baseHeaders, 'sec-ch-ua': '"Custom";v="1"' },
    { electronVersion: '45.5.0', chromeVersion: '146.0.7680.153', platform: 'darwin' },
  );
  equal(preserved['sec-ch-ua'], '"Custom";v="1"');
  equal(preserved['Sec-CH-UA'], undefined);
  ok(!preserved['User-Agent']?.includes('Electron/'));

  // Plain non-loopback HTTP receives no Client Hints
  const plainHttp = buildBrowserRequestHeaders('http://example.com/test', baseHeaders, {
    electronVersion: '45.5.0',
    chromeVersion: '146.0.7680.153',
    platform: 'darwin',
  });
  equal(plainHttp['Sec-CH-UA'], undefined);
  equal(plainHttp['Sec-CH-UA-Platform'], undefined);

  // Loopback HTTP receives Client Hints (for local testing & dev servers)
  const loopbackHttp = buildBrowserRequestHeaders('http://127.0.0.1:8080/check', baseHeaders, {
    electronVersion: '45.5.0',
    chromeVersion: '146.0.7680.153',
    platform: 'darwin',
  });
  equal(loopbackHttp['Sec-CH-UA'], '"Not-A.Brand";v="24", "Chromium";v="146"');
});

test('language helpers expand regional Accept-Language codes and sanitize invalid Linux locales', () => {
  equal(expandPreferredLanguageCodes(['en-GB', 'zh-Hans-CN'], 'en-US'), 'en-GB,en,zh-Hans-CN,zh');
  equal(expandPreferredLanguageCodes(['en-US', 'en-GB'], 'en-US'), 'en-US,en-GB,en');
  equal(expandPreferredLanguageCodes(['c', 'posix'], 'en-US'), 'en-US,en');
  deepEqual(validLanguageTags(['en-US', 'c', 'POSIX', 'ja-JP']), ['en-US', 'ja-JP']);

  equal(computeLinuxLanguageEnv(['en-US', 'zh-CN'], 'en-US'), undefined);
  equal(computeLinuxLanguageEnv(['c', 'posix'], 'en-US'), 'en_US');
  equal(computeLinuxLanguageEnv(['en-GB', 'c'], 'en-US'), 'en_GB');
});

test('popup adoption policy validates disposition, URL safety, capacity, and opener focus return', () => {
  const isUrlAllowed = (raw: string) => {
    if (!raw || raw === 'about:blank') return true;
    try {
      validateBrowserUrl(raw, []);
      return true;
    } catch {
      return false;
    }
  };

  deepEqual(
    evaluatePopupRequest({
      disposition: 'new-window',
      url: 'https://accounts.google.com/o/oauth2/v2/auth?client_id=123',
      currentTabCount: 2,
      maxTabs: 8,
      isUrlAllowed,
    }),
    { allow: true },
  );
  deepEqual(
    evaluatePopupRequest({
      disposition: 'foreground-tab',
      url: 'about:blank',
      currentTabCount: 1,
      maxTabs: 8,
      isUrlAllowed,
    }),
    { allow: true },
  );
  deepEqual(
    evaluatePopupRequest({
      disposition: 'save-to-disk',
      url: 'https://example.com/file.zip',
      currentTabCount: 1,
      maxTabs: 8,
      isUrlAllowed,
    }),
    { allow: false, reason: 'UNSUPPORTED_DISPOSITION' },
  );
  deepEqual(
    evaluatePopupRequest({
      disposition: 'new-window',
      url: 'http://169.254.169.254/latest/meta-data/',
      currentTabCount: 1,
      maxTabs: 8,
      isUrlAllowed,
    }),
    { allow: false, reason: 'URL_BLOCKED' },
  );
  deepEqual(
    evaluatePopupRequest({
      disposition: 'new-window',
      url: 'https://accounts.google.com/',
      currentTabCount: 8,
      maxTabs: 8,
      isUrlAllowed,
    }),
    { allow: false, reason: 'TAB_LIMIT_REACHED' },
  );

  // Closing a popup returns focus to its live opener tab first.
  equal(
    selectNextActiveTabAfterClose(
      { tabId: 'popup-1', openerTabId: 'tab-1' },
      ['tab-1', 'tab-2', 'popup-1'],
      new Set(['tab-1', 'tab-2']),
    ),
    'tab-1',
  );
  // If opener is no longer alive, falls back to adjacent sibling.
  equal(
    selectNextActiveTabAfterClose(
      { tabId: 'tab-2', openerTabId: 'gone-opener' },
      ['tab-1', 'tab-2', 'tab-3'],
      new Set(['tab-1', 'tab-3']),
    ),
    'tab-3',
  );
});

test('browser.openWindow detaches idle debuggers so manual sign-in runs without debugger attached', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tidehand-browser-detach-'));
  const store = openWorkspace(root);
  const detachedProfiles: string[] = [];
  const takeoverEvents: Array<{ key: string; active: boolean }> = [];

  const mockController: BrowserWindowController = {
    kind: 'electron',
    async getCdpEndpoint() {
      return 'ws://127.0.0.1:0/mock';
    },
    async openWindow() {},
    notifyTakeoverState(profileKey, state) {
      takeoverEvents.push({ key: profileKey, active: state.active });
    },
    detachDebuggers(profileKey) {
      detachedProfiles.push(profileKey);
    },
    listTabs() {
      return [];
    },
    countLiveTabs() {
      return 0;
    },
    activeWindowProfileKey() {
      return null;
    },
    async clearProfileStorage() {},
    async destroyProfile() {},
    async close() {},
  };

  const browser = createBuiltInBrowser(store, root, undefined, { windowController: mockController });
  try {
    await browser.handlers['browser.openWindow']!({});
    deepEqual(detachedProfiles, ['default']);

    browser.handlers['browser.setHumanTakeover']!({ profileKey: 'default', active: true });
    ok(takeoverEvents.some((e) => e.key === 'default' && e.active === true));
  } finally {
    await browser.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});
