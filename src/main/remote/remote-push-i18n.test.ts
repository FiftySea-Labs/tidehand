import assert from 'node:assert/strict';
import test from 'node:test';
import { encodeBase64Url, openPushNotification, type SealedPushContent } from '@tidehand/remote-protocol';
import { nodeCryptoProvider } from '@tidehand/remote-protocol/node';
import type { Item, Run, Store } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { createRemotePushService } from './push';

function createMemoryStore(): Store {
  const tables = new Map<string, Map<string, Item>>();
  return {
    get<T extends Item>(scope: string, id: string) {
      return structuredClone(tables.get(scope)?.get(id)) as T | undefined;
    },
    list<T extends Item>(scope: string) {
      return [...(tables.get(scope)?.values() ?? [])].map((v) => structuredClone(v) as T);
    },
    put<T extends Item>(scope: string, item: T) {
      let map = tables.get(scope);
      if (!map) {
        map = new Map();
        tables.set(scope, map);
      }
      map.set(item.id, structuredClone(item));
      return structuredClone(item);
    },
    remove(scope: string, id: string) {
      tables.get(scope)?.delete(id);
    },
    transaction<T>(fn: () => T) {
      return fn();
    },
  };
}

test('createRemotePushService routes localized copy per registered device locale and attaches sender avatar metadata', async () => {
  const store = createMemoryStore();
  // Host desktop is set to English while one phone is zh-CN and another is en.
  store.put(STORE_TABLES.settings, { id: 'desktop', version: 1, language: 'en' } as Item);
  store.put(STORE_TABLES.bots, {
    id: 'bot-trader',
    version: 1,
    name: '采采交易员',
    avatar: { kind: 'emoji', version: 2, emoji: '📈', tone: 'coral' },
  } as Item);
  store.put(STORE_TABLES.schedules, {
    id: 'sched-daily',
    version: 1,
    name: '每日持仓与关注同步',
  } as Item);
  const run: Run = {
    id: 'run-sched-1',
    version: 1,
    status: 'succeeded',
    lastSeq: 1,
    text: '',
    createdAt: Date.now(),
    request: {
      requestId: 'req-1',
      trigger: 'schedule',
      executor: { kind: 'bot', id: 'bot-trader' },
      target: { sessionId: 'sess-1' },
      origin: { scheduleId: 'sched-daily', sourceLabel: '每日持仓与关注同步' },
      input: {},
    },
    steps: [],
  };
  store.put(STORE_TABLES.runs, run);

  const secretMap = new Map<string, string>();
  const secrets = {
    get: async (k: string) => secretMap.get(k),
    set: async (k: string, v: string) => {
      if (!v) secretMap.delete(k);
      else secretMap.set(k, v);
    },
  };

  const zhSecret = nodeCryptoProvider.randomBytes(32);
  const enSecret = nodeCryptoProvider.randomBytes(32);
  const deliveredByDevice = new Map<string, SealedPushContent>();

  const push = createRemotePushService({
    store,
    secrets,
    getHostIdentity: async () => ({ hostId: 'host-home', hostName: 'Home' }),
    deliverToGateway: async (payload) => {
      const secret = payload.deviceId === 'dev-zh' ? zhSecret : enSecret;
      deliveredByDevice.set(payload.deviceId, openPushNotification(nodeCryptoProvider, secret, payload.sealedPayload));
      return { forwarded: true };
    },
  });

  await push.register('dev-zh', {
    platform: 'ios',
    pushToken: 'aa'.repeat(32),
    pushSealSecret: encodeBase64Url(zhSecret),
    locale: 'zh-CN',
  });
  await push.register('dev-en', {
    platform: 'android',
    pushToken: 'bb'.repeat(32),
    pushSealSecret: encodeBase64Url(enSecret),
    locale: 'en',
  });

  // 1. Scheduled run with raw Markdown and duplicate prefix
  const sent = await push.onRunSettled({
    runId: 'run-sched-1',
    sessionId: 'sess-1',
    entityKind: 'bot',
    entityName: '采采交易员',
    status: 'succeeded',
    summary: '采采交易员 · 每日持仓与关注同步：**本轮有实际变更：601138.SH 已清仓**',
  });
  assert.equal(sent, 2);

  const zhMsg = deliveredByDevice.get('dev-zh')!;
  assert.equal(zhMsg.title, '采采交易员');
  assert.equal(zhMsg.subtitle, '每日持仓与关注同步');
  assert.equal(zhMsg.body, '本轮有实际变更：601138.SH 已清仓');
  assert.equal(zhMsg.sender?.id, 'bot:bot-trader');
  assert.equal(zhMsg.sender?.emoji, '📈');
  assert.equal(zhMsg.sender?.tone, 'coral');

  // 2. Test push respects each device's registered locale (zh-CN vs en)
  deliveredByDevice.clear();
  await push.sendTestPush();
  assert.equal(deliveredByDevice.get('dev-zh')?.title, '搭把手');
  assert.equal(deliveredByDevice.get('dev-zh')?.subtitle, 'Home · 测试推送');
  assert.equal(deliveredByDevice.get('dev-zh')?.body, '端到端加密移动推送已正常工作。');
  assert.equal(deliveredByDevice.get('dev-en')?.title, 'TideHand');
  assert.equal(deliveredByDevice.get('dev-en')?.subtitle, 'Home · Test Push');

  // 3. TCC wait alert localized per device locale (including raw permissionId) and omits chat sender
  deliveredByDevice.clear();
  await push.onTccWaitAlert({ runId: 'run-sched-1', targetLabel: 'accessibility' });
  assert.equal(deliveredByDevice.get('dev-zh')?.title, 'Mac 需要确认权限');
  assert.equal(deliveredByDevice.get('dev-zh')?.subtitle, '辅助功能');
  assert.equal(deliveredByDevice.get('dev-zh')?.sender, undefined);
  assert.equal(deliveredByDevice.get('dev-en')?.title, 'Permission needed on Mac');
  assert.equal(deliveredByDevice.get('dev-en')?.subtitle, 'Accessibility');
  assert.equal(deliveredByDevice.get('dev-en')?.sender, undefined);

  // 4. Low-risk L2 attention approval carries localized quickActions + subtitle per device locale
  deliveredByDevice.clear();
  await push.onAttentionCreated({
    id: 'att-loc-1',
    runId: 'run-sched-1',
    kind: 'approval',
    details: { toolName: 'read_file', summary: 'Read `portfolio.md`' },
  });
  assert.equal(deliveredByDevice.get('dev-zh')?.title, '采采交易员');
  assert.equal(deliveredByDevice.get('dev-zh')?.subtitle, '需要授权 · read_file');
  assert.equal(deliveredByDevice.get('dev-zh')?.body, 'Read portfolio.md');
  assert.equal(deliveredByDevice.get('dev-zh')?.quickActions?.[0]?.label, '仅本次允许');
  assert.equal(deliveredByDevice.get('dev-en')?.subtitle, 'Approval needed · read_file');
  assert.equal(deliveredByDevice.get('dev-en')?.quickActions?.[0]?.label, 'Allow once');

  deliveredByDevice.clear();
  await push.onAttentionCreated({
    id: 'att-no-target',
    runId: 'run-sched-1',
    kind: 'approval',
    details: { toolName: 'write_file', riskLevel: 'low', summary: 'Save a document' },
  });
  for (const device of ['dev-en', 'dev-zh']) {
    assert.equal(deliveredByDevice.get(device)?.requiresUnlock, true);
    assert.deepEqual(deliveredByDevice.get(device)?.quickActions, []);
  }

  // 5. Group chat sender decouples speaking BOT id from group conversationId
  store.put(STORE_TABLES.group_chats, {
    id: 'grp-research',
    version: 1,
    name: '投资研究群',
    memberBotIds: ['bot-trader', 'bot-news'],
    leadBotId: 'bot-trader',
  } as Item);
  deliveredByDevice.clear();
  await push.onRunSettled({
    runId: 'run-group-1',
    groupChatId: 'grp-research',
    groupSessionId: 'gsess-1',
    entityKind: 'group',
    entityName: '投资研究群',
    senderBotId: 'bot-trader',
    senderBotName: '采采交易员',
    status: 'succeeded',
    summary: '早盘持仓无异动。',
  });
  const grpMsg = deliveredByDevice.get('dev-zh')!;
  assert.equal(grpMsg.title, '投资研究群');
  assert.equal(grpMsg.subtitle, '采采交易员');
  assert.equal(grpMsg.sender?.id, 'bot:bot-trader');
  assert.equal(grpMsg.sender?.conversationId, 'group:grp-research');
  assert.equal(grpMsg.sender?.isGroup, true);

  // 6. Schedule auto-pause carries flowId/scheduleId for deep link, sender, and localized reason
  store.put(STORE_TABLES.flows, {
    id: 'flow-close',
    version: 1,
    name: '每日收盘复盘',
  } as Item);
  deliveredByDevice.clear();
  await push.onRunSettled({
    runId: 'schedule-autopause:sched-daily:1700000000',
    scheduleId: 'sched-daily',
    flowId: 'flow-close',
    entityKind: 'flow',
    entityName: '每日持仓与关注同步',
    status: 'failed',
    autoPaused: { consecutiveBlocks: 3, reason: 'MCP_AUTH_REQUIRED' },
    urgent: true,
  });
  const pauseMsg = deliveredByDevice.get('dev-zh')!;
  assert.equal(pauseMsg.subtitle, '定时任务已自动暂停');
  assert.equal(pauseMsg.body, '连续 3 次受阻，已自动暂停（MCP 服务需要重新登录）。');
  assert.equal(pauseMsg.deepLink, 'tidehand://host/host-home/flows/flow-close');
  assert.equal(pauseMsg.sender?.id, 'flow:flow-close');
});
