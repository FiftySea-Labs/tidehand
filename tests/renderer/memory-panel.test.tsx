import { afterEach, describe, expect, it } from 'vitest';
import { MemoryPanel } from '../../src/renderer/features/bots/MemoryPanel';
import type { Bot, Memory, MemoryBudget, MemorySuggestion } from '../../src/renderer/features/bots/live-types';
import { toast } from '../../src/renderer/ui/toast';
import { flushUi, renderWithProviders, type RenderedView } from './render-helper';

function makeBot(): Bot {
  return {
    id: 'bot-mem-1',
    version: 1,
    name: 'Harbor',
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
    expect(first.querySelector('.memory-row-footer .memory-meta-pinned')).not.toBeNull();
    expect(first.querySelector('.memory-row-tail .memory-meta-time')?.textContent).toContain('今天');
    expect(first.querySelector('.memory-row-tail .memory-row-actions')).not.toBeNull();

    // Filter tabs display counts
    const tabs = [...view.container.querySelectorAll<HTMLButtonElement>('.memory-filter-chip')];
    expect(tabs.map((el) => el.textContent?.trim())).toEqual(['活跃3', '常驻2', '按需1', '已归档1']);

    // Empty suggestions section is completely hidden (no "暂无建议")
    expect(view.container.querySelector('.memory-suggestions-strip')).toBeNull();
    expect(view.container.textContent).not.toContain('暂无建议');
  });

  it('renders collapsible suggestions strip above the memory list when pending suggestions exist', async () => {
    const suggestions: MemorySuggestion[] = [
      {
        id: 'cand-1',
        version: 1,
        text: 'Prefer concise Chinese responses for architecture reviews.',
        status: 'pending',
      },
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
    // Suggestions strip precedes memory list in DOM order
    expect(strip!.compareDocumentPosition(list!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(strip!.textContent).toContain('Prefer concise Chinese responses');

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

  it('commits memory.delete when the undo toast is dismissed', async () => {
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

    const secondRow = view.container.querySelectorAll<HTMLLIElement>('.memory-item')[1]!;
    const moreBtn = secondRow.querySelector<HTMLButtonElement>('.memory-row-more-btn')!;
    moreBtn.click();
    await flushUi();

    const deleteMenuBtn = document.body.querySelector<HTMLButtonElement>('.anchored-menu-portal .nav-link.danger')!;
    deleteMenuBtn.click();
    await flushUi();

    expect(view.container.querySelectorAll('.memory-item').length).toBe(2);

    // Dismissing the toast immediately triggers commit (reduced motion skips exit delay)
    document.documentElement.dataset.motion = 'reduce';
    toast.dismissAll();
    delete document.documentElement.dataset.motion;
    await flushUi();

    const deleteCalls = view.bridge.calls.filter((call) => call.action === 'memory.delete');
    expect(deleteCalls.length).toBe(1);
    expect(deleteCalls[0]?.input).toEqual({
      botId: 'bot-mem-1',
      id: 'mem-2',
      expectedVersion: 1,
    });
  });

  it('opens MemoryEditorModal from footer edit button and row double-click', async () => {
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
