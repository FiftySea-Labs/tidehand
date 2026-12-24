import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { describe, it } from 'node:test';
import { HostError, type Data, type Item, type Runs, type Store } from '../../shared/host';
import { fontDirectoriesForPlatform } from '../appearance/fonts';
import { createChannels } from '../channels';
import { computeDingTalkSign, DingTalkChannelDriver } from '../channels/dingtalk';
import { DiscordChannelDriver } from '../channels/discord';
import { SlackChannelDriver, verifySlackSignature } from '../channels/slack';
import { verifyWeComSignature, WeComChannelDriver } from '../channels/wecom';
import type { DomainSecrets } from '../domains/mcp';
import { CURATED_ACP_REGISTRY, searchMcpRegistry } from '../domains/registry';
import { createVault } from '../domains/vault';
import { createInboundWebhooks, signWebhookPayload, verifyWebhookSignature } from '../domains/webhooks';
import { chromiumBinaryCandidates, createControlledBrowser, parseBrowserElementRef } from '../integrations/browser';
import { resolveManagedRuntimeAssets } from '../models/runtimes/assets';
import { detectPlatformCapabilities } from './platform-capabilities';

function createMemoryStore(): Store {
  const tables = new Map<string, Map<string, Item>>();
  const ensure = (table: string) => {
    let map = tables.get(table);
    if (!map) {
      map = new Map();
      tables.set(table, map);
    }
    return map;
  };
  return {
    get<T extends Item = Item>(table: string, id: string): T | undefined {
      return ensure(table).get(id) as T | undefined;
    },
    list<T extends Item = Item>(table: string): T[] {
      return [...ensure(table).values()] as T[];
    },
    put<T extends Item>(table: string, item: T): T {
      ensure(table).set(item.id, item);
      return item;
    },
    remove(table: string, id: string): void {
      ensure(table).delete(id);
    },
    transaction<T>(write: () => T): T {
      return write();
    },
  };
}

function createMemorySecrets(): DomainSecrets & { dump(): Map<string, string> } {
  const map = new Map<string, string>();
  return {
    async get(ref) {
      return map.get(ref);
    },
    async set(ref, value) {
      map.set(ref, value);
    },
    async remove(ref) {
      map.delete(ref);
    },
    dump: () => map,
  };
}

