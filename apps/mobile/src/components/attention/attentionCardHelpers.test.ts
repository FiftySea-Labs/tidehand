import assert from 'node:assert/strict';
import test from 'node:test';
import type { AskUserQuestion } from '@tidehand/remote-protocol';
import { computeStructuredInputResult } from './attentionCardHelpers';

const baseParams = {
  isSecretHandoff: false,
  isMcpSetup: false,
  isAskUser: false,
  allowEmptyAnswer: false,
  askQuestions: [] as AskUserQuestion[],
  answerDraft: '',
  selectedOptions: [] as string[],
  askSingles: {} as Record<string, string>,
  askMultis: {} as Record<string, string[]>,
  askTexts: {} as Record<string, string>,
  askOthers: {} as Record<string, string>,
};

test('computeStructuredInputResult handles secret_handoff trimming and emptiness', () => {
  assert.deepEqual(computeStructuredInputResult({ ...baseParams, isSecretHandoff: true, answerDraft: '   ' }), {
    answer: '',
    canSubmit: false,
  });
  assert.deepEqual(computeStructuredInputResult({ ...baseParams, isSecretHandoff: true, answerDraft: '  sk-123  ' }), {
    answer: 'sk-123',
    canSubmit: true,
  });
});

test('computeStructuredInputResult handles mcp_setup JSON wrapping and allowEmptyAnswer', () => {
  assert.deepEqual(computeStructuredInputResult({ ...baseParams, isMcpSetup: true, answerDraft: '' }), {
    answer: JSON.stringify({ token: '' }),
    canSubmit: false,
  });
  assert.deepEqual(
    computeStructuredInputResult({ ...baseParams, isMcpSetup: true, allowEmptyAnswer: true, answerDraft: '' }),
    { answer: JSON.stringify({ token: '' }), canSubmit: true },
  );
  assert.deepEqual(computeStructuredInputResult({ ...baseParams, isMcpSetup: true, answerDraft: ' tok-9 ' }), {
    answer: JSON.stringify({ token: 'tok-9' }),
    canSubmit: true,
  });
});

test('computeStructuredInputResult validates ask_user single, multi, __other__, and text questions', () => {
  const questions: AskUserQuestion[] = [
    { id: 'env', question: 'Target env?', type: 'single_select', required: true, allowOther: true },
    { id: 'flags', question: 'Flags?', type: 'multi_select', required: true, allowOther: true },
    { id: 'note', question: 'Note?', type: 'text', required: false },
  ];

  // Missing required selections -> cannot submit
  const missing = computeStructuredInputResult({
    ...baseParams,
    isAskUser: true,
    askQuestions: questions,
    askSingles: { env: '__other__' },
    askOthers: { env: '   ' },
    askMultis: { flags: ['fast'] },
  });
  assert.equal(missing.canSubmit, false);

  // Valid with __other__ values for both single and multi select
  const valid = computeStructuredInputResult({
    ...baseParams,
    isAskUser: true,
    askQuestions: questions,
    askSingles: { env: '__other__' },
    askMultis: { flags: ['fast', '__other__'] },
    askOthers: { env: 'staging', flags: 'dry-run' },
    askTexts: { note: 'Ship soon' },
  });
  assert.equal(valid.canSubmit, true);
  assert.deepEqual(JSON.parse(valid.answer), {
    answers: {
      env: 'staging',
      flags: ['fast', 'dry-run'],
      note: 'Ship soon',
    },
  });
});

test('computeStructuredInputResult composes legacy selected options and freeform draft', () => {
  assert.deepEqual(
    computeStructuredInputResult({
      ...baseParams,
      selectedOptions: ['Option A', 'Option B'],
      answerDraft: '  extra context ',
    }),
    { answer: 'Option A, Option B\nextra context', canSubmit: true },
  );

  assert.deepEqual(
    computeStructuredInputResult({
      ...baseParams,
      allowEmptyAnswer: true,
    }),
    { answer: '', canSubmit: true },
  );
});
