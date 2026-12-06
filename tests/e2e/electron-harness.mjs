import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { _electron as electron } from 'playwright';
import { resolveElectronLaunchSpec } from './resolve-app.mjs';

/**
 * Starts a deterministic local OpenAI-compatible SSE server on `127.0.0.1:0`
 * for zero-network Electron E2E verification.
 */
export async function startFakeOpenAiServer() {
  const requests = [];
  const server = createServer(async (req, res) => {
    if (req.method === 'GET' && req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          object: 'list',
          data: [{ id: 'e2e-fixture-model', object: 'model', owned_by: 'fixture' }],
        }),
      );
      return;
    }
    if (req.method !== 'POST' || req.url !== '/v1/chat/completions') {
      res.writeHead(404).end();
      return;
    }

    const chunks = [];
    for await (const piece of req) chunks.push(piece);
    const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    requests.push(payload);

    const text = JSON.stringify(payload.messages ?? []);
    if (text.includes('E2E_TRIGGER_429')) {
      res.writeHead(429, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Fixture quota exhausted' } }));
      return;
    }

    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    const sendChunk = (delta, finishReason = null) => {
      res.write(
        `data: ${JSON.stringify({
          id: `e2e-${requests.length}`,
          object: 'chat.completion.chunk',
          created: 1,
          model: 'e2e-fixture-model',
          choices: [{ index: 0, delta, finish_reason: finishReason }],
        })}\n\n`,
      );
    };

    sendChunk({ role: 'assistant', content: '' });
    sendChunk({ content: 'E2E fixture reply.' });
    sendChunk({}, 'stop');
    res.end('data: [DONE]\n\n');
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });

  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;

  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    requests,
    async close() {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

/**
 * Launches a hermetic TideHand Electron instance backed by an isolated
 * `--tidehand-test-data` directory and guarantees clean teardown on exit.
 */
export async function launchElectronApp(options = {}) {
  const launchSpec = resolveElectronLaunchSpec(options);
  const ownsProfile = !options.profileDir;
  const profileDir = options.profileDir ?? (await mkdtemp(join(tmpdir(), 'tidehand-e2e-profile-')));
  let evidenceDir = options.evidenceDir;

  const env = { ...process.env, ...(options.env ?? {}) };
  delete env.ELECTRON_RUN_AS_NODE;

  const extraLinuxArgs = process.platform === 'linux' && process.env.CI ? ['--no-sandbox', '--disable-gpu'] : [];
  const app = await electron.launch({
    executablePath: launchSpec.executablePath,
    env,
    args: [...launchSpec.baseArgs, ...extraLinuxArgs, `--tidehand-test-data=${profileDir}`, '--use-mock-keychain'],
  });

  const pageErrors = [];
  const page = await app.firstWindow();
  page.on('pageerror', (err) => pageErrors.push(err.message));
  await page.waitForFunction(() => Boolean(window.tidehand?.invoke), undefined, { timeout: 25_000 });

  async function invoke(action, input = {}) {
    const res = await page.evaluate(([name, body]) => window.tidehand.invoke(name, body), [action, input]);
    assert.equal(res.ok, true, `${action} failed: ${JSON.stringify(res)}`);
    return res.value;
  }

  async function invokeRaw(action, input = {}) {
    return page.evaluate(([name, body]) => window.tidehand.invoke(name, body), [action, input]);
  }

  async function navigate(hashPath) {
    await page.evaluate((target) => {
      location.hash = target.startsWith('#') ? target : `#/${target.replace(/^\/+/, '')}`;
    }, hashPath);
  }

  async function capture(name) {
    if (!evidenceDir) {
      evidenceDir = await mkdtemp(join(tmpdir(), 'tidehand-e2e-evidence-'));
    } else {
      await mkdir(evidenceDir, { recursive: true });
    }
    const out = join(evidenceDir, name);
    await page.screenshot({ path: out, animations: 'disabled' });
    return out;
  }

  async function close({ removeProfile = ownsProfile } = {}) {
    try {
      await app.close();
    } finally {
      if (removeProfile) {
        await rm(profileDir, { recursive: true, force: true }).catch(() => {});
      }
    }
  }

  return {
    app,
    page,
    mode: launchSpec.mode,
    profileDir,
    get evidenceDir() {
      return evidenceDir;
    },
    pageErrors,
    invoke,
    invokeRaw,
    navigate,
    capture,
    close,
  };
}
