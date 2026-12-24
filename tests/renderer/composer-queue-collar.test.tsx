import { afterEach, describe, expect, it } from 'vitest';
import type { Run } from '../../src/shared/host';
import { activeRunStatuses } from '../../src/renderer/app/host';
import { ComposerQueueCollar } from '../../src/renderer/features/bots/composer/ComposerQueueCollar';
import { isUserQueuedMessageRun, selectActiveSessionRun } from '../../src/renderer/features/bots/queued-run-utils';
import { FlowRunList } from '../../src/renderer/features/flows/FlowRunList';
import { flushUi, renderWithProviders, type RenderedView } from './render-helper';

function makeQueuedRun(overrides: Partial<Run> = {}): Run {
  return {
    id: 'run-paused-1',
    status: 'queued',
    lastSeq: 1,
    createdAt: Date.now() - 10_000,
    text: '',
    restorePaused: true,
    restorePauseReason: 'stale',
    request: {
      requestId: 'req-paused-1',
      trigger: 'bot_message',
      executor: { kind: 'bot', id: 'bot-1' },
      target: { sessionId: 'sess-1' },
      input: { text: 'Resume this queued turn' },
    },
    ...overrides,
  };
}

describe('restorePaused queued runs in BotPage/SecondarySessionPane, ComposerQueueCollar, and FlowRunList', () => {
  let view: RenderedView | undefined;

  afterEach(() => {
    view?.unmount();
    view = undefined;
  });

  it('never selects a restorePaused queued run as activeRun and renders Resume & Cancel controls in ComposerQueueCollar', async () => {
    const pausedRun = makeQueuedRun();
    const sessionRuns = [pausedRun];

    const activeRun = selectActiveSessionRun(sessionRuns, activeRunStatuses);
    expect(activeRun).toBeUndefined();

    const queuedRuns = sessionRuns.filter((r) => isUserQueuedMessageRun(r) && r.id !== activeRun?.id);
    expect(queuedRuns.map((r) => r.id)).toEqual(['run-paused-1']);

    // Non-paused queued run or running run is still selected as activeRun normally.
    const normalQueued = makeQueuedRun({ id: 'run-normal-q', restorePaused: undefined });
    expect(selectActiveSessionRun([pausedRun, normalQueued], activeRunStatuses)?.id).toBe('run-normal-q');
    const runningRun = makeQueuedRun({ id: 'run-live', status: 'running', restorePaused: undefined });
    expect(selectActiveSessionRun([pausedRun, runningRun], activeRunStatuses)?.id).toBe('run-live');

    const resumedIds: string[] = [];
    const cancelledIds: string[] = [];

    view = renderWithProviders(
      () => (
        <ComposerQueueCollar
          botId="bot-1"
          sessionId="sess-1"
          queuedRuns={queuedRuns}
          inProgress={Boolean(activeRun)}
          nativeSteer={false}
          onStartEdit={() => {}}
        />
      ),
      {
        handlers: {
          'runs.resumePausedQueue': (input) => {
            resumedIds.push(String(input?.runId ?? ''));
            return { ...pausedRun, restorePaused: undefined };
          },
          'runs.cancel': (input) => {
            cancelledIds.push(String(input?.runId ?? ''));
            return { ...pausedRun, status: 'cancelled' };
          },
        },
      },
    );

    await flushUi(3);

    expect(view.container.textContent).toContain('Resume this queued turn');
    expect(view.container.querySelector('.is-restore-paused')).toBeTruthy();

    const resumeBtn = view.container.querySelector<HTMLButtonElement>('button[aria-label="Resume queued message"]');
    expect(resumeBtn).toBeTruthy();
    resumeBtn!.click();
    await flushUi(3);
    expect(resumedIds).toEqual(['run-paused-1']);

    const cancelBtn = view.container.querySelector<HTMLButtonElement>('button[title="Cancel"]');
    expect(cancelBtn).toBeTruthy();
    cancelBtn!.click();
    await flushUi(3);
    expect(cancelledIds).toEqual(['run-paused-1']);
  });

  it('supports per-item Pause/Resume and multi-item Merge in ComposerQueueCollar', async () => {
    const q1 = makeQueuedRun({ id: 'run-q-1', restorePaused: undefined });
    const q2 = makeQueuedRun({
      id: 'run-q-2',
      restorePaused: undefined,
      request: {
        ...q1.request,
        requestId: 'req-q-2',
        input: { text: 'Second queued turn' },
      },
    });
    const pausedIds: string[] = [];
    const mergedPayloads: Array<{ botId?: string; sessionId?: string; runIds?: string[] }> = [];

    view = renderWithProviders(
      () => (
        <ComposerQueueCollar
          botId="bot-1"
          sessionId="sess-1"
          queuedRuns={[q1, q2]}
          inProgress={true}
          nativeSteer={false}
          onStartEdit={() => {}}
        />
      ),
      {
        handlers: {
          'runs.queue.pause': (input) => {
            pausedIds.push(String(input?.runId ?? ''));
            return { ...q1, userPaused: true };
          },
          'runs.queue.merge': (input) => {
            mergedPayloads.push(input as { botId?: string; sessionId?: string; runIds?: string[] });
            return { run: q1, mergedRunIds: ['run-q-2'] };
          },
        },
      },
    );
    await flushUi(3);

    const pauseBtn = view.container.querySelector<HTMLButtonElement>('button[aria-label="Pause queued message"]');
    expect(pauseBtn).toBeTruthy();
    pauseBtn!.click();
    await flushUi(3);
    expect(pausedIds).toEqual(['run-q-1']);

    const mergeBtn = view.container.querySelector<HTMLButtonElement>('button.queue-merge-trigger');
    expect(mergeBtn).toBeTruthy();
    mergeBtn!.click();
    await flushUi(3);
    expect(mergedPayloads).toEqual([{ botId: 'bot-1', sessionId: 'sess-1', runIds: ['run-q-1', 'run-q-2'] }]);
  });

  it('renders Resume and Cancel buttons for restorePaused queued runs in FlowRunList', async () => {
    const pausedFlowRun = makeQueuedRun({
      id: 'flow-run-paused-1',
      request: {
        requestId: 'req-flow-paused-1',
        trigger: 'flow_manual',
        executor: { kind: 'flow', id: 'flow-1' },
        target: { flowId: 'flow-1' },
        input: {},
      },
    });
    const resumed: string[] = [];
    const cancelled: string[] = [];

    view = renderWithProviders(() => (
      <FlowRunList
        flowId="flow-1"
        runs={[pausedFlowRun]}
        onResumeQueued={(id) => resumed.push(id)}
        onCancelQueued={(id) => cancelled.push(id)}
      />
    ));

    await flushUi(3);

    const buttons = Array.from(view.container.querySelectorAll<HTMLButtonElement>('.flow-queue-actions button'));
    const resumeBtn = buttons.find((b) => b.textContent?.trim() === 'Resume');
    const cancelBtn = buttons.find((b) => b.textContent?.includes('Cancel'));
    expect(resumeBtn).toBeTruthy();
    expect(cancelBtn).toBeTruthy();

    resumeBtn!.click();
    cancelBtn!.click();
    expect(resumed).toEqual(['flow-run-paused-1']);
    expect(cancelled).toEqual(['flow-run-paused-1']);
  });
});
