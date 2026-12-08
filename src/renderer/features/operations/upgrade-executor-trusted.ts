import type { ObjectRef } from '../../../shared/host';
import { invoke } from '../../app/host';
import type { Bot } from '../bots/live-types';
import type { Flow } from '../flows/live-types';

/**
 * Fetches the latest entity version and upgrades its permission policy to `trusted`
 * while preserving all existing fields and optimistic concurrency checks.
 */
export async function upgradeExecutorToTrusted(target: ObjectRef): Promise<boolean> {
  if (target.kind === 'bot') {
    const bots = await invoke<Bot[]>('bots.list', {});
    const latestBot = bots.find((item) => item.id === target.id);
    if (!latestBot || latestBot.archived) return false;
    if (latestBot.permissionPolicy === 'trusted') return true;
    await invoke('bots.save', {
      id: latestBot.id,
      expectedVersion: latestBot.version,
      name: latestBot.name,
      role: latestBot.role,
      permissionPolicy: 'trusted',
    });
    return true;
  }

  const latestFlow = await invoke<Flow>('flows.get', { flowId: target.id });
  if (!latestFlow || latestFlow.archived) return false;
  if (latestFlow.permissionPolicy === 'trusted') return true;
  await invoke('flows.save', {
    id: latestFlow.id,
    expectedVersion: latestFlow.version,
    name: latestFlow.name,
    goal: latestFlow.goal,
    steps: latestFlow.steps,
    edges: latestFlow.edges,
    layout: latestFlow.layout,
    executionMode: latestFlow.executionMode,
    paused: latestFlow.paused,
    ...(latestFlow.avatar !== undefined ? { avatar: latestFlow.avatar } : {}),
    inputFields: latestFlow.inputFields,
    output: latestFlow.output,
    completion: latestFlow.completion,
    permissionPolicy: 'trusted',
  });
  return true;
}
