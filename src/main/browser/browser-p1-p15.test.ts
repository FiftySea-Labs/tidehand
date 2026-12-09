import { equal, match, ok, rejects, throws } from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { HostError, type AttachmentMeta, type Data, type Item, type Models } from '../../shared/host';
import { createDomains } from '../domains';
import { ATTACH_FILE_SPEC } from '../domains/attach-file-tool';
import type { DomainSecrets } from '../domains/mcp';
import { createToolResultCache, READ_TOOL_RESULT_SPEC, TOOL_RESULT_OVERFLOW_BYTES } from '../domains/tool-result-cache';
import { executeWebFetch } from '../domains/web-fetch';
import { createRuntime } from '../runtime/runs';
import { openWorkspace } from '../storage/sqlite';
import { detectLocalChromiumBinary, importSingleSiteCookies, normalizeImportSite, parseCookiePayload } from './index';
import { runSandboxedBrowserScript } from './script-runner';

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

test('P1/P1.5 tools stay deferred within 12KB Eager budget for both BOT and Flow', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tidehand-p1-budget-'));
  const store = openWorkspace(root);
  const runtime = createRuntime(store);
  const domains = createDomains(store, runtime.runs, createMemorySecrets(), undefined, {
    root,
    browserProfileRoot: root,
  });

  try {
    const bot = domains.handlers['bots.save']!({ name: 'Budget Bot', role: 'Assistant' }) as Item;
    const flow = domains.handlers['flows.save']!({
      name: 'Budget Flow',
      goal: 'Export report',
      steps: [{ instruction: 'Summarize data' }],
      output: 'Markdown',
    }) as Item;
    const conv = domains.handlers['conversations.create']!({ botId: bot.id, title: 'Budget' }) as Item;

    let botEagerBytes = 0;
    let botDirect: string[] = [];
    let botDeferred: string[] = [];
    let flowEagerBytes = 0;
    let flowDirect: string[] = [];
    let flowDeferred: string[] = [];

    const models: Models = {
      handlers: {},
      async execute(execution) {
        execution.attempt({ model: 'mock' });
        const bytes = Buffer.byteLength(JSON.stringify(execution.prepared.tools ?? []), 'utf8');
        const direct = (execution.prepared.tools ?? []).map((t) => t.name);
        const deferred = (execution.prepared.metadata?.deferredToolNames as string[]) ?? [];
        if (execution.run.request.executor.kind === 'bot') {
          botEagerBytes = bytes;
          botDirect = direct;
          botDeferred = deferred;
        } else {
          flowEagerBytes = bytes;
          flowDirect = direct;
          flowDeferred = deferred;
        }
        return { text: 'ok' };
      },
    };
    runtime.configure(domains, models);
    runtime.resume();

    const sent = domains.handlers['conversations.send']!({
      botId: bot.id,
      sessionId: conv.id,
      requestId: 'req-budget-bot',
      text: 'hi',
    }) as { runId: string };
    equal((await runtime.runs.wait(sent.runId)).status, 'succeeded');

    ok(botEagerBytes <= 12_000, `BOT eager tool budget exceeded: ${botEagerBytes} > 12000`);
    ok(botDirect.includes(ATTACH_FILE_SPEC.name), 'BOT should expose attach_file directly');
    for (const expected of [
      READ_TOOL_RESULT_SPEC.name,
      'browser_upload',
      'browser_fill_secret',
      'browser_run_script',
      'browser_export_pdf',
    ]) {
      ok(botDeferred.includes(expected), `Expected ${expected} in BOT deferredToolNames`);
    }

    const started = domains.handlers['flows.start']!({
      flowId: flow.id,
      requestId: 'req-budget-flow',
      input: {},
    }) as { runId: string };
    equal((await runtime.runs.wait(started.runId)).status, 'succeeded');

    ok(flowEagerBytes <= 12_000, `Flow eager tool budget exceeded: ${flowEagerBytes} > 12000`);
    ok(flowDirect.includes(ATTACH_FILE_SPEC.name), 'Flow should expose attach_file directly');
    ok(flowDeferred.includes(READ_TOOL_RESULT_SPEC.name), 'Flow should expose read_tool_result');
    ok(flowDeferred.includes('browser_export_pdf'), 'Flow should expose browser_export_pdf');
    ok(flowDeferred.includes('browser_handoff'), 'Manual Flow should expose browser_handoff in parity with BOT');

    const scheduledRun = runtime.runs.start({
      requestId: 'req-budget-flow-scheduled',
      trigger: 'schedule',
      executor: { kind: 'flow', id: flow.id },
      target: { flowId: flow.id },
      input: {},
      origin: { kind: 'schedule', unattended: true },
    });
    equal((await runtime.runs.wait(scheduledRun.id)).status, 'succeeded');
    ok(!flowDeferred.includes('browser_handoff'), 'Unattended/scheduled Flow must NOT expose browser_handoff');
  } finally {
    await runtime.shutdown();
    await domains.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('read_tool_result spills >24KB outputs losslessly, supports pagination, and clears on run settle', () => {
  const cache = createToolResultCache();
  const small = { url: 'https://example.com', content: 'hello' };
  equal(cache.spillIfNeeded('run-1', 'web_fetch', small), small);

  const bigBody = 'A'.repeat(TOOL_RESULT_OVERFLOW_BYTES) + 'MIDDLE_MARKER' + 'Z'.repeat(8_000);
  const spilled = cache.spillIfNeeded('run-1', 'web_fetch', {
    url: 'https://example.com/long',
    title: 'Long Page',
    content: bigBody,
  }) as Data;

  equal(spilled.overflowTruncated, true);
  equal(spilled.url, 'https://example.com/long');
  equal(spilled.title, 'Long Page');
  equal(typeof spilled.resultId, 'string');
  const resultId = String(spilled.resultId);

  let reconstructed = '';
  let offset = 0;
  let pages = 0;
  while (true) {
    const page = cache.read('run-1', { resultId, offset, maxChars: 12_000 });
    reconstructed += String(page.content);
    pages++;
    if (!page.hasMore) break;
    offset = Number(page.nextOffset);
    ok(pages < 10, 'Pagination should terminate');
  }
  equal(reconstructed, bigBody);
  ok(reconstructed.includes('MIDDLE_MARKER'));

  cache.clearRun('run-1');
  throws(
    () => cache.read('run-1', { resultId, offset: 0 }),
    (err) => err instanceof HostError && err.code === 'TOOL_RESULT_NOT_FOUND',
  );
});

test('attach_file attaches workspace deliverables to BOT messages & Flow results and blocks sensitive/outside paths', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tidehand-attach-file-'));
  const dataRoot = join(root, 'data');
  const ws = join(root, 'workspace');
  const outside = join(root, 'outside');
  mkdirSync(dataRoot, { recursive: true });
  mkdirSync(ws, { recursive: true });
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(ws, 'report.csv'), 'metric,value\nusers,42\n', 'utf8');
  writeFileSync(join(ws, '.env'), 'SECRET=topsecret\n', 'utf8');
  writeFileSync(join(outside, 'secret.txt'), 'nope', 'utf8');
  symlinkSync(join(outside, 'secret.txt'), join(ws, 'escape-link.txt'));

  const store = openWorkspace(dataRoot);
  const runtime = createRuntime(store);
  const domains = createDomains(store, runtime.runs, createMemorySecrets(), undefined, {
    root: dataRoot,
    browserProfileRoot: dataRoot,
  });

  try {
    const bot = domains.handlers['bots.save']!({
      name: 'Analyst Bot',
      role: 'Exports reports',
      workspacePath: ws,
      permissionPolicy: 'workspace_auto',
    }) as Item;
    const conv = domains.handlers['conversations.create']!({ botId: bot.id, title: 'CSV Report' }) as Item;
    const flow = domains.handlers['flows.save']!({
      name: 'Report Flow',
      goal: 'Attach CSV',
      workspacePath: ws,
      permissionPolicy: 'workspace_auto',
      steps: [{ instruction: 'Attach report.csv' }],
      output: 'CSV deliverable',
    }) as Item;

    let envErrCode = '';
    let symErrCode = '';

    const models: Models = {
      handlers: {},
      async execute(execution) {
        const attemptId = execution.attempt({ model: 'mock' });
        if (execution.run.request.executor.kind === 'flow') {
          await execution.callTool(attemptId, 'tc-flow-attach', 'tool_call', {
            name: 'attach_file',
            arguments: { path: 'report.csv', caption: 'Daily metrics' },
          });
          return { text: 'Attached daily CSV report.' };
        }
        await execution.callTool(attemptId, 'tc-ok', 'tool_call', {
          name: 'attach_file',
          arguments: { path: 'report.csv' },
        });
        try {
          await execution.callTool(attemptId, 'tc-env', 'tool_call', {
            name: 'attach_file',
            arguments: { path: '.env' },
          });
        } catch (err) {
          envErrCode = err instanceof HostError ? err.code : String(err);
        }
        try {
          await execution.callTool(attemptId, 'tc-sym', 'tool_call', {
            name: 'attach_file',
            arguments: { path: 'escape-link.txt' },
          });
        } catch (err) {
          symErrCode = err instanceof HostError ? err.code : String(err);
        }
        return { text: 'Here is your CSV report.' };
      },
    };
    runtime.configure(domains, models);
    runtime.resume();

    // 1. BOT run
    const sent = domains.handlers['conversations.send']!({
      botId: bot.id,
      sessionId: conv.id,
      requestId: 'req-attach-bot',
      text: 'Send report.csv',
    }) as { runId: string };
    equal((await runtime.runs.wait(sent.runId)).status, 'succeeded');

    const page = domains.handlers['conversations.page']!({ botId: bot.id, sessionId: conv.id }) as {
      items: Array<{ role: string; attachments?: AttachmentMeta[] }>;
    };
    const assistantMsg = page.items.find((m) => m.role === 'assistant');
    ok(
      assistantMsg?.attachments && assistantMsg.attachments.length === 1,
      'Expected 1 safe attachment on assistant reply',
    );
    equal(assistantMsg.attachments[0]!.name, 'report.csv');
    equal(envErrCode, 'SENSITIVE_PATH_BLOCKED');
    equal(symErrCode, 'RESOURCE_OUT_OF_SCOPE');

    // 2. Flow run
    const started = domains.handlers['flows.start']!({
      flowId: flow.id,
      requestId: 'req-attach-flow',
      input: {},
    }) as { runId: string };
    const finishedFlowRun = await runtime.runs.wait(started.runId);
    equal(finishedFlowRun.status, 'succeeded');
    const flowAttachments = finishedFlowRun.result?.attachments as AttachmentMeta[] | undefined;
    ok(Array.isArray(flowAttachments) && flowAttachments.length === 1, 'Expected staged attachment on Flow result');
    equal(flowAttachments[0]!.name, 'report.csv');
  } finally {
    await runtime.shutdown();
    await domains.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('web_fetch emits browserFallbackRecommended on 403/429 and sparse SPA HTML shells', async () => {
  const originalFetch = globalThis.fetch;
  const signal = new AbortController().signal;
  try {
    // Use public IP literal 1.1.1.1 so SSRF guard validates without depending on external DNS.
    globalThis.fetch = (async () =>
      new Response('Access Denied', { status: 403, headers: { 'content-type': 'text/html' } })) as typeof fetch;
    await rejects(
      () => executeWebFetch({ url: 'https://1.1.1.1/protected' }, signal),
      (err) =>
        err instanceof HostError &&
        err.code === 'WEB_FETCH_HTTP_ERROR' &&
        err.details?.browserFallbackRecommended === true &&
        typeof err.details?.hint === 'string',
    );

    globalThis.fetch = (async () =>
      new Response(
        '<!doctype html><html><head><title>App</title><script src="/bundle.js"></script><script>window.__APP__=1;</script></head><body><div id="root"></div><noscript>Please enable JavaScript to continue.</noscript></body></html>',
        { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } },
      )) as typeof fetch;
    const spa = await executeWebFetch({ url: 'https://1.1.1.1/spa' }, signal);
    equal(spa.browserFallbackRecommended, true);
    equal(typeof spa.browserFallbackHint, 'string');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('runSandboxedBrowserScript enforces V8 isolation, blocks escapes, and caps steps & timeout', async () => {
  const noopHelpers = {
    goto: async (url: string) => ({ url }),
    snapshot: async () => ({ elements: [] }),
    read: async () => ({ content: 'hello' }),
    click: async (target: string) => ({ clicked: target }),
    fill: async (target: string, value: string) => ({ target, value }),
    press: async (key: string) => ({ key }),
    scroll: async () => ({ ok: true }),
    wait: async (ms: number) => ({ waitedMs: ms }),
    url: async () => 'https://example.com',
    title: async () => 'Example',
  };

  const okRes = await runSandboxedBrowserScript(
    `
      await goto('https://example.com');
      log('opened page');
      const t = await title();
      return { pageTitle: t, hasProcess: typeof process, hasRequire: typeof require };
    `,
    noopHelpers,
  );
  equal(okRes.stepsUsed, 2);
  equal(okRes.logs[0], 'opened page');
  equal((okRes.result as Data).pageTitle, 'Example');
  equal((okRes.result as Data).hasProcess, 'undefined');
  equal((okRes.result as Data).hasRequire, 'undefined');

  await rejects(
    () => runSandboxedBrowserScript(`return ({}).constructor.constructor('return process')();`, noopHelpers),
    (err) => err instanceof HostError && err.code === 'BROWSER_SCRIPT_FAILED',
  );

  await rejects(
    () => runSandboxedBrowserScript(`for (let i = 0; i < 6; i++) { await url(); }`, noopHelpers, { maxSteps: 3 }),
    (err) => err instanceof HostError && err.code === 'BROWSER_SCRIPT_STEP_LIMIT',
  );

  await rejects(
    () => runSandboxedBrowserScript(`while (true) {}`, noopHelpers, { timeoutMs: 1_000 }),
    (err) => err instanceof HostError && err.code === 'BROWSER_SCRIPT_TIMEOUT',
  );
});

test('Single-site Cookie import validates domains, refuses Google, filters CHIPS/expired, and never echoes secrets', async () => {
  equal(normalizeImportSite('https://X.COM/home'), 'x.com');
  throws(
    () => normalizeImportSite('accounts.google.com'),
    (err) => err instanceof HostError && err.code === 'BROWSER_COOKIE_GOOGLE_REFUSED',
  );
  throws(
    () => normalizeImportSite('youtube.com'),
    (err) => err instanceof HostError && err.code === 'BROWSER_COOKIE_GOOGLE_REFUSED',
  );
  throws(
    () => normalizeImportSite('localhost'),
    (err) => err instanceof HostError && err.code === 'BROWSER_COOKIE_SITE_INVALID',
  );

  const nowSec = Math.floor(Date.now() / 1000);
  const jsonPayload = JSON.stringify([
    {
      name: 'auth_token',
      value: 'SUPER_SECRET_COOKIE_VALUE_12345',
      domain: '.x.com',
      path: '/',
      secure: true,
      httpOnly: true,
      sameSite: 'None',
      expirationDate: nowSec + 3600,
    },
    { name: 'expired_tok', value: 'OLD', domain: '.x.com', path: '/', secure: true, expirationDate: nowSec - 60 },
    {
      name: 'chips_tok',
      value: 'CHIPS',
      domain: '.x.com',
      path: '/',
      secure: true,
      partitionKey: { topLevelSite: 'https://x.com' },
    },
    { name: 'other_site', value: 'OTHER', domain: '.github.com', path: '/', secure: true },
  ]);
  const parsedJson = parseCookiePayload(jsonPayload);
  equal(parsedJson.cookies.length, 4);

  const writtenCookies: Array<{ name: string; domain: string }> = [];
  const summary = await importSingleSiteCookies({
    site: 'x.com',
    sourceLabel: 'pasted-cookies',
    rawCookies: parsedJson.cookies,
    initialSkipped: parsedJson.skipped,
    nowSec,
    sink: {
      async writeCookies(cookies) {
        for (const c of cookies) writtenCookies.push({ name: c.name, domain: c.domain });
        return { written: cookies.length, refused: 0 };
      },
    },
  });

  equal(summary.imported, 1);
  equal(summary.skipped, 3);
  equal(summary.skipReasons.expired, 1);
  equal(summary.skipReasons.partitioned, 1);
  equal(summary.skipReasons.other_site, 1);
  equal(writtenCookies.length, 1);
  equal(writtenCookies[0]!.name, 'auth_token');
  ok(!JSON.stringify(summary).includes('SUPER_SECRET_COOKIE_VALUE_12345'), 'Summary must NEVER leak cookie plaintext');

  const netscape = [
    '# Netscape HTTP Cookie File',
    `#HttpOnly_.github.com\tTRUE\t/\tTRUE\t${nowSec + 7200}\tuser_session\tGH_SECRET_999`,
  ].join('\n');
  const parsedNetscape = parseCookiePayload(netscape);
  equal(parsedNetscape.cookies.length, 1);
  equal(parsedNetscape.cookies[0]!.httpOnly, true);
  equal(parsedNetscape.cookies[0]!.name, 'user_session');
});

test('Real Playwright P1 & P1.5 e2e through full Tools & F10 stack: upload, Vault fill_secret + taint, run_script, export_pdf, and interactive handoff', async (t) => {
  if (!detectLocalChromiumBinary()) {
    t.skip('No local Chromium binary detected');
    return;
  }

  const root = mkdtempSync(join(tmpdir(), 'tidehand-browser-p1-e2e-'));
  const dataRoot = join(root, 'data');
  const ws = join(root, 'workspace');
  mkdirSync(dataRoot, { recursive: true });
  mkdirSync(ws, { recursive: true });
  const uploadSample = join(ws, 'brief.txt');
  writeFileSync(uploadSample, 'TideHand P1 Upload Sample', 'utf8');

  const server = createServer((req, res) => {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    if (req.url === '/upload') {
      res.end(`<!doctype html><html><head><title>Upload Test</title></head><body>
        <input id="file-in" type="file" onchange="document.getElementById('out').textContent = this.files[0]?.name || ''" />
        <div id="out">none</div>
      </body></html>`);
      return;
    }
    if (req.url === '/secret') {
      res.end(`<!doctype html><html><head><title>Vault Login</title></head><body>
        <input id="pwd" type="password" name="password" />
        <div id="len">0</div>
        <script>
          document.getElementById('pwd').addEventListener('input', (e) => {
            document.getElementById('len').textContent = String(e.target.value.length);
          });
        </script>
      </body></html>`);
      return;
    }
    res.end(`<!doctype html><html><head><title>Report Page</title></head><body>
      <main><h1>Quarterly Report</h1><p id="status">initial</p>
      <button id="step-btn" onclick="document.getElementById('status').textContent='updated'">Run Step</button>
      <button id="del-btn">Delete account</button>
      </main>
    </body></html>`);
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;

  const store = openWorkspace(dataRoot);
  const runtime = createRuntime(store);
  const domains = createDomains(store, runtime.runs, createMemorySecrets(), undefined, {
    root: dataRoot,
    browserProfileRoot: dataRoot,
  });

  try {
    await domains.handlers['browser.saveSettings']!({ allowLocalhost: true, headless: true });
    await domains.handlers['vault.set']!({
      name: 'demo_api_password',
      value: 'MySuperSecretVaultPass!42',
      scope: 'custom',
    });

    const bot = domains.handlers['bots.save']!({
      name: 'Browser Power Bot',
      role: 'Automates browser tasks',
      workspacePath: ws,
      permissionPolicy: 'trusted',
    }) as Item;
    const conv = domains.handlers['conversations.create']!({ botId: bot.id, title: 'P1.5 E2E' }) as Item;

    const approvalReasons: string[] = [];
    let takeoverDuringHandoff = false;

    // Auto-approve F10 attention items generated during the run while inspecting their details.
    const approvalWatcher = setInterval(() => {
      const pending = (
        runtime.handlers['attention.list']!({}) as Array<{
          id: string;
          version: number;
          status: string;
          details: Data;
        }>
      ).filter((item) => item.status === 'pending' || item.status === 'waiting');
      for (const item of pending) {
        approvalReasons.push(String(item.details.reason ?? item.details.type ?? 'unknown'));
        if (item.details.type === 'browser_handoff') {
          const settingsNow = domains.handlers['browser.settings']!({}) as Data;
          takeoverDuringHandoff = settingsNow.humanTakeover === true;
        }
        runtime.handlers['attention.respond']!({
          attentionId: item.id,
          expectedVersion: item.version,
          requestId: `approve-${item.id}`,
          decision: 'allow',
        });
      }
    }, 25);

    let uploadRes: Data = {};
    let afterUploadText = '';
    let pdfRes: Data = {};
    let scriptRes: Data = {};
    let scriptDeleteBlocked = '';
    let fillRes: Data = {};
    let secretLenText = '';
    let taintEvalBlocked = '';
    let taintScriptBlocked = '';
    let handoffRes: Data = {};

    const models: Models = {
      handlers: {},
      async execute(execution) {
        const attemptId = execution.attempt({ model: 'mock' });

        // 1. browser_upload (triggers F10 BROWSER_FILE_UPLOAD approval)
        await execution.callTool(attemptId, 'open-up', 'browser_open', { url: `${baseUrl}/upload` });
        uploadRes = (await execution.callTool(attemptId, 'do-up', 'tool_call', {
          name: 'browser_upload',
          arguments: { selector: '#file-in', paths: ['brief.txt'] },
        })) as Data;
        const readUp = (await execution.callTool(attemptId, 'read-up', 'tool_call', {
          name: 'browser_read',
          arguments: {},
        })) as Data;
        afterUploadText = String(readUp.content ?? '');

        // 2. browser_export_pdf (stages deliverable PDF onto assistant message!)
        await execution.callTool(attemptId, 'open-rep', 'browser_open', { url: `${baseUrl}/report` });
        pdfRes = (await execution.callTool(attemptId, 'do-pdf', 'tool_call', {
          name: 'browser_export_pdf',
          arguments: { fileName: 'quarterly-report.pdf', format: 'A4' },
        })) as Data;

        // 3. browser_run_script (multi-step success + sensitive Delete button blocked!)
        scriptRes = (await execution.callTool(attemptId, 'do-script', 'tool_call', {
          name: 'browser_run_script',
          arguments: {
            script: `
              await click('#step-btn');
              const txt = await read();
              return { content: txt.content };
            `,
          },
        })) as Data;

        try {
          await execution.callTool(attemptId, 'do-script-del', 'tool_call', {
            name: 'browser_run_script',
            arguments: { script: `await click('#del-btn');` },
          });
        } catch (err) {
          scriptDeleteBlocked = err instanceof HostError ? err.code : String(err);
        }

        // 4. browser_fill_secret (auto-allowed under trusted owner policy, zero plaintext, activates SecretTaintTracker!)
        await execution.callTool(attemptId, 'open-sec', 'browser_open', { url: `${baseUrl}/secret` });
        fillRes = (await execution.callTool(attemptId, 'do-fill', 'tool_call', {
          name: 'browser_fill_secret',
          arguments: { selector: '#pwd', vaultName: 'demo_api_password' },
        })) as Data;
        const readSec = (await execution.callTool(attemptId, 'read-sec', 'tool_call', {
          name: 'browser_read',
          arguments: {},
        })) as Data;
        secretLenText = String(readSec.content ?? '');

        try {
          await execution.callTool(attemptId, 'taint-eval', 'tool_call', {
            name: 'browser_evaluate',
            arguments: { expression: 'document.getElementById("pwd").value' },
          });
        } catch (err) {
          taintEvalBlocked = err instanceof HostError ? err.code : String(err);
        }
        try {
          await execution.callTool(attemptId, 'taint-script', 'tool_call', {
            name: 'browser_run_script',
            arguments: { script: 'return await title();' },
          });
        } catch (err) {
          taintScriptBlocked = err instanceof HostError ? err.code : String(err);
        }

        // 5. Interactive browser_handoff wait-and-resume via F10 approval!
        handoffRes = (await execution.callTool(attemptId, 'do-handoff', 'tool_call', {
          name: 'browser_handoff',
          arguments: { reason: 'captcha', note: 'Complete check and click Continue.' },
        })) as Data;

        return { text: 'All P1 & P1.5 browser tasks completed.' };
      },
    };
    runtime.configure(domains, models);
    runtime.resume();

    try {
      const sent = domains.handlers['conversations.send']!({
        botId: bot.id,
        sessionId: conv.id,
        requestId: 'req-p15-e2e',
        text: 'Run full P1.5 browser pipeline',
      }) as { runId: string };
      const settled = await runtime.runs.wait(sent.runId);
      equal(settled.status, 'succeeded', `Run failed: ${settled.error ?? ''} ${settled.errorDetail ?? ''}`);
    } finally {
      clearInterval(approvalWatcher);
    }

    // Assertions
    equal(uploadRes.count, 1);
    equal((uploadRes.uploaded as string[])[0], 'brief.txt');
    match(afterUploadText, /brief\.txt/);

    equal(pdfRes.name, 'quarterly-report.pdf');
    ok(Number(pdfRes.bytes) > 500, 'Generated PDF should be non-trivial');
    equal(readFileSync(String(pdfRes.path)).subarray(0, 5).toString('ascii'), '%PDF-');

    // Verify PDF was automatically attached to the assistant reply message!
    const page = domains.handlers['conversations.page']!({ botId: bot.id, sessionId: conv.id }) as {
      items: Array<{ role: string; attachments?: AttachmentMeta[] }>;
    };
    const assistantMsg = page.items.find((m) => m.role === 'assistant');
    ok(
      assistantMsg?.attachments?.some((a) => a.name === 'quarterly-report.pdf'),
      'Exported PDF should attach to assistant reply',
    );

    match(String((scriptRes.result as Data).content), /updated/);
    equal(scriptDeleteBlocked, 'BROWSER_SCRIPT_SENSITIVE_ACTION_BLOCKED');

    equal(fillRes.filled, true);
    equal(fillRes.secretTaintActive, true);
    ok(!JSON.stringify(fillRes).includes('MySuperSecretVaultPass!42'), 'Plaintext secret must NEVER leak');
    match(secretLenText, /25/);
    equal(taintEvalBlocked, 'BROWSER_SECRET_TAINT_BLOCKED');
    equal(taintScriptBlocked, 'BROWSER_SECRET_TAINT_BLOCKED');

    equal(takeoverDuringHandoff, true, 'Human takeover lock must be active while waiting on handoff');
    equal(handoffRes.handedOff, true);
    equal(handoffRes.resumed, true);
    equal((domains.handlers['browser.settings']!({}) as Data).humanTakeover, false);

    // Under owner `trusted` mode, browser_upload and browser_fill_secret execute without approval popups
    // (while SecretTaint hard isolation remains enforced), whereas explicit browser_handoff still triggers F10 handoff.
    equal(
      approvalReasons.includes('BROWSER_FILE_UPLOAD'),
      false,
      'browser_upload should auto-allow under owner trusted mode',
    );
    equal(
      approvalReasons.includes('VAULT_SECRET_FILL'),
      false,
      'browser_fill_secret should auto-allow under owner trusted mode',
    );
    ok(approvalReasons.includes('BROWSER_HANDOFF_REQUEST'), 'browser_handoff must trigger F10 handoff card');
  } finally {
    await runtime.shutdown();
    await domains.close();
    server.close();
    rmSync(root, { recursive: true, force: true });
  }
});
