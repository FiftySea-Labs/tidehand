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

    // Cross-boundary drag & drop onto regular row Gamma must not show indicator or trigger any callbacks.
    dispatchDrag(gammaRow, 'dragover', 210);
    await flushUi();
    expect(gammaRow.classList.contains('is-drop-before')).toBe(false);
    expect(gammaRow.classList.contains('is-drop-after')).toBe(false);
    dispatchDrag(gammaRow, 'drop', 210);
    await flushUi();
    expect(onReorderPins).not.toHaveBeenCalled();
    expect(onReorderItems).not.toHaveBeenCalled();
    expect(onSetSortMode).not.toHaveBeenCalled();
    expect(onAssignGroup).not.toHaveBeenCalled();

    // Now drop Alpha onto bottom half of Beta -> moves Alpha after Beta.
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

  it('supports regular BOT drag-to-last-slot ("after") and blocks non-owner folder drops and non-draggable link dragstart', async () => {
    const onReorderItems = vi.fn();
    const onSetSortMode = vi.fn();
    const onAssignGroup = vi.fn();
    const onReorderPins = vi.fn();

    view = renderWithProviders(() => (
      <Sidebar
        page="bots"
        kind="bots"
        desktop={true}
        canCreate={false}
        examples={false}
        attentionCount={0}
        sortMode="recent"
        pinnedKeys={new Set(['bot:b1'])}
        pinOrder={[{ kind: 'bot', id: 'b1' }]}
        bots={[
          { id: 'b1', name: 'Pinned Alpha', title: 'Pinned Alpha', updatedAt: 400 },
          { id: 'b2', name: 'Regular One', title: 'Regular One', groupId: 'grp-1', updatedAt: 300 },
          { id: 'b3', name: 'Regular Two', title: 'Regular Two', groupId: 'grp-1', updatedAt: 200 },
        ]}
        flows={[]}
        botGroups={[{ id: 'grp-1', version: 1, name: 'G1', order: 0, createdAt: 1, updatedAt: 1 }]}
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
    const pinnedRow = rows[0]!;
    const reg1Row = rows[1]!;
    const reg2Row = rows[2]!;
    const folderHeader = view.container.querySelector('.sidebar-folder-header')!;
    mockRowRect(pinnedRow, 100, 40);
    mockRowRect(reg1Row, 180, 40);
    mockRowRect(reg2Row, 220, 40);

    // Non-owner dragging pinned item over/onto folder header must not highlight or call onAssignGroup.
    dispatchDrag(pinnedRow, 'dragstart', 120);
    await flushUi();
    dispatchDrag(folderHeader, 'dragover', 150);
    await flushUi();
    expect(folderHeader.classList.contains('is-drop-target')).toBe(false);
    dispatchDrag(folderHeader, 'drop', 150);
    await flushUi();
    expect(onAssignGroup).not.toHaveBeenCalled();

    // Dragging Regular One onto bottom half of Regular Two moves it after Regular Two and switches sortMode to manual.
    dispatchDrag(reg1Row, 'dragstart', 190);
    await flushUi();
    dispatchDrag(reg2Row, 'dragover', 250);
    await flushUi();
    expect(reg2Row.classList.contains('is-drop-after')).toBe(true);
    dispatchDrag(reg2Row, 'drop', 250);
    await flushUi();
    expect(onReorderItems).toHaveBeenCalledWith([
      { kind: 'bot', id: 'b1' },
      { kind: 'bot', id: 'b3' },
      { kind: 'bot', id: 'b2' },
    ]);
    expect(onSetSortMode).toHaveBeenCalledWith('manual');
  });

  it('reorders pinned Flows via onReorderPins even when Flow group management is unavailable and ignores non-draggable Flow link drags', async () => {
    const onReorderPins = vi.fn();
    const onAssignFlowGroup = vi.fn();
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
          { id: 'f3', name: 'Flow Three', title: 'Flow Three', groupId: 'fg-1', updatedAt: 100 },
        ]}
        flowGroups={[{ id: 'fg-1', version: 1, name: 'Ops', order: 0, createdAt: 1, updatedAt: 1 }]}
        onReorderPins={onReorderPins}
        onAssignFlowGroup={onAssignFlowGroup}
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
    const flowFolderHeader = view.container.querySelector('.sidebar-folder-header')!;
    expect(flow1Row.getAttribute('draggable')).toBe('true');
    expect(flow2Row.getAttribute('draggable')).toBe('true');
    expect(flow3Row.getAttribute('draggable')).toBe('false');

    // Dragging the inner <a> of non-draggable Flow Three must not enter is-dragging state.
    const flow3Link = flow3Row.querySelector('a')!;
    dispatchDrag(flow3Link, 'dragstart', 200);
    await flushUi();
    expect(flow3Row.classList.contains('is-dragging')).toBe(false);

    mockRowRect(flow1Row, 100, 40);
    mockRowRect(flow2Row, 140, 40);

    // Non-owner dragging pinned Flow Two over Flow folder header must not highlight or assign group.
    dispatchDrag(flow2Row, 'dragstart', 160);
    await flushUi();
    dispatchDrag(flowFolderHeader, 'dragover', 190);
    await flushUi();
    expect(flowFolderHeader.classList.contains('is-drop-target')).toBe(false);
    dispatchDrag(flowFolderHeader, 'drop', 190);
    await flushUi();
    expect(onAssignFlowGroup).not.toHaveBeenCalled();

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
