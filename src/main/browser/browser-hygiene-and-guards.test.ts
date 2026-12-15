import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { strToU8, zipSync } from 'fflate';
import type { Page } from 'playwright-core';
import { HostError, type Data, type ToolDefinition } from '../../shared/host';
import { createSkills } from '../domains/skills';
import { createAcpToolBridge } from '../models/acp/http-mcp-bridge';
import * as mcpProjection from '../models/acp/mcp-tool-projection';
import { evaluateNativeToolDecision, type ToolExecutionProfile } from '../models/execution-profile';
import { openWorkspace } from '../storage/sqlite';
import * as bgInput from './background-input';
import * as chromiumDetect from './driver/chromium-detect';
import * as tabGuards from './tab-guards';

test('P1-10a: ensureBackgroundFocusEmulation caches live CDP session until page close/release and idle teardown respects active sessions', async () => {
  const calls: string[] = [];
  const closeListeners: Array<() => void> = [];
  const fakePage = {
    once: (event: string, listener: () => void) => {
      if (event === 'close') closeListeners.push(listener);
    },
  } as unknown as Page;
  const focusSessions: bgInput.FocusEmulationSessionMap = new WeakMap();

  const ok = await bgInput.ensureBackgroundFocusEmulation(fakePage, focusSessions, async () => ({
    send: async (method: string, params?: Record<string, unknown>) => {
      calls.push(`send:${method}:${JSON.stringify(params ?? {})}`);
    },
    detach: async () => {
      calls.push('detach');
    },
  }));

  assert.equal(ok, true);
  assert.ok(
    !calls.includes('detach'),
    'ensureBackgroundFocusEmulation must NOT detach the CDP session immediately (closing detaches EmulationHandler in Chromium)',
  );
  // Second call reuses the cached live CDP session without creating a new one
  const second = await bgInput.ensureBackgroundFocusEmulation(fakePage, focusSessions, async () => {
    throw new Error('should not create a duplicate CDP session');
  });
  assert.equal(second, true);

  // Explicit release disables focus emulation, detaches, and evicts from WeakMap so future calls re-enable
  const released = await bgInput.releaseBackgroundFocusEmulation(fakePage, focusSessions);
  assert.equal(released, true);
  assert.ok(calls.includes('send:Emulation.setFocusEmulationEnabled:{"enabled":false}'));
  assert.ok(calls.includes('detach'));
  assert.equal(focusSessions.has(fakePage), false);

  // Re-enabling after release succeeds and cleans up automatically on page close
  calls.length = 0;
  closeListeners.length = 0;
  const reEnabled = await bgInput.ensureBackgroundFocusEmulation(fakePage, focusSessions, async () => ({
    send: async (method: string, params?: Record<string, unknown>) => {
      calls.push(`send:${method}:${JSON.stringify(params ?? {})}`);
    },
    detach: async () => {
      calls.push('detach');
    },
  }));
  assert.equal(reEnabled, true);
  assert.equal(closeListeners.length, 1);
  closeListeners[0]!();
  await new Promise((r) => setImmediate(r));
  assert.ok(calls.includes('detach'), 'page close listener must detach cached CDP focus session');

  // Idle teardown disables focus emulation when no active sessions exist, and NEVER detaches
  // debugger or enables throttling if a new CDP session arrives mid-flight!
  const dbgLog: string[] = [];
  let attached = false;
  let activeSessions = 0;
  let throttled = false;
  const fakeWc = {
    isDestroyed: () => false,
    setBackgroundThrottling: (allowed: boolean) => {
      throttled = allowed;
    },
    debugger: {
      isAttached: () => attached,
      attach: () => {
        attached = true;
        dbgLog.push('attach');
      },
      detach: () => {
        attached = false;
        dbgLog.push('detach');
      },
      sendCommand: async (method: string, params?: Record<string, unknown>) => {
        dbgLog.push(`${method}:${JSON.stringify(params ?? {})}`);
        // Simulate an incoming CDP session reusing the debugger mid-flight on the second run
        if (simulateRace) activeSessions = 1;
        return {};
      },
    },
  };
  let simulateRace = false;
  const throttledClean = await bgInput.throttleIdleWebContents(fakeWc, () => activeSessions === 0, {
    hasActiveSessions: () => activeSessions > 0,
  });
  assert.equal(throttledClean, true);
  assert.equal(throttled, true);
  assert.ok(
    dbgLog.includes('Emulation.setFocusEmulationEnabled:{"enabled":false}'),
    'idle teardown must disable focus emulation via CDP before background throttling',
  );
  assert.ok(dbgLog.includes('detach'), 'idle teardown detaches temporary debugger when still idle');

  // Now simulate active CDP session attaching mid-flight during teardown
  dbgLog.length = 0;
  throttled = false;
  attached = false;
  activeSessions = 0;
  simulateRace = true;
  const throttledRace = await bgInput.throttleIdleWebContents(fakeWc, () => activeSessions === 0, {
    hasActiveSessions: () => activeSessions > 0,
  });
  assert.equal(throttledRace, false, 'must NOT enable background throttling when CDP session arrived mid-flight');
  assert.equal(throttled, false);
  assert.ok(
    !dbgLog.includes('detach'),
    'teardownIdleFocusEmulation must NEVER detach debugger when an active CDP session attached mid-flight',
  );
});

