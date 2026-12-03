import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { formatHostError } from '@tidehand/i18n';
import { mapRemoteTopicEventToRendererDispatch } from '../desktop/remote-event-router';
import { buildPresetPrincipalPolicy, createRemoteAclEnforcer, createRemoteAclStore } from '../remote/acl';
import { createRuntime } from '../runtime/runs';
import { openWorkspace } from '../storage/sqlite';
import type { FlowGroup } from './flow-groups';
import type { Flow } from './flows';
import { createDomains } from './index';

describe('flowGroups domain and M18 ACL', () => {
  it('supports CRUD, reorder, assign without creating definition versions, and omits groupId on export', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tidehand-flow-groups-'));
    try {
      const store = openWorkspace(dir);
      const runtime = createRuntime(store);
      const domains = createDomains(store, runtime.runs, undefined, undefined, dir);

      const flowA = domains.handlers['flows.save']({
        name: 'Daily Digest',
        goal: 'Summarize news',
        output: 'Markdown digest',
        steps: [{ id: 's1', title: 'Fetch', instruction: 'Fetch articles' }],
      }) as Flow;
      const flowB = domains.handlers['flows.save']({
        name: 'Release Check',
        goal: 'Verify release',
        output: 'Checklist report',
        steps: [{ id: 's1', title: 'Check', instruction: 'Check status' }],
      }) as Flow;

      const versionsBefore = store.list('flow_definition_versions').length;

      // Create two groups (second with initialFlowIds)
      const g1 = domains.handlers['flowGroups.create']({ name: 'Operations' }) as FlowGroup;
      const g2 = domains.handlers['flowGroups.create']({
        name: 'Research',
        initialFlowIds: [flowA.id],
      }) as FlowGroup;

      const list1 = domains.handlers['flowGroups.list']({}) as FlowGroup[];
      assert.deepEqual(
        list1.map((g) => g.name),
        ['Operations', 'Research'],
      );
      assert.equal((domains.handlers['flows.get']({ id: flowA.id }) as Flow).groupId, g2.id);

      // Assign flowB to g1 and move flowA to g1; verify flow_definition_versions does NOT grow
      domains.handlers['flowGroups.assign']({ flowId: flowB.id, groupId: g1.id });
      domains.handlers['flowGroups.assign']({ flowId: flowA.id, groupId: g1.id });
      assert.equal(store.list('flow_definition_versions').length, versionsBefore);
      assert.equal((domains.handlers['flows.get']({ id: flowA.id }) as Flow).groupId, g1.id);
      assert.equal((domains.handlers['flows.get']({ id: flowB.id }) as Flow).groupId, g1.id);

      // Export file must strip workspace-local groupId
      const exported = domains.handlers['flows.exportFile']({ id: flowA.id }) as Record<string, unknown>;
      assert.equal('groupId' in exported, false);

      // Rename & reorder
      const renamed = domains.handlers['flowGroups.rename']({
        id: g1.id,
        expectedVersion: g1.version,
        name: 'Core Ops',
      }) as FlowGroup;
      assert.equal(renamed.name, 'Core Ops');

      const reordered = domains.handlers['flowGroups.reorder']({
        groupIds: [g2.id, g1.id],
      }) as FlowGroup[];
      assert.deepEqual(
        reordered.map((g) => g.id),
        [g2.id, g1.id],
      );

      const g1AfterReorder = reordered.find((g) => g.id === g1.id)!;

      // Stale expectedVersion must throw VERSION_CONFLICT on flowGroups.delete (P1-2)
      assert.throws(
        () => domains.handlers['flowGroups.delete']({ id: g1.id, expectedVersion: renamed.version }),
        (err: unknown) => (err as { code?: string })?.code === 'VERSION_CONFLICT',
      );

      // Delete group must keep Flows alive and clear their groupId
      domains.handlers['flowGroups.delete']({ id: g1.id, expectedVersion: g1AfterReorder.version });
      const remainingFlows = domains.handlers['flows.list']({}) as Flow[];
      assert.equal(remainingFlows.length, 2);
      assert.equal((domains.handlers['flows.get']({ id: flowA.id }) as Flow).groupId, undefined);
      assert.equal((domains.handlers['flows.get']({ id: flowB.id }) as Flow).groupId, undefined);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('enforces M18 ACL on flowGroups: non-owner sees only groups with readable flows and cannot write', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tidehand-flow-groups-acl-'));
    try {
      const store = openWorkspace(dir);
      const runtime = createRuntime(store);
      const domains = createDomains(store, runtime.runs, undefined, undefined, dir);

      const publicFlow = domains.handlers['flows.save']({
        name: 'Shared Flow',
        goal: 'Public',
        output: 'Summary',
        steps: [{ id: 's1', title: 'Step', instruction: 'Do work' }],
      }) as Flow;
      const privateFlow = domains.handlers['flows.save']({
        name: 'Private Flow',
        goal: 'Secret',
        output: 'Private summary',
        steps: [{ id: 's1', title: 'Step', instruction: 'Secret work' }],
      }) as Flow;

      const visibleGroup = domains.handlers['flowGroups.create']({
        name: 'Visible',
        initialFlowIds: [publicFlow.id],
      }) as FlowGroup;
      const hiddenGroup = domains.handlers['flowGroups.create']({
        name: 'Hidden',
        initialFlowIds: [privateFlow.id],
      }) as FlowGroup;
      const emptyGroup = domains.handlers['flowGroups.create']({ name: 'Empty' }) as FlowGroup;

      const memberPolicy = buildPresetPrincipalPolicy('family', 'member-1', 'Member', Date.now());
      memberPolicy.flows.defaultMode = 'none';
      memberPolicy.flows.grants = { [publicFlow.id]: 'run' };
      store.put('remote_principals', memberPolicy);

      const aclStore = createRemoteAclStore(store);
      const enforcer = createRemoteAclEnforcer({
        store,
        aclStore,
      });

      assert.equal(enforcer.authorizeRpc(memberPolicy, 'flowGroups.list', {}).allowed, true);
      assert.equal(enforcer.authorizeRpc(memberPolicy, 'flowGroups.create', { name: 'Hack' }).allowed, false);
      assert.equal(
        enforcer.authorizeRpc(memberPolicy, 'flowGroups.assign', { flowId: publicFlow.id, groupId: visibleGroup.id })
          .allowed,
        false,
      );

      const filtered = enforcer.filterRpcResult(memberPolicy, 'flowGroups.list', {}, [
        visibleGroup,
        hiddenGroup,
        emptyGroup,
      ]) as FlowGroup[];
      assert.deepEqual(
        filtered.map((g) => g.id),
        [visibleGroup.id],
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('invalidates flows and flow_groups on sidebar.changed and localizes FLOW_GROUP_* error codes', () => {
    const inv = mapRemoteTopicEventToRendererDispatch('host-1', {
      topic: 'host:status',
      seq: 1,
      type: 'sidebar.changed',
      payload: {},
    });
    assert.ok(inv.scopes?.includes('flows'));
    assert.ok(inv.scopes?.includes('flow_groups'));

    const genericEn = formatHostError('TOTALLY_UNKNOWN_FLOW_GROUP_ERR', 'en').message;
    const genericZh = formatHostError('TOTALLY_UNKNOWN_FLOW_GROUP_ERR', 'zh-CN').message;
    for (const code of ['FLOW_GROUP_NAME_EXISTS', 'FLOW_GROUP_NOT_FOUND', 'FLOW_GROUP_LIMIT_REACHED']) {
      assert.notEqual(formatHostError({ code }, 'en').message, genericEn);
      assert.notEqual(formatHostError({ code }, 'zh-CN').message, genericZh);
    }
  });
});
