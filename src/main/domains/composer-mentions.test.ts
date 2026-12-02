import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { formatMentionToken, type MentionCandidate } from '@tidehand/composer-kit';
import { HostError, type Item, type Run, type Runs, type Store } from '../../shared/host';
import { createDomains } from './index';
import { parseGroupMentions } from './group-mentions';

function makeHarness() {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-composer-mentions-'));
  const workspaceDir = join(dir, 'ws');
  const skillDir = join(dir, 'skills', 'code-review');
  mkdirSync(join(workspaceDir, 'src'), { recursive: true });
  mkdirSync(skillDir, { recursive: true });

  writeFileSync(join(workspaceDir, 'src', 'app.ts'), 'export const answer = 42;\n', 'utf8');
  writeFileSync(join(workspaceDir, '.env'), 'SECRET_KEY=super-secret-value\n', 'utf8');
  writeFileSync(join(skillDir, 'SKILL.md'), '# Code Review Skill\nAlways check edge cases.\n', 'utf8');

  let records = new Map<string, Map<string, Item>>();
  const store: Store = {
    get<T extends Item>(scope: string, id: string) {
      return structuredClone(records.get(scope)?.get(id)) as T | undefined;
    },
    list<T extends Item>(scope: string) {
      return structuredClone([...(records.get(scope)?.values() ?? [])]) as T[];
    },
    put<T extends Item>(scope: string, item: T) {
      const rows = records.get(scope) ?? new Map();
      rows.set(item.id, structuredClone(item));
      records.set(scope, rows);
      return item;
    },
    remove(scope, id) {
      records.get(scope)?.delete(id);
    },
    transaction<T>(write: () => T) {
      const backup = structuredClone(records);
      try {
        return write();
      } catch (error) {
        records = backup;
        throw error;
      }
    },
  };
  let seqTs = Date.now();
  const runs: Runs = {
    start(request) {
      const existing = store.list<Run>('runs').find((row) => row.request.requestId === request.requestId);
      return (
        existing ??
        store.put<Run>('runs', {
          id: randomUUID(),
          request,
          status: 'running',
          lastSeq: 0,
          createdAt: ++seqTs,
          text: '',
        })
      );
    },
    get(id) {
      return store.get<Run>('runs', id);
    },
    events() {
      return [];
    },
    async wait(id) {
      return store.get<Run>('runs', id)!;
    },
    cancel(id) {
      const prev = store.get<Run>('runs', id);
      if (!prev) throw new HostError('RUN_NOT_FOUND');
      return store.put<Run>('runs', { ...prev, status: 'cancelled' });
    },
  };

  const domains = createDomains(store, runs, undefined, undefined, { root: dir });

  const cleanup = async () => {
    await domains.close();
    rmSync(dir, { recursive: true, force: true });
  };

  return { dir, workspaceDir, skillDir, store, runs, domains, cleanup };
}

test('composer.mentionCatalog returns all 7 entity kinds with sandboxed relative paths and resolves context into prepared runs', async () => {
  const h = makeHarness();
  try {
    const mainBot = (await h.domains.handlers['bots.save']({
      name: '产研搭档',
      role: 'Product Engineer',
      workspacePath: h.workspaceDir,
    })) as { id: string };
    const peerBot = (await h.domains.handlers['bots.save']({
      name: '架构师',
      role: 'System Architect',
    })) as { id: string };
    const skill = (await h.domains.handlers['skills.add']({
      name: 'review-code',
      path: join(h.skillDir, 'SKILL.md'),
    })) as { id: string };
    const flow = (await h.domains.handlers['flows.save']({
      name: '每日巡检',
      goal: 'Check daily service health',
      output: 'Health report',
      steps: [{ id: 's1', title: 'Inspect', instruction: 'Check status' }],
    })) as { id: string };
    const prevSession = (await h.domains.handlers['conversations.create']({
      botId: mainBot.id,
      title: '昨天接口排查',
    })) as { id: string };

    const catalog = (await h.domains.handlers['composer.mentionCatalog']({
      botId: mainBot.id,
    })) as { hasWorkspace: boolean; truncatedFiles: boolean; items: MentionCandidate[] };

    assert.equal(catalog.hasWorkspace, true);
    const kinds = new Set(catalog.items.map((i) => i.kind));
    assert.ok(kinds.has('file'));
    assert.ok(kinds.has('dir'));
    assert.ok(kinds.has('bot'));
    assert.ok(kinds.has('skill'));
    assert.ok(kinds.has('flow'));
    assert.ok(kinds.has('session'));
    // Sensitive .env must never appear in catalog, and file IDs must be relative paths (never host absolute paths).
    assert.equal(
      catalog.items.some((i) => i.id.includes('.env') || i.id.startsWith('/')),
      false,
    );

    const msgText = [
      '请参考',
      formatMentionToken('file', 'src/app.ts', 'app.ts'),
      formatMentionToken('dir', 'src', 'src/'),
      formatMentionToken('skill', skill.id, 'review-code'),
      formatMentionToken('flow', flow.id, '每日巡检'),
      formatMentionToken('session', prevSession.id, '昨天接口排查'),
      '并请',
      formatMentionToken('bot', peerBot.id, '架构师'),
      '协助评审',
    ].join(' ');

    const sent = (await h.domains.handlers['conversations.send']({
      botId: mainBot.id,
      requestId: 'req-ctx-1',
      text: msgText,
      contextRefs: [{ kind: 'file', id: '.env', label: '.env' }],
    })) as { runId: string; sessionId: string };

    const run = h.store.get<Run>('runs', sent.runId)!;
    const prepared = await h.domains.prepare(run);
    const userPrompt = [...prepared.messages].reverse().find((m) => m.role === 'user')?.content ?? '';

    assert.ok(userPrompt.includes('<referenced-context>'));
    assert.ok(userPrompt.includes('<mentioned-file path="src/app.ts"'));
    assert.ok(userPrompt.includes('export const answer = 42;'));
    assert.ok(userPrompt.includes('<mentioned-dir path="src"'));
    assert.ok(userPrompt.includes('<mentioned-skill name="review-code">'));
    assert.ok(userPrompt.includes('Always check edge cases.'));
    assert.ok(userPrompt.includes('<mentioned-flow id="' + flow.id + '"'));
    assert.ok(userPrompt.includes('<mentioned-session id="' + prevSession.id + '"'));
    assert.ok(userPrompt.includes('<mentioned-bots>'));
    assert.ok(userPrompt.includes(peerBot.id));
    // Sensitive .env ref must be blocked silently.
    assert.equal(userPrompt.includes('super-secret-value'), false);
  } finally {
    await h.cleanup();
  }
});

