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
const evidence = process.env.TIDEHAND_EVIDENCE ?? (await mkdtemp(join(tmpdir(), 'tidehand-p0-evidence-')));
const profile = await mkdtemp(join(tmpdir(), 'tidehand-p0-profile-'));
await mkdir(evidence, { recursive: true });

let activeToken = 'p0-smoke-token-1';
let lastChallenge = '';

const mockOAuthMcp = createServer(async (req, res) => {
  try {
    const host = req.headers.host;
    const base = `http://${host}`;
    const url = new URL(req.url ?? '/', base);
    if (req.method === 'GET' && url.pathname === '/.well-known/oauth-protected-resource') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(
        JSON.stringify({
          resource: `${base}/mcp`,
          authorization_servers: [base],
          scopes_supported: ['notes:read'],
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
      res.writeHead(201, { 'content-type': 'application/json' }).end(JSON.stringify({ client_id: 'smoke-dcr-client' }));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/token') {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const form = new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
      if (form.get('grant_type') === 'authorization_code') {
        const verifier = form.get('code_verifier') ?? '';
        assert.equal(createHash('sha256').update(verifier).digest('base64url'), lastChallenge);
        res.writeHead(200, { 'content-type': 'application/json' }).end(
          JSON.stringify({
            access_token: activeToken,
            refresh_token: 'smoke-refresh',
            expires_in: 3600,
          }),
        );
        return;
      }
      res.writeHead(400).end();
      return;
    }
    if (req.method === 'POST' && url.pathname === '/mcp') {
      if (req.headers.authorization !== `Bearer ${activeToken}`) {
        res
          .writeHead(401, {
            'content-type': 'application/json',
            'www-authenticate': `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource"`,
          })
          .end(JSON.stringify({ error: 'unauthorized' }));
        return;
      }
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (body.method === 'notifications/initialized') {
        res.writeHead(202).end();
        return;
      }
      let result;
      if (body.method === 'initialize') {
        result = { protocolVersion: '2025-11-25', capabilities: { tools: {} } };
      } else if (body.method === 'tools/list') {
        result = {
          tools: [
            {
              name: 'search_docs',
              description: 'Search workspace documents',
              inputSchema: {
                type: 'object',
                properties: { q: { type: 'string' } },
                required: ['q'],
                additionalProperties: false,
              },
            },
            {
              name: 'create_note',
              description: 'Create a workspace note',
              inputSchema: {
                type: 'object',
                properties: { title: { type: 'string' } },
                required: ['title'],
                additionalProperties: false,
              },
            },
          ],
        };
      }
      res
        .writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result }));
      return;
    }
    res.writeHead(404).end();
  } catch (err) {
    console.error('mockOAuthMcp error:', err);
    res.writeHead(500).end(String(err));
  }
});

