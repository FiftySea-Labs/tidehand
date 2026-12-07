import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeToolCallInput } from './tool-call-args';

test('normalizeToolCallInput parses stringified JSON object arguments while keeping string "null" untouched', () => {
  assert.deepEqual(normalizeToolCallInput({ name: 'mcp_search', arguments: '{"a":1,"b":"ok"}' }), {
    name: 'mcp_search',
    arguments: { a: 1, b: 'ok' },
  });

  assert.deepEqual(normalizeToolCallInput({ name: 'mcp_search', arguments: '  { "limit": 5 }  ' }), {
    name: 'mcp_search',
    arguments: { limit: 5 },
  });

  // String "null", arrays, and malformed JSON must stay untouched so schema validation rejects them.
  assert.deepEqual(normalizeToolCallInput({ name: 'mcp_search', arguments: 'null' }), {
    name: 'mcp_search',
    arguments: 'null',
  });
  assert.deepEqual(normalizeToolCallInput({ name: 'mcp_search', arguments: '[1,2,3]' }), {
    name: 'mcp_search',
    arguments: '[1,2,3]',
  });
  assert.deepEqual(normalizeToolCallInput({ name: 'mcp_search', arguments: '{not-valid-json' }), {
    name: 'mcp_search',
    arguments: '{not-valid-json',
  });

  // Existing behaviors: literal null -> {}, `input` alias, and top-level flattened args.
  assert.deepEqual(normalizeToolCallInput({ name: 'mcp_search', arguments: null }), {
    name: 'mcp_search',
    arguments: {},
  });
  assert.deepEqual(normalizeToolCallInput({ name: 'mcp_search', input: { q: 'docs' } }), {
    name: 'mcp_search',
    arguments: { q: 'docs' },
  });
  assert.deepEqual(normalizeToolCallInput({ name: 'mcp_search', query: 'hello', topK: 3 }), {
    name: 'mcp_search',
    arguments: { query: 'hello', topK: 3 },
  });
});
