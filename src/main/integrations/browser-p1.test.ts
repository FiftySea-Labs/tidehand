import { equal, match, ok, rejects, throws } from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { HostError, type Data, type Item, type Models } from '../../shared/host';
import { createDomains } from '../domains';
import type { DomainSecrets } from '../domains/mcp';
import { createRuntime } from '../runtime/runs';
import { openWorkspace } from '../storage/sqlite';
import { detectLocalChromiumBinary, validateBrowserUrl } from './browser';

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

test('validateBrowserUrl blocks non-HTTP schemes and enforces allowedDomains', () => {
  throws(
    () => validateBrowserUrl('file:///etc/passwd', []),
    (err) => err instanceof HostError && err.code === 'BROWSER_URL_BLOCKED',
  );
  throws(
    () => validateBrowserUrl('javascript:alert(1)', []),
    (err) => err instanceof HostError && err.code === 'BROWSER_URL_BLOCKED',
  );
  throws(
    () => validateBrowserUrl('https://evil.example.com', ['github.com']),
    (err) => err instanceof HostError && err.code === 'BROWSER_DOMAIN_BLOCKED',
  );
  equal(validateBrowserUrl('https://api.github.com/repos', ['github.com']), 'https://api.github.com/repos');
  equal(validateBrowserUrl('http://127.0.0.1:8080/page', ['127.0.0.1']), 'http://127.0.0.1:8080/page');
});

