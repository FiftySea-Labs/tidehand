import { afterEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '../../src/renderer/app/host';
import { BotDelegationsStrip } from '../../src/renderer/features/bots/page/BotDelegationsStrip';
import { MessageSteps } from '../../src/renderer/shared/execution/MessageSteps';
import { SubagentDrilldownDrawer } from '../../src/renderer/shared/execution/SubagentDrilldownDrawer';
import { SubagentWorktreeSummaryCard } from '../../src/renderer/shared/execution/SubagentWorktreeSummaryCard';
import {
  closeSubagentDrilldown,
  openSubagentDrilldown,
  subagentDrilldownTarget,
} from '../../src/renderer/shared/execution/subagent-drilldown-store';
import type { Run } from '../../src/shared/host';
import { flushUi, renderWithProviders, type RenderedView } from './render-helper';

vi.mock('../../src/renderer/app/host', () => ({
  invoke: vi.fn(async () => ({})),
  createHostQuery: vi.fn(() => ({ data: () => [], error: () => undefined, loading: () => false })),
  createHostAction: vi.fn(() => ({ execute: vi.fn(), pending: () => false, error: () => undefined })),
  refreshHostViews: vi.fn(),
  requestId: vi.fn(() => 'req-test'),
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

    // Left-clicking opens the in-conversation drill-down target cleanly.
    closeSubagentDrilldown();
    links[0]?.click();
    await flushUi();
    expect(subagentDrilldownTarget()?.childRunId).toBe('run-child-a');
    closeSubagentDrilldown();
  });

  it('opens SubagentDrilldownDrawer, renders steps & output, closes on Escape, and stops polling on non-retryable error', async () => {
    const mockedInvoke = vi.mocked(invoke);
    mockedInvoke.mockReset();
    let inspectCalls = 0;
    mockedInvoke.mockImplementation(async (method: string) => {
      if (method === 'subagents.inspect') {
        inspectCalls += 1;
        return {
          childRunId: 'run-child-drawer',
          execution: {
            id: 'sub_d',
            batchId: 'b_d',
            parentBotId: 'bot-1',
            parentRunId: 'run-p',
            childRunId: 'run-child-drawer',
            role: 'Backend Worker',
            toolProfile: 'workspace_write',
            readOnly: false,
            mode: 'sync',
            modelTier: 'subagent_default',
            harnessKind: 'claude',
            modelId: 'claude-sonnet-4-6',
            maxSteps: 16,
            status: 'succeeded',
            requestSummary: 'Implement auth endpoint',
            reworkAttempted: true,
            deliveryCheck: { passed: true, checksRun: ['non_empty_output'], summaryLine: 'Delivery check passed' },
            createdAt: 1000,
            updatedAt: 2000,
            endedAt: 2000,
          },
          run: {
            id: 'run-child-drawer',
            status: 'succeeded',
            text: 'Implemented /api/auth cleanly.',
            steps: [
              {
                id: 's-1',
                kind: 'tool',
                name: 'edit_file',
                label: 'Edit auth.ts',
                status: 'confirmed',
                startedAt: 1100,
                endedAt: 1400,
              },
            ],
            createdAt: 1000,
            startedAt: 1000,
            endedAt: 2000,
          },
        };
      }
      return {};
    });
    view = renderWithProviders(() => <SubagentDrilldownDrawer />);
    openSubagentDrilldown({ childRunId: 'run-child-drawer', role: 'Backend Worker', harnessKind: 'claude' });
    await flushUi();
    await flushUi();

    expect(inspectCalls).toBe(1);
    const dialog = view.container.querySelector('.subagent-drilldown-drawer');
    expect(dialog).not.toBeNull();
    expect(dialog?.textContent).toContain('Backend Worker');
    expect(dialog?.textContent).toContain('Delivery check passed');
    expect(dialog?.textContent).toContain('Implemented /api/auth cleanly.');

    // Pressing Escape closes the drawer cleanly.
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await flushUi();
    expect(subagentDrilldownTarget()).toBeUndefined();
    expect(view.container.querySelector('.subagent-drilldown-drawer')).toBeNull();

    // Non-retryable error renders error notice and stops polling cleanly.
    let errCalls = 0;
    mockedInvoke.mockImplementation(async (method: string) => {
      if (method === 'subagents.inspect') {
        errCalls += 1;
        throw Object.assign(new Error('Forbidden'), { code: 'ACL_FORBIDDEN' });
      }
      return {};
    });
    openSubagentDrilldown({ childRunId: 'run-child-forbidden', role: 'Restricted' });
    await flushUi();
    await flushUi();
    expect(errCalls).toBe(1);
    expect(view.container.querySelector('.subagent-drilldown-drawer')?.textContent).toContain('ACL_FORBIDDEN');
    closeSubagentDrilldown();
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

  it('renders SubagentWorktreeSummaryCard for clean merge and conflict states with on-demand diff', async () => {
    const mockedInvoke = vi.mocked(invoke);
    const mergeCalls: Array<{ method: string; payload: unknown }> = [];
    mockedInvoke.mockImplementation(async (method: string, payload?: unknown) => {
      mergeCalls.push({ method, payload });
      if (method === 'subagents.diff') {
        return {
          subagentId: 'sub-be',
          childRunId: 'run-be',
          role: 'Backend Worker',
          worktree: {
            path: '/repo/.worktree/sub-be',
            branch: 'tidehand/sub-be',
            baseRef: 'HEAD',
            baseHead: 'abc123',
            state: 'ready_to_merge',
            filesChanged: 2,
            insertions: 18,
            deletions: 4,
            canCleanMerge: true,
          },
          files: [],
          diff: '@@ -1,2 +1,3 @@\n+export const twoFa = true;',
          diffTruncated: false,
        };
      }
      if (method === 'subagents.mergeWorktree') {
        return {
          subagentId: 'sub-be',
          childRunId: 'run-be',
          worktree: {
            path: '/repo/.worktree/sub-be',
            branch: 'tidehand/sub-be',
            baseRef: 'HEAD',
            baseHead: 'abc123',
            state: 'merged',
            filesChanged: 2,
            insertions: 18,
            deletions: 4,
            canCleanMerge: true,
            mergeStrategy: 'squash',
            savepointRef: 'refs/tidehand/savepoints/subagent-merge__sub-be',
          },
          siblings: [{ subagentId: 'sub-fe', state: 'conflict', conflictFiles: ['src/app.ts'] }],
        };
      }
      return {};
    });

    const onAssist = vi.fn();
    view = renderWithProviders(() => (
      <SubagentWorktreeSummaryCard
        onRequestMergeAssist={onAssist}
        steps={[
          {
            id: 'subagent:sub-be',
            kind: 'child_run',
            name: 'run_subagent',
            label: 'Backend Worker',
            status: 'confirmed',
            startedAt: 1000,
            subagent: {
              subagentId: 'sub-be',
              batchId: 'batch-wt-ui',
              childRunId: 'run-be',
              role: 'Backend Worker',
              toolProfile: 'workspace_write',
              mode: 'sync',
              readOnly: false,
              worktreeBranch: 'tidehand/sub-be',
              worktreeState: 'ready_to_merge',
              worktreeFilesChanged: 2,
              worktreeInsertions: 18,
              worktreeDeletions: 4,
              worktreeCanCleanMerge: true,
            },
          },
          {
            id: 'subagent:sub-fe',
            kind: 'child_run',
            name: 'run_subagent',
            label: 'Frontend Worker',
            status: 'confirmed',
            startedAt: 1000,
            subagent: {
              subagentId: 'sub-fe',
              batchId: 'batch-wt-ui',
              childRunId: 'run-fe',
              role: 'Frontend Worker',
              toolProfile: 'workspace_write',
              mode: 'sync',
              readOnly: false,
              worktreeBranch: 'tidehand/sub-fe',
              worktreeState: 'conflict',
              worktreeFilesChanged: 1,
              worktreeInsertions: 6,
              worktreeDeletions: 2,
              worktreeCanCleanMerge: false,
              worktreeConflictCount: 1,
            },
          },
        ]}
      />
    ));
    await flushUi();

    expect(view.container.textContent).toContain('Backend Worker');
    expect(view.container.textContent).toContain('+18');
    expect(view.container.textContent).toContain('-4');
    expect(view.container.textContent).toContain('Frontend Worker');

    const diffBtn = Array.from(view.container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('View diff'),
    );
    expect(diffBtn).toBeTruthy();
    diffBtn?.click();
    await flushUi();
    await flushUi();
    expect(view.container.textContent).toContain('export const twoFa = true;');

    const mergeBtn = Array.from(view.container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Merge to current branch'),
    );
    expect(mergeBtn).toBeTruthy();
    mergeBtn?.click();
    await flushUi();
    await flushUi();
    expect(mergeCalls.some((c) => c.method === 'subagents.mergeWorktree')).toBe(true);
    expect(view.container.textContent).toContain('Merged');

    const resolveBtn = Array.from(view.container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Ask BOT to resolve merge'),
    );
    expect(resolveBtn).toBeTruthy();
    resolveBtn?.click();
    expect(onAssist).toHaveBeenCalledTimes(1);

    // Discard MUST require explicit two-step confirmation before calling `subagents.cleanupWorktree`.
    const discardBtn = Array.from(view.container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Discard',
    );
    expect(discardBtn).toBeTruthy();
    discardBtn?.click();
    await flushUi();
    expect(mergeCalls.some((c) => c.method === 'subagents.cleanupWorktree')).toBe(false);

    const confirmDiscardBtn = Array.from(view.container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Confirm discard'),
    );
    expect(confirmDiscardBtn).toBeTruthy();
    confirmDiscardBtn?.click();
    await flushUi();
    await flushUi();
    expect(mergeCalls.some((c) => c.method === 'subagents.cleanupWorktree')).toBe(true);
  });
});
