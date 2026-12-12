import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import {
  nextStepsOverrideOnToggle,
  resolveStepsOpenState,
  type StepsDisclosureOverride,
  shouldResetRunDisclosure,
} from '../src/renderer/shared/execution/steps-disclosure.ts';

type SolidBrowserApi = {
  createRoot: <T>(fn: (dispose: () => void) => T) => T;
  createSignal: <T>(value: T) => [() => T, (v: T | ((prev: T) => T)) => T];
  createMemo: <T>(fn: () => T) => () => T;
  createEffect: <T>(compute: () => T, effect: (value: T, prev: T | undefined) => undefined | (() => void)) => void;
  flush: () => void;
};

async function loadSolidBrowser(): Promise<SolidBrowserApi> {
  return (await import('../node_modules/solid-js/dist/solid.js')) as unknown as SolidBrowserApi;
}

test('steps disclosure helpers honor manual collapse/expand overrides and run-switch resets', () => {
  assert.equal(resolveStepsOpenState({ userOverride: 'auto', isLiveThinking: true }), false);
  assert.equal(resolveStepsOpenState({ userOverride: 'auto', isLiveThinking: false }), false);
  assert.equal(resolveStepsOpenState({ userOverride: 'collapsed', isLiveThinking: true }), false);
  assert.equal(resolveStepsOpenState({ userOverride: 'expanded', isLiveThinking: false }), true);

  assert.equal(nextStepsOverrideOnToggle(true), 'collapsed');
  assert.equal(nextStepsOverrideOnToggle(false), 'expanded');

  assert.equal(shouldResetRunDisclosure(undefined, 'run-1'), false);
  assert.equal(shouldResetRunDisclosure('run-1', 'run-1'), false);
  assert.equal(shouldResetRunDisclosure('run-1', 'run-2'), true);
  assert.equal(shouldResetRunDisclosure('run-1', undefined), true);
});

test('memoized runId effect preserves user collapse and scroll pause across streaming run updates', async () => {
  const { createRoot, createSignal, createMemo, createEffect, flush } = await loadSolidBrowser();

  createRoot((dispose) => {
    const [run, setRun] = createSignal<{ id: string; reasoning: string; steps: number } | undefined>({
      id: 'run-live-1',
      reasoning: 'Initial thought',
      steps: 1,
    });
    const [active, setActive] = createSignal(true);
    const [hasFinalText, setHasFinalText] = createSignal(false);
    const [userOverride, setUserOverride] = createSignal<StepsDisclosureOverride>('auto');
    const [pinnedToBottom, setPinnedToBottom] = createSignal(true);

    const isLiveThinking = () => active() && (run()?.reasoning.trim().length ?? 0) > 0 && !hasFinalText();
    const open = createMemo(() =>
      resolveStepsOpenState({
        userOverride: userOverride(),
        isLiveThinking: isLiveThinking(),
      }),
    );

    const runId = createMemo(() => run()?.id);
    let prevRunId: string | undefined = run()?.id;
    let resetCount = 0;

    createEffect(runId, (id) => {
      if (id === prevRunId) return;
      const shouldReset = shouldResetRunDisclosure(prevRunId, id);
      prevRunId = id;
      if (!shouldReset) return;
      resetCount += 1;
      setUserOverride('auto');
      setPinnedToBottom(true);
    });

    flush();
    assert.equal(open(), false, 'live thinking stays collapsed by default (inline single-line ticker)');
    assert.equal(resetCount, 0);

    // User manually expands, scrolls up to pause auto-follow, then collapses while streaming.
    setUserOverride(nextStepsOverrideOnToggle(open()));
    flush();
    assert.equal(open(), true, 'clicking toggle expands active thinking panel');
    setPinnedToBottom(false);
    setUserOverride(nextStepsOverrideOnToggle(open()));
    flush();
    assert.equal(open(), false, 'clicking toggle collapses active thinking panel');

    // Simulate 17 consecutive live streaming updates (new run object each time, same run.id).
    for (let step = 2; step <= 18; step += 1) {
      setRun({
        id: 'run-live-1',
        reasoning: `Thought chunk ${step}`,
        steps: step,
      });
      flush();
      assert.equal(userOverride(), 'collapsed', `update ${step} must not reset userOverride`);
      assert.equal(open(), false, `update ${step} must keep panel collapsed`);
      assert.equal(pinnedToBottom(), false, `update ${step} must not reset scroll-up pause`);
    }
    assert.equal(resetCount, 0);

    // User re-expands manually and pins open even after final answer text begins streaming.
    setUserOverride(nextStepsOverrideOnToggle(open()));
    flush();
    assert.equal(open(), true);
    setHasFinalText(true);
    setRun({ id: 'run-live-1', reasoning: 'Final reasoning', steps: 18 });
    flush();
    assert.equal(open(), true, 'manually pinned panel stays open when answer prose starts');

    // User collapses again after pinning open.
    setUserOverride(nextStepsOverrideOnToggle(open()));
    flush();
    assert.equal(open(), false);

    // Switching to a fresh queued run resets disclosure state back to auto.
    setHasFinalText(false);
    setActive(true);
    setRun({ id: 'run-live-2', reasoning: 'Next turn thought', steps: 1 });
    flush();
    assert.equal(resetCount, 1);
    assert.equal(userOverride(), 'auto');
    assert.equal(pinnedToBottom(), true);
    assert.equal(open(), false);

    dispose();
  });
});

