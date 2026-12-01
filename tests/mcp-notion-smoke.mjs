import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { _electron as electron } from 'playwright';

const executable = resolve(
  process.env.TIDEHAND_APP_EXECUTABLE ?? 'out/TideHand-darwin-arm64/TideHand.app/Contents/MacOS/TideHand',
);
const evidence = process.env.TIDEHAND_EVIDENCE ?? (await mkdtemp(join(tmpdir(), 'tidehand-notion-mcp-evidence-')));
const profile = await mkdtemp(join(tmpdir(), 'tidehand-notion-mcp-profile-'));
await mkdir(evidence, { recursive: true });

let lastChallenge = '';
const openTimers = [];

function buildNotionUpdateSchema() {
  return {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    description: 'Notion-flavored Markdown guide. '.repeat(900),
    $defs: {
      block: {
        type: 'object',
        properties: {
          kind: { type: 'string', enum: ['paragraph', 'heading_2'] },
          text: { type: 'string' },
          children: { type: 'array', items: { $ref: '#/$defs/block' } },
        },
        required: ['kind', 'text'],
      },
    },
    oneOf: [
      {
        type: 'object',
        properties: {
          page_id: { type: 'string', format: 'uuid' },
          command: { const: 'update_properties' },
          properties: { type: 'object', additionalProperties: true },
          icon: { type: ['object', 'null'] },
        },
        required: ['page_id', 'command', 'properties'],
      },
      {
        type: 'object',
        properties: {
          page_id: { type: 'string', format: 'uuid' },
          command: { const: 'replace_content' },
          new_str: { type: 'string' },
          blocks: { type: 'array', items: { $ref: '#/$defs/block' } },
        },
        required: ['page_id', 'command', 'new_str'],
      },
    ],
  };
}

const mockServer = createServer(async (req, res) => {
  const base = `http://${req.headers.host}`;
  const url = new URL(req.url ?? '/', base);

  if (req.method === 'GET' && url.pathname === '/.well-known/oauth-protected-resource/mcp') {
    res.writeHead(200, { 'content-type': 'application/json' }).end(
      JSON.stringify({
        resource: `${base}/mcp`,
        authorization_servers: [base],
        scopes_supported: ['default'],
      }),
    );
    return;
  }
  if (req.method === 'GET' && url.pathname === '/.well-known/oauth-authorization-server') {
    res.writeHead(200, { 'content-type': 'application/json' }).end(
      JSON.stringify({
        issuer: base,
        authorization_endpoint: `${base}/authorize`,
        token_endpoint: `${base}/token`,
        registration_endpoint: `${base}/register`,
        code_challenge_methods_supported: ['S256'],
      }),
    );
    return;
  }
  if (req.method === 'POST' && url.pathname === '/register') {
    res
      .writeHead(201, { 'content-type': 'application/json' })
      .end(JSON.stringify({ client_id: 'notion-smoke-client' }));
    return;
  }
  if (req.method === 'POST' && url.pathname === '/token') {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const form = new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
    const verifier = form.get('code_verifier') ?? '';
    assert.equal(createHash('sha256').update(verifier).digest('base64url'), lastChallenge);
    res.writeHead(200, { 'content-type': 'application/json' }).end(
      JSON.stringify({
        access_token: 'notion-smoke-token',
        refresh_token: 'notion-smoke-refresh',
        expires_in: 3600,
      }),
    );
    return;
  }
  if (req.method === 'POST' && (url.pathname === '/mcp' || url.pathname === '/broken-mcp')) {
    if (url.pathname === '/mcp' && req.headers.authorization !== 'Bearer notion-smoke-token') {
      res
        .writeHead(401, {
          'www-authenticate': `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"`,
        })
        .end();
      return;
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (body.method === 'notifications/initialized') {
      res.writeHead(202).end();
      return;
    }
    if (body.method === 'initialize') {
      const frame = JSON.stringify({
        jsonrpc: '2.0',
        id: body.id,
        result: { protocolVersion: '2025-11-25', capabilities: { tools: {} } },
      });
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'mcp-session-id': 'notion-smoke-session',
        'mcp-protocol-version': '2025-11-25',
      });
      res.write(`event: message\ndata: ${frame}\n\n`);
      const timer = setTimeout(() => {
        if (!res.writableEnded) res.end();
      }, 4000);
      timer.unref();
      openTimers.push(timer);
      return;
    }
    if (body.method === 'tools/list') {
      if (url.pathname === '/broken-mcp') {
        res.writeHead(200, { 'content-type': 'application/json' }).end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: { tools: [{ name: 'bad_tool', inputSchema: { type: 'string' } }] },
          }),
        );
        return;
      }
      assert.equal(req.headers['mcp-protocol-version'], '2025-11-25');
      assert.equal(req.headers['mcp-session-id'], 'notion-smoke-session');
      const frame = JSON.stringify({
        jsonrpc: '2.0',
        id: body.id,
        result: {
          tools: [
            {
              name: 'notion-update-page',
              description: '# Notion Update Page\n\n' + 'Markdown documentation. '.repeat(220),
              inputSchema: buildNotionUpdateSchema(),
              annotations: { title: 'Update Notion Page' },
            },
            {
              name: 'notion-search',
              description: 'Search pages and databases in Notion',
              inputSchema: { type: ['object', 'null'], properties: { query: { type: 'string' } }, required: ['query'] },
            },
          ],
        },
      });
      res.writeHead(200, { 'content-type': 'text/event-stream', 'mcp-session-id': 'notion-smoke-session' });
      res.end(`event: message\ndata: ${frame}\n\n`);
      return;
    }
  }
  res.writeHead(404).end();
});

