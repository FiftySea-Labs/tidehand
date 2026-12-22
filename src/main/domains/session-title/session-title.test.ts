import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  formatEntitySessionSubtitle,
  formatSessionDisplayTitle,
  isDefaultSessionTitle,
} from '@tidehand/remote-protocol';
import { filterSlashCommands, parseSlashInvocation } from '@tidehand/composer-kit';
import { openWorkspace } from '../../storage/sqlite';
import { createSessionTitleService } from './service';
import {
  derivePlaceholderTitle,
  isLowSignalGreeting,
  resolveForkLineageTitle,
  sanitizeTitleText,
  validateGeneratedTitle,
} from './heuristics';
import { STORE_TABLES } from '../../../shared/store-tables';
import type { Bot, Message, Session } from '../bots/types';
import {
  GROUP_CHATS_TABLE,
  GROUP_MESSAGES_TABLE,
  GROUP_SESSIONS_TABLE,
  type GroupChat,
  type GroupMessage,
  type GroupSession,
} from '../group-chat-types';

describe('session-title heuristics & protocol helpers', () => {
  it('sanitizes mention tokens, markdown, and URL schemes cleanly', () => {
    assert.equal(sanitizeTitleText('# Fix https://github.com/org/repo/issues/12'), 'Fix github.com/org/repo/issues/12');
    assert.equal(
      sanitizeTitleText('@Alice @Bob 请帮我排查登录超时问题', { stripLeadingMentions: true }),
      '请帮我排查登录超时问题',
    );
    assert.equal(sanitizeTitleText('```json\n{"a": 1}\n```\nInspect API response'), 'Inspect API response');
  });

  it('derives L1 placeholder title from prose, attachment, card, or location', () => {
    const prose = derivePlaceholderTitle({ text: '排查安卓端剪贴板粘贴图片崩溃的原因。' });
    assert.equal(prose.hasProse, true);
    assert.equal(prose.isLowSignal, false);
    assert.equal(prose.title, '排查安卓端剪贴板粘贴图片崩溃的原因');

    const attachOnly = derivePlaceholderTitle({
      text: 'Please inspect the attached files.',
      attachmentNames: ['/tmp/quarterly-report-2026.pdf'],
    });
    assert.equal(attachOnly.hasProse, false);
    assert.equal(attachOnly.isLowSignal, true);
    assert.equal(attachOnly.title, 'quarterly-report-2026.pdf');

    const cardOnly = derivePlaceholderTitle({ text: '', cardLabel: 'Approve Deployment' });
    assert.equal(cardOnly.title, 'Approve Deployment');

    const locOnly = derivePlaceholderTitle({ text: '', locationLabel: 'Hangzhou West Lake' });
    assert.equal(locOnly.title, 'Hangzhou West Lake');
  });

  it('detects low-signal greetings accurately', () => {
    assert.equal(isLowSignalGreeting('你好'), true);
    assert.equal(isLowSignalGreeting('在吗？'), true);
    assert.equal(isLowSignalGreeting('hi!'), true);
    assert.equal(isLowSignalGreeting('帮我看看'), true);
    assert.equal(isLowSignalGreeting('帮我重构移动端顶栏双联胶囊样式'), false);
    assert.equal(isLowSignalGreeting('Debug SQLite FTS5 indexing lag'), false);
  });

  it('computes deduplicated fork lineage titles without stacking (Fork)', () => {
    assert.equal(resolveForkLineageTitle('Launch Plan', 'auto', ['Launch Plan']), 'Launch Plan #2');
    assert.equal(
      resolveForkLineageTitle('Launch Plan (Fork) (Fork)', undefined, ['Launch Plan', 'Launch Plan #2']),
      'Launch Plan #3',
    );
    assert.equal(
      resolveForkLineageTitle('Launch Plan #2', 'fork_default', ['Launch Plan', 'Launch Plan #2']),
      'Launch Plan #3',
    );
  });

  it('validates LLM JSON and plain-text outputs while rejecting prompt echoes & markdown', () => {
    assert.equal(validateGeneratedTitle('{"title":"安卓剪贴板崩溃排查"}'), '安卓剪贴板崩溃排查');
    assert.equal(
      validateGeneratedTitle('```json\n{"title": "Fix Mobile Header Layout."}\n```'),
      'Fix Mobile Header Layout',
    );
    assert.equal(validateGeneratedTitle('「SQLite 索引优化」'), 'SQLite 索引优化');
    assert.equal(validateGeneratedTitle('标题：产品路线图评审'), '产品路线图评审');
    assert.equal(validateGeneratedTitle('# Heading Title'), null);
    assert.equal(validateGeneratedTitle('Line 1\nLine 2'), null);
    assert.equal(validateGeneratedTitle('Assistant: Here you go'), null);
    assert.equal(validateGeneratedTitle('Generate a concise title for the user'), null);
  });

  it('formats default and group-name titles cleanly via remote-protocol helpers', () => {
    assert.equal(isDefaultSessionTitle('New conversation', 'default'), true);
    assert.equal(isDefaultSessionTitle('', 'default'), true);
    assert.equal(isDefaultSessionTitle('Product Group', undefined, 'Product Group'), true);
    assert.equal(isDefaultSessionTitle('Custom Title', 'user', 'Product Group'), false);
    assert.equal(formatSessionDisplayTitle('New conversation', '新对话', 'default'), '新对话');
    assert.equal(formatSessionDisplayTitle('', '新对话', 'default', '研发群'), '新对话');
    assert.equal(formatEntitySessionSubtitle('阿斗', 'New conversation', 'default'), '');
    assert.equal(formatEntitySessionSubtitle('研发群', '', 'default'), '');
    assert.equal(formatEntitySessionSubtitle('阿斗', '古文赏析', 'auto'), '古文赏析');
  });

  it('maps /clear alias to /new in shared slash-commands catalog', () => {
    const filtered = filterSlashCommands('clear', { platform: 'desktop' });
    assert.equal(filtered[0]?.id, 'new');
    const parsed = parseSlashInvocation('/clear');
    assert.equal(parsed?.id, 'new');
  });
});