test('Collapse transition effect only triggers on real open flips and cancels stale animation frames', async () => {
  const { createRoot, createSignal, createMemo, createEffect, flush } = await loadSolidBrowser();

  const frames = new Map<number, () => void>();
  let nextFrameId = 1;
  let cancelledFrames = 0;

  const scheduleFrame = (cb: () => void) => {
    const id = nextFrameId++;
    frames.set(id, cb);
    return id;
  };
  const cancelFrame = (id: number) => {
    if (frames.delete(id)) cancelledFrames += 1;
  };

  createRoot((dispose) => {
    const [reasoning, setReasoning] = createSignal('Step 1');
    const [manualOpen, setManualOpen] = createSignal(false);
    const propsOpen = () => (reasoning().length > 0 ? manualOpen() : false);

    const isOpen = createMemo(() => Boolean(propsOpen()));
    const [mounted, setMounted] = createSignal(isOpen());
    const [expanded, setExpanded] = createSignal(isOpen());
    let prevOpen = isOpen();
    let frameId: number | undefined;
    let effectRuns = 0;

    createEffect(isOpen, (open) => {
      if (open === prevOpen) return;
      prevOpen = open;
      effectRuns += 1;
      if (frameId !== undefined) {
        cancelFrame(frameId);
        frameId = undefined;
      }
      if (open) {
        setMounted(true);
        frameId = scheduleFrame(() => {
          frameId = undefined;
          setExpanded(true);
        });
        return () => {
          if (frameId !== undefined) {
            cancelFrame(frameId);
            frameId = undefined;
          }
        };
      }
      setExpanded(false);
      return undefined;
    });

    flush();
    assert.equal(effectRuns, 0);
    assert.equal(mounted(), false);
    assert.equal(expanded(), false);

    // Streaming updates without flipping open must not re-run Collapse effect.
    setReasoning('Step 1 -> Step 2');
    flush();
    setReasoning('Step 1 -> Step 2 -> Step 3');
    flush();
    assert.equal(effectRuns, 0);

    // Rapid open -> close before animation frame runs must cancel the stale frame.
    setManualOpen(true);
    flush();
    assert.equal(effectRuns, 1);
    assert.equal(mounted(), true);
    assert.equal(frames.size, 1);

    setManualOpen(false);
    flush();
    assert.equal(effectRuns, 2);
    assert.equal(cancelledFrames, 1, 'stale rAF from open run must be cancelled immediately');
    assert.equal(frames.size, 0);
    assert.equal(expanded(), false);

    dispose();
  });
});

test('desktop execution panels memoize runId/open guards and avoid onCleanup inside createEffect bodies', () => {
  const runScopedFiles = [
    'src/renderer/shared/execution/MessageSteps.tsx',
    'src/renderer/shared/execution/ChatTurnErrorCard.tsx',
    'src/renderer/shared/execution/run-detail/RunDetailCanvas.tsx',
    'src/renderer/shared/execution/run-detail/RunExecutionTimeline.tsx',
  ];

  for (const rel of runScopedFiles) {
    const src = readFileSync(join(process.cwd(), rel), 'utf8');
    assert.doesNotMatch(
      src,
      /createEffect\(\s*\(\)\s*=>\s*props\.run\??\.id\s*,/,
      `${rel} must memoize runId instead of passing () => props.run?.id directly to createEffect`,
    );
    assert.match(src, /const runId = createMemo\(\(\) => props\.run\??\.id\)/, `${rel} must memoize runId`);
  }

  const collapseSrc = readFileSync(join(process.cwd(), 'src/renderer/ui/Collapse.tsx'), 'utf8');
  assert.match(collapseSrc, /const isOpen = createMemo\(\(\) => Boolean\(props\.open\)\)/);
  assert.doesNotMatch(collapseSrc, /onCleanup\(\(\) => cancelAnimationFrame/);
  assert.match(collapseSrc, /return \(\) => clearFrame\(\);/);
});
