import assert from 'node:assert/strict';
import test from 'node:test';
import {
  countNonEmptyStepNotes,
  getLatestStepNoteText,
  hasNonEmptyStepNotes,
  hasVisibleRunActivity,
  isRunWaitingForUser,
  shouldShowStreamingWait,
} from './live-turn-indicator';

test('hasNonEmptyStepNotes, countNonEmptyStepNotes, and getLatestStepNoteText ignore whitespace-only notes', () => {
  assert.equal(hasNonEmptyStepNotes(undefined), false);
  assert.equal(countNonEmptyStepNotes(undefined), 0);
  assert.equal(hasNonEmptyStepNotes([]), false);
  assert.equal(countNonEmptyStepNotes([{ text: '   \n\t ' }, { text: '' }]), 0);
  assert.equal(hasNonEmptyStepNotes([{ text: '   \n\t ' }, { text: '' }]), false);
  assert.equal(getLatestStepNoteText([{ text: '   ' }]), '');

  const notes = [{ text: 'First step note.' }, { text: '  Latest note before tool.  ' }, { text: '   ' }];
  assert.equal(hasNonEmptyStepNotes(notes), true);
  assert.equal(countNonEmptyStepNotes(notes), 2);
  assert.equal(getLatestStepNoteText(notes), 'Latest note before tool.');
});

test('hasVisibleRunActivity matches reasoning, steps, non-empty stepNotes, and declaredSteps', () => {
  assert.equal(hasVisibleRunActivity({}), false);
  assert.equal(hasVisibleRunActivity({ reasoning: '   \n  ', steps: [], stepNotes: [{ text: '  ' }] }), false);
  assert.equal(hasVisibleRunActivity({ reasoning: 'Analyzing repository layout' }), true);
  assert.equal(hasVisibleRunActivity({ steps: [{ id: 's1' }] }), true);
  assert.equal(hasVisibleRunActivity({ stepNotes: [{ text: 'Checking project files.' }] }), true);
  assert.equal(hasVisibleRunActivity({ declaredSteps: [{ id: 'd1' }] }), true);
});

test('shouldShowStreamingWait is strictly mutually exclusive with run activity (GPT/Codex stepNotes regression)', () => {
  // Stage 1: Preparing / waiting for first token with no trace -> body indicator shows once.
  assert.equal(
    shouldShowStreamingWait({
      streaming: true,
      runStatus: 'running',
      hasVisibleBodyText: false,
      hasBlockingUiBlock: false,
      reasoning: '',
      steps: [],
      stepNotes: [],
    }),
    true,
  );

  // Stage 2a: GPT/Codex native tool archived pre-tool narration into stepNotes while steps & reasoning are empty ->
  // MessageSteps / RunActivityPanel owns the single thinking indicator, so body wait MUST be hidden.
  const gptStepNotesOnly = {
    streaming: true,
    runStatus: 'running',
    hasVisibleBodyText: false,
    hasBlockingUiBlock: false,
    reasoning: '',
    steps: [],
    stepNotes: [{ text: '我先查看一下项目结构。' }],
  };
  assert.equal(hasVisibleRunActivity(gptStepNotesOnly), true);
  assert.equal(shouldShowStreamingWait(gptStepNotesOnly), false);

  // Stage 2b: Whitespace-only reasoning & stepNotes must NOT suppress body wait (prevents 0-indicator blank row).
  const whitespaceOnlyTrace = {
    streaming: true,
    runStatus: 'running',
    hasVisibleBodyText: false,
    hasBlockingUiBlock: false,
    reasoning: '   \n ',
    steps: [],
    stepNotes: [{ text: '  ' }],
  };
  assert.equal(hasVisibleRunActivity(whitespaceOnlyTrace), false);
  assert.equal(shouldShowStreamingWait(whitespaceOnlyTrace), true);

  // Stage 2c: Reasoning present -> body wait hidden.
  assert.equal(
    shouldShowStreamingWait({
      streaming: true,
      runStatus: 'running',
      reasoning: 'Planning the fix',
    }),
    false,
  );

  // Stage 2d: Steps present -> body wait hidden.
  assert.equal(
    shouldShowStreamingWait({
      streaming: true,
      runStatus: 'running',
      steps: [{ id: 'step-1' }],
    }),
    false,
  );

  // Stage 3: Waiting for approval or user input -> body wait hidden.
  assert.equal(isRunWaitingForUser('waiting_approval'), true);
  assert.equal(isRunWaitingForUser('waiting_input'), true);
  assert.equal(isRunWaitingForUser('running'), false);
  assert.equal(shouldShowStreamingWait({ streaming: true, runStatus: 'waiting_approval' }), false);
  assert.equal(shouldShowStreamingWait({ streaming: true, runStatus: 'waiting_input' }), false);
  assert.equal(shouldShowStreamingWait({ streaming: true, runStatus: 'running', hasInlineAttentions: true }), false);

  // Stage 4: Streaming body text or blocking UI block -> body wait hidden.
  assert.equal(shouldShowStreamingWait({ streaming: true, runStatus: 'running', hasVisibleBodyText: true }), false);
  assert.equal(shouldShowStreamingWait({ streaming: true, runStatus: 'running', hasBlockingUiBlock: true }), false);

  // Stage 5: Settled turn -> body wait hidden.
  assert.equal(shouldShowStreamingWait({ streaming: false, runStatus: 'succeeded' }), false);
});

test('invariant: active non-waiting turns without body text or blocking UI blocks always show exactly 1 indicator', () => {
  const reasoningVariants = [undefined, '', '  \n ', 'Checking files'];
  const stepsVariants = [undefined, [], [{ id: 's1' }]];
  const stepNotesVariants = [undefined, [], [{ text: ' ' }], [{ text: 'Archived note' }]];
  const declaredStepsVariants = [undefined, [], [{ id: 'd1' }]];

  for (const reasoning of reasoningVariants) {
    for (const steps of stepsVariants) {
      for (const stepNotes of stepNotesVariants) {
        for (const declaredSteps of declaredStepsVariants) {
          const railVisible = hasVisibleRunActivity({ reasoning, steps, stepNotes, declaredSteps });
          const bodyWaitVisible = shouldShowStreamingWait({
            streaming: true,
            runStatus: 'running',
            hasVisibleBodyText: false,
            hasBlockingUiBlock: false,
            reasoning,
            steps,
            stepNotes,
            declaredSteps,
          });
          const total = Number(railVisible) + Number(bodyWaitVisible);
          assert.equal(
            total,
            1,
            `Expected exactly 1 indicator for reasoning=${JSON.stringify(reasoning)}, steps=${steps?.length ?? 0}, stepNotes=${JSON.stringify(stepNotes)}, declaredSteps=${declaredSteps?.length ?? 0}`,
          );
        }
      }
    }
  }
});
