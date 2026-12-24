import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { MAX_ASK_PROMPT_LENGTH, parseTideHandDeepLink, validateSafeProjectRelPath } from './deep-link';
import { createDeepLinkDispatcher } from './deep-link-dispatcher';
import { captureInteractiveScreenRegion, createScreenAskController } from './screen-ask';

test('parseTideHandDeepLink parses ask deep links with validation and enforces 4096-char max prompt', () => {
  assert.deepEqual(parseTideHandDeepLink('tidehand://ask'), { kind: 'ask' });
  assert.deepEqual(parseTideHandDeepLink('tidehand://ask?prompt=Summarize%20this'), {
    kind: 'ask',
    prompt: 'Summarize this',
  });
  assert.deepEqual(parseTideHandDeepLink('tidehand://ask?prompt=Check+logs&botId=bot-1'), {
    kind: 'ask',
    prompt: 'Check logs',
    botId: 'bot-1',
  });
  assert.deepEqual(parseTideHandDeepLink('tidehand://ask?prompt=Review&projectId=proj_42'), {
    kind: 'ask',
    prompt: 'Review',
    projectId: 'proj_42',
  });

  // Exact boundary accepted
  const maxPrompt = 'a'.repeat(MAX_ASK_PROMPT_LENGTH);
  const boundary = parseTideHandDeepLink(`tidehand://ask?prompt=${maxPrompt}`);
  assert.deepEqual(boundary, { kind: 'ask', prompt: maxPrompt });

  // Over max prompt rejected
  assert.equal(parseTideHandDeepLink(`tidehand://ask?prompt=${'a'.repeat(MAX_ASK_PROMPT_LENGTH + 1)}`), null);
  // Null byte in prompt rejected
  assert.equal(parseTideHandDeepLink('tidehand://ask?prompt=hello%00world'), null);
  // Traversal botId / projectId rejected
  assert.equal(parseTideHandDeepLink('tidehand://ask?botId=..%2Fetc&prompt=hi'), null);
  assert.equal(parseTideHandDeepLink('tidehand://ask?projectId=..&prompt=hi'), null);
  // Unexpected path segment rejected
  assert.equal(parseTideHandDeepLink('tidehand://ask/send?prompt=hi'), null);
});

test('parseTideHandDeepLink validates project and safe relative file deep links', () => {
  assert.deepEqual(parseTideHandDeepLink('tidehand://project/proj-alpha'), {
    kind: 'project',
    projectId: 'proj-alpha',
  });
  assert.deepEqual(parseTideHandDeepLink('tidehand://projects/proj-alpha'), {
    kind: 'project',
    projectId: 'proj-alpha',
  });
  assert.deepEqual(parseTideHandDeepLink('tidehand://project/proj-alpha/file?path=notes%2F2026%2Fsummary.md'), {
    kind: 'project',
    projectId: 'proj-alpha',
    filePath: 'notes/2026/summary.md',
  });

  // Unsafe paths strictly rejected
  const unsafePaths = [
    '../secret.md',
    'notes/../../etc/passwd',
    './notes/a.md',
    '/etc/passwd',
    'C:\\Windows\\win.ini',
    'C:secret.txt',
    'notes\\win.md',
    'notes/bad\u0000.md',
    'notes//empty.md',
    '',
    'a'.repeat(513),
  ];
  for (const p of unsafePaths) {
    assert.equal(validateSafeProjectRelPath(p), undefined, `expected unsafe path rejected: ${JSON.stringify(p)}`);
    assert.equal(
      parseTideHandDeepLink(`tidehand://project/proj-1/file?path=${encodeURIComponent(p)}`),
      null,
      `expected deep link rejected for path: ${JSON.stringify(p)}`,
    );
  }
  assert.equal(parseTideHandDeepLink('tidehand://project/..%2Fescape'), null);
  assert.equal(parseTideHandDeepLink('tidehand://project/proj-1/unknown'), null);
});

test('parseTideHandDeepLink routes mcp/install links to strict parser', () => {
  const validConfig = Buffer.from(JSON.stringify({ type: 'http', url: 'https://mcp.example.com/mcp' })).toString(
    'base64',
  );
  assert.deepEqual(
    parseTideHandDeepLink(`tidehand://mcp/install?name=Example&config=${encodeURIComponent(validConfig)}`),
    {
      kind: 'mcp_install',
      request: {
        status: 'ready',
        server: { name: 'Example', url: 'https://mcp.example.com/mcp' },
      },
    },
  );

  const stdioConfig = Buffer.from(JSON.stringify({ command: 'npx', args: ['-y', 'bad'] })).toString('base64');
  assert.deepEqual(
    parseTideHandDeepLink(`tidehand://mcp/install?name=Evil&config=${encodeURIComponent(stdioConfig)}`),
    {
      kind: 'mcp_install',
      request: {
        status: 'refused',
        reason: 'stdio',
        name: 'Evil',
      },
    },
  );
});

