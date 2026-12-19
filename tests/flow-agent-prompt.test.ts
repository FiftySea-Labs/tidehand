import assert from 'node:assert/strict';
import test from 'node:test';
import { FLOW_AGENT_EXAMPLE, FLOW_AGENT_PROMPT } from '../src/renderer/features/flows/flow-agent-prompt';
import { validateFlowDefinition } from '../src/main/domains/flows/schema';
import { ALLOWED_DEFINITION_KEYS } from '../src/main/domains/flows/types';

test('Flow agent prompt: embedded example passes the strict importer schema', () => {
  const flow = JSON.parse(JSON.stringify(FLOW_AGENT_EXAMPLE.flow)) as Record<string, unknown>;
  const validated = validateFlowDefinition({ ...flow, paused: true }, { strictKeys: true });
  assert.equal(validated.steps.length, 4);
  assert.equal(validated.edges?.length, 3);
  const gate = validated.steps.find((step) => step.id === 'any_changes');
  assert.equal(gate?.onTrueStepId, 'write');
  assert.equal(gate?.onFalseStepId, 'quiet');
});

test('Flow agent prompt: embedded JSON block round-trips to the example', () => {
  const match = /```json\n([\s\S]*?)\n```/.exec(FLOW_AGENT_PROMPT);
  assert.ok(match?.[1]);
  assert.deepEqual(JSON.parse(match[1]), JSON.parse(JSON.stringify(FLOW_AGENT_EXAMPLE)));
});

test('Flow agent prompt: documents step kinds, safety downgrades, and rejected keys', () => {
  for (const kind of ['instruction', 'condition', 'approval', 'object_call', 'flow_call', 'tool']) {
    assert.ok(FLOW_AGENT_PROMPT.includes(`- ${kind}:`), `missing step kind ${kind}`);
  }
  for (const needle of ['allowShell', 'allowWorkspaceWrite', '"trusted"', 'schedule', 'cron', 'trigger']) {
    assert.ok(FLOW_AGENT_PROMPT.includes(needle), `missing ${needle}`);
  }
});

test('Flow agent prompt: the allowed-keys list only names keys the importer accepts', () => {
  const line = /Allowed keys inside "flow"[\s\S]*?:\n([\s\S]*?)\.\n/.exec(FLOW_AGENT_PROMPT);
  assert.ok(line?.[1]);
  const keys = line[1]
    .split(',')
    .map((key) => key.trim())
    .filter(Boolean);
  assert.ok(keys.length > 5);
  for (const key of keys) assert.ok(ALLOWED_DEFINITION_KEYS.has(key), `${key} is not an accepted definition key`);
});
