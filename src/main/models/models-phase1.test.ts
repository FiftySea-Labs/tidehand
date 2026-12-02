import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { openWorkspace } from '../storage/sqlite';
import { createAntigravity, extractAntigravityValidationUrl, sanitizeAntigravityDetail } from './antigravity';
import { ANTIGRAVITY_APP_DATA, ANTIGRAVITY_TOKEN_FILE, antigravityProfiles } from './antigravity-profile';
import { createModels } from './index';
import { endpoint } from './network';
import { ChildProcesses } from './process';
import {
  buildModelProxyEnv,
  mergeLoopbackNoProxy,
  registerModelNetworkFetch,
  registerModelProxyResolver,
  resetModelProxyCache,
} from './proxy-env';
import type { Secrets } from './types';

function memorySecrets(): Secrets {
  const map = new Map<string, string>();
  return {
    async get(id) {
      return map.get(id);
    },
    async set(id, value) {
      map.set(id, value);
    },
    async remove(id) {
      map.delete(id);
    },
  };
}

describe('Desktop Models Phase 1: proxy plumbing, Antigravity login state machine, and connection fixes', () => {
  it('resolves proxy env from env vars, PAC resolver, and macOS scutil while always bypassing loopback', async () => {
    assert.equal(mergeLoopbackNoProxy(''), 'localhost,127.0.0.1,::1');
    assert.equal(mergeLoopbackNoProxy('internal.corp, LOCALHOST'), 'internal.corp,LOCALHOST,127.0.0.1,::1');

    const fromEnv = await buildModelProxyEnv({
      env: {
        HTTPS_PROXY: 'http://127.0.0.1:7897/',
        NO_PROXY: 'corp.local',
        SSL_CERT_FILE: '/etc/ssl/cert.pem',
      },
    });
    assert.equal(fromEnv.HTTPS_PROXY, 'http://127.0.0.1:7897/');
    assert.equal(fromEnv.SSL_CERT_FILE, '/etc/ssl/cert.pem');
    assert.equal(fromEnv.NO_PROXY, 'corp.local,localhost,127.0.0.1,::1');
    assert.equal(fromEnv.no_proxy, 'corp.local,localhost,127.0.0.1,::1');

    const fromPac = await buildModelProxyEnv({
      env: {},
      resolveProxy: async () => 'PROXY 127.0.0.1:7897; DIRECT',
    });
    assert.equal(fromPac.HTTPS_PROXY, 'http://127.0.0.1:7897/');
    assert.equal(fromPac.HTTP_PROXY, 'http://127.0.0.1:7897/');
    assert.equal(fromPac.NO_PROXY, 'localhost,127.0.0.1,::1');

    const scutilSample = `
<dictionary> {
  HTTPEnable : 1
  HTTPPort : 8888
  HTTPProxy : 127.0.0.1
  HTTPSEnable : 1
  HTTPSPort : 8888
  HTTPSProxy : 127.0.0.1
}
`;
    const fromScutil = await buildModelProxyEnv({
      env: {},
      scutilOutput: scutilSample,
    });
    assert.equal(fromScutil.HTTPS_PROXY, 'http://127.0.0.1:8888/');
    assert.equal(fromScutil.HTTP_PROXY, 'http://127.0.0.1:8888/');

    // Registered proxy-aware fetch is used by model endpoint().
    let capturedUrl = '';
    registerModelNetworkFetch((async (input: Parameters<typeof fetch>[0]) => {
      capturedUrl = String(input);
      return new Response(JSON.stringify({ data: [] }), { status: 200 });
    }) as typeof fetch);
    try {
      const res = await endpoint('https://api.example.com/v1', 'models', { apiKey: 'sk-test' });
      assert.equal(res.status, 200);
      assert.equal(capturedUrl, 'https://api.example.com/v1/models');
    } finally {
      registerModelNetworkFetch(undefined);
      registerModelProxyResolver(undefined);
      resetModelProxyCache();
    }
  });

  it('extracts safe Google verification URLs and redacts sensitive fields from Antigravity error details', () => {
    const raw =
      'VALIDATION_REQUIRED: please verify at https://accounts.google.com/v3/signin/continue?continue=https://developers.google.com/gemini-code-assist/auth/auth_success_gemini (Bearer secret-token-123)';
    assert.equal(
      extractAntigravityValidationUrl(raw),
      'https://accounts.google.com/v3/signin/continue?continue=https://developers.google.com/gemini-code-assist/auth/auth_success_gemini',
    );
    assert.equal(extractAntigravityValidationUrl('https://evil.example.com/phish'), undefined);
    const sanitized = sanitizeAntigravityDetail(
      'Failed with Bearer ya29.super-secret and code=4/0A-secret&state=xyz123',
    );
    assert.equal(sanitized.includes('ya29.super-secret'), false);
    assert.equal(sanitized.includes('4/0A-secret'), false);
    assert.equal(sanitized.includes('xyz123'), false);
    assert.ok(sanitized.includes('[REDACTED]'));
  });

  it('detects macOS Keychain local Antigravity account even without plaintext token file', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'th-agy-keychain-'));
    try {
      const profiles = antigravityProfiles(join(dir, 'profiles'), join(dir, 'local-gemini'), {
        checkKeychain: async () => true,
      });
      const local = await profiles.inspectLocal();
      assert.equal(local.available, true);
      assert.equal(local.detail, 'LOCAL_KEYCHAIN_READY');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('prevents concurrent ACP poll storm during browser login, forwards proxy env, and completes cleanly', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'th-agy-fsm-'));
    const spawnLog = join(dir, 'spawns.log');
    const envLog = join(dir, 'env.json');
    const triggerFile = join(dir, 'finish-login');
    const fakeCli = join(dir, 'fake-antigravity.mjs');

    writeFileSync(
      fakeCli,
      `#!/usr/bin/env node
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(spawnLog)}, args.join(' ') + '\\n');
writeFileSync(${JSON.stringify(envLog)}, JSON.stringify({
  httpsProxy: process.env.HTTPS_PROXY || '',
  noProxy: process.env.NO_PROXY || '',
}));

const geminiArg = args.find((a) => a.startsWith('--gemini-dir='));
const appDataArg = args.find((a) => a.startsWith('--app-data-dir='));
const geminiDir = geminiArg ? geminiArg.slice('--gemini-dir='.length) : process.env.GEMINI_HOME;
const appDataDir = appDataArg ? appDataArg.slice('--app-data-dir='.length) : '${ANTIGRAVITY_APP_DATA}';
const tokenFile = join(geminiDir, appDataDir, '${ANTIGRAVITY_TOKEN_FILE}');

const rl = createInterface({ input: process.stdin });
const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\\n');

rl.on('line', (line) => {
  const req = JSON.parse(line);
  if (req.method === 'initialize') {
    send({ jsonrpc: '2.0', id: req.id, result: { protocolVersion: 1, authMethods: [{ id: 'oauth-personal' }] } });
    return;
  }
  if (req.method === 'authenticate') {
    execFileSync('open', ['https://accounts.google.com/o/oauth2/v2/auth?client_id=test&state=abc']);
    const wait = setInterval(() => {
      if (existsSync(${JSON.stringify(triggerFile)})) {
        clearInterval(wait);
        mkdirSync(join(geminiDir, appDataDir), { recursive: true });
        writeFileSync(tokenFile, JSON.stringify({ id_token_email: 'dev@example.com' }));
        send({ jsonrpc: '2.0', id: req.id, result: {} });
      }
    }, 30);
    return;
  }
  if (req.method === 'session/new') {
    if (!existsSync(tokenFile)) {
      send({ jsonrpc: '2.0', id: req.id, error: { code: -32000, message: 'Authentication required' } });
      return;
    }
    send({
      jsonrpc: '2.0',
      id: req.id,
      result: {
        sessionId: 'sess-1',
        models: { availableModels: [{ modelId: 'gemini-3-pro-high', name: 'Gemini 3 Pro' }] },
      },
    });
  }
});
`,
      { mode: 0o700 },
    );

    const store = openWorkspace(dir);
    const secrets = memorySecrets();
    const processes = new ChildProcesses();
    registerModelProxyResolver(async () => 'PROXY 127.0.0.1:7897');
    resetModelProxyCache();

    const agyRuntime = createAntigravity(
      processes,
      join(dir, 'profiles'),
      join(dir, 'local-gemini'),
      async () => fakeCli,
    );
    const models = createModels(store, secrets, {
      runtimeRoot: join(dir, 'runtimes'),
      runtimes: { antigravity: agyRuntime },
    });

    try {
      const draft = (await models.handlers['models.prepareAntigravityLogin']({ poolMode: 'pooled' })) as { id: string };
      const loginRes = (await models.handlers['models.login']({ connectionId: draft.id })) as {
        authUrl?: string;
        phase?: string;
      };
      assert.ok(loginRes.authUrl?.includes('accounts.google.com/o/oauth2/v2/auth'));
      assert.ok(loginRes.authUrl?.includes('prompt=select_account'));
      assert.equal(loginRes.phase, 'waiting_browser');

      // Poll 5 times while authenticate is still waiting: must spawn ZERO extra ACP processes.
      for (let i = 0; i < 5; i++) {
        const poll = (await models.handlers['models.completeAntigravityLogin']({ connectionId: draft.id })) as {
          ready: boolean;
          phase?: string;
        };
        assert.equal(poll.ready, false);
        assert.equal(poll.phase, 'waiting_browser');
      }
      const spawnsDuringWait = readFileSync(spawnLog, 'utf8').trim().split('\n').filter(Boolean);
      assert.equal(spawnsDuringWait.length, 1, 'Polling during active login must not spawn extra ACP processes');

      // Verify child process received resolved proxy env and loopback NO_PROXY.
      const recordedEnv = JSON.parse(readFileSync(envLog, 'utf8')) as { httpsProxy: string; noProxy: string };
      assert.ok(recordedEnv.httpsProxy.length > 0, 'Antigravity child process should receive resolved proxy');
      assert.ok(recordedEnv.noProxy.includes('localhost') && recordedEnv.noProxy.includes('127.0.0.1'));

      // Complete OAuth callback in background.
      writeFileSync(triggerFile, 'done');
      let completed: {
        ready: boolean;
        phase?: string;
        connection?: { accountLabel?: string; pendingLogin?: boolean };
      } = { ready: false };
      for (let i = 0; i < 40; i++) {
        completed = (await models.handlers['models.completeAntigravityLogin']({
          connectionId: draft.id,
        })) as typeof completed;
        if (completed.ready) break;
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.equal(completed.ready, true);
      assert.equal(completed.phase, 'completed');
      assert.equal(completed.connection?.accountLabel, 'dev@example.com');
    } finally {
      await processes.close();
      store.close();
      registerModelProxyResolver(undefined);
      resetModelProxyCache();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('surfaces post-authUrl failure and validationUrl instead of silently hanging', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'th-agy-fail-'));
    const failTrigger = join(dir, 'trigger-fail');
    const fakeCli = join(dir, 'fake-antigravity-fail.mjs');

    writeFileSync(
      fakeCli,
      `#!/usr/bin/env node
import { existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createInterface } from 'node:readline';

const rl = createInterface({ input: process.stdin });
const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\\n');
rl.on('line', (line) => {
  const req = JSON.parse(line);
  if (req.method === 'initialize') {
    send({ jsonrpc: '2.0', id: req.id, result: { protocolVersion: 1, authMethods: [{ id: 'oauth-personal' }] } });
    return;
  }
  if (req.method === 'authenticate') {
    execFileSync('open', ['https://accounts.google.com/o/oauth2/v2/auth?client_id=test&state=def']);
    const wait = setInterval(() => {
      if (existsSync(${JSON.stringify(failTrigger)})) {
        clearInterval(wait);
        send({
          jsonrpc: '2.0',
          id: req.id,
          error: {
            code: -32000,
            message: 'VALIDATION_REQUIRED: verify at https://accounts.google.com/v3/signin/continue?continue=https://developers.google.com/gemini-code-assist/auth/auth_success_gemini',
          },
        });
      }
    }, 30);
  }
});
`,
      { mode: 0o700 },
    );

    const store = openWorkspace(dir);
    const secrets = memorySecrets();
    const processes = new ChildProcesses();
    const agyRuntime = createAntigravity(
      processes,
      join(dir, 'profiles'),
      join(dir, 'local-gemini'),
      async () => fakeCli,
    );
    const models = createModels(store, secrets, {
      runtimeRoot: join(dir, 'runtimes'),
      runtimes: { antigravity: agyRuntime },
    });

    try {
      const draft = (await models.handlers['models.prepareAntigravityLogin']({})) as { id: string };
      await models.handlers['models.login']({ connectionId: draft.id });
      writeFileSync(failTrigger, 'fail');

      let failedRes: { ready: boolean; phase?: string; error?: string; validationUrl?: string } = { ready: false };
      for (let i = 0; i < 40; i++) {
        failedRes = (await models.handlers['models.completeAntigravityLogin']({
          connectionId: draft.id,
        })) as typeof failedRes;
        if (failedRes.phase === 'failed') break;
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.equal(failedRes.ready, false);
      assert.equal(failedRes.phase, 'failed');
      assert.equal(failedRes.error, 'MODEL_AUTH_REQUIRED');
      assert.ok(failedRes.validationUrl?.startsWith('https://accounts.google.com/v3/signin/continue'));
    } finally {
      await processes.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('supports headless --login paste-code fallback end-to-end', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'th-agy-code-'));
    const fakeCli = join(dir, 'fake-antigravity-code.mjs');

    writeFileSync(
      fakeCli,
      `#!/usr/bin/env node
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const args = process.argv.slice(2);
const geminiArg = args.find((a) => a.startsWith('--gemini-dir='));
const appDataArg = args.find((a) => a.startsWith('--app-data-dir='));
const geminiDir = geminiArg ? geminiArg.slice('--gemini-dir='.length) : process.env.GEMINI_HOME;
const appDataDir = appDataArg ? appDataArg.slice('--app-data-dir='.length) : '${ANTIGRAVITY_APP_DATA}';
const tokenFile = join(geminiDir, appDataDir, '${ANTIGRAVITY_TOKEN_FILE}');

if (args.includes('--login')) {
  process.stdout.write('Open this URL: https://accounts.google.com/o/oauth2/v2/auth?client_id=code-test&state=123\\n');
  const rl = createInterface({ input: process.stdin });
  rl.once('line', (code) => {
    if (code.trim() === '4/0A-valid-code') {
      mkdirSync(join(geminiDir, appDataDir), { recursive: true });
      writeFileSync(tokenFile, JSON.stringify({ id_token_email: 'code-user@example.com' }));
      process.exit(0);
    }
    process.exit(1);
  });
} else {
  const rl = createInterface({ input: process.stdin });
  const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\\n');
  rl.on('line', (line) => {
    const req = JSON.parse(line);
    if (req.method === 'initialize') {
      send({ jsonrpc: '2.0', id: req.id, result: { protocolVersion: 1, authMethods: [{ id: 'oauth-personal' }] } });
      return;
    }
    if (req.method === 'session/new') {
      if (!existsSync(tokenFile)) {
        send({ jsonrpc: '2.0', id: req.id, error: { code: -32000, message: 'Authentication required' } });
        return;
      }
      send({
        jsonrpc: '2.0',
        id: req.id,
        result: {
          sessionId: 'sess-code',
          models: { availableModels: [{ modelId: 'gemini-3-flash', name: 'Gemini 3 Flash' }] },
        },
      });
    }
  });
}
`,
      { mode: 0o700 },
    );

    const store = openWorkspace(dir);
    const secrets = memorySecrets();
    const processes = new ChildProcesses();
    const agyRuntime = createAntigravity(
      processes,
      join(dir, 'profiles'),
      join(dir, 'local-gemini'),
      async () => fakeCli,
    );
    const models = createModels(store, secrets, {
      runtimeRoot: join(dir, 'runtimes'),
      runtimes: { antigravity: agyRuntime },
    });

    try {
      const draft = (await models.handlers['models.prepareAntigravityLogin']({})) as { id: string };
      const started = (await models.handlers['models.login']({ connectionId: draft.id, mode: 'code' })) as {
        authUrl?: string;
        mode?: string;
        phase?: string;
      };
      assert.equal(started.mode, 'code');
      assert.equal(started.phase, 'waiting_code');
      assert.ok(started.authUrl?.includes('client_id=code-test'));

      await models.handlers['models.submitAntigravityCode']({ connectionId: draft.id, code: '4/0A-valid-code' });

      let done: { ready: boolean; connection?: { accountLabel?: string } } = { ready: false };
      for (let i = 0; i < 40; i++) {
        done = (await models.handlers['models.completeAntigravityLogin']({ connectionId: draft.id })) as typeof done;
        if (done.ready) break;
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.equal(done.ready, true);
      assert.equal(done.connection?.accountLabel, 'code-user@example.com');
    } finally {
      await processes.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('verifies renderer regression fixes for LocalServersModal, OAuthConnect, and ConnectionEditor', () => {
    const connectionsSrc = readFileSync(
      join(process.cwd(), 'src/renderer/features/settings/ModelConnections.tsx'),
      'utf8',
    );
    assert.equal(
      connectionsSrc.includes('saved?.connection?.id'),
      false,
      'LocalServersModal must read saved.id directly instead of broken saved?.connection?.id',
    );
    assert.ok(
      connectionsSrc.includes("createRuntimePreparation('pi')"),
      'LocalServersModal should prepare pi runtime before saving local server connections',
    );
    assert.ok(
      connectionsSrc.includes('configuredModels: true, models: initialModels'),
      'LocalServersModal should persist discovered local models atomically with saveConnection',
    );

    const oauthSrc = readFileSync(join(process.cwd(), 'src/renderer/features/settings/OAuthConnect.tsx'), 'utf8');
    assert.ok(
      oauthSrc.includes('finishConnection(next.sessionId)'),
      'OAuthConnect should auto-commit single-account authorization without an extra save click',
    );

    const agyUiSrc = readFileSync(join(process.cwd(), 'src/renderer/features/settings/AntigravityConnect.tsx'), 'utf8');
    assert.ok(agyUiSrc.includes('provider-login-panel'), 'AntigravityConnect should render dedicated waiting panel');
    assert.ok(
      agyUiSrc.includes('models.submitAntigravityCode'),
      'AntigravityConnect should support paste-code fallback submission',
    );
    assert.ok(
      agyUiSrc.includes("window.addEventListener('focus'"),
      'AntigravityConnect should recheck on window focus',
    );
  });
});
