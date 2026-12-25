import { afterEach, describe, expect, it, vi } from 'vitest';
import { GroupCreateForm } from '../../src/renderer/features/groups/GroupCreateModal';
import { GroupInspector } from '../../src/renderer/features/groups/GroupInspector';
import { GroupSequentialTrail } from '../../src/renderer/features/groups/GroupSequentialTrail';
import type { Bot } from '../../src/renderer/features/bots/live-types';
import type { GroupChat, GroupRound } from '../../src/renderer/features/groups/live-types';
import type { Run } from '../../src/shared/host';
import { flushUi, renderWithProviders, type RenderedView } from './render-helper';

const BOTS: Bot[] = [
  {
    id: 'bot-lead',
    version: 1,
    name: '主持',
    role: 'Lead coordinator',
    archived: false,
    createdAt: 1,
    updatedAt: 1,
  },
  {
    id: 'bot-peer',
    version: 1,
    name: '前端',
    role: 'UI specialist',
    archived: false,
    createdAt: 1,
    updatedAt: 1,
  },
];

describe('Simplified Group Chat settings & BOT-to-BOT @mention relay UI', () => {
  let view: RenderedView | undefined;
  afterEach(() => {
    view?.unmount();
    view = undefined;
  });

  it('GroupCreateForm defaults to BOT @mention relay ON (4 steps) and omits legacy defaultResponder/turnOrder controls', async () => {
    view = renderWithProviders(() => <GroupCreateForm bots={BOTS} onCreated={() => {}} />, { language: 'zh-CN' });
    await flushUi();

    const text = document.body.textContent ?? '';
    expect(text).toContain('允许群内助手 @ 别的助手');
    expect(text).toContain('最多步数');
    expect(text).toContain('4 步');
    expect(text).not.toContain('未 @ 成员时的响应');
    expect(text).not.toContain('发言顺序');
    expect(text).not.toContain('按序接力');
    expect(text).not.toContain('仅 @ 触发');

    const relayCheckbox = document.querySelector<HTMLInputElement>('.group-seed-checkbox input[type="checkbox"]');
    expect(relayCheckbox?.checked).toBe(true);
  });

  it('GroupInspector renders only simplified BOT @mention relay + max steps without legacy toggles', async () => {
    const groupChat: GroupChat = {
      id: 'gchat-1',
      version: 1,
      name: '产研群',
      memberBotIds: ['bot-lead', 'bot-peer'],
      leadBotId: 'bot-lead',
      defaultResponder: 'lead',
      dispatchMode: 'parallel',
      allowHandoff: true,
      maxHops: 4,
      archived: false,
      createdAt: 1,
      updatedAt: 1,
      lastActivityAt: 1,
    };

    view = renderWithProviders(
      () => (
        <GroupInspector
          groupChat={groupChat}
          allBots={BOTS}
          botGroups={[]}
          sessions={[]}
          canManage={true}
          onSelectSession={() => {}}
          onCreateSession={() => {}}
        />
      ),
      { language: 'zh-CN' },
    );
    await flushUi();

    const text = document.body.textContent ?? '';
    expect(text).toContain('允许群内助手 @ 别的助手');
    expect(text).toContain('最多步数');
    expect(text).not.toContain('未 @ 成员时的响应');
    expect(text).not.toContain('发言顺序');
    expect(text).not.toContain('按序接力');
    expect(text).not.toContain('仅 @ 触发');
  });

  it('GroupSequentialTrail preserves chronological return-synthesis steps (A ✓ → B ✓ → A …)', async () => {
    const round: GroupRound = {
      id: 'round-1',
      groupChatId: 'gchat-1',
      groupSessionId: 'gsess-1',
      triggerMessageId: 'gmsg-1',
      status: 'running',
      dispatchMode: 'parallel',
      targetBotIds: ['bot-lead', 'bot-peer'],
      activeRunIds: ['run-3'],
      completedRunIds: ['run-1', 'run-2'],
      visitedBotIds: ['bot-lead', 'bot-peer', 'bot-lead'],
      botTurnCounts: { 'bot-lead': 2, 'bot-peer': 1 },
      hopCount: 3,
      maxHops: 4,
      replyCount: 2,
      createdAt: 1,
      updatedAt: 1,
    };
    const activeRuns: Run[] = [
      {
        id: 'run-3',
        status: 'running',
        lastSeq: 0,
        createdAt: 3,
        text: '',
        request: {
          requestId: 'req-3',
          trigger: 'group_message',
          executor: { kind: 'bot', id: 'bot-lead' },
          target: { groupChatId: 'gchat-1', groupSessionId: 'gsess-1', sessionId: 'gsess-1' },
        },
      },
    ];
    const onStop = vi.fn();

    view = renderWithProviders(
      () => (
        <GroupSequentialTrail
          round={round}
          activeRuns={activeRuns}
          botsById={new Map(BOTS.map((b) => [b.id, b]))}
          onStop={onStop}
        />
      ),
      { language: 'zh-CN' },
    );
    await flushUi();

    const steps = Array.from(document.querySelectorAll<HTMLElement>('.group-sequential-step')).map((el) => ({
      text: el.textContent?.trim(),
      cls: el.className,
    }));
    expect(steps).toEqual([
      { text: '主持✓', cls: 'group-sequential-step is-done' },
      { text: '前端✓', cls: 'group-sequential-step is-done' },
      { text: '主持…', cls: 'group-sequential-step is-active' },
    ]);
  });
});
