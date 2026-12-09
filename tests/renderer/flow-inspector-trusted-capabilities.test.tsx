import type { JSX } from '@solidjs/web';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/renderer/app/remote-context', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/renderer/app/remote-context')>();
  return {
    ...actual,
    RemoteLockBox: (props: { children: JSX.Element }) => props.children,
  };
});

import { FlowInspector } from '../../src/renderer/features/flows/FlowInspector';
import type { Flow } from '../../src/renderer/features/flows/live-types';
import { flushUi, renderWithProviders, type RenderedView } from './render-helper';

function makeFlow(overrides: Partial<Flow> = {}): Flow {
  return {
    id: 'flow-trusted-1',
    version: 2,
    name: 'Nightly Sync',
    goal: 'Sync project status and notifications.',
    steps: [{ id: 's1', kind: 'tool', title: 'Collect', instruction: 'Collect updates', required: true }],
    edges: [],
    inputFields: [],
    output: 'Markdown summary',
    completion: 'All updates synced',
    workspacePath: '/tmp/tidehand-flow-ws',
    hasWorkspace: true,
    permissionPolicy: 'trusted',
    allowShell: false,
    archived: false,
    updatedAt: Date.now(),
    ...overrides,
  };
}

function makeBaseHandlers(overrides: Record<string, (input?: Record<string, unknown>) => unknown> = {}) {
  return {
    'models.listConnections': () => [],
    'models.listRoutes': () => [],
    'schedules.list': () => [],
    'webhooks.list': () => [],
    'grants.list': () => [],
    'tools.list': () => [
      {
        id: 'srv-linear',
        name: 'Linear',
        enabled: true,
        status: 'ready',
        tools: [{ name: 'list_issues', qualifiedName: 'linear__list_issues', disabled: false }],
      },
    ],
    'tools.listOptOuts': () => [],
    'tools.bindServer': () => ({ ok: true }),
    'tools.unbindServer': () => ({ ok: true }),
    'tools.clearOptOuts': () => ({ ok: true }),
    'skills.list': () => [],
    'skills.listForExecutor': () => ({ workspaceSkills: [], systemSkills: [], workspaceSkillCount: 0 }),
    'skills.listOptOuts': () => [],
    'skills.clearOptOuts': () => ({ ok: true }),
    'browser.settings': () => ({ enabled: true, profiles: [] }),
    'computer.settings': () => ({ enabled: true }),
    'computer.listOptOuts': () => [],
    'computer.bindExecutor': () => ({ ok: true }),
    'computer.unbindExecutor': () => ({ ok: true }),
    'channels.list': () => [],
    'flows.save': () => ({ ok: true }),
    ...overrides,
  };
}

function findSwitchByLabel(container: HTMLElement, label: string): HTMLButtonElement | undefined {
  const switches = Array.from(container.querySelectorAll('[role="switch"]')) as HTMLButtonElement[];
  return switches.find((el) => el.getAttribute('aria-label') === label);
}

