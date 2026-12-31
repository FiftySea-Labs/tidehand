import assert from 'node:assert/strict';
import test from 'node:test';
import { createToolResultCache } from '../domains/tool-result-cache';
import { ContinuationCompactor } from './continuation-compactor';

test('compaction drops project memory without previews or page handles across all three protocols', () => {
  const calls: string[] = [];
  const make = () =>
    new ContinuationCompactor({
      triggerChars: 10,
      targetChars: 5,
      keepRecentTools: 0,
      spillToCache: (name) => {
        calls.push(name);
        return { resultId: 'page' };
      },
    });
  const text = 'private-topic'.repeat(300);
  const names = new Map([
    ['alias', 'tool_call'],
    ['direct', 'project_memory_read'],
    ['converted', 'run_shell'],
  ]);
  const chat = make();
  chat.protectMemoryCall('alias');
  const results = [
    chat.compactChatContinuation([{ role: 'tool', tool_call_id: 'alias', content: text }], names),
    make().compactResponsesContinuation([{ type: 'function_call_output', call_id: 'direct', output: text }], names),
    make().compactAnthropicContinuation(
      [
        {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'converted',
              content: JSON.stringify({ source: 'project_memory_read', content: text }),
            },
          ],
        },
      ],
      names,
    ),
  ];
  for (const r of results) {
    assert.equal(r.compactedCount, 1);
    assert.match(JSON.stringify(r.items), /project_memory_read/);
    assert.doesNotMatch(JSON.stringify(r.items), /private-topic|resultId|headPreview/);
  }
  assert.deepEqual(calls, []);
  make().compactChatContinuation(
    [{ role: 'tool', tool_call_id: 'plain', content: text }],
    new Map([['plain', 'read_file']]),
  );
  assert.deepEqual(calls, ['read_file']);
});

test('the generic paging cache refuses memory results even with an explicit spill flag', () => {
  const cache = createToolResultCache();
  const result = { source: 'project_memory_read', content: 'private'.repeat(5000) };
  assert.equal(cache.spillIfNeeded('run', 'run_shell', result, true), result);
  assert.throws(() => cache.cacheRawText('run', 'project_memory_read', result.content), {
    code: 'TOOL_RESULT_UNAVAILABLE',
  });
  assert.throws(() => cache.cacheRawText('run', 'tool_call', JSON.stringify(result)), {
    code: 'TOOL_RESULT_UNAVAILABLE',
  });
});