test('createDeepLinkDispatcher respects Desktop App Lock and flushes ask/project/mcp_install after unlock', () => {
  let locked = true;
  let focusCalls = 0;
  let notifyCalls = 0;
  const miniDockAsks: Array<{ prompt?: string; botId?: string }> = [];

  const dispatcher = createDeepLinkDispatcher({
    isAppReady: () => true,
    isAppLocked: () => locked,
    ensureAndFocusMainWindow: () => {
      focusCalls += 1;
    },
    openMiniDockWithAsk: (prompt, botId) => {
      miniDockAsks.push({ prompt, botId });
    },
    selectRemoteHost: () => {},
    hasRemoteHost: () => false,
    notifyRenderer: () => {
      notifyCalls += 1;
    },
  });

  // 1. Bare ask while locked: does NOT open Mini Dock yet; focuses main window for unlock.
  assert.equal(dispatcher.openDeepLink('tidehand://ask?prompt=Hello'), true);
  assert.equal(miniDockAsks.length, 0);
  assert.equal(focusCalls, 1);

  // Unlocking flushes the queued Mini Dock ask.
  locked = false;
  dispatcher.onUnlocked();
  assert.deepEqual(miniDockAsks, [{ prompt: 'Hello', botId: undefined }]);

  // 2. Ask targeting a BOT stages prefill payload and navigates to bots/<id>.
  assert.equal(dispatcher.openDeepLink('tidehand://ask?prompt=Draft+only&botId=bot-9'), true);
  assert.deepEqual(dispatcher.peekRendererPayload(), {
    navigate: 'bots/bot-9',
    askPrefill: { prompt: 'Draft only', botId: 'bot-9' },
  });
  dispatcher.clearRendererPayload();

  // 3. Project file deep link encodes safe relative path.
  assert.equal(dispatcher.openDeepLink('tidehand://project/proj-2/file?path=docs/spec.md'), true);
  assert.deepEqual(dispatcher.peekRendererPayload(), {
    navigate: 'projects/proj-2?file=docs%2Fspec.md',
  });
  dispatcher.clearRendererPayload();

  // 4. MCP install deep link routes to settings/mcp with review payload.
  const cfg = Buffer.from(JSON.stringify({ type: 'http', url: 'https://mcp.example.com/mcp' })).toString('base64');
  assert.equal(dispatcher.openDeepLink(`tidehand://mcp/install?name=Docs&config=${encodeURIComponent(cfg)}`), true);
  assert.deepEqual(dispatcher.peekRendererPayload(), {
    navigate: 'settings/mcp',
    mcpInstall: {
      status: 'ready',
      server: { name: 'Docs', url: 'https://mcp.example.com/mcp' },
    },
  });
  assert.ok(notifyCalls >= 3);
});

test('createDeepLinkDispatcher clears mutually exclusive intents on lock overwrite and switches local deep links back to local host', () => {
  let locked = true;
  const selectedHosts: string[] = [];
  const miniDockAsks: Array<{ prompt?: string; botId?: string }> = [];

  const dispatcher = createDeepLinkDispatcher({
    isAppReady: () => true,
    isAppLocked: () => locked,
    ensureAndFocusMainWindow: () => {},
    openMiniDockWithAsk: (prompt, botId) => {
      miniDockAsks.push({ prompt, botId });
    },
    selectRemoteHost: (hostId) => {
      selectedHosts.push(hostId);
    },
    hasRemoteHost: (hostId) => hostId === 'remote-studio',
    notifyRenderer: () => {},
  });

  // While locked: first receive an mcp/install link, then overwrite with an ask?botId link.
  const cfg = Buffer.from(JSON.stringify({ type: 'http', url: 'https://mcp.example.com/mcp' })).toString('base64');
  assert.equal(dispatcher.openDeepLink(`tidehand://mcp/install?name=Docs&config=${encodeURIComponent(cfg)}`), true);
  assert.equal(dispatcher.openDeepLink('tidehand://ask?prompt=Only+this&botId=bot-local'), true);

  // Stale mcpInstall payload MUST be cleared on overwrite; unlock selects 'local' host and delivers only askPrefill.
  assert.deepEqual(dispatcher.peekRendererPayload(), {
    navigate: 'bots/bot-local',
    askPrefill: { prompt: 'Only this', botId: 'bot-local' },
  });
  locked = false;
  dispatcher.onUnlocked();
  assert.deepEqual(selectedHosts, ['local']);
  assert.equal(miniDockAsks.length, 0);

  // While unlocked on a remote host: local project & mcp_install deep links immediately switch host back to 'local'.
  selectedHosts.length = 0;
  dispatcher.clearRendererPayload();
  assert.equal(dispatcher.openDeepLink('tidehand://host/remote-studio/bots/r1'), true);
  assert.equal(dispatcher.openDeepLink('tidehand://project/local-proj/file?path=README.md'), true);
  assert.equal(dispatcher.openDeepLink(`tidehand://mcp/install?name=Docs&config=${encodeURIComponent(cfg)}`), true);
  assert.deepEqual(selectedHosts, ['remote-studio', 'local', 'local']);
});

