import { deepEqual, equal, match, ok, rejects, throws } from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { HostError, type Data, type Item, type Models } from '../../shared/host';
import { createDomains } from '../domains';
import type { DomainSecrets } from '../domains/mcp';
import { createRuntime } from '../runtime/runs';
import { openWorkspace } from '../storage/sqlite';
import {
  BUILTIN_BROWSER_SPECS,
  detectLocalChromiumBinary,
  resolveExecutorBrowserProfile,
  resolveRunBrowserProfile,
} from './index';
import { inspectNavigationUrl } from './safety';

function createMemorySecrets(): DomainSecrets {
  const secretBox = new Map<string, string>();
  return {
    async get(key) {
      return secretBox.get(key);
    },
    async set(key, value) {
      secretBox.set(key, value);
    },
    async remove(key) {
      secretBox.delete(key);
    },
  };
}

test('Built-in browser SSRF & localhost policy: blocks metadata IPs, requires approval for localhost unless opted in', () => {
  throws(
    () =>
      inspectNavigationUrl('http://169.254.169.254/latest/meta-data/', { allowedDomains: [], allowLocalhost: true }),
    (err) => err instanceof HostError && err.code === 'BROWSER_SSRF_BLOCKED',
  );
  throws(
    () =>
      inspectNavigationUrl('http://metadata.google.internal/computeMetadata/v1/', {
        allowedDomains: [],
        allowLocalhost: true,
      }),
    (err) => err instanceof HostError && err.code === 'BROWSER_SSRF_BLOCKED',
  );
  throws(
    () => inspectNavigationUrl('file:///etc/passwd', { allowedDomains: [], allowLocalhost: true }),
    (err) => err instanceof HostError && err.code === 'BROWSER_URL_BLOCKED',
  );

  // Localhost requires review by default when allowLocalhost is false and not explicitly allowlisted
  const localReview = inspectNavigationUrl('http://127.0.0.1:3000/app', { allowedDomains: [], allowLocalhost: false });
  equal(localReview.requiresApproval, true);
  equal(localReview.reason, 'LOCALHOST_ACCESS_REVIEW');

  // Localhost auto-allowed when allowLocalhost=true or explicitly in allowedDomains
  const localAllowed = inspectNavigationUrl('http://localhost:5173/', { allowedDomains: [], allowLocalhost: true });
  equal(localAllowed.requiresApproval, false);

  const localAllowlisted = inspectNavigationUrl('http://127.0.0.1:8080/test', {
    allowedDomains: ['127.0.0.1'],
    allowLocalhost: false,
  });
  equal(localAllowlisted.requiresApproval, false);
});

