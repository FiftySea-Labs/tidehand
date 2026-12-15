import { createSignal } from 'solid-js';
import { afterEach, describe, expect, it } from 'vitest';
import { MemoryPanel } from '../../src/renderer/features/bots/MemoryPanel';
import type { Bot, Memory, MemoryBudget, MemorySuggestion } from '../../src/renderer/features/bots/live-types';
import { toast } from '../../src/renderer/ui/toast';
import { useActiveToasts } from '../../src/renderer/ui/toast/toast-store';
import { flushUi, renderWithProviders, type RenderedView } from './render-helper';

function makeBot(id = 'bot-mem-1', name = 'Harbor'): Bot {
  return {
    id,
    version: 1,
    name,
    role: 'Assist with workspace design and memory.',
    archived: false,
    updatedAt: Date.now(),
  };
}

function makeMemories(): Memory[] {
  const now = Date.now();
  return [
    {
      id: 'mem-1',
      version: 2,
      text: '所有生成的图片都要保存到项目工作区 assets/ 下，按用途和主题分类，使用能说明内容和版本的文件名。',
      tier: 'essential',
      enabled: true,
      status: 'active',
      pinned: true,
      updatedAt: now - 60_000,
    },
    {
      id: 'mem-2',
      version: 1,
      text: '每次游戏相关迭代都同步维护项目根目录《游戏设计.md》，遵循 AGENTS.md 的长期维护规则。',
      tier: 'essential',
      enabled: true,
      status: 'active',
      updatedAt: now - 600_000,
    },
    {
      id: 'mem-3',
      version: 1,
      text: '历史发布检查清单保存在 docs/release-notes.md。',
      tier: 'searchable',
      enabled: true,
      status: 'active',
      updatedAt: now - 86_400_000 * 3,
    },
  ];
}

function makeBudget(): MemoryBudget {
  return {
    essentialBytes: 1_536,
    essentialLimit: 8_192,
    essentialCount: 2,
    pinnedBytes: 512,
    pinnedLimit: 6_144,
    pinnedCount: 1,
    retiredCount: 1,
    searchableCount: 1,
    totalActiveCount: 3,
    latestUndoableBatch: null,
  };
}