test('P1-10b: probeWebContentsHasUnsentDraft uses executeJavaScriptInIsolatedWorld and caches last good value on timeout', async () => {
  const worldId = (tabGuards as unknown as { TIDEHAND_DRAFT_PROBE_WORLD_ID?: number }).TIDEHAND_DRAFT_PROBE_WORLD_ID;
  assert.equal(typeof worldId, 'number', 'TIDEHAND_DRAFT_PROBE_WORLD_ID must be exported');
  assert.ok((worldId ?? 0) > 0, 'isolated world ID must be > 0');

  let isolatedCalls = 0;
  let mainWorldCalls = 0;
  let observedUserGesture: boolean | undefined;
  let mode: 'true' | 'hang' = 'true';

  const wc = {
    isDestroyed: () => false,
    executeJavaScript: async () => {
      mainWorldCalls += 1;
      return false;
    },
    executeJavaScriptInIsolatedWorld: async (id: number, _scripts: Array<{ code: string }>, userGesture?: boolean) => {
      isolatedCalls += 1;
      observedUserGesture = userGesture;
      assert.equal(id, worldId);
      if (mode === 'true') return true;
      return new Promise<boolean>(() => {
        // Intentionally never resolves to simulate a throttled/hung renderer.
      });
    },
  };

  const first = await tabGuards.probeWebContentsHasUnsentDraft(wc as unknown as Electron.WebContents, 30);
  assert.equal(first, true);
  assert.equal(isolatedCalls, 1, 'must use executeJavaScriptInIsolatedWorld when available');
  assert.equal(observedUserGesture, false, 'draft probe must set userGesture=false');
  assert.equal(mainWorldCalls, 0, 'must not run draft probe in main page world when isolated world API exists');

  mode = 'hang';
  const second = await tabGuards.probeWebContentsHasUnsentDraft(wc as unknown as Electron.WebContents, 30);
  assert.equal(second, true, 'timed-out probe must fall back to last known good cached draft state');
});