test('3-tier Browser Profile CRUD, binding, deletion cascade, ephemeral non-owner isolation, and Eager byte budget', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tidehand-browser-profiles-'));
  const store = openWorkspace(root);
  const runtime = createRuntime(store);
  const domains = createDomains(store, runtime.runs, createMemorySecrets(), undefined, {
    root,
    browserProfileRoot: root,
  });

  try {
    // 1. Default-on built-in browser settings
    const initialSettings = domains.handlers['browser.settings']!({}) as Data & {
      enabled: boolean;
      allowLocalhost: boolean;
      profiles: Array<{ id: string; isDefault: boolean; name: string }>;
    };
    equal(initialSettings.enabled, true);
    equal(initialSettings.allowLocalhost, false);
    equal(initialSettings.profiles.length, 1);
    equal(initialSettings.profiles[0]!.isDefault, true);

    // 2. Create named profile, bind Bot & Flow, verify own & default & disabled modes
    const bot = domains.handlers['bots.save']!({ name: 'Research Bot', role: 'Web researcher' }) as Item;
    const flow = domains.handlers['flows.save']!({
      name: 'Daily Digest Flow',
      goal: 'Check updates',
      steps: [{ instruction: 'Inspect site' }],
      output: 'Markdown summary',
    }) as Item;

    // Default binding resolves to shared Default profile
    const defaultResolved = resolveExecutorBrowserProfile(store, { kind: 'bot', id: bot.id });
    ok(defaultResolved);
    equal(defaultResolved.key, 'default');
    equal(defaultResolved.partition, 'persist:tidehand-bp-default');

    // Create named profile "Work X"
    const created = domains.handlers['browser.profiles.create']!({
      name: 'Work X',
      color: 'coral',
    }) as { id: string; name: string; color: string };
    equal(created.name, 'Work X');
    equal(created.color, 'coral');

    // Bind Bot to named profile & Flow to own isolated profile
    domains.handlers['browser.setExecutorProfile']!({
      executor: { kind: 'bot', id: bot.id },
      binding: { mode: 'named', profileId: created.id },
    });
    domains.handlers['browser.setExecutorProfile']!({
      executor: { kind: 'flow', id: flow.id },
      binding: { mode: 'own' },
    });

    const botResolved = resolveExecutorBrowserProfile(store, { kind: 'bot', id: bot.id });
    equal(botResolved?.key, `named:${created.id}`);
    equal(botResolved?.name, 'Work X');

    const flowResolved = resolveExecutorBrowserProfile(store, { kind: 'flow', id: flow.id });
    equal(flowResolved?.key, `own:flow:${flow.id}`);
    ok(flowResolved?.partition.startsWith('persist:tidehand-bp-flow-'));

    // Non-owner run MUST resolve to ephemeral memory-only partition
    const fakeRun = {
      id: 'run-guest-1',
      request: { executor: { kind: 'bot' as const, id: bot.id } },
    } as Parameters<typeof resolveRunBrowserProfile>[1];
    const guestResolved = resolveRunBrowserProfile(store, fakeRun, true);
    ok(guestResolved);
    equal(guestResolved.persistent, false);
    ok(!guestResolved.partition.startsWith('persist:'));

    // Deleting a named profile safely disables bound executors (preventing accidental fallback to Default credentials)
    const deleted = (await domains.handlers['browser.profiles.delete']!({ id: created.id })) as {
      deleted: boolean;
      unboundCount: number;
    };
    equal(deleted.deleted, true);
    equal(deleted.unboundCount, 1);
    const afterDelete = resolveExecutorBrowserProfile(store, { kind: 'bot', id: bot.id });
    equal(afterDelete, null);

    // Re-bind Bot to default profile for the Eager budget check
    domains.handlers['browser.setExecutorProfile']!({
      executor: { kind: 'bot', id: bot.id },
      binding: { mode: 'default' },
    });

    // 3. Verify 3 Direct / 11 Deferred split (7 P0 + 4 P1/P1.5) and compact Eager schema size (< Antigravity 12 KB budget)
    const directSpecs = BUILTIN_BROWSER_SPECS.filter((s) => s.exposure === 'direct');
    const deferredSpecs = BUILTIN_BROWSER_SPECS.filter((s) => s.exposure === 'deferred');
    deepEqual(
      directSpecs.map((s) => s.name),
      ['browser_open', 'browser_snapshot', 'browser_act'],
    );
    equal(deferredSpecs.length, 11);

    const conv = domains.handlers['conversations.create']!({ botId: bot.id, title: 'Check tools' }) as Item;
    let preparedTools: unknown[] = [];
    let deferredNames: string[] = [];
    let botSystemPrompt = '';
    let discoveredBrowser: Data | undefined;

    const models: Models = {
      handlers: {},
      async execute(execution) {
        const attemptId = execution.attempt({ model: 'mock' });
        preparedTools = execution.prepared.tools ?? [];
        deferredNames = (execution.prepared.metadata?.deferredToolNames as string[]) ?? [];
        botSystemPrompt = execution.prepared.messages.find((m) => m.role === 'system')?.content ?? '';
        discoveredBrowser = (await execution.callTool(attemptId, 'disc-1', 'tool_call', {
          name: 'app_capabilities',
          arguments: { scope: 'control', section: 'browser' },
        })) as Data;
        return { text: 'ok' };
      },
    };
    runtime.configure(domains, models);
    runtime.resume();

    const sent = domains.handlers['conversations.send']!({
      botId: bot.id,
      sessionId: conv.id,
      requestId: 'budget-check-1',
      text: 'Hello',
    }) as { runId: string };
    const settled = await runtime.runs.wait(sent.runId);
    equal(settled.status, 'succeeded');

    const totalEagerBytes = Buffer.byteLength(JSON.stringify(preparedTools), 'utf8');
    ok(totalEagerBytes < 12_000, `Expected Eager tools payload < 12000 bytes, got ${totalEagerBytes}`);
    ok(deferredNames.includes('browser_read'));
    ok(deferredNames.includes('browser_screenshot'));
    ok(deferredNames.includes('browser_handoff'));
    match(botSystemPrompt, /Built-in Browser/);
    equal(discoveredBrowser?.section, 'browser');
    equal(discoveredBrowser?.settingsPath, 'settings/mcp/local');
  } finally {
    await runtime.shutdown();
    await domains.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('Flow capability alignment: default workspace_auto read access, signal-gated Flow prompt, manual Flow browser_handoff parity, and unattended Flow browser_handoff blocking', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tidehand-flow-align-'));
  const dataRoot = join(root, 'data');
  const wsDir = join(root, 'workspace');
  mkdirSync(dataRoot, { recursive: true });
  mkdirSync(wsDir, { recursive: true });
  writeFileSync(join(wsDir, 'notes.txt'), 'Flow read symmetry check', 'utf8');

  const store = openWorkspace(dataRoot);
  const runtime = createRuntime(store);
  const domains = createDomains(store, runtime.runs, createMemorySecrets(), undefined, {
    root: dataRoot,
    browserProfileRoot: dataRoot,
  });

  try {
    const flow = domains.handlers['flows.save']!({
      name: 'Read Workspace Flow',
      goal: 'Read notes and check browser',
      steps: [{ instruction: 'Read notes.txt' }],
      output: 'Summary',
      workspacePath: wsDir,
    }) as Item;

    let flowDirectTools: string[] = [];
    let manualFlowDeferredTools: string[] = [];
    let unattendedFlowDeferredTools: string[] = [];
    let flowSystemPrompt = '';
    let readText = '';

    const models: Models = {
      handlers: {},
      async execute(execution) {
        const attemptId = execution.attempt({ model: 'mock' });
        const deferred = (execution.prepared.metadata?.deferredToolNames as string[]) ?? [];
        if (execution.run.request.trigger === 'schedule') {
          unattendedFlowDeferredTools = deferred;
          await rejects(
            () => execution.callTool(attemptId, 'h1', 'browser_handoff', { reason: 'login', note: 'Sign in' }),
            (err) =>
              err instanceof HostError &&
              (err.code === 'TOOL_NOT_AVAILABLE' || err.code === 'BROWSER_HANDOFF_UNAVAILABLE_UNATTENDED'),
          );
          return { text: 'scheduled-ok' };
        }
        flowDirectTools = (execution.prepared.tools ?? []).map((t) => t.name);
        manualFlowDeferredTools = deferred;
        flowSystemPrompt = execution.prepared.messages.find((m) => m.role === 'system')?.content ?? '';
        const res = (await execution.callTool(attemptId, 'r1', 'read_file', { path: 'notes.txt' })) as Data;
        readText = String(res.text ?? '');
        return { text: readText };
      },
    };
    runtime.configure(domains, models);
    runtime.resume();

    const started = domains.handlers['flows.start']!({
      flowId: flow.id,
      requestId: 'flow-align-1',
      input: {},
    }) as { runId: string };
    const settled = await runtime.runs.wait(started.runId);
    equal(settled.status, 'succeeded');
    equal(readText, 'Flow read symmetry check');
    ok(flowDirectTools.includes('read_file'));
    ok(flowDirectTools.includes('browser_open'));
    ok(manualFlowDeferredTools.includes('browser_read'));
    ok(
      manualFlowDeferredTools.includes('browser_handoff'),
      'manual interactive Flow should align with BOT and expose browser_handoff',
    );
    match(flowSystemPrompt, /Unattended Flow runs cannot pause for interactive browser_handoff/);

    const scheduledRun = runtime.runs.start({
      requestId: 'flow-align-scheduled-1',
      trigger: 'schedule',
      executor: { kind: 'flow', id: flow.id },
      target: { flowId: flow.id },
      input: {},
      origin: { kind: 'schedule', unattended: true },
    });
    const scheduledSettled = await runtime.runs.wait(scheduledRun.id);
    equal(scheduledSettled.status, 'succeeded');
    ok(
      !unattendedFlowDeferredTools.includes('browser_handoff'),
      'browser_handoff must be hidden in unattended/scheduled Flow runs',
    );
  } finally {
    await runtime.shutdown();
    await domains.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('Playwright P0 full workflow: browser_open, aria snapshot refs, browser_act, browser_read, managed screenshot attachment, tabs, console/network, evaluate taint guard', async (t) => {
  if (!detectLocalChromiumBinary()) {
    t.skip('No local Chromium/Chrome binary available');
    return;
  }

  const root = mkdtempSync(join(tmpdir(), 'tidehand-browser-p0-e2e-'));
  const html = `<!doctype html>
<html>
<head><meta charset="utf-8"><title>P0 Browser Test</title></head>
<body>
  <main>
    <h1>Welcome to TideHand</h1>
    <p>Article body with structured text for pagination verification.</p>
    <label for="search">Search</label>
    <input id="search" type="text" placeholder="Search" />
    <label for="secret">Password</label>
    <input id="secret" type="password" value="top-secret-123" />
    <button id="apply" type="button" onclick="console.log('applied:' + document.getElementById('search').value); document.getElementById('out').textContent = 'Applied: ' + document.getElementById('search').value;">Apply</button>
    <div id="out">Idle</div>
  </main>
</body>
</html>`;

  const server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(html);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  const pageUrl = `http://127.0.0.1:${port}/`;

  const store = openWorkspace(root);
  const runtime = createRuntime(store);
  const domains = createDomains(store, runtime.runs, createMemorySecrets(), undefined, {
    root,
    browserProfileRoot: root,
  });

  const approvals: Data[] = [];
  runtime.onAttention({
    onCreated(record) {
      approvals.push(record.details);
      const current = runtime.getAttention(record.id);
      if (!current) return;
      runtime.handlers['attention.respond']!({
        attentionId: current.id,
        expectedVersion: current.version,
        requestId: `allow-${current.id}`,
        decision: 'allow',
      });
    },
  });

  try {
    const bot = domains.handlers['bots.save']!({ name: 'P0 Bot', role: 'Browser E2E' }) as Item;
    const conv = domains.handlers['conversations.create']!({ botId: bot.id, title: 'E2E' }) as Item;

    let openRes: Data | undefined;
    let snapRes: Data | undefined;
    let readRes: Data | undefined;
    let shotRes: Data | undefined;
    let tabsRes: Data | undefined;
    let diagRes: Data | undefined;
    let evalTitleBeforeTaint = '';
    let evalBlocked = false;

    const models: Models = {
      handlers: {},
      async execute(execution) {
        const attemptId = execution.attempt({ model: 'mock' });
        // Opening 127.0.0.1 with default allowLocalhost=false triggers LOCALHOST_ACCESS_REVIEW approval
        openRes = (await execution.callTool(attemptId, 'c1', 'browser_open', { url: pageUrl })) as Data;
        snapRes = (await execution.callTool(attemptId, 'c2', 'browser_snapshot', {})) as Data;

        // Fill search box and click Apply via browser_act
        await execution.callTool(attemptId, 'c3', 'browser_act', {
          action: 'fill',
          selector: '#search',
          text: 'playwright-ok',
        });
        await execution.callTool(attemptId, 'c4', 'browser_act', { action: 'click', selector: '#apply' });

        // Deferred browser_read via tool_call
        readRes = (await execution.callTool(attemptId, 'c5', 'tool_call', {
          name: 'browser_read',
          arguments: { offset: 0, maxChars: 2000 },
        })) as Data;

        // Deferred browser_screenshot stages a managed attachment
        shotRes = (await execution.callTool(attemptId, 'c6', 'tool_call', {
          name: 'browser_screenshot',
          arguments: {},
        })) as Data;

        // Deferred browser_tabs list
        tabsRes = (await execution.callTool(attemptId, 'c7', 'tool_call', {
          name: 'browser_tabs',
          arguments: { action: 'list' },
        })) as Data;

        // Deferred browser_console_network captures console.log
        diagRes = (await execution.callTool(attemptId, 'c8', 'tool_call', {
          name: 'browser_console_network',
          arguments: { kind: 'console' },
        })) as Data;

        // Before touching a password field, browser_evaluate returns bounded result
        const evalOk = (await execution.callTool(attemptId, 'c9a', 'tool_call', {
          name: 'browser_evaluate',
          arguments: { expression: 'document.title' },
        })) as Data;
        evalTitleBeforeTaint = String(evalOk.result ?? '');

        // Interacting with a password field taints the tab; subsequent browser_evaluate MUST be blocked
        await execution.callTool(attemptId, 'c9b', 'browser_act', {
          action: 'fill',
          selector: '#secret',
          text: 'demo-pw',
        });
        try {
          await execution.callTool(attemptId, 'c9c', 'tool_call', {
            name: 'browser_evaluate',
            arguments: { expression: 'document.title' },
          });
        } catch (err) {
          if (err instanceof HostError && err.code === 'BROWSER_SECRET_TAINT_BLOCKED') {
            evalBlocked = true;
          } else {
            throw err;
          }
        }
        return { text: 'p0 e2e ok' };
      },
    };
    runtime.configure(domains, models);
    runtime.resume();

    const sent = domains.handlers['conversations.send']!({
      botId: bot.id,
      sessionId: conv.id,
      requestId: 'p0-e2e-1',
      text: 'Run full P0 test',
    }) as { runId: string };
    const settled = await runtime.runs.wait(sent.runId);
    equal(settled.status, 'succeeded');

    // Verify localhost approval fired
    ok(
      approvals.some((a) => a.reason === 'LOCALHOST_ACCESS_REVIEW'),
      'Expected LOCALHOST_ACCESS_REVIEW approval',
    );
    equal(openRes?.title, 'P0 Browser Test');
    ok(
      typeof snapRes?.tree === 'string' && String(snapRes.tree).length > 0,
      'Expected non-empty ARIA tree in snapshot',
    );
    ok(!String(snapRes?.tree).includes('top-secret-123'), 'Password value must never leak in ARIA tree');
    match(String(readRes?.content), /Applied: playwright-ok/);
    ok(
      typeof shotRes?.attachmentId === 'string' && String(shotRes.attachmentId).length > 0,
      'Screenshot must be staged as a managed attachment',
    );
    ok(Array.isArray(tabsRes?.tabs) && (tabsRes.tabs as unknown[]).length >= 1);
    ok(
      Array.isArray(diagRes?.console) &&
        (diagRes.console as Data[]).some((c) => String(c.text).includes('applied:playwright-ok')),
    );
    equal(evalTitleBeforeTaint, 'P0 Browser Test');
    equal(evalBlocked, true, 'browser_evaluate must be blocked on password-tainted tab');
  } finally {
    await runtime.shutdown();
    await domains.close();
    store.close();
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(root, { recursive: true, force: true });
  }
});
