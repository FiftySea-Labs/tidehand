import assert from 'node:assert/strict';
import test from 'node:test';
import type { FlowEdge, FlowGraphStep } from '../../shared/flow-graph';
import type { PreparedRun, PromptPart } from '../../shared/host';
import {
  buildCompactAttachmentManifest,
  buildSanitizedObjectCallAttachmentSummary,
  extractFallbackAttachmentsFromPrepared,
  extractReferencedTemplateFields,
  joinAttachmentSummaries,
  resolveFlowInputAttachments,
  resolveStepAttachmentPayload,
  type FlowPreparedAttachments,
} from './flow-dag-attachments';
import { createDagUsageAccumulator, extractUsageFromResult, mergeRunUsage, toStepUsageSummary } from './flow-dag-usage';

test('flow-dag-usage: extracts normalized/provider usage and preserves Anthropic tiered cache-write fields', () => {
  assert.equal(extractUsageFromResult(undefined), undefined);
  assert.equal(extractUsageFromResult({ usage: null as unknown as Record<string, unknown> }), undefined);

  const normalized = extractUsageFromResult({
    usage: {
      inputTokens: 120,
      outputTokens: 45,
      cacheReadTokens: 300,
      cacheWriteTokens: 200,
      cacheWrite5mTokens: 150,
      cacheWrite1hTokens: 50,
      reasoningTokens: 25,
      contextTokens: 620,
      totalTokens: 690,
      reportedCostUsd: 0.0042,
    },
  });
  assert.ok(normalized);
  assert.equal(normalized.inputTokens, 120);
  assert.equal(normalized.outputTokens, 45);
  assert.equal(normalized.cacheReadTokens, 300);
  assert.equal(normalized.cacheWriteTokens, 200);
  assert.equal(normalized.cacheWrite5mTokens, 150);
  assert.equal(normalized.cacheWrite1hTokens, 50);
  assert.equal(normalized.reasoningTokens, 25);
  assert.equal(normalized.contextTokens, 620);
  assert.equal(normalized.totalTokens, 690);
  assert.equal(normalized.reportedCostUsd, 0.0042);

  const openAi = extractUsageFromResult({
    usage: {
      prompt_tokens: 500,
      completion_tokens: 100,
      prompt_tokens_details: { cached_tokens: 200 },
    },
  });
  assert.ok(openAi);
  assert.equal(openAi.inputTokens, 300);
  assert.equal(openAi.cacheReadTokens, 200);
  assert.equal(openAi.outputTokens, 100);
  assert.equal(openAi.totalTokens, 600);
});

test('flow-dag-usage: mergeRunUsage sums tokens/cost, takes max contextTokens, and ORs incomplete', () => {
  const first = extractUsageFromResult({
    usage: {
      inputTokens: 400,
      outputTokens: 100,
      cacheReadTokens: 50,
      cacheWriteTokens: 20,
      cacheWrite5mTokens: 20,
      reasoningTokens: 10,
      contextTokens: 470,
      totalTokens: 580,
      reportedCostUsd: 0.001234,
    },
  });
  const second = extractUsageFromResult({
    usage: {
      inputTokens: 600,
      outputTokens: 250,
      cacheReadTokens: 150,
      cacheWriteTokens: 40,
      cacheWrite1hTokens: 40,
      reasoningTokens: 30,
      contextTokens: 790,
      totalTokens: 1070,
      reportedCostUsd: 0.002345,
      incomplete: true,
    },
  });

  const merged = mergeRunUsage(first, second);
  assert.ok(merged);
  assert.equal(merged.inputTokens, 1000);
  assert.equal(merged.outputTokens, 350);
  assert.equal(merged.cacheReadTokens, 200);
  assert.equal(merged.cachedTokens, 200);
  assert.equal(merged.cacheWriteTokens, 60);
  assert.equal(merged.cacheWrite5mTokens, 20);
  assert.equal(merged.cacheWrite1hTokens, 40);
  assert.equal(merged.reasoningTokens, 40);
  assert.equal(merged.contextTokens, 790, 'contextTokens must use peak max rather than sum');
  assert.equal(merged.totalTokens, 1650);
  assert.equal(merged.reportedCostUsd, 0.003579);
  assert.equal(merged.incomplete, true);

  // Mixing total-only usage with full-breakdown usage never undercounts totalTokens
  const totalOnly = mergeRunUsage(
    { totalTokens: 300, incomplete: true },
    { inputTokens: 100, outputTokens: 50, totalTokens: 150 },
  );
  assert.equal(totalOnly?.totalTokens, 450);

  const acc = createDagUsageAccumulator();
  acc.recordDirectModelCall(first);
  acc.recordDirectModelCall(undefined);
  acc.recordDirectModelCall(second);
  assert.equal(acc.getTotalModelCalls(), 3);
  assert.equal(acc.getRunUsage()?.totalTokens, 1650);
  assert.deepEqual(toStepUsageSummary(first)?.totalTokens, 580);
});

