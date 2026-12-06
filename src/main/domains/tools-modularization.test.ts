import assert from 'node:assert/strict';
import test from 'node:test';
import { buildRedactedInputPreview, buildRedactedOutputPreview, MCP_PROGRESSIVE_DISCOVERY_THRESHOLD } from './tools';
import {
  CREATE_FLOW_SPEC,
  crossTools,
  INVOKE_BOT_SPEC,
  INVOKE_FLOW_SPEC,
  MAX_WRITE_INPUT_CHARS,
  toolCallInputSchema,
  workspaceReadTools,
  workspaceWriteTools,
} from './tools/types';

test('tools/types exports static specs, tool sets, and re-exported thresholds cleanly', () => {
  assert.equal(MCP_PROGRESSIVE_DISCOVERY_THRESHOLD, 12);
  assert.equal(MAX_WRITE_INPUT_CHARS, 2_100_000);
  assert.equal(typeof buildRedactedInputPreview, 'function');
  assert.equal(typeof buildRedactedOutputPreview, 'function');

  assert.equal(CREATE_FLOW_SPEC.name, 'create_flow');
  assert.equal(INVOKE_FLOW_SPEC.name, 'invoke_flow');
  assert.equal(INVOKE_BOT_SPEC.name, 'invoke_bot');
  assert.equal(crossTools.has('delegate_to_bot'), true);
  assert.equal(workspaceReadTools.has('read_file'), true);
  assert.equal(workspaceWriteTools.has('write_file'), true);
  assert.equal(typeof toolCallInputSchema, 'object');
});
