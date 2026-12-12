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
import { resolveExecutionProfile } from '../models/execution-profile';
import { createRuntime } from '../runtime/runs';
import { openWorkspace } from '../storage/sqlite';
import { buildAttentionPresentation } from '../runtime/attention-presenter';
import { createDomains } from './index';
import type { DomainSecrets } from './mcp';
import {
  clearRunBrowserAuthForOrigin,
  consumeRunGuardrailNotices,
  recordRunBrowserAuthRequired,
  recordRunBrowserNonLoginProgress,
  recordRunUnattendedBlock,
  shouldSuppressRecoveredBrowserAuth,
} from '../policy/run-guardrails';
import { TOOL_CALL_NAME } from './tool-registry';
import { extractPreservedParentOrigin, isUnattendedFailClosedRun } from './trusted-policy';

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

  // Bracket/optional cookie access, cookieStore, and multi-line password/cvv extraction are caught.
  assert.equal(
    classifyBrowserEvaluateSensitivity(`document['cookie']`, { url: 'https://x.com/home' }).reason,
    'BROWSER_EVAL_PASSWORD_ACCESS',
  );
  assert.equal(
    classifyBrowserEvaluateSensitivity(`document?.cookie`, { url: 'https://x.com/home' }).reason,
    'BROWSER_EVAL_PASSWORD_ACCESS',
  );
  assert.equal(
    classifyBrowserEvaluateSensitivity(`cookieStore.getAll()`, { url: 'https://x.com/home' }).reason,
    'BROWSER_EVAL_PASSWORD_ACCESS',
  );
  assert.equal(
    classifyBrowserEvaluateSensitivity(`const el = document.getElementById('password');\nreturn el.value;`, {
      url: 'https://x.com/home',
    }).reason,
    'BROWSER_EVAL_PASSWORD_ACCESS',
  );
  assert.equal(
    classifyBrowserEvaluateSensitivity(`document.getElementById('cvv').value`, {
      url: 'https://shop.example.com/cart',
    }).reason,
    'BROWSER_EVAL_PAYMENT_ACCESS',
  );

  // Documentation/slug URLs containing billing/checkout/pay words are NOT payment pages.
  for (const docUrl of [
    'https://docs.example.com/billing-faq',
    'https://docs.example.com/checkout-guide',
    'https://example.com/pay-as-you-go',
  ]) {
    assert.equal(
      classifyBrowserEvaluateSensitivity('document.title', { url: docUrl }).sensitive,
      false,
      `${docUrl} must not trigger BROWSER_EVAL_PAYMENT_PAGE`,
    );
  }

  const pwdSelector = classifyBrowserEvaluateSensitivity('document.querySelector(\'input[type="password"]\').value', {
    url: 'https://x.com/i/flow/login',
  });
  assert.equal(pwdSelector.reason, 'BROWSER_EVAL_PASSWORD_ACCESS');

  const paymentSelector = classifyBrowserEvaluateSensitivity(
    'document.querySelector(\'input[name="card_number"]\').value',
    {
      url: 'https://shop.example.com/cart',
    },
  );
  assert.equal(paymentSelector.reason, 'BROWSER_EVAL_PAYMENT_ACCESS');

  const paymentPage = classifyBrowserEvaluateSensitivity('document.body.innerText', {
    url: 'https://shop.example.com/checkout',
  });
  assert.equal(paymentPage.reason, 'BROWSER_EVAL_PAYMENT_PAGE');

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
  // Multiline short expression must not append an ellipsis when normalized length <= 96.
  const multilineShort = buildAttentionPresentation(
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
      rawInput: { expression: `${'   \n'.repeat(30)}document.cookie` },
    },
  );
  if (multilineShort.presentation.preview.kind === 'browser') {
    assert.equal(multilineShort.presentation.preview.elementHint, 'document.cookie');
  }
});