describe('createSessionTitleService end-to-end lifecycle', () => {
  const tempDirs: string[] = [];
  function createMemoryStore() {
    const dir = mkdtempSync(join(tmpdir(), 'tidehand-session-title-'));
    tempDirs.push(dir);
    return openWorkspace(dir);
  }
  afterEach(() => {
    while (tempDirs.length) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  function seedBot(store: ReturnType<typeof createMemoryStore>, botId = 'bot-1') {
    store.put<Bot>(STORE_TABLES.bots, {
      id: botId,
      version: 1,
      name: 'Ada',
      role: 'Engineer',
      archived: false,
      createdAt: 1000,
      updatedAt: 1000,
      historyEpoch: 0,
    });
  }

  function seedBotSession(store: ReturnType<typeof createMemoryStore>, overrides: Partial<Session> = {}): Session {
    return store.put<Session>(STORE_TABLES.bot_sessions, {
      id: overrides.id ?? 'sess-1',
      version: 1,
      botId: overrides.botId ?? 'bot-1',
      title: overrides.title ?? 'New conversation',
      titleSource: overrides.titleSource ?? 'default',
      purpose: overrides.purpose ?? 'chat',
      archived: false,
      createdAt: 1000,
      updatedAt: 1000,
      nextSeq: 1,
      completedSeq: 0,
      ...overrides,
    });
  }

  it('upgrades pre-created BOT session from L0 -> L1 placeholder -> L2 AI title', async () => {
    const store = createMemoryStore();
    seedBot(store);
    const sess = seedBotSession(store);
    const svc = createSessionTitleService({
      store,
      getModels: () => undefined,
      generateTitleOverride: async () => '{"title":"修复移动端顶栏截断"}',
    });

    const afterL1 = svc.applyFirstMessagePlaceholderForBot(sess, {
      text: '帮我修复移动端 375pt 屏幕下顶栏标题被截断的问题',
    });
    assert.equal(afterL1.titleSource, 'placeholder');
    assert.notEqual(afterL1.title, 'New conversation');

    store.put<Message>(STORE_TABLES.messages, {
      id: 'm1',
      botId: 'bot-1',
      sessionId: sess.id,
      seq: 1,
      role: 'user',
      text: '帮我修复移动端 375pt 屏幕下顶栏标题被截断的问题',
      createdAt: 1001,
    });
    store.put<Message>(STORE_TABLES.messages, {
      id: 'm2',
      botId: 'bot-1',
      sessionId: sess.id,
      seq: 2,
      role: 'assistant',
      text: '可以把居中容器改成三栏 flex 弹性居中布局来保留 211pt 宽度。',
      createdAt: 1002,
    });

    await svc.scheduleBotTitleRefinement('bot-1', sess.id);
    const finalSess = store.get<Session>(STORE_TABLES.bot_sessions, sess.id)!;
    assert.equal(finalSess.title, '修复移动端顶栏截断');
    assert.equal(finalSess.titleSource, 'auto');
  });

  it('defers L2 AI title on low-signal greeting turn 1 and finalizes on substantive turn 2', async () => {
    const store = createMemoryStore();
    seedBot(store);
    const sess = seedBotSession(store);
    let llmCalls = 0;
    const svc = createSessionTitleService({
      store,
      getModels: () => undefined,
      generateTitleOverride: async () => {
        llmCalls += 1;
        return '{"title":"分析 Q4 营收报表"}';
      },
    });

    svc.applyFirstMessagePlaceholderForBot(sess, { text: '你好' });
    store.put<Message>(STORE_TABLES.messages, {
      id: 'm1',
      botId: 'bot-1',
      sessionId: sess.id,
      seq: 1,
      role: 'user',
      text: '你好',
      createdAt: 1001,
    });
    store.put<Message>(STORE_TABLES.messages, {
      id: 'm2',
      botId: 'bot-1',
      sessionId: sess.id,
      seq: 2,
      role: 'assistant',
      text: '你好！请问有什么可以帮你？',
      createdAt: 1002,
    });

    await svc.scheduleBotTitleRefinement('bot-1', sess.id);
    assert.equal(llmCalls, 0);
    assert.equal(store.get<Session>(STORE_TABLES.bot_sessions, sess.id)?.titleSource, 'placeholder');

    store.put<Message>(STORE_TABLES.messages, {
      id: 'm3',
      botId: 'bot-1',
      sessionId: sess.id,
      seq: 3,
      role: 'user',
      text: '请帮我分析这份 Q4 营收报表的毛利率变动原因',
      createdAt: 1003,
    });
    store.put<Message>(STORE_TABLES.messages, {
      id: 'm4',
      botId: 'bot-1',
      sessionId: sess.id,
      seq: 4,
      role: 'assistant',
      text: 'Q4 毛利率下滑主要受到研发折旧和渠道补贴增长影响。',
      createdAt: 1004,
    });

    await svc.scheduleBotTitleRefinement('bot-1', sess.id);
    assert.equal(llmCalls, 1);
    const updated = store.get<Session>(STORE_TABLES.bot_sessions, sess.id)!;
    assert.equal(updated.title, '分析 Q4 营收报表');
    assert.equal(updated.titleSource, 'auto');
  });

  it('never overwrites a manual user rename when an in-flight LLM call races', async () => {
    const store = createMemoryStore();
    seedBot(store);
    const sess = seedBotSession(store, { title: '排查同步延迟', titleSource: 'placeholder' });
    store.put<Message>(STORE_TABLES.messages, {
      id: 'm1',
      botId: 'bot-1',
      sessionId: sess.id,
      seq: 1,
      role: 'user',
      text: '排查远程中继同步延迟高的根因',
      createdAt: 1001,
    });
    store.put<Message>(STORE_TABLES.messages, {
      id: 'm2',
      botId: 'bot-1',
      sessionId: sess.id,
      seq: 2,
      role: 'assistant',
      text: '发现是 delta sync 重连退避设置过大导致。',
      createdAt: 1002,
    });

    let resolveLlm: ((v: string) => void) | undefined;
    let markStarted!: () => void;
    const llmStarted = new Promise<void>((r) => {
      markStarted = r;
    });
    let aborted = false;
    const svc = createSessionTitleService({
      store,
      getModels: () => undefined,
      generateTitleOverride: async (_msgs, signal) =>
        new Promise<string>((resolve) => {
          resolveLlm = resolve;
          markStarted();
          signal.addEventListener('abort', () => {
            aborted = true;
            resolve('{"title":"Should Not Apply"}');
          });
        }),
    });

    const inflight = svc.scheduleBotTitleRefinement('bot-1', sess.id);
    await llmStarted;
    // Simulate user manual rename mid-flight.
    const cur = store.get<Session>(STORE_TABLES.bot_sessions, sess.id)!;
    store.put<Session>(STORE_TABLES.bot_sessions, {
      ...cur,
      title: '我的手动标题',
      titleSource: 'user',
      version: cur.version + 1,
    });
    svc.cancel(sess.id);
    resolveLlm?.('{"title":"AI 竞态标题"}');
    await inflight;

    assert.equal(aborted, true);
    const after = store.get<Session>(STORE_TABLES.bot_sessions, sess.id)!;
    assert.equal(after.title, '我的手动标题');
    assert.equal(after.titleSource, 'user');
  });

  it('upgrades pre-created Group Chat session from default -> L1 -> L2 AI title', async () => {
    const store = createMemoryStore();
    seedBot(store, 'bot-lead');
    const gc = store.put<GroupChat>(GROUP_CHATS_TABLE, {
      id: 'grp-1',
      version: 1,
      name: '产品研发群',
      memberBotIds: ['bot-lead'],
      leadBotId: 'bot-lead',
      defaultResponder: 'lead',
      allowHandoff: false,
      archived: false,
      createdAt: 1000,
      updatedAt: 1000,
      lastActivityAt: 1000,
    });
    const gs = store.put<GroupSession>(GROUP_SESSIONS_TABLE, {
      id: 'gsess-1',
      version: 1,
      groupChatId: gc.id,
      title: '',
      titleSource: 'default',
      nextSeq: 0,
      completedSeq: 0,
      botCursors: {},
      archived: false,
      createdAt: 1000,
      updatedAt: 1000,
    });

    const svc = createSessionTitleService({
      store,
      getModels: () => undefined,
      generateTitleOverride: async () => '{"title":"新版本发布排期评审"}',
    });

    const afterL1 = svc.applyFirstMessagePlaceholderForGroup(gs, gc, {
      text: '@Ada 大家来对齐一下 v0.2.0 发布排期与测试计划',
    });
    assert.equal(afterL1.titleSource, 'placeholder');
    assert.ok(!afterL1.title.startsWith('@Ada'));

    store.put<GroupMessage>(GROUP_MESSAGES_TABLE, {
      id: 'gm1',
      groupChatId: gc.id,
      groupSessionId: gs.id,
      seq: 1,
      sender: { kind: 'user', displayName: 'User' },
      text: '@Ada 大家来对齐一下 v0.2.0 发布排期与测试计划',
      createdAt: 1001,
    });
    store.put<GroupMessage>(GROUP_MESSAGES_TABLE, {
      id: 'gm2',
      groupChatId: gc.id,
      groupSessionId: gs.id,
      seq: 2,
      sender: { kind: 'bot', botId: 'bot-lead', displayName: 'Ada' },
      text: '建议本周五冻结代码，下周一完成双端回归测试。',
      createdAt: 1002,
    });

    await svc.scheduleGroupTitleRefinement(gc.id, gs.id);
    const updated = store.get<GroupSession>(GROUP_SESSIONS_TABLE, gs.id)!;
    assert.equal(updated.title, '新版本发布排期评审');
    assert.equal(updated.titleSource, 'auto');
  });

  it('refines forked session after a new substantive branch turn and respects autoTitleEnabled toggle', async () => {
    const store = createMemoryStore();
    seedBot(store);
    const forked = seedBotSession(store, {
      id: 'sess-fork',
      title: '架构设计 #2',
      titleSource: 'fork_default',
      forkedFromSessionId: 'sess-root',
      createdAt: 2000,
    });
    // Inherited message before fork creation should NOT trigger refinement.
    store.put<Message>(STORE_TABLES.messages, {
      id: 'mf0',
      botId: 'bot-1',
      sessionId: forked.id,
      seq: 1,
      role: 'user',
      text: '原有历史消息',
      createdAt: 1500,
    });
    store.put<Message>(STORE_TABLES.messages, {
      id: 'mf1',
      botId: 'bot-1',
      sessionId: forked.id,
      seq: 2,
      role: 'assistant',
      text: '原有历史回复',
      createdAt: 1600,
    });

    const svc = createSessionTitleService({
      store,
      getModels: () => undefined,
      generateTitleOverride: async () => '{"title":"改用 SQLite 方案评估"}',
    });

    await svc.scheduleBotTitleRefinement('bot-1', forked.id);
    assert.equal(store.get<Session>(STORE_TABLES.bot_sessions, forked.id)?.title, '架构设计 #2');

    // Now user sends a brand-new message in the forked branch.
    store.put<Message>(STORE_TABLES.messages, {
      id: 'mf2',
      botId: 'bot-1',
      sessionId: forked.id,
      seq: 3,
      role: 'user',
      text: '这条分支我们换个方向，评估改用纯本地 SQLite 存储的方案',
      createdAt: 2100,
    });
    store.put<Message>(STORE_TABLES.messages, {
      id: 'mf3',
      botId: 'bot-1',
      sessionId: forked.id,
      seq: 4,
      role: 'assistant',
      text: 'SQLite WAL 模式在单机桌面场景下性能和事务一致性都很好。',
      createdAt: 2200,
    });

    // Respect auto-title disabled setting.
    svc.setAutoTitleEnabled(false);
    await svc.scheduleBotTitleRefinement('bot-1', forked.id);
    assert.equal(store.get<Session>(STORE_TABLES.bot_sessions, forked.id)?.title, '架构设计 #2');

    svc.setAutoTitleEnabled(true);
    await svc.scheduleBotTitleRefinement('bot-1', forked.id);
    const finalFork = store.get<Session>(STORE_TABLES.bot_sessions, forked.id)!;
    assert.equal(finalFork.title, '改用 SQLite 方案评估');
    assert.equal(finalFork.titleSource, 'auto');
  });

  it('syncs schedule-renamed sessions without overwriting manually renamed titles', () => {
    const store = createMemoryStore();
    seedBot(store);
    seedBotSession(store, {
      id: 'sched-auto',
      purpose: 'schedule',
      purposeRef: 'rule-1',
      title: '旧定时任务名',
      titleSource: 'system_sync',
    });
    seedBotSession(store, {
      id: 'sched-user',
      purpose: 'schedule',
      purposeRef: 'rule-1',
      title: '我改过的名字',
      titleSource: 'user',
    });

    const svc = createSessionTitleService({ store, getModels: () => undefined });
    svc.syncScheduleRenamedSessions('rule-1', '每日投资早报');

    assert.equal(store.get<Session>(STORE_TABLES.bot_sessions, 'sched-auto')?.title, '每日投资早报');
    assert.equal(store.get<Session>(STORE_TABLES.bot_sessions, 'sched-user')?.title, '我改过的名字');
  });
});