describe('MemoryPanel desktop layout & interaction', () => {
  let view: RenderedView | undefined;

  afterEach(() => {
    delete document.documentElement.dataset.motion;
    toast.reset();
    view?.unmount();
    view = undefined;
  });

  it('renders full-width rows with L1 dot metadata, filter counts, and hides empty suggestions', async () => {
    const memories = makeMemories();
    view = renderWithProviders(() => <MemoryPanel bot={makeBot()} />, {
      language: 'zh-CN',
      handlers: {
        'memory.list': () => memories,
        'memory.budget': () => makeBudget(),
        'memory.candidates': () => [],
      },
    });
    await flushUi();

    // Full-width layout: no legacy right-side .memory-row-controls column or .memory-tier-pill capsules
    expect(view.container.querySelector('.memory-row-controls')).toBeNull();
    expect(view.container.querySelector('.memory-tier-pill')).toBeNull();

    const items = view.container.querySelectorAll<HTMLLIElement>('.memory-list > .memory-item');
    expect(items.length).toBe(3);

    // Every row has full-width body and single-line footer with semantic dot + compact timestamp + hover actions
    const first = items[0]!;
    expect(first.querySelector('.memory-row-body .memory-row-text')?.textContent).toContain('assets/');
    expect(first.querySelector('.memory-row-footer .memory-dot.is-essential')).not.toBeNull();
    expect(first.querySelector('.memory-row-footer .memory-meta-tier')?.textContent?.trim()).toBe('常驻');
    expect(first.querySelector('.memory-row-footer .memory-meta-pinned')).not.toBeNull();
    expect(first.querySelector('.memory-row-tail .memory-meta-time')?.textContent).toContain('今天');
    expect(first.querySelector('.memory-row-tail .memory-row-actions')).not.toBeNull();

    // Filter tabs display counts
    const tabs = [...view.container.querySelectorAll<HTMLButtonElement>('.memory-filter-chip')];
    expect(tabs.map((el) => el.textContent?.trim())).toEqual(['活跃3', '常驻2', '按需1', '已归档1']);

    // Switching to Always-on tab omits redundant tier label while keeping the 6px dot
    tabs[1]!.click();
    await flushUi();
    const essentialItems = view.container.querySelectorAll<HTMLLIElement>('.memory-list > .memory-item');
    expect(essentialItems.length).toBe(2);
    expect(essentialItems[0]!.querySelector('.memory-meta-tier .memory-dot.is-essential')).not.toBeNull();
    expect(essentialItems[0]!.querySelector('.memory-meta-tier')?.textContent?.trim()).toBe('');

    // Empty suggestions section is completely hidden (no "暂无建议")
    expect(view.container.querySelector('.memory-suggestions-strip')).toBeNull();
    expect(view.container.textContent).not.toContain('暂无建议');
  });

  it('hides suggestions strip when candidates only contain accepted or rejected history', async () => {
    const historySuggestions: MemorySuggestion[] = [
      { id: 'cand-acc', version: 2, text: 'Already applied preference.', status: 'accepted' },
      { id: 'cand-rej', version: 2, text: 'Already dismissed preference.', status: 'rejected' },
    ];
    view = renderWithProviders(() => <MemoryPanel bot={makeBot()} />, {
      language: 'zh-CN',
      handlers: {
        'memory.list': () => makeMemories(),
        'memory.budget': () => makeBudget(),
        'memory.candidates': () => historySuggestions,
      },
    });
    await flushUi();

    expect(view.container.querySelector('.memory-suggestions-strip')).toBeNull();
  });

  it('renders collapsible suggestions strip above the memory list for pending suggestions only', async () => {
    const suggestions: MemorySuggestion[] = [
      {
        id: 'cand-1',
        version: 1,
        text: 'Prefer concise Chinese responses for architecture reviews.',
        status: 'pending',
      },
      { id: 'cand-old', version: 2, text: 'Old accepted suggestion should not show.', status: 'accepted' },
    ];
    view = renderWithProviders(() => <MemoryPanel bot={makeBot()} />, {
      language: 'zh-CN',
      handlers: {
        'memory.list': () => makeMemories(),
        'memory.budget': () => makeBudget(),
        'memory.candidates': () => suggestions,
      },
    });
    await flushUi();

    const strip = view.container.querySelector('.memory-suggestions-strip');
    const list = view.container.querySelector('.memory-list');
    expect(strip).not.toBeNull();
    expect(list).not.toBeNull();
    // Suggestions strip precedes memory list in DOM order and counts only pending items
    expect(strip!.compareDocumentPosition(list!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(strip!.querySelector('.memory-suggestions-count')?.textContent?.trim()).toBe('1');
    expect(strip!.textContent).toContain('Prefer concise Chinese responses');
    expect(strip!.textContent).not.toContain('Old accepted suggestion');

    // Clicking the strip header collapses it
    const toggleBtn = strip!.querySelector<HTMLButtonElement>('.memory-suggestions-toggle')!;
    expect(toggleBtn.getAttribute('aria-expanded')).toBe('true');
    toggleBtn.click();
    await flushUi();
    expect(toggleBtn.getAttribute('aria-expanded')).toBe('false');
    expect(strip!.querySelector('.memory-suggestions-list')).toBeNull();
  });

  it('supports optimistic delete with Undo toast and Cmd/Ctrl+Z restore without calling memory.delete', async () => {
    const memories = makeMemories();
    view = renderWithProviders(() => <MemoryPanel bot={makeBot()} />, {
      language: 'zh-CN',
      handlers: {
        'memory.list': () => memories,
        'memory.budget': () => makeBudget(),
        'memory.candidates': () => [],
        'memory.delete': () => ({ ok: true }),
      },
    });
    await flushUi();

    const firstRow = view.container.querySelectorAll<HTMLLIElement>('.memory-item')[0]!;
    // Open row menu via right-click context menu
    firstRow.dispatchEvent(
      new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 220, clientY: 160 }),
    );
    await flushUi();

    const deleteMenuBtn = document.body.querySelector<HTMLButtonElement>('.anchored-menu-portal .nav-link.danger');
    expect(deleteMenuBtn).not.toBeNull();
    deleteMenuBtn!.click();
    await flushUi();

    // Row is optimistically hidden and count decremented immediately
    expect(view.container.querySelectorAll('.memory-item').length).toBe(2);
    expect(view.bridge.calls.some((call) => call.action === 'memory.delete')).toBe(false);

    // Undo via Ctrl+Z restores the memory without committing deletion
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true, cancelable: true }));
    await flushUi();

    expect(view.container.querySelectorAll('.memory-item').length).toBe(3);
    expect(view.bridge.calls.some((call) => call.action === 'memory.delete')).toBe(false);
  });

  it('commits memory.delete without flash-back while awaiting memory.list refresh', async () => {
    const memories = makeMemories();
    let resolveRefreshedList: ((rows: Memory[]) => void) | undefined;
    let listCalls = 0;

    view = renderWithProviders(() => <MemoryPanel bot={makeBot()} />, {
      language: 'zh-CN',
      handlers: {
        'memory.list': () => {
          listCalls += 1;
          if (listCalls === 1) return memories;
          return new Promise<Memory[]>((resolve) => {
            resolveRefreshedList = resolve;
          });
        },
        'memory.budget': () => makeBudget(),
        'memory.candidates': () => [],
        'memory.delete': () => ({ ok: true }),
      },
    });
    await flushUi();

    const secondRow = view.container.querySelectorAll<HTMLLIElement>('.memory-item')[1]!;
    const moreBtn = secondRow.querySelector<HTMLButtonElement>('.memory-row-more-btn')!;
    moreBtn.click();
    await flushUi();

    const deleteMenuBtn = document.body.querySelector<HTMLButtonElement>('.anchored-menu-portal .nav-link.danger')!;
    deleteMenuBtn.click();
    await flushUi();

    expect(view.container.querySelectorAll('.memory-item').length).toBe(2);

    // Dismissing the toast commits deletion; item must stay hidden before list refresh resolves
    document.documentElement.dataset.motion = 'reduce';
    toast.dismissAll();
    await flushUi();

    const deleteCalls = view.bridge.calls.filter((call) => call.action === 'memory.delete');
    expect(deleteCalls.length).toBe(1);
    expect(deleteCalls[0]?.input).toEqual({
      botId: 'bot-mem-1',
      id: 'mem-2',
      expectedVersion: 1,
    });
    // Zero flash-back while refreshed list is still in flight
    expect(view.container.querySelectorAll('.memory-item').length).toBe(2);

    resolveRefreshedList?.(memories.filter((item) => item.id !== 'mem-2'));
    await flushUi();
    expect(view.container.querySelectorAll('.memory-item').length).toBe(2);
  });

  it('dismisses the Undo toast and resets local UI state when switching BOTs during the undo window', async () => {
    const [activeBot, setActiveBot] = createSignal(makeBot('bot-a', 'Alpha'));
    const botAMemories = makeMemories();
    const botBMemories: Memory[] = [
      {
        id: 'mem-b1',
        version: 1,
        text: 'Beta BOT memory.',
        tier: 'essential',
        enabled: true,
        status: 'active',
        updatedAt: Date.now(),
      },
    ];
    const suggestions: MemorySuggestion[] = [
      { id: 'cand-a', version: 1, text: 'Pending suggestion for Alpha.', status: 'pending' },
    ];

    document.documentElement.dataset.motion = 'reduce';
    view = renderWithProviders(() => <MemoryPanel bot={activeBot()} />, {
      language: 'zh-CN',
      handlers: {
        'memory.list': (input) => (input?.botId === 'bot-b' ? botBMemories : botAMemories),
        'memory.budget': () => makeBudget(),
        'memory.candidates': () => suggestions,
        'memory.delete': () => ({ ok: true }),
      },
    });
    await flushUi();

    // Collapse suggestions strip and switch to Always-on tab on bot-a
    view.container.querySelector<HTMLButtonElement>('.memory-suggestions-toggle')!.click();
    view.container.querySelectorAll<HTMLButtonElement>('.memory-filter-chip')[1]!.click();
    await flushUi();
    expect(view.container.querySelector('.memory-suggestions-toggle')?.getAttribute('aria-expanded')).toBe('false');

    // Trigger pending delete on bot-a
    const row = view.container.querySelectorAll<HTMLLIElement>('.memory-item')[0]!;
    row.querySelector<HTMLButtonElement>('.memory-row-more-btn')!.click();
    await flushUi();
    document.body.querySelector<HTMLButtonElement>('.anchored-menu-portal .nav-link.danger')!.click();
    await flushUi();
    expect(useActiveToasts()().filter((item) => !item.exiting).length).toBe(1);

    // Switch to bot-b: delete commits, Undo toast is dismissed, filter & suggestion collapse reset
    setActiveBot(makeBot('bot-b', 'Beta'));
    await flushUi();

    expect(view.bridge.calls.filter((call) => call.action === 'memory.delete').length).toBe(1);
    expect(useActiveToasts()().filter((item) => !item.exiting).length).toBe(0);
    expect(view.container.querySelector('.memory-filter-chip.is-active')?.textContent).toContain('活跃');
    expect(view.container.querySelector('.memory-suggestions-toggle')?.getAttribute('aria-expanded')).toBe('true');
  });

  it('does not over-decrement active/tier filter counts when deleting a paused memory', async () => {
    const now = Date.now();
    const memories: Memory[] = [
      {
        id: 'mem-active-1',
        version: 1,
        text: 'Active essential memory 1.',
        tier: 'essential',
        enabled: true,
        status: 'active',
        updatedAt: now - 10_000,
      },
      {
        id: 'mem-active-2',
        version: 1,
        text: 'Active essential memory 2.',
        tier: 'essential',
        enabled: true,
        status: 'active',
        updatedAt: now - 20_000,
      },
      {
        id: 'mem-paused-1',
        version: 1,
        text: 'Paused essential memory.',
        tier: 'essential',
        enabled: false,
        status: 'paused',
        updatedAt: now - 30_000,
      },
    ];
    // Backend memory.budget excludes paused entries from totalActiveCount and essentialCount
    const budget: MemoryBudget = {
      essentialBytes: 512,
      essentialLimit: 8_192,
      essentialCount: 2,
      pinnedBytes: 0,
      pinnedLimit: 6_144,
      pinnedCount: 0,
      retiredCount: 0,
      searchableCount: 0,
      totalActiveCount: 2,
      latestUndoableBatch: null,
    };

    view = renderWithProviders(() => <MemoryPanel bot={makeBot()} />, {
      language: 'zh-CN',
      handlers: {
        'memory.list': () => memories,
        'memory.budget': () => budget,
        'memory.candidates': () => [],
        'memory.delete': () => ({ ok: true }),
      },
    });
    await flushUi();

    const pausedRow = view.container.querySelectorAll<HTMLLIElement>('.memory-item')[2]!;
    pausedRow.querySelector<HTMLButtonElement>('.memory-row-more-btn')!.click();
    await flushUi();
    document.body.querySelector<HTMLButtonElement>('.anchored-menu-portal .nav-link.danger')!.click();
    await flushUi();

    const tabs = [...view.container.querySelectorAll<HTMLButtonElement>('.memory-filter-chip')];
    expect(tabs[0]?.textContent?.trim()).toBe('活跃2');
    expect(tabs[1]?.textContent?.trim()).toBe('常驻2');
  });

  it('opens MemoryEditorModal from row double-click', async () => {
    view = renderWithProviders(() => <MemoryPanel bot={makeBot()} />, {
      language: 'zh-CN',
      handlers: {
        'memory.list': () => makeMemories(),
        'memory.budget': () => makeBudget(),
        'memory.candidates': () => [],
      },
    });
    await flushUi();

    const firstRow = view.container.querySelectorAll<HTMLLIElement>('.memory-item')[0]!;
    firstRow.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    await flushUi();

    const dialog = document.body.querySelector('dialog[open]');
    expect(dialog).not.toBeNull();
    expect(dialog?.textContent).toContain('记忆');
  });
});
