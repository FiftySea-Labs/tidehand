import { afterEach, describe, expect, it, vi } from 'vitest';
import { AppliedActionList } from '../../src/renderer/shared/execution/AppliedActionLine';
import type { ControlActionRecord } from '../../src/shared/host';
import { renderWithProviders, type RenderedView } from './render-helper';

describe('P1-13a: AppliedActionList memory receipt View/Edit', () => {
  let view: RenderedView | undefined;

  afterEach(() => {
    view?.unmount();
    view = undefined;
  });

  it('renders a View/Edit action button for non-undone save_memory receipts when onInspectMemory is provided', () => {
    const onInspectMemory = vi.fn();
    const action: ControlActionRecord = {
      id: 'act-mem-1',
      version: 1,
      runId: 'run-1',
      botId: 'bot-1',
      kind: 'save_memory',
      targetId: 'mem-1',
      targetName: 'User prefers dark mode',
      summary: 'Saved memory: User prefers dark mode',
      afterVersion: 1,
      undone: false,
      createdAt: Date.now(),
    };

    view = renderWithProviders(
      () => <AppliedActionList actions={[action]} {...({ onInspectMemory } as Record<string, unknown>)} />,
      { language: 'en' },
    );

    const buttons = [...view.container.querySelectorAll('button')];
    const editBtn = buttons.find((b) => /view|edit|查看|编辑/i.test(b.textContent ?? ''));
    expect(editBtn, 'expected a View/Edit button on non-undone save_memory receipt').toBeTruthy();
    editBtn?.click();
    expect(onInspectMemory).toHaveBeenCalledTimes(1);
    expect(onInspectMemory).toHaveBeenCalledWith(action);
  });
});

describe('P1-13b: schedules.runNow timeout outcome-unknown classification', () => {
  it('classifies REMOTE_TIMEOUT and disconnect errors as outcome-unknown', async () => {
    const helperPath = '../../src/renderer/features/operations/' + 'schedule-run-now';
    const mod = await import(/* @vite-ignore */ helperPath).catch(() => null);
    expect(mod, 'expected schedule-run-now helper module to exist').not.toBeNull();
    expect(mod!.isRunNowOutcomeUnknownError({ code: 'REMOTE_TIMEOUT' })).toBe(true);
    expect(mod!.isRunNowOutcomeUnknownError({ code: 'REMOTE_DISCONNECTED' })).toBe(true);
    expect(mod!.isRunNowOutcomeUnknownError(new Error('Request timed out waiting for remote host'))).toBe(true);
    expect(mod!.isRunNowOutcomeUnknownError({ code: 'VERSION_CONFLICT' })).toBe(false);
  });
});
