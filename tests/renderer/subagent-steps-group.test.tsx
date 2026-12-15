import { afterEach, describe, expect, it, vi } from 'vitest';
import { BotDelegationsStrip } from '../../src/renderer/features/bots/page/BotDelegationsStrip';
import { MessageSteps } from '../../src/renderer/shared/execution/MessageSteps';
import type { Run } from '../../src/shared/host';
import { flushUi, renderWithProviders, type RenderedView } from './render-helper';

vi.mock('../../src/renderer/app/host', () => ({
  invoke: vi.fn(async () => ({})),
}));

let view: RenderedView | undefined;

afterEach(() => {
  view?.unmount();
  view = undefined;
});

function makeRunWithSubagents(): Run {
  const now = Date.now();
  return {
    id: 'run-parent-ui',
    status: 'running',
    lastSeq: 2,
    createdAt: now - 6000,
    startedAt: now - 6000,
    text: '',
    request: {
      requestId: 'req-ui',
      trigger: 'bot_message',
      executor: { kind: 'bot', id: 'bot-1' },
      target: { sessionId: 'sess-1' },
    },
    steps: [
      {
        id: 'subagent:run-child-a',
        kind: 'child_run',
        name: 'run_subagent',
        label: 'Security Auditor',
        status: 'confirmed',
        startedAt: now - 5000,
        endedAt: now - 1000,
        summary: 'No auth bypass found.',
        subagent: {
          subagentId: 'sub_a',
          batchId: 'batch_1',
          childRunId: 'run-child-a',
          role: 'Security Auditor',
          preset: 'reviewer',
          toolProfile: 'workspace_read',
          mode: 'sync',
          readOnly: true,
          modelId: 'deepseek-chat',
          stepsCount: 3,
          maxSteps: 8,
          latestActivity: 'No auth bypass found.',
        },
      },
      {
        id: 'subagent:run-child-b',
        kind: 'child_run',
        name: 'run_subagent',
        label: 'Perf Analyst',
        status: 'running',
        startedAt: now - 4000,
        summary: 'Inspecting SQLite indexes',
        subagent: {
          subagentId: 'sub_b',
          batchId: 'batch_1',
          childRunId: 'run-child-b',
          role: 'Perf Analyst',
          toolProfile: 'research',
          mode: 'sync',
          readOnly: true,
          stepsCount: 2,
          maxSteps: 10,
          latestActivity: 'Inspecting SQLite indexes',
        },
      },
    ],
  };
}

describe('MessageSteps L1 SubagentStepsGroup & BotDelegationsStrip', () => {
  it('groups sibling ephemeral subagent steps inside MessageSteps with metadata, links, and stop control', async () => {
    view = renderWithProviders(() => <MessageSteps run={makeRunWithSubagents()} active defaultOpen />);
    await flushUi();

    const group = view.container.querySelector('.subagent-group');
    expect(group).not.toBeNull();
    expect(group?.textContent).toContain('1/2');
    expect(group?.textContent).toContain('Security Auditor');
    expect(group?.textContent).toContain('Perf Analyst');
    expect(group?.textContent).toContain('deepseek-chat');
    expect(group?.textContent).toContain('Inspecting SQLite indexes');

    const links = Array.from(view.container.querySelectorAll<HTMLAnchorElement>('.subagent-details-link'));
    expect(links.length).toBe(2);
    expect(links[0]?.getAttribute('href')).toContain('runs/run-child-a');
    expect(links[1]?.getAttribute('href')).toContain('runs/run-child-b');

    const stopButtons = view.container.querySelectorAll('.subagent-action-btn.is-danger');
    expect(stopButtons.length).toBe(1);
  });

  it('renders taskKind prefix and live currentStepSummary in BotDelegationsStrip', async () => {
    const onCancel = vi.fn();
    view = renderWithProviders(() => (
      <BotDelegationsStrip
        open
        pending={false}
        onToggle={() => {
          // No-op stub
        }}
        onCancelTask={onCancel}
        tasks={[
          {
            id: 'task-1',
            parentBotId: 'bot-1',
            parentRunId: 'run-parent-ui',
            targetBotId: 'bot-1',
            targetBotName: 'Security Auditor (Subagent)',
            childRunId: 'run-child-async',
            requestSummary: 'Audit authentication flow',
            currentStepSummary: 'Searching token-store.ts',
            taskKind: 'subagent',
            subagentRole: 'Security Auditor',
            status: 'running',
            createdAt: Date.now(),
            updatedAt: Date.now(),
          },
        ]}
      />
    ));
    await flushUi();

    const text = view.container.textContent ?? '';
    expect(text).toContain('Subagent');
    expect(text).toContain('Security Auditor');
    expect(text).toContain('Searching token-store.ts');
  });
});
