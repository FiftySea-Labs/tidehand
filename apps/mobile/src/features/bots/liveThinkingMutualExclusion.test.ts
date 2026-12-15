import assert from 'node:assert/strict';
import test from 'node:test';
import {
  countNonEmptyStepNotes,
  getLatestStepNoteText,
  hasVisibleRunActivity,
  shouldShowStreamingWait,
} from '@tidehand/composer-kit';
import { extractLatestThinkingSnippet } from '@tidehand/i18n';

test('mobile 1:1 and group chat live turn mutual exclusion handles GPT stepNotes-only and whitespace-only streams', () => {
  // GPT/Codex native tool archived pre-tool narration into stepNotes while reasoning & steps are empty.
  const gptStepNotes = [{ id: 'n1', text: '先检查工作区配置。', createdAt: 1000, afterStepCount: 0 }];
  const hasActivity = hasVisibleRunActivity({
    reasoning: '',
    steps: [],
    stepNotes: gptStepNotes,
  });
  const showWait = shouldShowStreamingWait({
    streaming: true,
    runStatus: 'running',
    hasVisibleBodyText: false,
    hasBlockingUiBlock: false,
    hasInlineAttentions: false,
    reasoning: '',
    steps: [],
    stepNotes: gptStepNotes,
  });

  assert.equal(hasActivity, true);
  assert.equal(showWait, false);
  assert.equal(extractLatestThinkingSnippet(getLatestStepNoteText(gptStepNotes)), '先检查工作区配置。');

  // Whitespace-only reasoning + whitespace-only body prefix must not drop to 0 indicators.
  const blankStepNotes = [{ id: 'n-blank', text: '   ', createdAt: 1000, afterStepCount: 0 }];
  const blankActivity = hasVisibleRunActivity({
    reasoning: '   \n\t ',
    steps: [],
    stepNotes: blankStepNotes,
  });
  const blankShowWait = shouldShowStreamingWait({
    streaming: true,
    runStatus: 'running',
    hasVisibleBodyText: Boolean('  \n\n '.trim()),
    hasBlockingUiBlock: false,
    hasInlineAttentions: false,
    reasoning: '   \n\t ',
    steps: [],
    stepNotes: blankStepNotes,
  });

  assert.equal(blankActivity, false);
  assert.equal(blankShowWait, true);
  assert.equal(countNonEmptyStepNotes(gptStepNotes), 1);

  // Mobile RunDetail inner panel gate must stay visible for stepNotes-only GPT runs even when stepsWithIo is empty.
  assert.equal(
    hasVisibleRunActivity({
      reasoning: '',
      steps: [],
      stepNotes: gptStepNotes,
    }),
    true,
  );
  // Group chat waiting_input / waiting_approval suppresses StreamingIndicator.
  assert.equal(
    shouldShowStreamingWait({
      streaming: true,
      runStatus: 'waiting_input',
      hasVisibleBodyText: false,
      hasBlockingUiBlock: false,
    }),
    false,
  );
});