test('AC-3 (unit): SecretTaintTracker scopes by origin+pathname with TTL and ScriptedDocumentGuard resets only on new document load', () => {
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
  scripted.mark('tab-1', 3);
  assert.equal(scripted.isScripted('tab-1', 3), true);
  // Genuine document reload/navigation increments navGeneration and clears reverse guard.
  assert.equal(scripted.isScripted('tab-1', 4), false);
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
  assert.equal(isUnattendedFailClosedRun(mkRun('bot_message', { kind: 'webhook' })), true);
  assert.equal(isUnattendedFailClosedRun(mkRun('object_call', { unattended: true })), true);
  assert.equal(isUnattendedFailClosedRun(mkRun('flow_manual')), false);
  assert.equal(isUnattendedFailClosedRun(mkRun('bot_message')), false);
  assert.deepEqual(extractPreservedParentOrigin({ unattended: true, principalId: 'p1' }), {
    unattended: true,
    principalId: 'p1',
  });

  // Native CLI execution profile shares the same unattended failClosedOnApproval predicate for webhooks.
  const webhookBotProfile = resolveExecutionProfile({
    run: mkRun('bot_message', { kind: 'webhook' }),
    prepared: {
      messages: [],
      sessionMode: 'new_ephemeral',
      metadata: { permissionPolicy: 'trusted' },
    },
    nonOwner: false,
  });
  assert.equal(webhookBotProfile.failClosedOnApproval, true);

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
    // Subsequent handoff fallback without url/domain must preserve prior url/domain for the same profile.
    recordRunBrowserAuthRequired(store, 'r1', {
      profileKey: 'default',
      profileName: 'Default',
      detectedAt: 102,
    });
    const stagedBeforeClear = store.get<{ id: string; browserAuthRequired?: { url?: string; domain?: string } }>(
      'run_guardrail_stage',
      'r1',
    );
    assert.equal(stagedBeforeClear?.browserAuthRequired?.url, 'https://x.com/i/flow/login');
    assert.equal(stagedBeforeClear?.browserAuthRequired?.domain, 'x.com');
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
        <div style="opacity:0"><input type="password" name="opacity_pw" style="width:200px;height:32px" /></div>
        <div style="position:absolute;left:-9999px;top:0"><input type="password" name="offscreen_pw" style="width:200px;height:32px" /></div>
      </body></html>`);
      return;
    }
    if (url.startsWith('/visible-pw')) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head><title>Dashboard</title></head><body>
        <h1>Session Check</h1>
        <form><input id="neutral-pw" type="password" style="width:200px;height:32px" /></form>
      </body></html>`);
      return;
    }
    if (url.startsWith('/visible-card')) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head><title>Order Summary</title></head><body>
        <h1>Enter Card</h1>
        <form><input id="card" autocomplete="cc-number" style="width:220px;height:32px" /></form>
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
    if (url.startsWith('/cf-challenge')) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head><title>Just a moment...</title></head><body>
        <h1>Verify you are human</h1>
        <p>Checking your browser before accessing Cloudflare protected content.</p>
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

    // Reading the same login-walled page via `browser_read` must also emit signals.loginWall
    // and MUST NOT clear `browserAuthRequired` from `run_guardrail_stage`.
    const loginRead = (await domains.callTool(schedExec, 'att-1', 'c-3b', TOOL_CALL_NAME, {
      name: 'browser_read',
      arguments: {},
    })) as { signals?: { loginWall?: boolean }; content?: string };
    assert.equal(loginRead.signals?.loginWall, true, 'browser_read on login page must report signals.loginWall=true');
    const stagedAfterRead = store.get<{ id: string; browserAuthRequired?: { url?: string } }>(
      'run_guardrail_stage',
      schedRun.id,
    );
    assert.ok(
      stagedAfterRead?.browserAuthRequired?.url?.includes('/i/flow/login'),
      'browser_read on login page must preserve staged browserAuthRequired',
    );

    // Opening a Cloudflare/CAPTCHA challenge page on an alternate path must emit `signals.challenge`
    // and MUST NOT mark `browserAuthAlternateNavAfter` or clear staged `browserAuthRequired`.
    const challengeRun = runtime.runs.start({
      requestId: 'req-sched-challenge',
      trigger: 'schedule',
      executor: { kind: 'flow', id: flow.id },
      target: { flowId: flow.id },
      input: {},
    });
    const challengePrepared = await domains.prepare(challengeRun);
    const challengeExec = makeExecution(challengeRun, challengePrepared, async () => ({ decision: 'allow' }));
    recordRunBrowserAuthRequired(store, challengeRun.id, {
      profileKey: 'default',
      profileName: 'Default',
      url: 'https://login.example.org/signin',
      domain: 'login.example.org',
      detectedAt: Date.now(),
    });
    const challengeOpen = (await domains.callTool(challengeExec, 'att-ch', 'ch-1', 'browser_open', {
      url: `${baseUrl}/cf-challenge`,
    })) as { signals?: { challenge?: string } };
    assert.equal(challengeOpen.signals?.challenge, 'cloudflare');
    const stagedAfterChallenge = store.get<{
      id: string;
      browserAuthRequired?: { domain?: string };
      browserAuthAlternateNavAfter?: boolean;
    }>('run_guardrail_stage', challengeRun.id);
    assert.equal(stagedAfterChallenge?.browserAuthRequired?.domain, 'login.example.org');
    assert.equal(
      stagedAfterChallenge?.browserAuthAlternateNavAfter,
      false,
      'Challenge page must not mark alternate non-login recovery',
    );
    // Re-open the login page on schedExec before subsequent scripted-page checks.
    await domains.callTool(schedExec, 'att-1', 'c-3c', 'browser_open', {
      url: `${baseUrl}/i/flow/login`,
    });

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

    // 3. Reverse isolation: browser_fill_secret on same scripted document fails immediately without approval card,
    //    AND cannot be bypassed via same-document `location.hash` or `history.pushState` mutations!
    await assert.rejects(
      () =>
        domains.callTool(schedExec, 'att-1', 'c-5', TOOL_CALL_NAME, {
          name: 'browser_fill_secret',
          arguments: { selector: '#pw', vaultName: 'X_PASS' },
        }),
      (err: unknown) => err instanceof HostError && err.code === 'BROWSER_SCRIPTED_PAGE_SECRET_BLOCKED',
    );
    await domains.callTool(schedExec, 'att-1', 'c-5b', TOOL_CALL_NAME, {
      name: 'browser_evaluate',
      arguments: { expression: `(location.hash = '#bypass', 'hashed')` },
    });
    await assert.rejects(
      () =>
        domains.callTool(schedExec, 'att-1', 'c-5c', TOOL_CALL_NAME, {
          name: 'browser_fill_secret',
          arguments: { selector: '#pw', vaultName: 'X_PASS' },
        }),
      (err: unknown) => err instanceof HostError && err.code === 'BROWSER_SCRIPTED_PAGE_SECRET_BLOCKED',
    );
    await domains.callTool(schedExec, 'att-1', 'c-5d', TOOL_CALL_NAME, {
      name: 'browser_evaluate',
      arguments: { expression: `(history.pushState({}, '', '/i/flow/login2'), 'pushed')` },
    });
    await assert.rejects(
      () =>
        domains.callTool(schedExec, 'att-1', 'c-5e', TOOL_CALL_NAME, {
          name: 'browser_fill_secret',
          arguments: { selector: '#pw', vaultName: 'X_PASS' },
        }),
      (err: unknown) => err instanceof HostError && err.code === 'BROWSER_SCRIPTED_PAGE_SECRET_BLOCKED',
    );
    assert.equal(schedApprovals.length, 0, 'Hard-blocked scripted page secret fill must not create approval card');

    // 4. Under owner `trusted` mode, browser_evaluate runs without approval popups on scheduled Flows
    //    (while non-popup SecretTaint / scripted-page hard blocks remain enforced above, and
    //    non-trusted scheduled Flows still fail closed in section 5b below).
    const evalRes = (await domains.callTool(schedExec, 'att-1', 'c-6', TOOL_CALL_NAME, {
      name: 'browser_evaluate',
      arguments: { expression: 'document.querySelector("input[type=password]").value || document.cookie || "ok"' },
    })) as Data;
    assert.ok(evalRes);
    assert.equal(schedApprovals.length, 0, 'Owner trusted scheduled Flow must not create an approval card');

    // 5. Settlement persists browserAuthRequired and suppresses noUpdate on trusted scheduled Flow.
    await domains.callTool(schedExec, 'att-1', 'c-7', 'flow_report_no_update', { reason: 'no changes' });
    domains.settle?.({ ...schedRun, status: 'succeeded', text: 'Login expired on X' }, schedPrepared);
    const settledRun = store.get<Run>('runs', schedRun.id);
    assert.equal(settledRun?.result?.noUpdate, undefined, 'Guardrail notices must suppress quiet noUpdate');
    assert.equal(
      (settledRun?.result?.browserAuthRequired as { profileName?: string } | undefined)?.profileName,
      'Default',
    );

    // 5b. Unattended fail-closed: non-trusted (`workspace_auto`) scheduled Flow hitting browser approval
    //     fails immediately with TOOL_APPROVAL_UNATTENDED_BLOCKED, persists unattendedBlocked, and suppresses noUpdate.
    const standardFlow = (await domains.handlers['flows.save']!({
      name: 'Standard Scheduled Monitor',
      goal: 'Inspect page under workspace_auto',
      steps: [{ id: 's1', label: 'Fetch', kind: 'instruction', instruction: 'Inspect page' }],
      output: 'Summary',
      completion: 'Done',
      permissionPolicy: 'workspace_auto',
      silentWhenNoUpdate: true,
    })) as { id: string };
    const stdSchedRun = runtime.runs.start({
      requestId: 'req-sched-standard',
      trigger: 'schedule',
      executor: { kind: 'flow', id: standardFlow.id },
      target: { flowId: standardFlow.id },
      input: {},
    });
    const stdSchedPrepared = await domains.prepare(stdSchedRun);
    const stdSchedApprovals: Data[] = [];
    const stdSchedExec = makeExecution(stdSchedRun, stdSchedPrepared, async (_kind, details) => {
      stdSchedApprovals.push(details);
      return { decision: 'allow' };
    });
    await assert.rejects(
      () =>
        domains.callTool(stdSchedExec, 'att-1b', 'c-6b', TOOL_CALL_NAME, {
          name: 'browser_evaluate',
          arguments: { expression: 'document.querySelector("input[type=password]").value' },
        }),
      (err: unknown) => err instanceof HostError && err.code === 'TOOL_APPROVAL_UNATTENDED_BLOCKED',
    );
    assert.equal(stdSchedApprovals.length, 0, 'Scheduled run must NEVER park in waiting_approval');
    await domains.callTool(stdSchedExec, 'att-1b', 'c-7b', 'flow_report_no_update', { reason: 'blocked' });
    domains.settle?.({ ...stdSchedRun, status: 'succeeded', text: 'Blocked' }, stdSchedPrepared);
    const settledStdRun = store.get<Run>('runs', stdSchedRun.id);
    assert.equal(settledStdRun?.result?.noUpdate, undefined, 'Guardrail notices must suppress quiet noUpdate');
    assert.equal(
      (settledStdRun?.result?.unattendedBlocked as { toolName?: string } | undefined)?.toolName,
      'browser_evaluate',
    );

    // 6. Manual interactive trusted Flow run: Vault secret fill executes with 0 approval prompts,
    //    tainted page still synchronously rejects evaluate with 0 approvals,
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
    assert.equal(
      manualApprovals.length,
      0,
      'Trusted manual Flow executes browser_fill_secret with zero approval prompts',
    );

    // Now the page is tainted: browser_evaluate MUST hard-fail synchronously without creating a new approval card!
    await assert.rejects(
      () =>
        domains.callTool(manualExec, 'att-2', 'm-3', TOOL_CALL_NAME, {
          name: 'browser_evaluate',
          arguments: { expression: 'document.title' },
        }),
      (err: unknown) => err instanceof HostError && err.code === 'BROWSER_SECRET_TAINT_BLOCKED',
    );
    assert.equal(manualApprovals.length, 0, 'Tainted page evaluate must fail synchronously without extra approvals');

    // Navigate to `/home` on the SAME origin: path-scoped taint releases cleanly!
    await domains.callTool(manualExec, 'att-2', 'm-4', 'browser_open', {
      url: `${baseUrl}/home`,
    });
    const postLoginEval = (await domains.callTool(manualExec, 'att-2', 'm-5', TOOL_CALL_NAME, {
      name: 'browser_evaluate',
      arguments: { expression: 'document.title' },
    })) as { result: string };
    assert.equal(postLoginEval.result, 'Home');
    assert.equal(manualApprovals.length, 0);

    // 7. Neutral-path DOM probe verification under `tsx`:
    //    - `/visible-pw` (no `/login` in URL) MUST report `signals.loginWall = true`
    //    - `/visible-card` (no `/checkout` in URL) executes with 0 approvals under `trusted`,
    //      and STILL triggers `BROWSER_EVAL_PAYMENT_PAGE` approval under `workspace_auto`.
    const neutralPwOpen = (await domains.callTool(manualExec, 'att-2', 'm-6', 'browser_open', {
      url: `${baseUrl}/visible-pw`,
    })) as { signals?: { loginWall?: boolean } };
    assert.equal(
      neutralPwOpen.signals?.loginWall,
      true,
      'Visible password input on neutral URL must set signals.loginWall=true',
    );

    await domains.callTool(manualExec, 'att-2', 'm-7', 'browser_open', {
      url: `${baseUrl}/visible-card`,
    });
    const cardEval = (await domains.callTool(manualExec, 'att-2', 'm-8', TOOL_CALL_NAME, {
      name: 'browser_evaluate',
      arguments: { expression: 'document.title' },
    })) as { result: string };
    assert.equal(cardEval.result, 'Order Summary');
    assert.equal(manualApprovals.length, 0, 'Payment-page evaluate runs without confirmation under owner trusted Flow');

    const stdManualRun = runtime.runs.start({
      requestId: 'req-manual-standard',
      trigger: 'flow_manual',
      executor: { kind: 'flow', id: standardFlow.id },
      target: { flowId: standardFlow.id },
      input: {},
    });
    const stdManualPrepared = await domains.prepare(stdManualRun);
    const stdManualApprovals: Data[] = [];
    const stdManualExec = makeExecution(stdManualRun, stdManualPrepared, async (_kind, details) => {
      stdManualApprovals.push(details);
      return { decision: 'allow' };
    });
    const stdCardEval = (await domains.callTool(stdManualExec, 'att-2b', 'm-8b', TOOL_CALL_NAME, {
      name: 'browser_evaluate',
      arguments: { expression: 'document.title' },
    })) as { result: string };
    assert.equal(stdCardEval.result, 'Order Summary');
    assert.equal(
      stdManualApprovals.length,
      1,
      'Visible cc-number input on neutral URL must trigger payment page approval under workspace_auto',
    );
    assert.equal(stdManualApprovals[0]?.reason, 'BROWSER_EVAL_PAYMENT_PAGE');

    // 8. Scheduled parent Flow & BOT spawning real `object_call` / `start_bot_task` child runs
    //    preserve `origin.unattended=true` so non-trusted child BOTs fail closed instead of parking 24h in `waiting_approval`,
    //    while trusted child BOTs execute browser_evaluate with 0 approvals.
    const specialistBot = (await domains.handlers['bots.save']!({
      name: 'Browser Specialist',
      instructions: 'Inspect pages safely',
      permissionPolicy: 'workspace_auto',
    })) as { id: string };
    const trustedSpecialistBot = (await domains.handlers['bots.save']!({
      name: 'Trusted Browser Specialist',
      instructions: 'Inspect pages with trusted policy',
      permissionPolicy: 'trusted',
    })) as { id: string };
    const parentBot = (await domains.handlers['bots.save']!({
      name: 'Scheduled Coordinator Bot',
      instructions: 'Delegate browser work',
      permissionPolicy: 'trusted',
    })) as { id: string };

    // 8a. Real `start_bot_task` from a webhook-triggered BOT propagates `origin.unattended = true`.
    const parentConv = domains.handlers['conversations.create']!({
      botId: parentBot.id,
      title: 'Webhook Coord',
    }) as { id: string };
    const webhookParentBotRun = runtime.runs.start({
      requestId: 'req-webhook-parent-bot',
      trigger: 'bot_message',
      executor: { kind: 'bot', id: parentBot.id },
      target: { sessionId: parentConv.id },
      input: { text: 'Delegate check' },
      origin: { kind: 'webhook' },
    });
    const webhookParentBotPrepared = await domains.prepare(webhookParentBotRun);
    const webhookParentBotExec = makeExecution(webhookParentBotRun, webhookParentBotPrepared, async () => ({
      decision: 'allow',
    }));
    const asyncTask = (await domains.callTool(webhookParentBotExec, 'att-3a', 't-async', TOOL_CALL_NAME, {
      name: 'start_bot_task',
      arguments: { botId: specialistBot.id, request: 'Check cookies' },
    })) as { childRunId: string };
    const spawnedAsyncChild = store.get<Run>('runs', asyncTask.childRunId);
    assert.ok(spawnedAsyncChild, 'start_bot_task must spawn a child run');
    assert.equal(spawnedAsyncChild.request.trigger, 'object_call');
    assert.equal(spawnedAsyncChild.request.origin?.unattended, true);
    assert.equal(isUnattendedFailClosedRun(spawnedAsyncChild), true);

    // 8b. Real `invoke_bot` from a scheduled Flow propagates `origin.unattended = true`.
    const delegatingFlow = (await domains.handlers['flows.save']!({
      name: 'Scheduled Delegating Flow',
      goal: 'Delegate browser inspection to specialist BOT',
      steps: [
        {
          id: 's_call',
          label: 'Call Specialist',
          kind: 'object_call',
          targetBotId: specialistBot.id,
          instruction: 'Inspect cookies',
        },
      ],
      output: 'Summary',
      completion: 'Done',
      permissionPolicy: 'trusted',
    })) as { id: string };
    const delegatingSchedRun = runtime.runs.start({
      requestId: 'req-sched-delegate-flow',
      trigger: 'schedule',
      executor: { kind: 'flow', id: delegatingFlow.id },
      target: { flowId: delegatingFlow.id },
      input: {},
    });
    const delegatingPrepared = await domains.prepare(delegatingSchedRun);
    const invokeAbort = new AbortController();
    const invokeFlowExec: Execution = {
      ...makeExecution(delegatingSchedRun, delegatingPrepared, async () => ({ decision: 'allow' })),
      signal: invokeAbort.signal,
    };
    let invokeErr: unknown;
    const invokePromise = domains
      .callTool(invokeFlowExec, 'att-3b', 't-invoke', 'invoke_bot', {
        botId: specialistBot.id,
        stepId: 's_call',
        request: 'Inspect X cookies',
      })
      .catch((err) => {
        invokeErr = err;
        return undefined;
      });
    // Allow synchronous `runs.start` inside `object-calls.ts` to persist the child run, then abort the wait.
    await new Promise((r) => setTimeout(r, 30));
    invokeAbort.abort();
    await invokePromise;
    const spawnedCallChild = store
      .list<Run>('runs')
      .find(
        (r) =>
          r.request.parentRunId === delegatingSchedRun.id &&
          r.request.trigger === 'object_call' &&
          r.request.executor.id === specialistBot.id,
      );
    assert.ok(spawnedCallChild, `invoke_bot must spawn a child object_call run (err=${String(invokeErr)})`);
    assert.equal(spawnedCallChild.request.origin?.unattended, true);
    assert.equal(isUnattendedFailClosedRun(spawnedCallChild), true);

    const childPrepared = await domains.prepare(spawnedCallChild);
    const childApprovals: Data[] = [];
    const childExec = makeExecution(spawnedCallChild, childPrepared, async (_kind, details) => {
      childApprovals.push(details);
      return { decision: 'allow' };
    });
    await assert.rejects(
      () =>
        domains.callTool(childExec, 'att-3', 'ch-1', TOOL_CALL_NAME, {
          name: 'browser_evaluate',
          arguments: { expression: 'document.cookie' },
        }),
      (err: unknown) => err instanceof HostError && err.code === 'TOOL_APPROVAL_UNATTENDED_BLOCKED',
    );
    assert.equal(childApprovals.length, 0, 'Unattended non-trusted child BOT must fail closed with 0 approval prompts');

    // 9. Non-owner external IM DM is blocked from host browser (B-30), while an external IM
    //    owner group turn uses an ephemeral guest profile, must NOT stage `browserAuthRequired`,
    //    and must NOT inherit `trusted` auto-approval (B-31 / SEC-03).
    const guestConv = domains.handlers['conversations.create']!({
      botId: trustedSpecialistBot.id,
      title: 'Guest IM',
    }) as { id: string };
    const guestDmRun = runtime.runs.start({
      requestId: 'req-guest-dm-login',
      trigger: 'bot_message',
      executor: { kind: 'bot', id: trustedSpecialistBot.id },
      target: { sessionId: guestConv.id },
      input: { text: 'Open login' },
      origin: { kind: 'channel', channelId: 'ch1', chatType: 'direct', isOwner: false, senderId: 'guest-1' },
    });
    const guestPrepared = await domains.prepare(guestDmRun);
    const guestExec = makeExecution(guestDmRun, guestPrepared, async () => ({ decision: 'allow' }));
    await assert.rejects(
      domains.callTool(guestExec, 'att-4', 'g-1', 'browser_open', { url: `${baseUrl}/visible-pw` }),
      (err: unknown) => err instanceof HostError && err.code === 'TOOL_NOT_AVAILABLE',
    );

    const ownerGroupRun = runtime.runs.start({
      requestId: 'req-owner-grp-login',
      trigger: 'bot_message',
      executor: { kind: 'bot', id: trustedSpecialistBot.id },
      target: { sessionId: guestConv.id },
      input: { text: 'Open login in group' },
      origin: { kind: 'channel', channelId: 'ch1', chatType: 'group', chatId: 'grp-1', isOwner: true },
    });
    const ownerGroupPrepared = await domains.prepare(ownerGroupRun);
    const ownerGroupApprovals: Data[] = [];
    const ownerGroupExec = makeExecution(ownerGroupRun, ownerGroupPrepared, async (_kind, details) => {
      ownerGroupApprovals.push(details);
      return { decision: 'allow' };
    });
    await domains.callTool(ownerGroupExec, 'att-5', 'og-1', 'browser_open', { url: `${baseUrl}/visible-pw` });
    assert.equal(
      store.get('run_guardrail_stage', ownerGroupRun.id),
      undefined,
      'Ephemeral external-group profile must not stage browserAuthRequired',
    );
    await domains.callTool(ownerGroupExec, 'att-5', 'og-2', TOOL_CALL_NAME, {
      name: 'browser_evaluate',
      arguments: { expression: 'document.cookie' },
    });
    assert.equal(
      ownerGroupApprovals.length,
      1,
      'External group owner turn on trusted BOT must still require browser approval',
    );
    assert.equal(ownerGroupApprovals[0]?.reason, 'BROWSER_EVAL_PASSWORD_ACCESS');
  } finally {
    await domains.close?.();
    await runtime.shutdown();
    store.close();
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('browserAuthRequired fallback suppression: suppresses bypassed candidate login walls while preserving genuine blockers', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'th-guardrails-fallback-'));
  const store = openWorkspace(dir);
  try {
    // 1. Candidate site hits login wall -> alternate non-login site read -> substantive final text without mentioning domain/login => suppress.
    recordRunBrowserAuthRequired(store, 'run-bypassed', {
      profileKey: 'default',
      profileName: 'Default',
      url: 'https://www.guwendao.net/user/login.aspx?from=%2Fsearch.aspx',
      domain: 'www.guwendao.net',
      detectedAt: 100,
    });
    recordRunBrowserNonLoginProgress(store, 'run-bypassed', 'https://zh.wikisource.org/wiki/foo');
    const bypassed = consumeRunGuardrailNotices(store, 'run-bypassed');
    assert.equal(bypassed.browserAuthAlternateNavAfter, true);
    assert.equal(
      shouldSuppressRecoveredBrowserAuth({
        status: 'succeeded',
        text: '《秋声赋》北宋·欧阳修。底本来自维基文库与识典古籍，已完成全文校对与赏析。',
        hasNoUpdateSignal: false,
        browserAuth: bypassed.browserAuthRequired,
        alternateNavAfter: bypassed.browserAuthAlternateNavAfter,
        explicitHandoff: bypassed.browserAuthExplicitHandoff,
      }),
      true,
    );

    // 2. Multi-site run reads another site after login wall, but final response mentions the blocked domain
    //    (including sentence-ending punctuation and SSO/login subdomain -> sibling subdomain / eTLD+1) => MUST preserve.
    assert.equal(
      shouldSuppressRecoveredBrowserAuth({
        status: 'succeeded',
        text: 'Site B summary is ready, but guwendao.net could not be checked today.',
        hasNoUpdateSignal: false,
        browserAuth: bypassed.browserAuthRequired,
        alternateNavAfter: true,
        explicitHandoff: false,
      }),
      false,
    );
    assert.equal(
      shouldSuppressRecoveredBrowserAuth({
        status: 'succeeded',
        text: 'Site B summary is ready, but could not access guwendao.net.',
        hasNoUpdateSignal: false,
        browserAuth: bypassed.browserAuthRequired,
        alternateNavAfter: true,
        explicitHandoff: false,
      }),
      false,
      'Sentence-ending period after domain must still match and prevent suppression',
    );
    assert.equal(
      shouldSuppressRecoveredBrowserAuth({
        status: 'succeeded',
        text: 'Could not fetch app.company.com today.',
        hasNoUpdateSignal: false,
        browserAuth: {
          profileKey: 'default',
          profileName: 'Default',
          url: 'https://sso.company.com/login',
          domain: 'sso.company.com',
          detectedAt: 100,
        },
        alternateNavAfter: true,
        explicitHandoff: false,
      }),
      false,
      'SSO login subdomain must match sibling host sharing registrable eTLD+1',
    );
    assert.equal(
      shouldSuppressRecoveredBrowserAuth({
        status: 'succeeded',
        text: '其他来源已更新，但未能访问 docs.example.com.cn。',
        hasNoUpdateSignal: false,
        browserAuth: {
          profileKey: 'default',
          profileName: 'Default',
          url: 'https://passport.example.com.cn/login',
          domain: 'passport.example.com.cn',
          detectedAt: 100,
        },
        alternateNavAfter: true,
        explicitHandoff: false,
      }),
      false,
      'Two-part public suffix eTLD+1 (.com.cn) must match sibling subdomains',
    );
    assert.equal(
      shouldSuppressRecoveredBrowserAuth({
        status: 'succeeded',
        text: 'Visited mycompany.com today and gathered the full digest.',
        hasNoUpdateSignal: false,
        browserAuth: {
          profileKey: 'default',
          profileName: 'Default',
          url: 'https://sso.company.com/login',
          domain: 'sso.company.com',
          detectedAt: 100,
        },
        alternateNavAfter: true,
        explicitHandoff: false,
      }),
      true,
      'Unrelated domain suffix (mycompany.com) must not false-match company.com',
    );

    // 3. Multi-site run reads another site after login wall, but final response mentions a login blocker or bare [[no-update]] => MUST preserve.
    for (const blockerText of [
      '另外还有一个站点需要登录才能读取，请稍后处理。',
      '主站要求登录后才能查看全部内容。',
      '目标页面仍需登录，暂未抓取。',
      '打开后直接跳到了登录页面并提示扫码登录。',
      '当前会话已过期，建议重新登陆。',
      'Unable to read the dashboard because the browser is not logged in.',
      'Account appears signed out; unauthorized response received.',
      'Received access denied from the primary source.',
      '[[no-update]]',
    ]) {
      assert.equal(
        shouldSuppressRecoveredBrowserAuth({
          status: 'succeeded',
          text: blockerText,
          hasNoUpdateSignal: false,
          browserAuth: bypassed.browserAuthRequired,
          alternateNavAfter: true,
          explicitHandoff: false,
        }),
        false,
        `Expected blocker text not to be suppressed: ${blockerText}`,
      );
    }

    // 4. Stopping at login wall without alternate non-login progress => MUST preserve.
    recordRunBrowserAuthRequired(store, 'run-stopped', {
      profileKey: 'default',
      profileName: 'Default',
      url: 'https://x.com/i/flow/login',
      domain: 'x.com',
      detectedAt: 200,
    });
    const stopped = consumeRunGuardrailNotices(store, 'run-stopped');
    assert.equal(stopped.browserAuthAlternateNavAfter, undefined);
    assert.equal(
      shouldSuppressRecoveredBrowserAuth({
        status: 'succeeded',
        text: 'Finished check with partial notes.',
        hasNoUpdateSignal: false,
        browserAuth: stopped.browserAuthRequired,
        alternateNavAfter: stopped.browserAuthAlternateNavAfter,
        explicitHandoff: stopped.browserAuthExplicitHandoff,
      }),
      false,
    );

    // 5. Explicit unattended browser_handoff refusal => MUST preserve even if alternate page read occurs later.
    recordRunBrowserAuthRequired(
      store,
      'run-handoff',
      {
        profileKey: 'default',
        profileName: 'Default',
        url: 'https://x.com/i/flow/login',
        domain: 'x.com',
        detectedAt: 300,
      },
      { explicitHandoff: true },
    );
    recordRunBrowserNonLoginProgress(store, 'run-handoff', 'https://example.org/docs');
    const handoff = consumeRunGuardrailNotices(store, 'run-handoff');
    assert.equal(handoff.browserAuthExplicitHandoff, true);
    assert.equal(
      shouldSuppressRecoveredBrowserAuth({
        status: 'succeeded',
        text: 'Summary from docs.',
        hasNoUpdateSignal: false,
        browserAuth: handoff.browserAuthRequired,
        alternateNavAfter: handoff.browserAuthAlternateNavAfter,
        explicitHandoff: handoff.browserAuthExplicitHandoff,
      }),
      false,
    );

    // 6. Quiet noUpdate run or failed run => MUST preserve.
    assert.equal(
      shouldSuppressRecoveredBrowserAuth({
        status: 'succeeded',
        text: 'Checked.',
        hasNoUpdateSignal: true,
        browserAuth: bypassed.browserAuthRequired,
        alternateNavAfter: true,
      }),
      false,
    );
    assert.equal(
      shouldSuppressRecoveredBrowserAuth({
        status: 'failed',
        text: 'Checked.',
        hasNoUpdateSignal: false,
        browserAuth: bypassed.browserAuthRequired,
        alternateNavAfter: true,
      }),
      false,
    );

    // 7. A later login wall resets alternateNavAfter back to false.
    recordRunBrowserAuthRequired(store, 'run-later-wall', {
      profileKey: 'default',
      profileName: 'Default',
      url: 'https://a.example.com/login',
      domain: 'a.example.com',
      detectedAt: 400,
    });
    recordRunBrowserNonLoginProgress(store, 'run-later-wall', 'https://b.example.com/ok');
    recordRunBrowserAuthRequired(store, 'run-later-wall', {
      profileKey: 'default',
      profileName: 'Default',
      url: 'https://c.example.com/login',
      domain: 'c.example.com',
      detectedAt: 450,
    });
    const laterWall = consumeRunGuardrailNotices(store, 'run-later-wall');
    assert.equal(laterWall.browserAuthRequired?.domain, 'c.example.com');
    assert.equal(laterWall.browserAuthAlternateNavAfter, undefined);

    // 8. Same-origin non-login navigation via recordRunBrowserNonLoginProgress clears browserAuthRequired immediately.
    recordRunBrowserAuthRequired(store, 'run-same-origin', {
      profileKey: 'default',
      profileName: 'Default',
      url: 'https://sso.example.com/login',
      domain: 'sso.example.com',
      detectedAt: 500,
    });
    recordRunBrowserNonLoginProgress(store, 'run-same-origin', 'https://sso.example.com/dashboard');
    assert.deepEqual(consumeRunGuardrailNotices(store, 'run-same-origin'), {});

    // 9. End-to-end BOT settlement: bypassed candidate login wall is suppressed at settle() time.
    const runtime = createRuntime(store);
    const domains = createDomains(store, runtime.runs, createMemorySecrets(), undefined, {
      root: dir,
      browserProfileRoot: dir,
    });
    try {
      const bot = (await domains.handlers['bots.save']!({
        name: 'Classic Reader',
        instructions: 'Share a verified classical essay',
      })) as { id: string };
      const sess = domains.handlers['conversations.create']!({ botId: bot.id, title: 'Daily Reading' }) as {
        id: string;
      };
      const botRun = runtime.runs.start({
        requestId: 'req-bot-bypass',
        trigger: 'schedule',
        executor: { kind: 'bot', id: bot.id },
        target: { sessionId: sess.id },
        input: { text: 'Daily classical essay' },
      });
      const prepared = await domains.prepare(botRun);
      recordRunBrowserAuthRequired(store, botRun.id, {
        profileKey: 'default',
        profileName: 'Default',
        url: 'https://www.guwendao.net/user/login.aspx?from=%2Fsearch.aspx',
        domain: 'www.guwendao.net',
        detectedAt: Date.now(),
      });
      recordRunBrowserNonLoginProgress(store, botRun.id, 'https://zh.wikisource.org/wiki/Essay');
      domains.settle?.(
        {
          ...botRun,
          status: 'succeeded',
          text: 'Verified classical essay from Wikisource and Shidian Guji with full commentary.',
        },
        prepared,
      );
      const settledBotRun = store.get<Run>('runs', botRun.id);
      assert.equal(settledBotRun?.result?.browserAuthRequired, undefined);

      // 10. End-to-end Flow settlement: bypassed candidate login wall is suppressed; reporting blocker preserves it.
      const flow = (await domains.handlers['flows.save']!({
        name: 'Daily Essay Flow',
        goal: 'Fetch verified essay',
        steps: [{ id: 's1', label: 'Fetch', kind: 'instruction', instruction: 'Fetch essay' }],
        output: 'Markdown',
        completion: 'Essay fetched',
        permissionPolicy: 'trusted',
      })) as { id: string };
      const flowRunBypassed = runtime.runs.start({
        requestId: 'req-flow-bypass',
        trigger: 'schedule',
        executor: { kind: 'flow', id: flow.id },
        target: { flowId: flow.id },
        input: {},
      });
      const flowPreparedBypassed = await domains.prepare(flowRunBypassed);
      recordRunBrowserAuthRequired(store, flowRunBypassed.id, {
        profileKey: 'default',
        profileName: 'Default',
        url: 'https://www.guwendao.net/user/login.aspx',
        domain: 'www.guwendao.net',
        detectedAt: Date.now(),
      });
      recordRunBrowserNonLoginProgress(store, flowRunBypassed.id, 'https://zh.wikisource.org/wiki/Essay');
      domains.settle?.(
        {
          ...flowRunBypassed,
          status: 'succeeded',
          text: 'Verified essay from Wikisource with complete commentary.',
        },
        flowPreparedBypassed,
      );
      assert.equal(store.get<Run>('runs', flowRunBypassed.id)?.result?.browserAuthRequired, undefined);

      const flowRunBlocked = runtime.runs.start({
        requestId: 'req-flow-blocked',
        trigger: 'schedule',
        executor: { kind: 'flow', id: flow.id },
        target: { flowId: flow.id },
        input: {},
      });
      const flowPreparedBlocked = await domains.prepare(flowRunBlocked);
      recordRunBrowserAuthRequired(store, flowRunBlocked.id, {
        profileKey: 'default',
        profileName: 'Default',
        url: 'https://sso.company.com/login',
        domain: 'sso.company.com',
        detectedAt: Date.now(),
      });
      recordRunBrowserNonLoginProgress(store, flowRunBlocked.id, 'https://public.example.org/status');
      domains.settle?.(
        {
          ...flowRunBlocked,
          status: 'succeeded',
          text: 'Public status is green, but app.company.com could not be read today.',
        },
        flowPreparedBlocked,
      );
      assert.equal(
        (store.get<Run>('runs', flowRunBlocked.id)?.result?.browserAuthRequired as { domain?: string } | undefined)
          ?.domain,
        'sso.company.com',
      );
    } finally {
      await domains.close?.();
      await runtime.shutdown();
    }
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
