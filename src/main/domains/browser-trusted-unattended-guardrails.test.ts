import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { HostError, type Data, type Execution, type PreparedRun, type Run } from '../../shared/host';
import {
  classifyBrowserEvaluateSensitivity,
  ScriptedDocumentGuard,
  SECRET_TAINT_TTL_MS,
  SecretTaintTracker,
} from '../browser/safety';
import { evaluateRunNotification } from '../desktop/notification-policy';
import { createRuntime } from '../runtime/runs';
import { openWorkspace } from '../storage/sqlite';
import { buildAttentionPresentation } from './attention-presenter';
import { createDomains } from './index';
import type { DomainSecrets } from './mcp';
import {
  clearRunBrowserAuthForOrigin,
  consumeRunGuardrailNotices,
  recordRunBrowserAuthRequired,
  recordRunUnattendedBlock,
} from './run-guardrails';
import { TOOL_CALL_NAME } from './tool-registry';
import { isBrowserTrustedRedLine, isUnattendedFailClosedRun } from './trusted-policy';

function createMemorySecrets(): DomainSecrets {
  const map = new Map<string, string>();
  return {
    get: async (k: string) => map.get(k),
    set: async (k: string, v: string) => {
      map.set(k, v);
    },
    remove: async (k: string) => {
      map.delete(k);
    },
  };
}

function makeExecution(
  run: Run,
  prepared: PreparedRun,
  ask: (kind: 'approval' | 'input', details: Data) => Promise<Data>,
): Execution {
  return {
    run,
    prepared,
    signal: new AbortController().signal,
    delta: () => {},
    attempt: () => 'att-0',
    phase: () => {},
    callTool: async () => ({}),
    ask,
  };
}

test('AC-1 & AC-2 (unit): classifyBrowserEvaluateSensitivity separates benign probes from password/payment/taint', () => {
  const apiProbe = `(async()=>{try{const r=await fetch('/i/api/1.1/account/settings.json',{credentials:'include'});return 'status='+r.status;}catch(e){return 'err='+e.message}})()`;
  const benignOnLogin = classifyBrowserEvaluateSensitivity(apiProbe, {
    url: 'https://x.com/i/flow/login',
    hasPasswordInput: true,
    hasPaymentInput: false,
    isTainted: false,
  });
  assert.equal(benignOnLogin.sensitive, false);
  assert.equal(benignOnLogin.pageUrl, 'https://x.com/i/flow/login');
  assert.equal(isBrowserTrustedRedLine('browser_evaluate', benignOnLogin), false);

  const tainted = classifyBrowserEvaluateSensitivity('document.title', {
    url: 'https://x.com/i/flow/login',
    isTainted: true,
  });
  assert.equal(tainted.hardBlockCode, 'BROWSER_SECRET_TAINT_BLOCKED');
  assert.equal(tainted.requiresApproval, false);

  const cookieRead = classifyBrowserEvaluateSensitivity('document.cookie', {
    url: 'https://x.com/home',
  });
  assert.equal(cookieRead.reason, 'BROWSER_EVAL_PASSWORD_ACCESS');
  assert.equal(isBrowserTrustedRedLine('browser_evaluate', cookieRead), true);

  const pwdSelector = classifyBrowserEvaluateSensitivity('document.querySelector(\'input[type="password"]\').value', {
    url: 'https://x.com/i/flow/login',
  });
  assert.equal(pwdSelector.reason, 'BROWSER_EVAL_PASSWORD_ACCESS');
  assert.equal(isBrowserTrustedRedLine('browser_evaluate', pwdSelector), true);

  const paymentSelector = classifyBrowserEvaluateSensitivity(
    'document.querySelector(\'input[name="card_number"]\').value',
    {
      url: 'https://shop.example.com/cart',
    },
  );
  assert.equal(paymentSelector.reason, 'BROWSER_EVAL_PAYMENT_ACCESS');
  assert.equal(isBrowserTrustedRedLine('browser_evaluate', paymentSelector), true);

  const paymentPage = classifyBrowserEvaluateSensitivity('document.body.innerText', {
    url: 'https://shop.example.com/checkout',
  });
  assert.equal(paymentPage.reason, 'BROWSER_EVAL_PAYMENT_PAGE');
  assert.equal(isBrowserTrustedRedLine('browser_evaluate', paymentPage), true);

  // Presenter renders distinct reason keys, current domain, profile name, and concise script preview.
  const presented = buildAttentionPresentation(
    {
      type: 'controlled_browser',
      toolName: 'browser_evaluate',
      reason: 'BROWSER_EVAL_PASSWORD_ACCESS',
      url: 'https://x.com/i/flow/login',
      profileName: 'Default',
      riskLevel: 'high',
      destructive: true,
    },
    'approval',
    {
      rawInput: { expression: 'document.querySelector(\'input[type="password"]\').value' },
    },
  );
  assert.equal(presented.presentation.risk.reasons[0]?.key, 'attention.reason.browserEvalPasswordAccess');
  assert.equal(presented.presentation.preview.kind, 'browser');
  if (presented.presentation.preview.kind === 'browser') {
    assert.equal(presented.presentation.preview.domain, 'x.com');
    assert.equal(presented.presentation.preview.profileName, 'Default');
    assert.equal(presented.presentation.preview.sensitiveField, 'password');
    assert.match(presented.presentation.preview.elementHint ?? '', /password/);
  }
});