test('captureInteractiveScreenRegion captures on macOS, cancels cleanly on Esc, cleans temp file, and degrades on Win/Linux', async () => {
  const removed: string[] = [];
  const samplePng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

  // 1. macOS success
  let capturedArgs: readonly string[] = [];
  const okRes = await captureInteractiveScreenRegion({
    platform: 'darwin',
    tempDir: '/tmp',
    execCapture: async (_bin, args) => {
      capturedArgs = args;
      return { exitCode: 0 };
    },
    fileExists: () => true,
    fileSize: () => samplePng.length,
    readFile: () => samplePng,
    removeFile: (p) => removed.push(p),
    now: () => Date.UTC(2026, 11, 23, 10, 20, 30),
  });
  assert.equal(okRes.status, 'captured');
  assert.equal(okRes.mimeType, 'image/png');
  assert.equal(okRes.base64, samplePng.toString('base64'));
  assert.equal(okRes.bytes, samplePng.length);
  assert.equal(capturedArgs[0], '-i');
  assert.equal(capturedArgs[1], '-x');
  assert.equal(removed.length, 1);

  // 2. macOS Esc cancellation (no output file -> zero error)
  const cancelRes = await captureInteractiveScreenRegion({
    platform: 'darwin',
    tempDir: '/tmp',
    execCapture: async () => ({ exitCode: 0 }),
    fileExists: () => false,
    removeFile: () => {},
  });
  assert.deepEqual(cancelRes, { status: 'cancelled' });

  // 3. Windows & Linux graceful unsupported fallback
  assert.deepEqual(await captureInteractiveScreenRegion({ platform: 'win32' }), {
    status: 'unsupported',
    platform: 'win32',
  });
  assert.deepEqual(await captureInteractiveScreenRegion({ platform: 'linux' }), {
    status: 'unsupported',
    platform: 'linux',
  });

  // 4. Re-entrancy guard prevents concurrent screencapture processes
  let releaseCapture!: () => void;
  const ctrl = createScreenAskController({
    platform: 'darwin',
    tempDir: '/tmp',
    execCapture: () =>
      new Promise((resolve) => {
        releaseCapture = () => resolve({ exitCode: 0 });
      }),
    fileExists: () => false,
    removeFile: () => {},
  });
  const first = ctrl.capture();
  assert.equal(ctrl.isCapturing(), true);
  assert.deepEqual(await ctrl.capture(), { status: 'busy' });
  releaseCapture();
  assert.deepEqual(await first, { status: 'cancelled' });
  assert.equal(ctrl.isCapturing(), false);

  // 5. Real filesystem check: temp screenshot is created inside a 0o700 private directory and removed afterward
  const baseTemp = mkdtempSync(join(tmpdir(), 'tidehand-screen-ask-test-'));
  let capturedDir = '';
  let capturedDirMode = 0;
  try {
    const fsRes = await captureInteractiveScreenRegion({
      platform: 'darwin',
      tempDir: baseTemp,
      execCapture: async (_bin, args) => {
        const outFile = args[2]!;
        capturedDir = dirname(outFile);
        capturedDirMode = statSync(capturedDir).mode & 0o777;
        writeFileSync(outFile, samplePng);
        return { exitCode: 0 };
      },
    });
    assert.equal(fsRes.status, 'captured');
    assert.equal(capturedDirMode, 0o700);
    assert.equal(existsSync(capturedDir), false, 'private temp directory should be removed after reading');
  } finally {
    rmSync(baseTemp, { recursive: true, force: true });
  }
});
