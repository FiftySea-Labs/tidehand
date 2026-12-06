import assert from 'node:assert/strict';
import test from 'node:test';
import { HostError } from '../../shared/host';
import { buildRedactedInputPreview, buildRedactedOutputPreview, MCP_PROGRESSIVE_DISCOVERY_THRESHOLD } from './tools';
import { dispatchDomainBuiltinTool, type DomainToolDispatchDeps } from './tools/dispatch-domain-tools';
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

function createMinimalDispatchDeps(overrides: Partial<DomainToolDispatchDeps>): DomainToolDispatchDeps {
  return {
    store: {} as DomainToolDispatchDeps['store'],
    runs: {} as DomainToolDispatchDeps['runs'],
    mcp: {} as DomainToolDispatchDeps['mcp'],
    calls: {} as DomainToolDispatchDeps['calls'],
    handlers: {},
    preparedIndices: new WeakMap(),
    approve: (async () => {}) as unknown as DomainToolDispatchDeps['approve'],
    buildAuthorizationMetadata: (() => ({})) as unknown as DomainToolDispatchDeps['buildAuthorizationMetadata'],
    execution: {
      run: {
        id: 'run_test',
        request: { executor: { kind: 'bot', id: 'bot_test' } },
      },
      prepared: { metadata: {} },
    } as unknown as DomainToolDispatchDeps['execution'],
    ctx: {
      principalPolicy: undefined,
      nonOwnerRun: false,
      directApplyAllowed: false,
      trustedAutoApprove: false,
    } as unknown as DomainToolDispatchDeps['ctx'],
    effectiveReadGrants: [],
    key: 'tool_key',
    name: 'unknown_tool_xyz',
    input: {},
    intent: () => {},
    ...overrides,
  };
}

test('dispatchDomainBuiltinTool returns { handled: false } for unknown tools and throws TOOL_NOT_AVAILABLE when domain extras are missing', async () => {
  const unknown = await dispatchDomainBuiltinTool(createMinimalDispatchDeps({ name: 'definitely_not_a_builtin_tool' }));
  assert.deepEqual(unknown, { handled: false });

  await assert.rejects(
    () => dispatchDomainBuiltinTool(createMinimalDispatchDeps({ name: 'list_flows', extras: undefined })),
    (err: unknown) => err instanceof HostError && err.code === 'TOOL_NOT_AVAILABLE',
  );
});