test('group chat mention parser ignores non-bot context tokens and sessions support 6-state summary + pin/rename/archive/delete', async () => {
  const h = makeHarness();
  try {
    const b1 = (await h.domains.handlers['bots.save']({
      name: '架构师',
      role: 'Architect',
      workspacePath: h.workspaceDir,
    })) as { id: string };
    const b2 = (await h.domains.handlers['bots.save']({
      name: '前端',
      role: 'Frontend',
    })) as { id: string };

    // Non-bot structured tokens must NOT produce false bot mentions or ambiguity.
    const parsed = parseGroupMentions(
      `请 ${formatMentionToken('bot', b1.id, '架构师')} 看 ${formatMentionToken('file', 'src/app.ts', 'app.ts')} 用 ${formatMentionToken('skill', 'sk1', 'review-code')}`,
      [
        { id: b1.id, name: '架构师' },
        { id: b2.id, name: '前端' },
      ],
    );
    assert.deepEqual(parsed.mentionedBotIds, [b1.id]);
    assert.equal(parsed.ambiguousNames.length, 0);

    // 1:1 conversation runtimeSummary, setPinned, and markRead
    const sess = (await h.domains.handlers['conversations.create']({
      botId: b1.id,
      title: '测试对话',
    })) as { id: string; version: number };

    await h.domains.handlers['conversations.setPinned']({
      botId: b1.id,
      sessionId: sess.id,
      pinned: true,
    });
    const sent = (await h.domains.handlers['conversations.send']({
      botId: b1.id,
      sessionId: sess.id,
      requestId: 'req-status-1',
      text: 'hello',
    })) as { runId: string };

    const listRunning = (await h.domains.handlers['conversations.list']({
      botId: b1.id,
    })) as Array<{ id: string; pinned?: boolean; runtimeSummary?: { state: string; pinned?: boolean } }>;
    const rowRunning = listRunning.find((s) => s.id === sess.id);
    assert.equal(rowRunning?.pinned, true);
    assert.equal(rowRunning?.runtimeSummary?.state, 'running');

    // Simulate settled reply -> unread_done -> markRead -> idle
    const run = h.store.get<Run>('runs', sent.runId)!;
    h.store.put<Run>('runs', { ...run, status: 'succeeded', text: 'Done!', endedAt: Date.now() });
    h.domains.settle(h.store.get<Run>('runs', sent.runId)!, undefined);

    const listUnread = (await h.domains.handlers['conversations.list']({
      botId: b1.id,
    })) as Array<{ id: string; runtimeSummary?: { state: string; unreadDone: boolean } }>;
    assert.equal(listUnread.find((s) => s.id === sess.id)?.runtimeSummary?.state, 'unread_done');

    await h.domains.handlers['conversations.markRead']({ botId: b1.id, sessionId: sess.id });
    const listIdle = (await h.domains.handlers['conversations.list']({
      botId: b1.id,
    })) as Array<{ id: string; runtimeSummary?: { state: string; unreadDone: boolean } }>;
    assert.equal(listIdle.find((s) => s.id === sess.id)?.runtimeSummary?.state, 'idle');

    // Group chat session pin / rename / archive / restore / delete
    const gc = (await h.domains.handlers['groupChats.save']({
      name: '产研群',
      memberBotIds: [b1.id, b2.id],
      leadBotId: b1.id,
    })) as { id: string };
    const gs = (await h.domains.handlers['groupChats.sessions.create']({
      groupChatId: gc.id,
      title: '初始话题',
    })) as { id: string };

    await h.domains.handlers['groupChats.sessions.rename']({
      groupChatId: gc.id,
      groupSessionId: gs.id,
      title: '架构评审',
    });
    await h.domains.handlers['groupChats.sessions.setPinned']({
      groupChatId: gc.id,
      groupSessionId: gs.id,
      pinned: true,
    });
    const gsList = (await h.domains.handlers['groupChats.sessions.list']({
      groupChatId: gc.id,
    })) as Array<{ id: string; title: string; pinned?: boolean; runtimeSummary?: { state: string } }>;
    assert.equal(gsList[0]?.title, '架构评审');
    assert.equal(gsList[0]?.pinned, true);
    assert.equal(gsList[0]?.runtimeSummary?.state, 'idle');

    await h.domains.handlers['groupChats.sessions.archive']({ groupChatId: gc.id, groupSessionId: gs.id });
    await h.domains.handlers['groupChats.sessions.restore']({ groupChatId: gc.id, groupSessionId: gs.id });
    const del = (await h.domains.handlers['groupChats.sessions.delete']({
      groupChatId: gc.id,
      groupSessionId: gs.id,
      confirmed: true,
    })) as { deleted: boolean };
    assert.equal(del.deleted, true);
  } finally {
    await h.cleanup();
  }
});