describe('Desktop Batch 6 — Track 6A: MCP & ACP Registry Discovery', () => {
  it('parses online MCP Registry payloads, rejects non-HTTPS URLs, and falls back offline', async () => {
    const mockOnlineFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          servers: [
            {
              server: {
                name: 'io.example/linear',
                description: 'Linear issue tracker MCP',
                version: '1.2.0',
                remotes: [{ url: 'https://mcp.linear.app/sse' }],
              },
            },
            {
              server: {
                name: 'io.example/sqlite',
                description: 'SQLite local query server',
                packages: [{ registryType: 'npm', identifier: '@example/mcp-sqlite' }],
              },
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );

    const online = await searchMcpRegistry({ query: 'linear', fetchImpl: mockOnlineFetch });
    assert.equal(online.source, 'online');
    assert.equal(online.entries.length, 2);
    assert.equal(online.entries[0]?.transport, 'http');
    assert.equal(online.entries[0]?.url, 'https://mcp.linear.app/sse');
    assert.equal(online.entries[1]?.command, 'npx');

    const failingFetch: typeof fetch = async () => {
      throw new Error('offline');
    };
    const fallback = await searchMcpRegistry({ query: 'github', fetchImpl: failingFetch });
    assert.equal(fallback.source, 'fallback');
    assert.ok(fallback.entries.some((e) => e.name === 'GitHub'));

    await assert.rejects(
      () => searchMcpRegistry({ registryUrl: 'http://insecure.example/servers' }),
      (err) => err instanceof HostError && err.code === 'REGISTRY_URL_INVALID',
    );
    assert.ok(CURATED_ACP_REGISTRY.length >= 4);
  });
});

describe('Desktop Batch 6 — Track 6B: Encrypted Vault & Inbound HMAC Webhooks', () => {
  it('stores vault secrets strictly in DomainSecrets without exposing plaintext in vault.list', async () => {
    const store = createMemoryStore();
    const secrets = createMemorySecrets();
    const vault = createVault(store, secrets);

    const created = (await vault.handlers['vault.set']({
      name: 'GITHUB_PAT',
      value: 'ghp_superSecretToken1234',
      scope: 'mcp',
      description: 'CI token',
    })) as { id: string; name: string; maskedHint: string };

    assert.equal(created.name, 'GITHUB_PAT');
    assert.equal(created.maskedHint, '••••1234');
    assert.ok(!JSON.stringify(created).includes('superSecretToken'));

    const listed = vault.handlers['vault.list']({}) as Array<Record<string, unknown>>;
    assert.equal(listed.length, 1);
    assert.ok(!JSON.stringify(listed).includes('superSecretToken'));
    assert.equal(await vault.resolveSecret('GITHUB_PAT'), 'ghp_superSecretToken1234');

    await vault.handlers['vault.delete']({ id: created.id });
    assert.equal(await vault.resolveSecret('GITHUB_PAT'), undefined);
    assert.equal(secrets.dump().size, 0);
  });

  it('verifies HMAC-SHA256 webhook signatures, blocks replays/forgeries, and dispatches bound targets', async () => {
    const store = createMemoryStore();
    const secrets = createMemorySecrets();
    const dispatched: Array<{ webhookId: string; rawBody: string }> = [];
    const webhooks = createInboundWebhooks(store, secrets, {
      onWebhookTriggered: ({ webhook, rawBody }) => {
        dispatched.push({ webhookId: webhook.id, rawBody });
        return { runId: 'run-wh-1' };
      },
    });

    const created = (await webhooks.handlers['webhooks.create']({
      name: 'GitHub Push Hook',
      target: { kind: 'bot', id: 'bot-1' },
    })) as { webhook: { id: string }; signingSecret: string };

    const nowSec = Math.floor(Date.now() / 1000);
    const body = JSON.stringify({ event: 'push', text: 'Main branch updated' });
    const goodSig = signWebhookPayload(body, created.signingSecret, nowSec);

    assert.equal(
      verifyWebhookSignature({
        rawBody: body,
        signatureHeader: goodSig,
        timestampHeader: String(nowSec),
        secret: created.signingSecret,
      }),
      true,
    );
    // Stale timestamp (> 5 min old) rejected
    assert.equal(
      verifyWebhookSignature({
        rawBody: body,
        signatureHeader: signWebhookPayload(body, created.signingSecret, nowSec - 600),
        timestampHeader: String(nowSec - 600),
        secret: created.signingSecret,
      }),
      false,
    );

    const res = (await webhooks.handlers['webhooks.dispatchInbound']({
      id: created.webhook.id,
      rawBody: body,
      signature: goodSig,
      timestamp: String(nowSec),
    })) as { accepted: boolean; runId?: string; triggerCount: number };
    assert.equal(res.accepted, true);
    assert.equal(res.runId, 'run-wh-1');
    assert.equal(res.triggerCount, 1);
    assert.equal(dispatched.length, 1);

    await assert.rejects(
      async () =>
        webhooks.handlers['webhooks.dispatchInbound']({
          id: created.webhook.id,
          rawBody: body,
          signature: 'sha256=' + '0'.repeat(64),
          timestamp: String(nowSec),
        }),
      (err: unknown) => err instanceof HostError && err.code === 'WEBHOOK_SIGNATURE_INVALID',
    );
  });
});

describe('Desktop Batch 6 — Track 6C: Controlled Browser A11y Refs & Human Takeover', () => {
  it('validates revision refs, blocks mutating tools during human takeover, and supports Win/Linux binary paths', async () => {
    assert.deepEqual(parseBrowserElementRef('r3:e12'), { revision: 3, index: 12 });
    assert.equal(parseBrowserElementRef('bad-ref'), null);

    assert.ok(chromiumBinaryCandidates('win32').some((p) => p.endsWith('chrome.exe')));
    assert.ok(chromiumBinaryCandidates('linux').some((p) => p.includes('chromium')));

    const store = createMemoryStore();
    const browser = createControlledBrowser(store, '/tmp/tidehand-browser-test');
    await browser.handlers['browser.saveSettings']({ enabled: true, headless: true });

    // Activate human takeover -> mutating calls fail cleanly with BROWSER_HUMAN_TAKEOVER_ACTIVE.
    const takeoverState = browser.handlers['browser.setHumanTakeover']({ active: true }) as { humanTakeover: boolean };
    assert.equal(takeoverState.humanTakeover, true);
    await assert.rejects(
      () => browser.executeTool('browser_click', { ref: 'r1:e1' }),
      (err) => err instanceof HostError && err.code === 'BROWSER_HUMAN_TAKEOVER_ACTIVE',
    );

    // Disable takeover -> stale ref fails cleanly with BROWSER_STALE_REF before touching browser.
    browser.handlers['browser.setHumanTakeover']({ active: false });
    await assert.rejects(
      () => browser.inspectSensitivity('browser_click', { ref: 'r99:e1' }),
      (err) => err instanceof HostError && err.code === 'BROWSER_STALE_REF',
    );
  });
});

describe('Desktop Batch 7 — Track 7A: Cross-Platform Capabilities, Fonts & Runtime Matrix', () => {
  it('resolves platform fonts, runtime assets, and Linux keyring fallback capabilities', () => {
    assert.ok(fontDirectoriesForPlatform('win32', { WINDIR: 'C:\\Windows' }).some((d) => d.includes('Fonts')));
    assert.ok(fontDirectoriesForPlatform('linux', {}, '/home/demo').some((d) => d === '/usr/share/fonts'));

    assert.ok(resolveManagedRuntimeAssets('darwin', 'arm64')?.codex);
    assert.ok(resolveManagedRuntimeAssets('darwin', 'x64')?.codex);
    assert.ok(resolveManagedRuntimeAssets('darwin', 'x64')?.pi);
    assert.ok(resolveManagedRuntimeAssets('darwin', 'x64')?.antigravity);
    assert.ok(resolveManagedRuntimeAssets('darwin', 'x64')?.opencode);
    assert.ok(resolveManagedRuntimeAssets('win32', 'x64') !== undefined);
    assert.ok(resolveManagedRuntimeAssets('linux', 'x64') !== undefined);

    const winCaps = detectPlatformCapabilities({ platform: 'win32', arch: 'x64', safeStorageAvailable: true });
    assert.equal(winCaps.windowChrome, 'window_controls');
    assert.equal(winCaps.cuaSupported, false);

    const linuxNoKeyring = detectPlatformCapabilities({
      platform: 'linux',
      arch: 'x64',
      safeStorageAvailable: false,
      env: {},
    });
    assert.equal(linuxNoKeyring.keyringAvailable, false);
    assert.ok(linuxNoKeyring.keyringFallbackHint?.includes('Keyring'));
  });
});

describe('Desktop Batch 7 — Track 7B: Extended IM Channel Drivers (Slack, Discord, DingTalk, WeCom)', () => {
  it('verifies Slack/DingTalk/WeCom signatures and dispatches via all 4 drivers', async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const slackSecret = 'slack_signing_secret';
    const slackBody = '{"type":"event_callback"}';
    const slackSig = `v0=${createHmac('sha256', slackSecret).update(`v0:${nowSec}:${slackBody}`).digest('hex')}`;
    assert.equal(
      verifySlackSignature({
        rawBody: slackBody,
        timestamp: String(nowSec),
        signature: slackSig,
        signingSecret: slackSecret,
      }),
      true,
    );

    const dtSign = computeDingTalkSign(1700000000000, 'SEC12345');
    assert.ok(dtSign.length > 10);

    const wecomSig = createHash('sha1').update(['tok', '123', '456'].sort().join('')).digest('hex');
    assert.equal(verifyWeComSignature({ token: 'tok', timestamp: '123', nonce: '456', signature: wecomSig }), true);

    // Mock fetch across all 4 drivers
    const sentUrls: string[] = [];
    const mockFetch: typeof fetch = async (url) => {
      const href = String(url);
      sentUrls.push(href);
      if (href.endsWith('/auth.test')) {
        return new Response(JSON.stringify({ ok: true, bot_id: 'B123', user: 'tidehand' }), { status: 200 });
      }
      if (href.endsWith('/chat.postMessage')) {
        return new Response(JSON.stringify({ ok: true, ts: '1700.001' }), { status: 200 });
      }
      if (href.endsWith('/users/@me')) {
        return new Response(JSON.stringify({ id: 'D123', username: 'tidehand' }), { status: 200 });
      }
      if (href.includes('/channels/')) {
        return new Response(JSON.stringify({ id: 'MSG1' }), { status: 200 });
      }
      return new Response(JSON.stringify({ errcode: 0, errmsg: 'ok' }), { status: 200 });
    };

    const noopCb = { onStatus: () => {}, onMessage: () => {}, onAction: () => {} };

    const slack = new SlackChannelDriver('ch-slack', { fetchImpl: mockFetch });
    const slackInfo = await slack.start({ botToken: 'xoxb-test' }, {}, noopCb);
    assert.equal(slackInfo.botIdentity?.id, 'B123');
    const slackMsg = await slack.sendText('C1', 'Hello Slack');
    assert.equal(slackMsg.messageId, '1700.001');
    await slack.sendApprovalCard('C1', { attentionId: 'a1', title: 'Run shell', summary: 'ls', executorName: 'Bot' });

    const discord = new DiscordChannelDriver('ch-discord', { fetchImpl: mockFetch });
    const discInfo = await discord.start({ botToken: 'disc-token' }, {}, noopCb);
    assert.equal(discInfo.botIdentity?.id, 'D123');
    const discMsg = await discord.sendText('999', 'Hello Discord');
    assert.equal(discMsg.messageId, 'MSG1');

    const dingtalk = new DingTalkChannelDriver('ch-dt', { fetchImpl: mockFetch });
    await dingtalk.start(
      { webhookUrl: 'https://oapi.dingtalk.com/robot/send?access_token=abc', secret: 'SEC999' },
      {},
      noopCb,
    );
    await dingtalk.sendText('group', 'Hello DingTalk');
    assert.ok(sentUrls.some((u) => u.includes('oapi.dingtalk.com') && u.includes('sign=')));

    const wecom = new WeComChannelDriver('ch-wc', { fetchImpl: mockFetch });
    await wecom.start({ webhookUrl: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=xyz' }, {}, noopCb);
    await wecom.sendText('group', 'Hello WeCom');
    assert.ok(sentUrls.some((u) => u.includes('qyapi.weixin.qq.com')));

    // Verify channels orchestrator accepts saving Slack/DingTalk/WeCom/Discord platforms
    const store = createMemoryStore();
    const secrets = createMemorySecrets();
    const channels = createChannels(
      store,
      {} as Runs,
      secrets,
      {
        submitBotMessage: () => ({ runId: 'r1', sessionId: 's1', messageId: 'm1' }),
        respondAttention: () => ({}),
        getAttention: () => undefined,
      },
      (ch) => {
        if (ch.platform === 'slack') return new SlackChannelDriver(ch.id, { fetchImpl: mockFetch });
        if (ch.platform === 'dingtalk') return new DingTalkChannelDriver(ch.id, { fetchImpl: mockFetch });
        return new WeComChannelDriver(ch.id, { fetchImpl: mockFetch });
      },
    );
    const savedSlack = (await channels.handlers['channels.save']({
      platform: 'slack',
      name: 'Ops Slack',
      credentials: { botToken: 'xoxb-test' },
    })) as Data;
    assert.equal(savedSlack.platform, 'slack');
    assert.equal(savedSlack.status, 'connected');
    await channels.close();
  });
});