describe('FlowInspector Trusted Flow capabilities opt-out semantics (R9-P1-10)', () => {
  let view: RenderedView | undefined;

  afterEach(() => {
    view?.unmount();
    view = undefined;
  });

  it('shows MCP Apps and Computer Use ON by default for a Trusted Flow, keeps Shell OFF, and toggles once to opt-out', async () => {
    const flow = makeFlow({ permissionPolicy: 'trusted', allowShell: false });
    view = renderWithProviders(() => <FlowInspector flow={flow} subpage="capabilities" />, {
      handlers: makeBaseHandlers(),
    });
    await flushUi();

    const shellSwitch = view.container.querySelector(
      '[data-inspector-target="shell"] [role="switch"]',
    ) as HTMLButtonElement | null;
    const computerSwitch = findSwitchByLabel(view.container, 'Computer Use');
    const linearSwitch = findSwitchByLabel(view.container, 'Linear');

    expect(shellSwitch?.getAttribute('aria-checked')).toBe('false');
    expect(computerSwitch?.getAttribute('aria-checked')).toBe('true');
    expect(linearSwitch?.getAttribute('aria-checked')).toBe('true');

    // Toggling Linear once writes opt-out (`tools.unbindServer`), not `tools.bindServer`.
    linearSwitch?.click();
    await flushUi();
    expect(view.bridge.calls.some((c) => c.action === 'tools.unbindServer')).toBe(true);
    expect(view.bridge.calls.some((c) => c.action === 'tools.bindServer')).toBe(false);

    // Toggling Computer Use once writes opt-out (`computer.unbindExecutor`).
    computerSwitch?.click();
    await flushUi();
    expect(view.bridge.calls.some((c) => c.action === 'computer.unbindExecutor')).toBe(true);
    expect(view.bridge.calls.some((c) => c.action === 'computer.bindExecutor')).toBe(false);
  });

  it('shows active MCP & Computer Use counts in Overview summary for Trusted Flows and restores opt-outs including Shell', async () => {
    const flow = makeFlow({ permissionPolicy: 'trusted', allowShell: false });
    view = renderWithProviders(() => <FlowInspector flow={flow} />, {
      handlers: makeBaseHandlers(),
    });
    await flushUi();

    const summaryText = view.container.textContent ?? '';
    expect(summaryText).toContain('Computer Use');
    expect(summaryText).toContain('1 app');
    expect(summaryText).not.toContain('Shell');

    view.unmount();
    view = renderWithProviders(() => <FlowInspector flow={flow} subpage="capabilities" />, {
      handlers: makeBaseHandlers({
        'tools.listOptOuts': () => [{ executor: { kind: 'flow', id: flow.id }, serverId: 'srv-linear' }],
        'computer.listOptOuts': () => [{ executor: { kind: 'flow', id: flow.id } }],
      }),
    });
    await flushUi();

    expect(findSwitchByLabel(view.container, 'Linear')?.getAttribute('aria-checked')).toBe('false');
    expect(findSwitchByLabel(view.container, 'Computer Use')?.getAttribute('aria-checked')).toBe('false');

    const restoreBtn = view.container.querySelector('button.inspector-subpage-reset') as HTMLButtonElement | null;
    expect(restoreBtn).not.toBeNull();
    restoreBtn?.click();
    await flushUi();

    expect(view.bridge.calls.some((c) => c.action === 'tools.clearOptOuts')).toBe(true);
    expect(view.bridge.calls.some((c) => c.action === 'computer.bindExecutor')).toBe(true);
    const saveCall = view.bridge.calls.find((c) => c.action === 'flows.save');
    expect(saveCall).toBeTruthy();
    expect((saveCall?.input as { allowShell?: boolean } | undefined)?.allowShell).toBe(true);
  });

  it('preserves explicit-grant OFF defaults for non-trusted Flows', async () => {
    const flow = makeFlow({ permissionPolicy: 'workspace_auto', allowShell: false });
    view = renderWithProviders(() => <FlowInspector flow={flow} subpage="capabilities" />, {
      handlers: makeBaseHandlers(),
    });
    await flushUi();

    const linearSwitch = findSwitchByLabel(view.container, 'Linear');
    const computerSwitch = findSwitchByLabel(view.container, 'Computer Use');

    expect(linearSwitch?.getAttribute('aria-checked')).toBe('false');
    expect(computerSwitch?.getAttribute('aria-checked')).toBe('false');

    // Toggling Linear ON for a non-trusted Flow writes an explicit grant via `tools.bindServer`.
    linearSwitch?.click();
    await flushUi();
    expect(view.bridge.calls.some((c) => c.action === 'tools.bindServer')).toBe(true);
    expect(view.bridge.calls.some((c) => c.action === 'tools.unbindServer')).toBe(false);
  });
});
