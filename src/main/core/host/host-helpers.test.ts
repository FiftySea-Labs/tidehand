import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { HostError, type Data, type Store } from '../../../shared/host';
import { oauthAllowedHosts } from '../../../shared/provider-oauth';
import { createHostLocalHandlers } from './local-handlers';
import { createHostModelAndAuthWrappers } from './model-auth-wrappers';

test('createHostModelAndAuthWrappers invalidates cold-start probe and records onboarding across connection actions', async () => {
  let invalidated = 0;
  let recorded = 0;
  const opened: string[] = [];
  let nowMs = 1_000_000;
  const allowedHost = [...oauthAllowedHosts][0]!;

  const wrappers = createHostModelAndAuthWrappers({
    models: {
      invalidateColdStartProbe: () => {
        invalidated += 1;
      },
      handlers: {
        'models.saveConnection': async (input) => ({ id: 'c1', input }),
        'models.connectFreeOpenCode': async () => ({ id: 'c2' }),
        'models.connectLocalCodex': async () => ({ id: 'c3' }),
        'models.connectLocalClaude': async () => ({ id: 'c4' }),
        'models.connectLocalAntigravity': async () => ({ id: 'c5' }),
        'models.commitOAuthConnection': async () => ({ id: 'c6' }),
        'models.connectClaudeSetupToken': async () => ({ id: 'c7' }),
        'models.disconnect': async () => ({ disconnected: true }),
        'models.login': async () => ({ authUrl: `https://${allowedHost}/authorize?x=1` }),
        'models.startOAuth': async () => ({
          authUrl: `https://${allowedHost}/oauth`,
          verificationUrl: 'https://untrusted.example.com/verify',
        }),
        'models.oauthStatus': async () => ({}),
      },
    },
    domains: {
      handlers: {
        'tools.oauthStart': async () => ({ authorizeUrl: 'http://127.0.0.1:4312/callback' }),
      },
    },
    platform: {
      openExternalUrl: async (url) => {
        opened.push(url);
      },
    },
    recordModelConfigured: () => {
      recorded += 1;
    },
    now: () => nowMs,
  });

  await wrappers['models.saveConnection']!({ provider: 'openai' });
  await wrappers['models.connectFreeOpenCode']!({});
  await wrappers['models.disconnect']!({ id: 'c1' });
  assert.equal(invalidated, 3);
  assert.equal(recorded, 2);

  // Allowed OAuth host opens while unrecorded or untrusted hosts are rejected
  await wrappers['models.login']!({});
  await wrappers['links.open']!({ url: `https://${allowedHost}/authorize?x=1` });
  assert.equal(opened.at(-1), `https://${allowedHost}/authorize?x=1`);

  await wrappers['models.startOAuth']!({});
  await assert.rejects(
    async () => {
      await wrappers['links.open']!({ url: 'https://untrusted.example.com/verify' });
    },
    (err: unknown) => err instanceof HostError && err.code === 'LINK_NOT_ALLOWED',
  );

  // MCP loopback URL is allowed until TTL expires
  await wrappers['tools.oauthStart']!({});
  await wrappers['links.open']!({ url: 'http://127.0.0.1:4312/callback' });
  assert.equal(opened.at(-1), 'http://127.0.0.1:4312/callback');

  nowMs += 600_001;
  await assert.rejects(
    async () => {
      await wrappers['links.open']!({ url: 'http://127.0.0.1:4312/callback' });
    },
    (err: unknown) => err instanceof HostError && err.code === 'LINK_NOT_ALLOWED',
  );
});

test('createHostLocalHandlers enforces safe HTTP links for both artifactSandbox and mcpApps and guards files.saveText', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-host-local-'));
  try {
    const opened: string[] = [];
    const savedTarget = join(dir, 'exported.md');
    const handlers = createHostLocalHandlers({
      root: dir,
      store: { list: () => [], get: () => undefined } as unknown as Store,
      domains: {},
      runs: { get: () => undefined },
      artifacts: {} as never,
      platform: {
        secretBackend: {} as never,
        openExternalUrl: async (url) => {
          opened.push(url);
        },
        showSaveDialog: async () => savedTarget,
      },
      eventLoop: { percentile: () => 2_500_000, max: 9_000_000 },
    });

    await handlers['artifactSandbox.openLink']!({ url: 'https://tidehand.app/docs' });
    await handlers['mcpApps.openLink']!({ url: 'https://example.com/path' });
    assert.deepEqual(opened, ['https://tidehand.app/docs', 'https://example.com/path']);

    for (const action of ['artifactSandbox.openLink', 'mcpApps.openLink']) {
      for (const badUrl of ['javascript:alert(1)', 'file:///etc/passwd', 'https://user:pass@example.com']) {
        await assert.rejects(
          async () => {
            await handlers[action]!({ url: badUrl } as Data);
          },
          (err: unknown) => err instanceof HostError && err.code === 'LINK_NOT_ALLOWED',
        );
      }
    }

    const saveRes = (await handlers['files.saveText']!({
      defaultName: '../notes.md',
      content: '# Hello TideHand\n',
    })) as { saved: boolean; path?: string };
    assert.equal(saveRes.saved, true);
    assert.equal(saveRes.path, savedTarget);
    assert.equal(readFileSync(savedTarget, 'utf8'), '# Hello TideHand\n');

    const diag = handlers['settings.diagnostics']!({}) as { eventLoopP95Ms: number; eventLoopMaxMs: number };
    assert.equal(diag.eventLoopP95Ms, 3);
    assert.equal(diag.eventLoopMaxMs, 9);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
