import { createSignal } from 'solid-js';
import { afterEach, describe, expect, it } from 'vitest';
import { AppliedActionList } from '../../src/renderer/shared/execution/AppliedActionLine';
import type { ControlActionRecord } from '../../src/shared/host';
import { flushUi, renderWithProviders, type RenderedView } from './render-helper';

function makeControlAction(overrides: Partial<ControlActionRecord>): ControlActionRecord {
  return {
    id: 'act-1',
    version: 1,
    runId: 'run-1',
    botId: 'bot-1',
    sessionId: 'sess-1',
    kind: 'schedule_create',
    targetId: 'sched-1',
    targetName: 'MCP Probe',
    summary: 'Created schedule "MCP Probe" (once 16:48)',
    afterVersion: 1,
    undone: false,
    createdAt: 1_700_000_000_000,
    ...overrides,
  };
}

describe('AppliedActionList (Desktop L1 receipts)', () => {
  let view: RenderedView | undefined;

  afterEach(() => {
    view?.unmount();
    view = undefined;
  });

  it('renders a single change inline in localized zh-CN without folding', async () => {
    view = renderWithProviders(
      () => (
        <AppliedActionList
          actions={[
            makeControlAction({
              id: 'a-single',
              kind: 'save_memory',
              targetId: 'mem-1',
              targetName: '偏好早上九点同步',
              summary: 'Saved memory "偏好早上九点同步"',
            }),
          ]}
        />
      ),
      { language: 'zh-CN' },
    );
    await flushUi();

    expect(view.container.querySelector('.applied-action-toggle')).toBeNull();
    const row = view.container.querySelector('.applied-action-line.is-single');
    expect(row).not.toBeNull();
    expect(row?.textContent).toContain('保存记忆「偏好早上九点同步」');
    expect(row?.querySelector('.applied-action-undo-btn')?.textContent?.trim()).toBe('撤销');
  });

  it('folds multi-change turns by default, expands into L1 rail, blocks older same-target undo, and keeps settings_link visible outside the fold', async () => {
    const [actions, setActions] = createSignal<ControlActionRecord[]>([
      makeControlAction({
        id: 'a1',
        kind: 'schedule_create',
        targetId: 'sched-probe',
        targetName: '一次性自检',
        summary: 'Created schedule "一次性自检" (once 16:48)',
        createdAt: 1000,
      }),
      makeControlAction({
        id: 'a2',
        kind: 'schedule_update',
        targetId: 'sched-daily',
        targetName: '每日持仓同步',
        summary: 'Updated schedule "每日持仓同步" (daily 02:00)',
        createdAt: 2000,
      }),
      makeControlAction({
        id: 'a3',
        kind: 'schedule_set_enabled',
        targetId: 'sched-probe',
        targetName: '一次性自检',
        summary: 'Paused schedule "一次性自检"',
        afterVersion: 2,
        createdAt: 3000,
      }),
      makeControlAction({
        id: 'a4',
        kind: 'save_memory',
        targetId: 'mem-1',
        targetName: '走 Notion MCP 路径',
        summary: 'Saved memory "走 Notion MCP 路径"',
        createdAt: 4000,
      }),
      makeControlAction({
        id: 'link-1',
        kind: 'settings_link',
        targetId: 'browser',
        targetName: 'Browser',
        summary: 'Open Settings · Browser',
        settingsPath: 'settings/browser',
        createdAt: 5000,
      }),
    ]);

    view = renderWithProviders(() => <AppliedActionList actions={actions()} />, {
      language: 'zh-CN',
      handlers: {
        'controlActions.undo': (input) => {
          const id = String(input?.actionId ?? '');
          setActions((prev) => prev.map((a) => (a.id === id ? { ...a, undone: true } : a)));
          const found = actions().find((a) => a.id === id);
          return { ok: true, action: found ? { ...found, undone: true } : undefined };
        },
      },
    });
    await flushUi();

    // Collapsed by default: summary toggle visible with title tooltip, detail rail unmounted, settings_link localized outside!
    const toggle = view.container.querySelector<HTMLButtonElement>('.applied-action-toggle');
    expect(toggle).not.toBeNull();
    expect(toggle?.getAttribute('aria-expanded')).toBe('false');
    expect(toggle?.textContent).toContain('已完成 4 项变更 · 3 项定时任务 · 1 条记忆');
    expect(toggle?.title).toBe('已完成 4 项变更 · 3 项定时任务 · 1 条记忆');
    expect(view.container.querySelector('.applied-action-rail')).toBeNull();
    const linkRow = view.container.querySelector('.applied-action-line.is-link');
    expect(linkRow).not.toBeNull();
    expect(linkRow?.textContent).toContain('打开设置 · 浏览器');

    // Expand rail
    toggle?.click();
    await flushUi();
    expect(toggle?.getAttribute('aria-expanded')).toBe('true');

    const rows = Array.from(view.container.querySelectorAll('.applied-action-rail .applied-action-line'));
    expect(rows).toHaveLength(4);
    expect(rows[0]?.textContent).toContain('新建定时任务「一次性自检」· 一次性 16:48');
    expect(rows[1]?.textContent).toContain('更新定时任务「每日持仓同步」· 每天 02:00');
    expect(rows[2]?.textContent).toContain('暂停定时任务「一次性自检」');
    expect(rows[3]?.textContent).toContain('保存记忆「走 Notion MCP 路径」');

    // Row 0 (older mutation on sched-probe) is blocked by newer row 2 (pause on sched-probe).
    const row0Undo = rows[0]?.querySelector<HTMLButtonElement>('.applied-action-undo-btn');
    const row2Undo = rows[2]?.querySelector<HTMLButtonElement>('.applied-action-undo-btn');
    expect(row0Undo?.disabled).toBe(true);
    expect(row0Undo?.classList.contains('is-blocked')).toBe(true);
    expect(row0Undo?.title).toBe('请先撤销后续变更');
    expect(row2Undo?.disabled).toBe(false);

    // Undo row 2 -> row 2 becomes undone and row 0 automatically unlocks!
    row2Undo?.click();
    await flushUi();

    const updatedRows = Array.from(view.container.querySelectorAll('.applied-action-rail .applied-action-line'));
    const unlockedRow0Undo = updatedRows[0]?.querySelector<HTMLButtonElement>('.applied-action-undo-btn');
    expect(unlockedRow0Undo?.disabled).toBe(false);
    expect(unlockedRow0Undo?.classList.contains('is-blocked')).toBe(false);
    expect(updatedRows[2]?.classList.contains('is-undone')).toBe(true);
    expect(toggle?.textContent).toContain('已撤销 1/4');
  });
});