test('Controlled local browser end-to-end: bind/unbind, snapshot password redaction, F10 password gate, click, screenshot', async (t) => {
  const browserBinary = detectLocalChromiumBinary();
  if (!browserBinary) {
    t.skip('No local Chromium/Chrome binary available');
    return;
  }

  const profileRoot = mkdtempSync(join(tmpdir(), 'tidehand-browser-p1-'));
  const html = `<!doctype html>
<html>
<head><meta charset="utf-8"><title>TideHand Browser Test</title></head>
<body>
  <h1>Control Panel</h1>
  <input id="query" type="text" placeholder="Search" value="" />
  <input id="pwd" type="password" value="initial-secret-pw" />
  <button id="go" type="button" onclick="document.getElementById('result').textContent = 'Submitted: ' + document.getElementById('query').value">Submit</button>
  <div id="result">Waiting</div>
</body>
</html>`;

  const server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(html);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  const pageUrl = `http://127.0.0.1:${port}/`;

  const store = openWorkspace(profileRoot);
  const secrets = createMemorySecrets();
  const runtime = createRuntime(store);
  const domains = createDomains(store, runtime.runs, secrets, undefined, { browserProfileRoot: profileRoot });

  const recordedApprovals: Array<Data> = [];
  let approvalDecision: 'allow' | 'deny' = 'allow';
  runtime.onAttention({
    onCreated(record) {
      recordedApprovals.push(record.details);
      const current = runtime.getAttention(record.id);
      if (!current) return;
      runtime.handlers['attention.respond']!({
        attentionId: current.id,
        expectedVersion: current.version,
        requestId: `auto-${current.id}`,
        decision: approvalDecision,
      });
    },
  });

  let runAction:
    | ((callTool: (id: string, name: string, input: Data) => Promise<unknown>, tools: string[]) => Promise<string>)
    | undefined;
  const models: Models = {
    handlers: {},
    async execute(execution) {
      const attemptId = execution.attempt({ model: 'mock' });
      const toolNames = (execution.prepared.tools ?? []).map((tool) => tool.name);
      const text = runAction
        ? await runAction((callId, name, input) => execution.callTool(attemptId, callId, name, input), toolNames)
        : 'ok';
      return { text };
    },
  };
  runtime.configure(domains, models);
  runtime.resume();

  try {
    const bot = domains.handlers['bots.save']!({ name: 'Web BOT', role: 'Browser assistant' }) as Item;
    const conv = domains.handlers['conversations.create']!({ botId: bot.id, title: 'Browser Test' }) as Item;
    await domains.handlers['browser.saveSettings']!({
      enabled: true,
      headless: true,
      allowedDomains: ['127.0.0.1'],
    });
    domains.handlers['browser.bindExecutor']!({ executor: { kind: 'bot', id: bot.id } });

    let snapshotData: Data | undefined;
    let screenshotPath = '';
    let exposedTools: string[] = [];

    runAction = async (callTool, tools) => {
      exposedTools = tools;
      const nav = (await callTool('b1', 'browser_navigate', { url: pageUrl })) as Data;
      equal(nav.title, 'TideHand Browser Test');

      snapshotData = (await callTool('b2', 'browser_snapshot', {})) as Data;
      await callTool('b3', 'browser_type', { selector: '#query', text: 'hello tidehand' });
      await callTool('b4', 'browser_click', { selector: '#go' });

      const afterClick = (await callTool('b5', 'browser_snapshot', {})) as Data;
      match(String(afterClick.text), /Submitted: hello tidehand/);

      const shot = (await callTool('b6', 'browser_screenshot', {})) as Data;
      screenshotPath = String(shot.path);
      return 'workflow complete';
    };

    const first = domains.handlers['conversations.send']!({
      botId: bot.id,
      sessionId: conv.id,
      requestId: 'browser-run-1',
      text: 'Run browser test',
    }) as { runId: string };
    const settled = await runtime.runs.wait(first.runId);
    equal(settled.status, 'succeeded');
    ok(exposedTools.includes('browser_open'));
    ok(exposedTools.includes('browser_snapshot'));
    ok(exposedTools.includes('browser_act'));

    // Password field value MUST be redacted in snapshot.
    const elements = (snapshotData?.elements as Array<Data>) ?? [];
    const pwdNode = elements.find((el) => el.selector === '#pwd');
    ok(pwdNode, 'Expected #pwd in snapshot');
    equal(pwdNode.value, '[REDACTED]');

    // Screenshot file MUST exist and be non-empty PNG.
    ok(existsSync(screenshotPath), 'Expected screenshot file to exist');
    ok(statSync(screenshotPath).size > 500, 'Expected non-empty PNG screenshot');

    // Password typing MUST trigger PASSWORD_FIELD reason & redact text in F10 approval payload.
    recordedApprovals.length = 0;
    approvalDecision = 'deny';
    runAction = async (callTool) => {
      await rejects(
        () => callTool('b-pwd', 'browser_type', { selector: '#pwd', text: 'new-super-secret-password' }),
        (err) => err instanceof HostError && err.code === 'TOOL_APPROVAL_DENIED',
      );
      return 'denied as expected';
    };
    const second = domains.handlers['conversations.send']!({
      botId: bot.id,
      sessionId: conv.id,
      requestId: 'browser-run-2',
      text: 'Attempt password entry',
    }) as { runId: string };
    const settledSecond = await runtime.runs.wait(second.runId);
    equal(settledSecond.status, 'succeeded');
    equal(recordedApprovals.length, 1);
    equal(recordedApprovals[0]!.reason, 'PASSWORD_FIELD');
    ok(!String(recordedApprovals[0]!.argumentSummary).includes('new-super-secret-password'));
    match(String(recordedApprovals[0]!.argumentSummary), /\[REDACTED\]/);

    // Unbinding executor removes browser tools from prepared run.
    domains.handlers['browser.unbindExecutor']!({ executor: { kind: 'bot', id: bot.id } });
    runAction = async (_callTool, tools) => {
      exposedTools = tools;
      return 'unbound';
    };
    const third = domains.handlers['conversations.send']!({
      botId: bot.id,
      sessionId: conv.id,
      requestId: 'browser-run-3',
      text: 'Verify unbound',
    }) as { runId: string };
    await runtime.runs.wait(third.runId);
    ok(!exposedTools.includes('browser_open'));
  } finally {
    await runtime.shutdown();
    await domains.close();
    store.close();
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(profileRoot, { recursive: true, force: true });
  }
});