test('flow-dag-attachments: routes parts to entry and explicitly referenced nodes with accurate hasImages', () => {
  const imgPart: PromptPart = {
    type: 'image',
    attachmentId: 'att-img-1',
    path: '/tmp/flow-view/screenshot.png',
    mimeType: 'image/png',
    name: 'screenshot.png',
  };
  const filePart: PromptPart = {
    type: 'file',
    attachmentId: 'att-file-1',
    path: '/tmp/flow-view/notes.txt',
    mimeType: 'text/plain',
    name: 'notes.txt',
    inlineExcerpt: 'Line 1: Revenue up 12%',
  };

  const flowAttachments: FlowPreparedAttachments = {
    allParts: [imgPart, filePart],
    textSummary: joinAttachmentSummaries([
      'Attached files:\n- [Image] screenshot.png (image/png, 1024 bytes)',
      'Attached files:\n- [File: notes.txt]\n```\nLine 1: Revenue up 12%\n```',
    ]),
    hasImages: true,
    byField: {
      screenshot: {
        fieldName: 'screenshot',
        fieldType: 'image',
        attachmentIds: ['att-img-1'],
        parts: [imgPart],
        hasImages: true,
        textSummary: 'Attached files:\n- [Image] screenshot.png (image/png, 1024 bytes)',
      },
      notes: {
        fieldName: 'notes',
        fieldType: 'file',
        attachmentIds: ['att-file-1'],
        parts: [filePart],
        hasImages: false,
        textSummary: 'Attached files:\n- [File: notes.txt]\n```\nLine 1: Revenue up 12%\n```',
      },
    },
  };

  assert.deepEqual(
    [...extractReferencedTemplateFields('Inspect {{screenshot}} and {{input.notes}}')],
    ['screenshot', 'notes'],
  );
  assert.ok(flowAttachments.textSummary.startsWith('Attached files:\n'));
  assert.equal(flowAttachments.textSummary.split('Attached files:').length, 2, 'must not duplicate header');

  const entryStep: FlowGraphStep = {
    id: 's1',
    kind: 'instruction',
    instruction: 'Analyze the uploaded inputs',
    required: true,
  };
  const downstreamUnreferenced: FlowGraphStep = {
    id: 's2',
    kind: 'instruction',
    instruction: 'Summarize upstream analysis',
    required: true,
  };
  const downstreamReferenced: FlowGraphStep = {
    id: 's3',
    kind: 'instruction',
    instruction: 'Double-check chart in {{screenshot}}',
    required: true,
  };
  const conditionDefault: FlowGraphStep = {
    id: 'c1',
    kind: 'condition',
    instruction: 'Check if summary looks positive',
    conditionExpr: 'Does the summary show growth?',
    required: true,
  };
  const conditionReferencingImage: FlowGraphStep = {
    id: 'c2',
    kind: 'condition',
    instruction: 'Check {{screenshot}}',
    conditionExpr: 'Does {{screenshot}} show a red banner?',
    required: true,
  };
  const botStep: FlowGraphStep = {
    id: 'b1',
    kind: 'object_call',
    targetBotId: 'bot-1',
    instruction: 'Review {{notes}}',
    required: true,
  };
  const incoming: FlowEdge[] = [{ id: 'e1', from: 's1', to: 's2' }];

  // Entry node gets all parts + full textSummary + hasImages: true
  const pEntry = resolveStepAttachmentPayload({
    step: entryStep,
    forwardIncoming: [],
    flowAttachments,
    isSoloRun: false,
  });
  assert.equal(pEntry.parts.length, 2);
  assert.equal(pEntry.hasImages, true);
  assert.ok(pEntry.textSummary.includes('Line 1: Revenue up 12%'));

  // Downstream unreferenced node gets no binary parts, hasImages: false, lightweight textSummary
  const pDown = resolveStepAttachmentPayload({
    step: downstreamUnreferenced,
    forwardIncoming: incoming,
    flowAttachments,
    isSoloRun: false,
  });
  assert.equal(pDown.parts.length, 0);
  assert.equal(pDown.hasImages, false);
  assert.ok(pDown.textSummary.includes('screenshot.png'));

  // Downstream node explicitly referencing {{screenshot}} gets only the image part
  const pRef = resolveStepAttachmentPayload({
    step: downstreamReferenced,
    forwardIncoming: incoming,
    flowAttachments,
    isSoloRun: false,
  });
  assert.equal(pRef.parts.length, 1);
  assert.equal(pRef.parts[0]?.type, 'image');
  assert.equal(pRef.hasImages, true);

  // Condition node without attachment ref gets no parts, hasImages: false, compact manifest
  const pCond = resolveStepAttachmentPayload({
    step: conditionDefault,
    forwardIncoming: incoming,
    flowAttachments,
    isSoloRun: false,
  });
  assert.equal(pCond.parts.length, 0);
  assert.equal(pCond.hasImages, false);
  assert.equal(pCond.textSummary, buildCompactAttachmentManifest(flowAttachments));

  // Condition node explicitly referencing {{screenshot}} gets image part unless overridden by upstream typedAnswer
  const pCondImg = resolveStepAttachmentPayload({
    step: conditionReferencingImage,
    forwardIncoming: incoming,
    flowAttachments,
    isSoloRun: false,
  });
  assert.equal(pCondImg.parts.length, 1);
  assert.equal(pCondImg.hasImages, true);

  const pCondOverridden = resolveStepAttachmentPayload({
    step: conditionReferencingImage,
    forwardIncoming: incoming,
    flowAttachments,
    isSoloRun: false,
    upstreamTypedKeys: new Set(['screenshot']),
  });
  assert.equal(pCondOverridden.parts.length, 0);
  assert.equal(pCondOverridden.hasImages, false);

  // object_call receives path-sanitized summary with zero binary parts and no local path leakage
  const pBot = resolveStepAttachmentPayload({
    step: botStep,
    forwardIncoming: incoming,
    flowAttachments,
    isSoloRun: false,
  });
  assert.equal(pBot.parts.length, 0);
  assert.equal(pBot.hasImages, false);
  assert.ok(pBot.textSummary.includes('notes.txt'));
  assert.ok(!pBot.textSummary.includes('/tmp/flow-view/'));
  assert.ok(!buildSanitizedObjectCallAttachmentSummary(flowAttachments).includes('/tmp/flow-view/'));

  // Fallback extraction when prepared.metadata.flowAttachments is absent
  const legacyPrepared: PreparedRun = {
    sessionMode: 'new_ephemeral',
    messages: [
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'hi', parts: [{ type: 'text', text: 'hi' }, imgPart] },
    ],
    metadata: { hasImages: true },
  };
  const fallback = extractFallbackAttachmentsFromPrepared(legacyPrepared);
  assert.ok(fallback);
  assert.equal(fallback.allParts.length, 1);
  assert.equal(fallback.hasImages, true);

  // Prototype property names in templates must never collide with byField lookups
  const protoStep: FlowGraphStep = {
    id: 'proto',
    kind: 'instruction',
    instruction: 'Check {{constructor}} and {{toString}}',
    required: true,
  };
  const protoPayload = resolveStepAttachmentPayload({
    step: protoStep,
    forwardIncoming: incoming,
    flowAttachments,
    isSoloRun: false,
  });
  assert.equal(protoPayload.parts.length, 0);
  assert.equal(protoPayload.hasImages, false);
  assert.equal(buildSanitizedObjectCallAttachmentSummary(flowAttachments, new Set(['constructor', 'toString'])), '');

  // Cross-field and intra-field duplicate attachmentIds are deduplicated cleanly
  const filePathCalls: string[][] = [];
  const fakeAttachments = {
    resolveForPrompt: (_owner: unknown, ids: string[]) => {
      const parts: PromptPart[] = ids.map((id) =>
        id === 'att-img-1'
          ? imgPart
          : {
              type: 'file',
              attachmentId: id,
              path: `/tmp/${id}.txt`,
              mimeType: 'text/plain',
              name: `${id}.txt`,
            },
      );
      return {
        parts,
        hasImages: parts.some((p) => p.type === 'image'),
        textSummary: `Attached files:\n${ids.map((id) => `- [Item] ${id}`).join('\n')}`,
      };
    },
    resolveFilePaths: (_owner: unknown, ids: string[]) => {
      filePathCalls.push(ids);
      return ids.map((id) => `/tmp/${id}`);
    },
  };

  const deduped = resolveFlowInputAttachments({
    flowId: 'flow-dup',
    inputFields: [
      { name: 'primary', type: 'image' },
      { name: 'secondary', type: 'image' },
    ],
    input: {
      primary: ['att-img-1', 'att-img-1'],
      secondary: ['att-img-1', 'att-file-2'],
    },
    attachments: fakeAttachments as never,
  });
  assert.equal(deduped.parts.length, 2, 'allParts must deduplicate repeated attachmentIds across fields');
  assert.equal(deduped.hasImages, true);
  assert.deepEqual(filePathCalls, [['att-img-1', 'att-file-2']]);
  assert.equal(deduped.textSummary.split('att-img-1').length, 2, 'textSummary must not duplicate att-img-1');
  assert.ok(deduped.textSummary.includes('att-file-2'));
  assert.equal(deduped.flowAttachments?.byField.primary?.parts.length, 1);
  assert.equal(deduped.flowAttachments?.byField.secondary?.parts.length, 2);
});
