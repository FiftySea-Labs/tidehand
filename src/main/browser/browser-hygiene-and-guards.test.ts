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

test('P1-10a: ensureBackgroundFocusEmulation detaches temporary CDP session and idle teardown disables focus emulation before throttling', async () => {
  const calls: string[] = [];
  const fakePage = {} as Page;
  const emulated = new WeakSet<object>();

  const ok = await bgInput.ensureBackgroundFocusEmulation(fakePage, emulated, async () => ({
    send: async (method: string, params?: Record<string, unknown>) => {
      calls.push(`send:${method}:${JSON.stringify(params ?? {})}`);
    },
    detach: async () => {
      calls.push('detach');
    },
  }));

  assert.equal(ok, true);
  assert.ok(
    calls.includes('detach'),
    'ensureBackgroundFocusEmulation must detach temporary CDP session after enabling focus emulation',
  );

  const teardownFn = (
    bgInput as unknown as {
      teardownIdleFocusEmulation?: (wc: {
        isDestroyed: () => boolean;
        debugger: {
          isAttached: () => boolean;
          attach: (v: string) => void;
          detach: () => void;
          sendCommand: (method: string, params?: Record<string, unknown>) => Promise<unknown>;
        };
      }) => Promise<boolean>;
    }
  ).teardownIdleFocusEmulation;
  assert.equal(typeof teardownFn, 'function', 'teardownIdleFocusEmulation must be exported from background-input.ts');

  const dbgLog: string[] = [];
  let attached = true;
  const fakeWc = {
    isDestroyed: () => false,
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
        return {};
      },
    },
  };
  await teardownFn!(fakeWc);
  assert.ok(
    dbgLog.includes('Emulation.setFocusEmulationEnabled:{"enabled":false}'),
    'idle teardown must disable focus emulation via CDP before background throttling',
  );
});

test('P1-10b: probeWebContentsHasUnsentDraft uses executeJavaScriptInIsolatedWorld and caches last good value on timeout', async () => {
  const worldId = (tabGuards as unknown as { TIDEHAND_DRAFT_PROBE_WORLD_ID?: number }).TIDEHAND_DRAFT_PROBE_WORLD_ID;
  assert.equal(typeof worldId, 'number', 'TIDEHAND_DRAFT_PROBE_WORLD_ID must be exported');
  assert.ok((worldId ?? 0) > 0, 'isolated world ID must be > 0');

  let isolatedCalls = 0;
  let mainWorldCalls = 0;
  let mode: 'true' | 'hang' = 'true';

  const wc = {
    isDestroyed: () => false,
    executeJavaScript: async () => {
      mainWorldCalls += 1;
      return false;
    },
    executeJavaScriptInIsolatedWorld: async (id: number, _scripts: Array<{ code: string }>) => {
      isolatedCalls += 1;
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
    const first = skills.handlers['skills.installFromZip']!({ path: zipPath, slug: 'sample-skill' }) as { id: string };
    assert.ok(first.id);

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