test('AC-3 (unit): SecretTaintTracker scopes by origin+pathname with TTL and ScriptedDocumentGuard resets on navigation', () => {
  let clock = 1_000_000;
  const taint = new SecretTaintTracker(SECRET_TAINT_TTL_MS, () => clock);

  taint.mark('tab-1', 'https://x.com/i/flow/login?redirect=/home');
  assert.equal(taint.isTainted('tab-1', 'https://x.com/i/flow/login?step=2'), true);
  // Same origin, different path (post-login redirect) releases taint cleanly.
  assert.equal(taint.isTainted('tab-1', 'https://x.com/home'), false);

  // Re-mark and verify TTL expiry.
  taint.mark('tab-1', 'https://x.com/i/flow/login');
  assert.equal(taint.isTainted('tab-1', 'https://x.com/i/flow/login'), true);
  clock += SECRET_TAINT_TTL_MS + 1;
  assert.equal(taint.isTainted('tab-1', 'https://x.com/i/flow/login'), false);

  const scripted = new ScriptedDocumentGuard();
  scripted.mark('tab-1', 'https://x.com/i/flow/login', 3);
  assert.equal(scripted.isScripted('tab-1', 'https://x.com/i/flow/login', 3), true);
  // Reload / navigation increments navGeneration and clears reverse guard.
  assert.equal(scripted.isScripted('tab-1', 'https://x.com/i/flow/login', 4), false);
});

