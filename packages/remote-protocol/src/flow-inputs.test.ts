import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildInitialFlowInputValues,
  normalizeFlowInputFields,
  normalizeFlowInputPresets,
  parseStructuredFlowOutput,
  prepareFlowInputPayload,
} from './flow-inputs';

test('normalizeFlowInputFields handles canonical Desktop schema and legacy mobile keys', () => {
  const fields = normalizeFlowInputFields([
    { name: 'repo', type: 'directory', required: true, placeholder: '~/repo' },
    { name: 'notes', label: 'Notes', type: 'textarea', defaultValue: 'initial' },
    { name: 'tags', type: 'select', multiple: true, options: ['a', 'b', 'c'] },
    { name: 'config', type: 'json' },
    { name: 'screenshot', type: 'image', accept: 'image/*' },
    // Legacy mobile shape (`key` + `multiline`)
    { key: 'legacyBody', label: 'Body', type: 'multiline', required: false },
  ]);

  assert.equal(fields.length, 6);
  assert.equal(fields[0]?.name, 'repo');
  assert.equal(fields[0]?.key, 'repo');
  assert.equal(fields[0]?.label, 'repo');
  assert.equal(fields[0]?.type, 'directory');

  assert.equal(fields[1]?.type, 'textarea');
  assert.equal(fields[1]?.defaultValue, 'initial');

  assert.equal(fields[2]?.multiple, true);
  assert.deepEqual(fields[2]?.options, ['a', 'b', 'c']);

  assert.equal(fields[3]?.type, 'json');
  assert.equal(fields[4]?.type, 'image');

  assert.equal(fields[5]?.name, 'legacyBody');
  assert.equal(fields[5]?.type, 'textarea');
});

test('normalizeFlowInputPresets filters malformed entries and retains valid presets', () => {
  const presets = normalizeFlowInputPresets([
    { id: 'p1', name: 'Staging', values: { env: 'staging', limit: 20 } },
    { id: '', name: 'Broken', values: {} },
    { id: 'p2', name: 'Prod', values: 'not-an-object' },
  ]);
  assert.equal(presets.length, 1);
  assert.equal(presets[0]?.id, 'p1');
  assert.deepEqual(presets[0]?.values, { env: 'staging', limit: 20 });
});

test('buildInitialFlowInputValues seeds defaults across boolean, multi-select, and text fields', () => {
  const fields = normalizeFlowInputFields([
    { name: 'flag', type: 'boolean', defaultValue: true },
    { name: 'quiet', type: 'boolean' },
    { name: 'tags', type: 'select', multiple: true, options: ['x', 'y'] },
    { name: 'title', type: 'text', defaultValue: 'Weekly' },
  ]);
  const initial = buildInitialFlowInputValues(fields);
  assert.deepEqual(initial, {
    flag: true,
    quiet: false,
    tags: [],
    title: 'Weekly',
  });
});

test('prepareFlowInputPayload coerces numbers/json/multi-select and flags invalid values', () => {
  const fields = normalizeFlowInputFields([
    { name: 'count', type: 'number', required: true },
    { name: 'mode', type: 'select', required: true, options: ['fast', 'deep'] },
    { name: 'labels', type: 'select', multiple: true, required: true, options: ['ui', 'api'] },
    { name: 'meta', type: 'json', required: true },
    { name: 'doc', type: 'file', required: true },
    { name: 'flag', type: 'boolean' },
  ]);

  const invalid = prepareFlowInputPayload(fields, {
    count: 'abc',
    mode: 'invalid',
    labels: [],
    meta: '{bad json',
    doc: '',
  });
  assert.equal(invalid.errors.count, 'INVALID_NUMBER');
  assert.equal(invalid.errors.mode, 'INVALID_OPTION');
  assert.equal(invalid.errors.labels, 'REQUIRED');
  assert.equal(invalid.errors.meta, 'INVALID_JSON');
  assert.equal(invalid.errors.doc, 'REQUIRED');

  const valid = prepareFlowInputPayload(fields, {
    count: '42',
    mode: 'deep',
    labels: ['ui', 'api'],
    meta: '{"ok":true}',
    doc: 'att_123',
    flag: true,
  });
  assert.deepEqual(valid.errors, {});
  assert.deepEqual(valid.payload, {
    count: 42,
    mode: 'deep',
    labels: ['ui', 'api'],
    meta: { ok: true },
    doc: 'att_123',
    flag: true,
  });
});

test('parseStructuredFlowOutput extracts table and json payloads from fenced or raw text', () => {
  const tableOut = parseStructuredFlowOutput(
    '```json\n[{"service":"api","status":"ok"},{"service":"worker","status":"degraded"}]\n```',
    'table',
  );
  assert.equal(tableOut?.kind, 'table');
  if (tableOut?.kind === 'table') {
    assert.deepEqual(tableOut.columns, ['service', 'status']);
    assert.equal(tableOut.rows.length, 2);
  }

  const jsonOut = parseStructuredFlowOutput('{"passed":12,"failed":0}', 'json');
  assert.equal(jsonOut?.kind, 'json');
  if (jsonOut?.kind === 'json') {
    assert.deepEqual(jsonOut.value, { passed: 12, failed: 0 });
  }

  const markdownOut = parseStructuredFlowOutput('# Plain markdown report', 'markdown');
  assert.equal(markdownOut, null);
});