test('P1-10c: macOS headless detection prefers chromium_headless_shell and shell guard blocks macOS .app Chrome headless capture', () => {
  const dir = mkdtempSync(join(tmpdir(), 'th-chrome-detect-'));
  try {
    const headlessBin = join(
      dir,
      'chromium_headless_shell-1169',
      'chrome-headless-shell-mac-arm64',
      'chrome-headless-shell',
    );
    mkdirSync(join(dir, 'chromium_headless_shell-1169', 'chrome-headless-shell-mac-arm64'), { recursive: true });
    writeFileSync(headlessBin, '#!/bin/sh\n');

    const detectWithOpts = chromiumDetect.detectLocalChromiumBinary as unknown as (opts?: {
      headless?: boolean;
      platform?: NodeJS.Platform;
      pwCacheDir?: string;
      candidates?: readonly string[];
    }) => string | null;

    const fakeAppChrome = join(dir, 'Google Chrome.app', 'Contents', 'MacOS', 'Google Chrome');
    mkdirSync(join(dir, 'Google Chrome.app', 'Contents', 'MacOS'), { recursive: true });
    writeFileSync(fakeAppChrome, '#!/bin/sh\n');

    const picked = detectWithOpts({
      headless: true,
      platform: 'darwin',
      pwCacheDir: dir,
      candidates: [fakeAppChrome],
    });
    assert.equal(picked, headlessBin, 'macOS headless detection must prefer chromium_headless_shell over .app Chrome');

    // Execution profile shell guard on macOS .app Chrome with --headless / --screenshot / --print-to-pdf
    const profile: ToolExecutionProfile = {
      mode: 'native_owner',
      permissionPolicy: 'workspace_auto',
      workspacePath: '/tmp/workspace',
      nonOwner: false,
      planMode: false,
      allowNativeFileTools: true,
      allowNativeFileWrites: true,
      allowNativeShell: true,
      allowNativeWeb: false,
      denySensitivePaths: true,
      computerUseEnabled: false,
      requireHostApprovalForExternalWrite: false,
      failClosedOnApproval: false,
    };
    const decision = evaluateNativeToolDecision({
      profile,
      toolName: 'Bash',
      isWrite: false,
      isShell: true,
      platform: 'darwin',
      input: {
        command: `"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --headless --screenshot=out.png https://example.com`,
      },
    });
    assert.equal(decision.action, 'deny', 'macOS .app Chrome --headless --screenshot must be denied');
    assert.match(
      decision.reason ?? '',
      /html_preview|docs_render_pdf|browser_screenshot/i,
      'denial must guide agent to html_preview / docs_render_pdf / browser_screenshot',
    );
    const linuxDecision = evaluateNativeToolDecision({
      profile,
      toolName: 'Bash',
      isWrite: false,
      isShell: true,
      platform: 'linux',
      input: {
        command: `"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --headless --screenshot=out.png https://example.com`,
      },
    });
    assert.notEqual(
      linuxDecision.reason?.startsWith('MACOS_HEADLESS_CHROME_BLOCKED'),
      true,
      'macOS headless Chrome guard must remain darwin-only',
    );

    // M2 regression: wrapper bypass vectors (subshell, $(), backticks, bash/sh/zsh -c, open -a --args)
    const bypassCommands = [
      `("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --headless --screenshot=a.png https://example.com)`,
      `out=$("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --headless --print-to-pdf=out.pdf https://example.com)`,
      `echo "$('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' --headless https://example.com)"`,
      `\`"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --headless https://example.com\``,
      `bash -c '"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --headless --screenshot https://example.com'`,
      `sh -lc '"/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge" --print-to-pdf=x.pdf https://example.com'`,
      `zsh -c '"/Applications/Brave Browser.app/Contents/MacOS/Brave Browser" --headless https://example.com'`,
      `open -a "Google Chrome" --args --headless --screenshot=out.png https://example.com`,
      `open -n -a "/Applications/Google Chrome.app" --args --print-to-pdf=doc.pdf https://example.com`,
      `open -b com.google.Chrome --args --headless https://example.com`,
    ];
    for (const cmd of bypassCommands) {
      const res = evaluateNativeToolDecision({
        profile,
        toolName: 'Bash',
        isWrite: false,
        isShell: true,
        platform: 'darwin',
        input: { command: cmd },
      });
      assert.equal(res.action, 'deny', `expected macOS headless Chrome guard to block wrapper bypass: ${cmd}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P1-11a: ACP MCP bridge rejects malformed JSON or non-object tool_call.arguments with explicit isError', async () => {
  const strictParser = (
    mcpProjection as unknown as {
      parseArgumentsRecordStrict?: (val: unknown) => { ok: true; value: Data } | { ok: false; error: string };
    }
  ).parseArgumentsRecordStrict;
  assert.equal(typeof strictParser, 'function', 'parseArgumentsRecordStrict must be exported');

  const badJson = strictParser!('{not valid json');
  assert.equal(badJson.ok, false);
  const badArray = strictParser!('[1, 2, 3]');
  assert.equal(badArray.ok, false);

  let invoked = false;
  const tools: ToolDefinition[] = [
    {
      name: 'echo_tool',
      description: 'Echoes text',
      inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
    },
    {
      name: 'other_tool',
      description: 'Another tool',
      inputSchema: { type: 'object', properties: { count: { type: 'number' } } },
    },
  ];
  const controller = new AbortController();
  const bridge = await createAcpToolBridge(
    {
      signal: controller.signal,
      tools,
      callTool: async (_callId, _name, input) => {
        invoked = true;
        return { received: input };
      },
    },
    { maxEagerTools: 1 },
  );

  try {
    const res = await fetch(bridge.mcpUrl, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${bridge.token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 7,
        method: 'tools/call',
        params: {
          name: 'tool_call',
          arguments: {
            name: 'echo_tool',
            arguments: '{invalid-json',
          },
        },
      }),
    });
    const body = (await res.json()) as { result?: { isError?: boolean; content?: Array<{ text?: string }> } };
    assert.equal(invoked, false, 'tool must NOT execute with silently substituted {} when arguments JSON is malformed');
    assert.equal(body.result?.isError, true, 'bridge must return isError: true for malformed tool_call.arguments');
  } finally {
    bridge.close();
  }
});

test('P1-11b: skills.installFromZip requires overwrite=true when target managed skill directory already exists', () => {
  const dir = mkdtempSync(join(tmpdir(), 'th-skill-zip-overwrite-'));
  const dataRoot = join(dir, 'data');
  const store = openWorkspace(join(dir, 'store'));
  const zipPath = join(dir, 'sample-skill.zip');
  writeFileSync(
    zipPath,
    zipSync({
      'my-skill/SKILL.md': strToU8('---\nname: Sample Skill\ndescription: v1\n---\n# Sample\n'),
    }),
  );
  const skills = createSkills(
    store,
    {
      list: () => [],
      get: () => undefined,
      save: () => {
        throw new Error('unused');
      },
    } as never,
    { dataRoot, watchEnabled: false },
  );
  try {
    const previewBefore = skills.handlers['skills.previewZip']!({ path: zipPath, slug: 'sample-skill' }) as {
      alreadyExists?: boolean;
    };
    assert.equal(previewBefore.alreadyExists, false, 'previewZip must report alreadyExists=false before first install');

    const first = skills.handlers['skills.installFromZip']!({ path: zipPath, slug: 'sample-skill' }) as { id: string };
    assert.ok(first.id);

    const previewAfter = skills.handlers['skills.previewZip']!({ path: zipPath, slug: 'sample-skill' }) as {
      alreadyExists?: boolean;
      existingSkillName?: string;
    };
    assert.equal(
      previewAfter.alreadyExists,
      true,
      'previewZip must report alreadyExists=true when managed skill exists',
    );
    assert.equal(previewAfter.existingSkillName, 'Sample Skill');

    assert.throws(
      () => skills.handlers['skills.installFromZip']!({ path: zipPath, slug: 'sample-skill' }),
      (err: unknown) => err instanceof HostError && err.code === 'SKILL_OVERWRITE_REQUIRED',
      're-installing an existing managed skill ZIP without overwrite=true must throw SKILL_OVERWRITE_REQUIRED',
    );

    const second = skills.handlers['skills.installFromZip']!({
      path: zipPath,
      slug: 'sample-skill',
      overwrite: true,
    }) as { version: number };
    assert.equal(second.version, 2);
  } finally {
    skills.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