test('AC-4 & AC-6 (unit): isUnattendedFailClosedRun, guardrail staging, and notification policy', () => {
  const mkRun = (
    trigger: Run['request']['trigger'],
    origin?: Data,
    result?: Data,
    status: Run['status'] = 'succeeded',
  ): Run => ({
    id: 'run-g1',
    version: 1,
    status,
    lastSeq: 0,
    text: 'done',
    request: {
      requestId: 'req-g1',
      trigger,
      executor: { kind: 'flow', id: 'flow-1' },
      target: { flowId: 'flow-1' },
      input: {},
      ...(origin ? { origin } : {}),
    },
    ...(result ? { result } : {}),
    createdAt: Date.now(),
    updatedAt: Date.now(),
  });

  assert.equal(isUnattendedFailClosedRun(mkRun('schedule')), true);
  assert.equal(isUnattendedFailClosedRun(mkRun('schedule_trial')), true);
  assert.equal(isUnattendedFailClosedRun(mkRun('flow_manual', { kind: 'webhook' })), true);
  assert.equal(isUnattendedFailClosedRun(mkRun('flow_manual')), false);
  assert.equal(isUnattendedFailClosedRun(mkRun('bot_message')), false);

  // Notification policy: auth expiry / unattended block overrides noUpdate and on_error_only even on succeeded status.
  const authExpiredRun = mkRun(
    'schedule',
    undefined,
    {
      noUpdate: true,
      browserAuthRequired: { profileKey: 'default', profileName: 'Default', domain: 'x.com', detectedAt: Date.now() },
    },
    'succeeded',
  );
  assert.deepEqual(evaluateRunNotification(authExpiredRun, 'on_error_only'), { deliver: true, kind: 'failure' });
  assert.deepEqual(evaluateRunNotification(authExpiredRun, 'never'), { deliver: false, reason: 'policy_never' });

  // Staging helpers: same-origin non-login clears browserAuthRequired, while unattendedBlocked remains.
  const dir = mkdtempSync(join(tmpdir(), 'th-guardrails-stage-'));
  const store = openWorkspace(dir);
  try {
    recordRunBrowserAuthRequired(store, 'r1', {
      profileKey: 'default',
      profileName: 'Default',
      url: 'https://x.com/i/flow/login',
      domain: 'x.com',
      detectedAt: 100,
    });
    recordRunUnattendedBlock(store, 'r1', {
      toolName: 'browser_evaluate',
      reason: 'BROWSER_EVAL_PASSWORD_ACCESS',
      domain: 'x.com',
      blockedAt: 101,
    });
    clearRunBrowserAuthForOrigin(store, 'r1', 'https://x.com/home');
    const notices = consumeRunGuardrailNotices(store, 'r1');
    assert.equal(notices.browserAuthRequired, undefined);
    assert.equal(notices.unattendedBlocked?.toolName, 'browser_evaluate');
    // Second consume is empty.
    assert.deepEqual(consumeRunGuardrailNotices(store, 'r1'), {});
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('AC-1..AC-6 (e2e Playwright): visible vs hidden login forms, bidirectional taint, unattended fail-closed, and settlement', async () => {
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const url = req.url ?? '/';
    if (url.startsWith('/i/api/1.1/account/settings.json')) {
      res.writeHead(403, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ errors: [{ code: 32, message: 'Could not authenticate you.' }] }));
      return;
    }
    if (url.startsWith('/hidden-modal')) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head><title>Feed</title></head><body>
        <h1>Public Feed</h1>
        <input name="cardTitle" value="Not a payment field" />
        <div aria-hidden="true" style="display:none"><input type="password" name="hidden_pw" /></div>
      </body></html>`);
      return;
    }
    if (url.startsWith('/i/flow/login')) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head><title>Sign in</title></head><body>
        <h1>Sign in to X</h1>
        <form><input id="pw" type="password" autocomplete="current-password" style="width:200px;height:32px" /></form>
      </body></html>`);
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><html><head><title>Home</title></head><body><h1>Home Timeline</h1></body></html>`);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as { port: number }).port;
  const baseUrl = `http://127.0.0.1:${port}`;

  const dir = mkdtempSync(join(tmpdir(), 'th-browser-guard-e2e-'));
  const store = openWorkspace(dir);
  const runtime = createRuntime(store);
  const domains = createDomains(store, runtime.runs, createMemorySecrets(), undefined, {
    root: dir,
    browserProfileRoot: dir,
  });

  try {
    await domains.handlers['browser.saveSettings']!({ enabled: true, headless: true, allowLocalhost: true });
    const flow = (await domains.handlers['flows.save']!({
      name: 'X Scheduled Monitor',
      goal: 'Summarize X list',
      steps: [{ id: 's1', label: 'Fetch', kind: 'instruction', instruction: 'Inspect X list' }],
      output: 'Markdown summary',
      completion: 'List summary generated',
      permissionPolicy: 'trusted',
      silentWhenNoUpdate: true,
    })) as { id: string };

    // Seed a Vault entry for bidirectional taint verification.
    await domains.handlers['vault.set']!({ name: 'X_PASS', value: 'super-secret-value-123', scope: 'custom' });

    // 1. Scheduled trusted Flow: hidden password modal + non-payment `cardTitle` input
    const schedRun = runtime.runs.start({
      requestId: 'req-sched-hidden',
      trigger: 'schedule',
      executor: { kind: 'flow', id: flow.id },
      target: { flowId: flow.id },
      input: {},
    });
    const schedPrepared = await domains.prepare(schedRun);
    const schedApprovals: Data[] = [];
    const schedExec = makeExecution(schedRun, schedPrepared, async (_kind, details) => {
      schedApprovals.push(details);
      return { decision: 'allow' };
    });

    const hiddenOpen = (await domains.callTool(schedExec, 'att-1', 'c-1', 'browser_open', {
      url: `${baseUrl}/hidden-modal`,
    })) as { signals?: { loginWall?: boolean }; _browserPrimer?: string };
    assert.equal(hiddenOpen.signals?.loginWall, undefined, 'Hidden password input must not trigger loginWall');
    assert.match(hiddenOpen._browserPrimer ?? '', /Unattended run: browser_handoff is unavailable/i);

    const hiddenEval = (await domains.callTool(schedExec, 'att-1', 'c-2', TOOL_CALL_NAME, {
      name: 'browser_evaluate',
      arguments: { expression: 'document.title' },
    })) as { result: string; signals?: { loginWall?: boolean } };
    assert.equal(hiddenEval.result, 'Feed');
    assert.equal(hiddenEval.signals?.loginWall, undefined);
    assert.equal(schedApprovals.length, 0);

    // 2. Navigate to visible login wall: benign API probe still succeeds without PASSWORD_FIELD popup,
    //    reports signals.loginWall=true, and stages browserAuthRequired.
    const loginOpen = (await domains.callTool(schedExec, 'att-1', 'c-3', 'browser_open', {
      url: `${baseUrl}/i/flow/login`,
    })) as { signals?: { loginWall?: boolean } };
    assert.equal(loginOpen.signals?.loginWall, true, 'Visible password input triggers loginWall signal');

    const apiProbeEval = (await domains.callTool(schedExec, 'att-1', 'c-4', TOOL_CALL_NAME, {
      name: 'browser_evaluate',
      arguments: {
        expression: `(async()=>{const r=await fetch('/i/api/1.1/account/settings.json',{credentials:'include'});return 'status='+r.status;})()`,
      },
    })) as { result: string; signals?: { loginWall?: boolean } };
    assert.equal(apiProbeEval.result, 'status=403');
    assert.equal(apiProbeEval.signals?.loginWall, true);
    assert.equal(
      schedApprovals.length,
      0,
      'Benign fetch probe on login page must not pop PASSWORD_FIELD under trusted',
    );

    // 3. Reverse isolation: browser_fill_secret on same scripted document fails immediately without approval card!
    await assert.rejects(
      () =>
        domains.callTool(schedExec, 'att-1', 'c-5', TOOL_CALL_NAME, {
          name: 'browser_fill_secret',
          arguments: { selector: '#pw', vaultName: 'X_PASS' },
        }),
      (err: unknown) => err instanceof HostError && err.code === 'BROWSER_SCRIPTED_PAGE_SECRET_BLOCKED',
    );
    assert.equal(schedApprovals.length, 0, 'Hard-blocked scripted page secret fill must not create approval card');

    // 4. Unattended fail-closed: expression touching password input fails immediately with TOOL_APPROVAL_UNATTENDED_BLOCKED!
    await assert.rejects(
      () =>
        domains.callTool(schedExec, 'att-1', 'c-6', TOOL_CALL_NAME, {
          name: 'browser_evaluate',
          arguments: { expression: 'document.querySelector("input[type=password]").value' },
        }),
      (err: unknown) => err instanceof HostError && err.code === 'TOOL_APPROVAL_UNATTENDED_BLOCKED',
    );
    assert.equal(schedApprovals.length, 0, 'Scheduled run must NEVER park in waiting_approval');

    // 5. Settlement persists unattendedBlocked & browserAuthRequired and suppresses noUpdate.
    await domains.callTool(schedExec, 'att-1', 'c-7', 'flow_report_no_update', { reason: 'no changes' });
    domains.settle?.({ ...schedRun, status: 'succeeded', text: 'Login expired on X' }, schedPrepared);
    const settledRun = store.get<Run>('runs', schedRun.id);
    assert.equal(settledRun?.result?.noUpdate, undefined, 'Guardrail notices must suppress quiet noUpdate');
    assert.equal(
      (settledRun?.result?.browserAuthRequired as { profileName?: string } | undefined)?.profileName,
      'Default',
    );
    assert.equal(
      (settledRun?.result?.unattendedBlocked as { toolName?: string } | undefined)?.toolName,
      'browser_evaluate',
    );

    // 6. Manual interactive Flow run: password-touching evaluate prompts approval WITH domain,
    //    and after Vault secret fill (post-reload), tainted page synchronously rejects evaluate with 0 approvals,
    //    then releases taint upon navigating to `/home` on the same origin!
    const manualRun = runtime.runs.start({
      requestId: 'req-manual-interactive',
      trigger: 'flow_manual',
      executor: { kind: 'flow', id: flow.id },
      target: { flowId: flow.id },
      input: {},
    });
    const manualPrepared = await domains.prepare(manualRun);
    const manualApprovals: Data[] = [];
    const manualExec = makeExecution(manualRun, manualPrepared, async (_kind, details) => {
      manualApprovals.push(details);
      return { decision: 'allow' };
    });

    // Reload login page so scripted-document guard clears for fresh Vault secret fill.
    await domains.callTool(manualExec, 'att-2', 'm-1', 'browser_open', {
      url: `${baseUrl}/i/flow/login`,
    });
    await domains.callTool(manualExec, 'att-2', 'm-2', TOOL_CALL_NAME, {
      name: 'browser_fill_secret',
      arguments: { selector: '#pw', vaultName: 'X_PASS' },
    });
    assert.equal(manualApprovals.length, 1);
    assert.equal(manualApprovals[0]?.reason, 'VAULT_SECRET_FILL');
    assert.match(String(manualApprovals[0]?.url ?? ''), /\/i\/flow\/login/);

    // Now the page is tainted: browser_evaluate MUST hard-fail synchronously without creating a dead-end approval card!
    await assert.rejects(
      () =>
        domains.callTool(manualExec, 'att-2', 'm-3', TOOL_CALL_NAME, {
          name: 'browser_evaluate',
          arguments: { expression: 'document.title' },
        }),
      (err: unknown) => err instanceof HostError && err.code === 'BROWSER_SECRET_TAINT_BLOCKED',
    );
    assert.equal(manualApprovals.length, 1, 'Tainted page evaluate must fail synchronously with 0 new approvals');

    // Navigate to `/home` on the SAME origin: path-scoped taint releases cleanly!
    await domains.callTool(manualExec, 'att-2', 'm-4', 'browser_open', {
      url: `${baseUrl}/home`,
    });
    const postLoginEval = (await domains.callTool(manualExec, 'att-2', 'm-5', TOOL_CALL_NAME, {
      name: 'browser_evaluate',
      arguments: { expression: 'document.title' },
    })) as { result: string };
    assert.equal(postLoginEval.result, 'Home');
    assert.equal(manualApprovals.length, 1);
  } finally {
    await domains.close?.();
    await runtime.shutdown();
    store.close();
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
