import { afterEach, describe, expect, it, vi } from 'vitest';
import { Sidebar } from '../../src/renderer/app/Sidebar';
import type { SidebarItemRef } from '../../src/renderer/features/groups/live-types';
import { flushUi, renderWithProviders, type RenderedView } from './render-helper';

function mockRowRect(el: Element, top: number, height = 40) {
  Object.defineProperty(el, 'getBoundingClientRect', {
    configurable: true,
    value: () => ({
      top,
      bottom: top + height,
      left: 0,
      right: 240,
      width: 240,
      height,
      x: 0,
      y: top,
      toJSON: () => ({}),
    }),
  });
}

function dispatchDrag(el: Element, type: 'dragstart' | 'dragover' | 'drop' | 'dragend', clientY = 0) {
  const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientY });
  Object.defineProperty(event, 'dataTransfer', {
    value: {
      setData: vi.fn(),
      getData: vi.fn(() => ''),
    },
  });
  el.dispatchEvent(event);
  return event;
}

describe('Sidebar pinned drag-and-drop reordering (BOTs & Flows)', () => {
  let view: RenderedView | undefined;

  afterEach(() => {
    view?.unmount();
    view = undefined;
  });

  it('reorders pinned BOTs via onReorderPins with before/after placement without mutating itemOrder, sortMode, or groupId', async () => {
    const onReorderPins = vi.fn();
    const onReorderItems = vi.fn();
    const onSetSortMode = vi.fn();
    const onAssignGroup = vi.fn();

    const pinOrder: SidebarItemRef[] = [
      { kind: 'bot', id: 'b1' },
      { kind: 'flow', id: 'f1' },
      { kind: 'bot', id: 'b2' },
    ];

    view = renderWithProviders(() => (
      <Sidebar
        page="bots"
        kind="bots"
        desktop={true}
        examples={false}
        attentionCount={0}
        sortMode="recent"
        pinnedKeys={new Set(['bot:b1', 'flow:f1', 'bot:b2'])}
        pinOrder={pinOrder}
        bots={[
          { id: 'b1', name: 'Alpha', title: 'Alpha', groupId: 'grp-1', updatedAt: 300 },
          { id: 'b2', name: 'Beta', title: 'Beta', groupId: 'grp-2', updatedAt: 200 },
          { id: 'b3', name: 'Gamma', title: 'Gamma', groupId: 'grp-1', updatedAt: 100 },
        ]}
        flows={[{ id: 'f1', name: 'Daily Sync', title: 'Daily Sync', updatedAt: 100 }]}
        botGroups={[
          { id: 'grp-1', version: 1, name: 'G1', order: 0, createdAt: 1, updatedAt: 1 },
          { id: 'grp-2', version: 1, name: 'G2', order: 1, createdAt: 1, updatedAt: 1 },
        ]}
        onReorderPins={onReorderPins}
        onReorderItems={onReorderItems}
        onSetSortMode={onSetSortMode}
        onAssignGroup={onAssignGroup}
        onKindChange={() => {}}
        onSearch={() => {}}
        onNew={() => {}}
        onToggleExamples={() => {}}
        onNavigate={() => {}}
      />
    ));
    await flushUi();

    const rows = Array.from(view.container.querySelectorAll('.sidebar-row-wrap'));
    expect(rows.length).toBe(3);
    const alphaRow = rows[0]!;
    const betaRow = rows[1]!;
    const gammaRow = rows[2]!;
    mockRowRect(alphaRow, 100, 40);
    mockRowRect(betaRow, 140, 40);
    mockRowRect(gammaRow, 200, 40);

    // Drag Alpha onto bottom half of Beta -> moves Alpha after Beta.
    dispatchDrag(alphaRow, 'dragstart', 120);
    await flushUi();
    dispatchDrag(betaRow, 'dragover', 170);
    await flushUi();
    expect(betaRow.classList.contains('is-drop-after')).toBe(true);
    expect(betaRow.classList.contains('is-drop-before')).toBe(false);

    // Cross-boundary drag over regular row Gamma must not show indicator or trigger callbacks.
    dispatchDrag(gammaRow, 'dragover', 210);
    await flushUi();
    expect(gammaRow.classList.contains('is-drop-before')).toBe(false);
    expect(gammaRow.classList.contains('is-drop-after')).toBe(false);

    dispatchDrag(betaRow, 'drop', 170);
    await flushUi();

    expect(onReorderPins).toHaveBeenCalledTimes(1);
    expect(onReorderPins).toHaveBeenCalledWith([
      { kind: 'flow', id: 'f1' },
      { kind: 'bot', id: 'b2' },
      { kind: 'bot', id: 'b1' },
    ]);
    expect(onReorderItems).not.toHaveBeenCalled();
    expect(onSetSortMode).not.toHaveBeenCalled();
    expect(onAssignGroup).not.toHaveBeenCalled();
  });

  it('reorders pinned Flows via onReorderPins even when Flow group management is unavailable', async () => {
    const onReorderPins = vi.fn();
    const pinOrder: SidebarItemRef[] = [
      { kind: 'bot', id: 'b1' },
      { kind: 'flow', id: 'f1' },
      { kind: 'flow', id: 'f2' },
    ];

    view = renderWithProviders(() => (
      <Sidebar
        page="flows"
        kind="flows"
        desktop={true}
        canCreate={false}
        examples={false}
        attentionCount={0}
        pinnedKeys={new Set(['bot:b1', 'flow:f1', 'flow:f2'])}
        pinOrder={pinOrder}
        bots={[{ id: 'b1', name: 'Alpha', title: 'Alpha', updatedAt: 100 }]}
        flows={[
          { id: 'f1', name: 'Flow One', title: 'Flow One', updatedAt: 300 },
          { id: 'f2', name: 'Flow Two', title: 'Flow Two', updatedAt: 200 },
          { id: 'f3', name: 'Flow Three', title: 'Flow Three', updatedAt: 100 },
        ]}
        onReorderPins={onReorderPins}
        onKindChange={() => {}}
        onSearch={() => {}}
        onNew={() => {}}
        onToggleExamples={() => {}}
        onNavigate={() => {}}
      />
    ));
    await flushUi();

    const rows = Array.from(view.container.querySelectorAll('.sidebar-row-wrap'));
    expect(rows.length).toBe(3);
    const flow1Row = rows[0]!;
    const flow2Row = rows[1]!;
    const flow3Row = rows[2]!;
    expect(flow1Row.getAttribute('draggable')).toBe('true');
    expect(flow2Row.getAttribute('draggable')).toBe('true');
    expect(flow3Row.getAttribute('draggable')).toBe('false');

    mockRowRect(flow1Row, 100, 40);
    mockRowRect(flow2Row, 140, 40);

    // Drag Flow Two onto top half of Flow One -> moves Flow Two before Flow One.
    dispatchDrag(flow2Row, 'dragstart', 160);
    await flushUi();
    dispatchDrag(flow1Row, 'dragover', 110);
    await flushUi();
    expect(flow1Row.classList.contains('is-drop-before')).toBe(true);

    dispatchDrag(flow1Row, 'drop', 110);
    await flushUi();

    expect(onReorderPins).toHaveBeenCalledTimes(1);
    expect(onReorderPins).toHaveBeenCalledWith([
      { kind: 'bot', id: 'b1' },
      { kind: 'flow', id: 'f2' },
      { kind: 'flow', id: 'f1' },
    ]);
  });
});