await new Promise((resolveListen, reject) => {
  mockOAuthMcp.once('error', reject);
  mockOAuthMcp.listen(0, '127.0.0.1', resolveListen);
});
const mcpUrl = `http://127.0.0.1:${mockOAuthMcp.address().port}/mcp`;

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

  // 1. Settings -> Apps (Catalog tab, Light EN)
  await go('settings/mcp');
  await page.getByRole('heading', { name: 'Apps', exact: true }).waitFor();
  await page.getByText('Notion', { exact: true }).waitFor();
  await shot('01-apps-catalog-en-light.png', [1280, 860]);

  // 2. Open Apple Apps connect modal (shows detected npx + macOS Automation button)
  const appleRow = page.locator('.apps-catalog-row').filter({ hasText: 'Apple Apps' });
  await appleRow.getByRole('button', { name: 'Connect', exact: true }).click();
  await page.getByRole('dialog').getByText('Open macOS Automation Settings').waitFor();
  await shot('02-app-connect-modal.png');
  await page.getByRole('dialog').getByRole('button', { name: 'Close', exact: true }).click();

  // 3. Add a live remote HTTP OAuth MCP server, run full loopback OAuth + testConnection
  console.error('[smoke] step 3: tools.save');
  const saved = await invoke('tools.save', {
    transport: 'http',
    name: 'Workspace Notes',
    accountLabel: 'Work',
    url: mcpUrl,
    authKind: 'oauth',
  });
  console.error('[smoke] step 3: tools.oauthStart');
  const flow = await invoke('tools.oauthStart', { serverId: saved.id, expectedVersion: saved.version });
  console.error('[smoke] step 3: callback fetch', flow.redirectUri);
  const authUrl = new URL(flow.authorizeUrl);
  lastChallenge = authUrl.searchParams.get('code_challenge') ?? '';
  const cbRes = await fetch(
    `${flow.redirectUri}?code=smoke-code&state=${encodeURIComponent(authUrl.searchParams.get('state'))}`,
  );
  assert.equal(cbRes.status, 200);
  console.error('[smoke] step 3: tools.testConnection');
  const latest = (await invoke('tools.list')).find((item) => item.id === saved.id);
  const ready = await invoke('tools.testConnection', { serverId: latest.id, expectedVersion: latest.version });
  assert.equal(ready.status, 'ready');
  assert.equal(ready.tools.length, 2);

  // Switch to Connected tab and capture
  console.error('[smoke] step 3: switch to Connected tab');
  await page.getByRole('tab', { name: /Connected/ }).click();
  await page.getByText('Workspace Notes', { exact: true }).waitFor();
  await page.getByText('Signed in', { exact: true }).waitFor();
  await shot('03-apps-connected-en-light.png');

  // 4. Open Add custom MCP modal to inspect form layout
  console.error('[smoke] step 4: Add custom MCP modal');
  await page.getByRole('button', { name: 'Add custom MCP', exact: true }).click();
  await page.getByRole('dialog').getByText('Browser OAuth').waitFor();
  await shot('04-custom-mcp-modal.png');
  await page.getByRole('dialog').getByRole('button', { name: 'Close', exact: true }).click();

  // 5. Skills page -> Discover local modal
  console.error('[smoke] step 5: Skills discover');
  await go('settings/skills');
  await page.getByRole('button', { name: 'Discover local', exact: true }).click();
  await page.getByRole('dialog').getByRole('heading', { name: 'Discover local skills', exact: true }).waitFor();
  await shot('05-skills-discover.png');
  await page.getByRole('dialog').getByRole('button', { name: 'Close', exact: true }).click();

  // 6. BOT Inspector quick app binding toggle (create BOT through real UI)
  console.error('[smoke] step 6: BOT inspector');
  await page.getByRole('button', { name: 'New', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'New BOT', exact: true }).click();
  await page.getByLabel(/^name$/i).fill('Research BOT');
  await page.getByLabel(/^role$/i).fill('Search and summarize notes');
  await page.getByRole('button', { name: /^save$/i }).click();
  const bots = await invoke('bots.list');
  const bot = (Array.isArray(bots) ? bots : bots.items).find((item) => item.name === 'Research BOT');
  assert.ok(bot, 'Research BOT should exist');
  await go(`bots/${bot.id}`);
  const details = page.getByRole('complementary', { name: 'BOT details' });
  await details.getByText('Workspace Notes', { exact: true }).waitFor();
  const appSwitch = details.getByRole('switch', { name: 'Workspace Notes' });
  assert.equal(await appSwitch.getAttribute('aria-checked'), 'false');
  await appSwitch.click();
  await page.waitForFunction(() => {
    const el = document.querySelector('button[role="switch"][aria-label="Workspace Notes"]');
    return el?.getAttribute('aria-checked') === 'true';
  });
  const grants = await invoke('grants.list');
  assert.equal(grants.filter((g) => g.executor.id === bot.id).length, 2);
  await shot('06-bot-inspector-apps.png');

  // 7. Simplified Chinese + Dark Mode + 420px narrow window overflow check
  console.error('[smoke] step 7: ZH dark 420px');
  await go('settings/general');
  await page.getByRole('button', { name: 'Dark', exact: true }).click();
  await page.getByRole('button', { name: '简体中文', exact: true }).click();
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'dark' && document.title === '搭把手');
  await go('settings/mcp');
  await page.getByRole('heading', { name: '应用', exact: true }).waitFor();
  await shot('07-apps-narrow-zh-dark.png', [420, 820]);
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth > innerWidth);
  assert.equal(overflow, false, 'Narrow 420px Apps settings must not overflow horizontally');

  assert.deepEqual(errors, []);
  await writeFile(join(evidence, 'summary.json'), JSON.stringify({ result: 'passed', evidence, errors }, null, 2));
  console.log(JSON.stringify({ result: 'passed', evidence, errors }, null, 2));
} finally {
  if (desktop) await desktop.close().catch(() => {});
  mockOAuthMcp.closeAllConnections?.();
  mockOAuthMcp.close();
}