await new Promise((resolveListen, reject) => {
  mockServer.once('error', reject);
  mockServer.listen(0, '127.0.0.1', resolveListen);
});
const port = mockServer.address().port;
const notionUrl = `http://127.0.0.1:${port}/mcp`;
const brokenUrl = `http://127.0.0.1:${port}/broken-mcp`;

let desktop;
const errors = [];
try {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  desktop = await electron.launch({
    executablePath: executable,
    env,
    args: ['--use-mock-keychain', `--tidehand-test-data=${profile}`],
  });
  const page = await desktop.firstWindow();
  page.setDefaultTimeout(12_000);
  page.on('pageerror', (err) => errors.push(err.message));
  await page.waitForFunction(() => !!window.tidehand?.invoke);

  const invoke = async (action, input = {}) => {
    const res = await page.evaluate(([a, b]) => window.tidehand.invoke(a, b), [action, input]);
    assert.equal(res.ok, true, `${action}: ${JSON.stringify(res)}`);
    return res.value;
  };
  const go = async (path) =>
    page.evaluate((p) => {
      location.hash = '/' + p;
    }, path);
  const shot = async (name, size) => {
    if (size) {
      const win = await desktop.browserWindow(page);
      await win.evaluate((w, [width, height]) => w.setSize(width, height), size);
      await page.waitForFunction(([w]) => Math.abs(innerWidth - w) <= 2, size);
    }
    await page.screenshot({ path: join(evidence, name), animations: 'disabled' });
  };

  // Switch to Simplified Chinese first to mirror the user's screenshot environment.
  await go('settings/general');
  await page.getByRole('button', { name: '简体中文', exact: true }).click();
  await page.waitForFunction(() => document.title === '搭把手');

  // 1. Save Notion-like OAuth MCP server & complete OAuth login.
  const notionSaved = await invoke('tools.save', {
    transport: 'http',
    catalogId: 'notion',
    name: 'Notion',
    url: notionUrl,
    authKind: 'oauth',
  });
  const flow = await invoke('tools.oauthStart', { serverId: notionSaved.id, expectedVersion: notionSaved.version });
  const authUrl = new URL(flow.authorizeUrl);
  lastChallenge = authUrl.searchParams.get('code_challenge') ?? '';
  const cbRes = await fetch(
    `${flow.redirectUri}?code=smoke-ok&state=${encodeURIComponent(authUrl.searchParams.get('state'))}`,
  );
  assert.equal(cbRes.status, 200);

  // 2. Save a broken-schema MCP server to verify friendly Chinese error UX (no raw MCP_INVALID_SCHEMA).
  await invoke('tools.save', {
    transport: 'http',
    name: '异常 Schema 测试服务',
    url: brokenUrl,
    authKind: 'none',
  });

  // 3. Open Settings -> Apps -> Connected and click "测试连接" on Notion in real UI.
  await go('settings/mcp');
  await page.getByRole('heading', { name: '应用', exact: true }).waitFor();
  await page.getByRole('tab', { name: /已接入/ }).click();

  const notionRow = page.locator('.app-server-row').filter({ hasText: 'Notion' });
  await notionRow.waitFor();
  await notionRow.hover();
  await notionRow.getByRole('button', { name: '测试连接', exact: true }).click();
  await notionRow.getByText('可用', { exact: true }).waitFor();
  await notionRow.getByText('2 个工具').waitFor();

  // 4. Click "测试连接" on broken server and verify friendly Chinese status & notice, with ZERO raw MCP_INVALID_SCHEMA.
  const brokenRow = page.locator('.app-server-row').filter({ hasText: '异常 Schema 测试服务' });
  await brokenRow.hover();
  await brokenRow.getByRole('button', { name: '测试连接', exact: true }).click();
  await brokenRow.getByText('工具参数格式不兼容', { exact: true }).waitFor();
  await brokenRow.getByText(/bad_tool.*参数格式不兼容/).waitFor();
  const bodyText = await page.locator('body').innerText();
  assert.equal(bodyText.includes('MCP_INVALID_SCHEMA'), false, 'UI must not expose raw MCP_INVALID_SCHEMA code');

  // Expand Notion tools disclosure for visual verification (wait briefly for debounced store refresh to settle).
  await page.waitForTimeout(150);
  await notionRow.locator('summary').click();
  await notionRow.getByText('notion-update-page', { exact: true }).waitFor();
  await shot('01-notion-mcp-zh-light.png', [1280, 860]);

  // Verify dark mode + narrow 420px layout has no horizontal overflow.
  await go('settings/appearance');
  await page.getByRole('radio', { name: '深色', exact: true }).click();
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'dark');
  await go('settings/mcp');
  await page.getByRole('tab', { name: /已接入/ }).click();
  await page.getByText('Notion', { exact: true }).waitFor();
  await shot('02-notion-mcp-zh-dark-narrow.png', [420, 820]);
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth > innerWidth);
  assert.equal(overflow, false, 'Narrow 420px Connected Apps view must not overflow horizontally');

  assert.deepEqual(errors, []);
  await writeFile(join(evidence, 'summary.json'), JSON.stringify({ result: 'passed', evidence, errors }, null, 2));
  console.log(JSON.stringify({ result: 'passed', evidence, errors }, null, 2));
} finally {
  for (const timer of openTimers) clearTimeout(timer);
  if (desktop) await desktop.close().catch(() => {});
  mockServer.closeAllConnections?.();
  mockServer.close();
}
