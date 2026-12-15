import { afterEach, describe, expect, it, vi } from 'vitest';
import { DesktopSchedules } from '../../src/renderer/features/operations/DesktopSchedules';
import { InstallZipSkillModal } from '../../src/renderer/features/settings/SkillModals';
import { AppliedActionList } from '../../src/renderer/shared/execution/AppliedActionLine';
import { toast } from '../../src/renderer/ui/toast';
import type { ControlActionRecord } from '../../src/shared/host';
import { flushUi, renderWithProviders, type RenderedView } from './render-helper';

describe('P1-13a & Minor #6: AppliedActionList memory receipt View/Edit error classification', () => {
  let view: RenderedView | undefined;

  afterEach(() => {
    view?.unmount();
    view = undefined;
    toast.dismissAll();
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

  it('distinguishes network/RPC failure (retryable error toast) from deleted/missing memory (info toast)', async () => {
    const errSpy = vi.spyOn(toast, 'error');
    const infoSpy = vi.spyOn(toast, 'info');
    const action: ControlActionRecord = {
      id: 'act-mem-err',
      version: 1,
      runId: 'run-1',
      botId: 'bot-1',
      kind: 'save_memory',
      targetId: 'mem-net-1',
      targetName: 'User prefers dark mode',
      summary: 'Saved memory: User prefers dark mode',
      afterVersion: 1,
      undone: false,
      createdAt: Date.now(),
    };

    view = renderWithProviders(() => <AppliedActionList actions={[action]} />, {
      language: 'en',
      handlers: {
        'memory.list': () => {
          throw Object.assign(new Error('Network down'), { code: 'HOST_OFFLINE' });
        },
      },
    });

    const editBtn = [...view.container.querySelectorAll('button')].find((b) =>
      /view|edit|查看|编辑/i.test(b.textContent ?? ''),
    );
    expect(editBtn).toBeTruthy();
    editBtn!.click();
    await flushUi();

    expect(errSpy).toHaveBeenCalledTimes(1);
    expect(infoSpy).not.toHaveBeenCalled();
    errSpy.mockRestore();
    infoSpy.mockRestore();
  });
});

describe('P1-13b & CR M3: schedules timeout copy separation', () => {
  let view: RenderedView | undefined;

  afterEach(() => {
    view?.unmount();
    view = undefined;
    toast.dismissAll();
  });

  it('classifies REMOTE_TIMEOUT and disconnect errors as outcome-unknown', async () => {
    const helperPath = '../../src/renderer/features/operations/' + 'schedule-run-now';
    const mod = await import(/* @vite-ignore */ helperPath).catch(() => null);
    expect(mod, 'expected schedule-run-now helper module to exist').not.toBeNull();
    expect(mod!.isRunNowOutcomeUnknownError({ code: 'REMOTE_TIMEOUT' })).toBe(true);
    expect(mod!.isRunNowOutcomeUnknownError({ code: 'REMOTE_DISCONNECTED' })).toBe(true);
    expect(mod!.isRunNowOutcomeUnknownError(new Error('Request timed out waiting for remote host'))).toBe(true);
    expect(mod!.isRunNowOutcomeUnknownError({ code: 'VERSION_CONFLICT' })).toBe(false);
  });

  it('uses scheduleToggleOutcomeUnknown (not run-now copy) when toggling schedule enabled times out', async () => {
    const infoSpy = vi.spyOn(toast, 'info');
    view = renderWithProviders(
      () => <DesktopSchedules bots={[{ id: 'b1', name: 'Bot 1', version: 1 } as never]} flows={[]} onNew={() => {}} />,
      {
        language: 'en',
        handlers: {
          'schedules.list': () => ({
            rules: [
              {
                id: 'sched-1',
                version: 1,
                name: 'Daily Digest',
                mode: 'bot',
                targetId: 'b1',
                enabled: true,
                frequency: 'daily',
                time: '09:00',
                timeZone: 'UTC',
              },
            ],
            occurrences: [],
          }),
          'schedules.setEnabled': () => {
            throw Object.assign(new Error('Request timed out'), { code: 'REMOTE_TIMEOUT' });
          },
        },
      },
    );
    await flushUi();
    const toggle = view.container.querySelector<HTMLButtonElement>('button[role="switch"]');
    expect(toggle).toBeTruthy();
    toggle!.click();
    await flushUi();

    expect(infoSpy).toHaveBeenCalledTimes(1);
    const [msg, opts] = infoSpy.mock.calls[0]!;
    expect(String(msg)).toMatch(/switch updated|schedule status/i);
    expect(String(msg)).not.toMatch(/check recent runs/i);
    expect((opts as { id?: string } | undefined)?.id).toBe('schedule-toggle-unknown-sched-1');
    infoSpy.mockRestore();
  });
});

describe('CR Blocking 4: InstallZipSkillModal overwrite confirmation UX', () => {
  let view: RenderedView | undefined;

  afterEach(() => {
    view?.unmount();
    view = undefined;
  });

  it('requires explicit overwrite confirmation checkbox when preview reports alreadyExists=true and sends overwrite:true', async () => {
    const installPayloads: Array<Record<string, unknown>> = [];
    const onInstalled = vi.fn();
    view = renderWithProviders(() => <InstallZipSkillModal onInstalled={onInstalled} onClose={() => {}} />, {
      language: 'en',
      handlers: {
        'skills.previewZip': () => ({
          slug: 'existing-skill',
          name: 'Existing Skill',
          existingSkillName: 'Existing Skill',
          description: 'Already installed',
          fileNames: ['SKILL.md'],
          scriptFiles: [],
          totalBytes: 128,
          contentPreview: '# Existing Skill',
          alreadyExists: true,
        }),
        'skills.installFromZip': (input) => {
          installPayloads.push(input as Record<string, unknown>);
          return { id: 'sk-1', version: 2 };
        },
      },
    });

    const pathInput = document.body.querySelector<HTMLInputElement>('input[placeholder="/path/to/skill-package.zip"]');
    expect(pathInput).toBeTruthy();
    pathInput!.value = '/tmp/existing-skill.zip';
    pathInput!.dispatchEvent(new Event('input', { bubbles: true }));
    await flushUi();

    const installBtn = [...document.body.querySelectorAll<HTMLButtonElement>('button')].find(
      (b) => b.textContent?.trim() === 'Install',
    );
    expect(installBtn).toBeTruthy();
    expect(installBtn!.disabled, 'Install must remain disabled until overwrite checkbox is confirmed').toBe(true);

    const overwriteCheckbox = document.body.querySelector<HTMLInputElement>('input[type="checkbox"]');
    expect(overwriteCheckbox, 'expected overwrite confirmation checkbox').toBeTruthy();
    overwriteCheckbox!.click();
    await flushUi();

    expect(installBtn!.disabled).toBe(false);
    installBtn!.click();
    await flushUi();

    expect(installPayloads.length).toBe(1);
    expect(installPayloads[0]?.overwrite).toBe(true);
    expect(onInstalled).toHaveBeenCalledTimes(1);
  });
});
