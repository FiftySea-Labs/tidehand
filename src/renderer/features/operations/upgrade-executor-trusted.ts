import type { ObjectRef } from '../../../shared/host';
import { HostFailure, invoke } from '../../app/host';
import type { Bot } from '../bots/live-types';
import type { Flow } from '../flows/live-types';

/**
 * Fetches the latest entity version and upgrades its permission policy to `trusted`
 * while preserving all existing fields, optimistic concurrency checks, and remote-owner
 * safety constraints. Throws a typed `HostFailure` if the target is missing or archived.
 */
export async function upgradeExecutorToTrusted(target: ObjectRef, options?: { isRemote?: boolean }): Promise<void> {
  if (target.kind === 'bot') {
    const bots = await invoke<Bot[]>('bots.list', {});
    const latestBot = Array.isArray(bots) ? bots.find((item) => item.id === target.id) : undefined;
    if (!latestBot) throw new HostFailure('BOT_NOT_FOUND');
    if (latestBot.archived) throw new HostFailure('BOT_ARCHIVED');
    if (latestBot.permissionPolicy === 'trusted') return;
    await invoke('bots.save', {
      id: latestBot.id,
      expectedVersion: latestBot.version,
      ...(options?.isRemote ? {} : { name: latestBot.name, role: latestBot.role }),
      permissionPolicy: 'trusted',
      confirmedHighRisk: true,
    });
    return;
  }

  const latestFlow = await invoke<Flow>('flows.get', { flowId: target.id });
  if (!latestFlow) throw new HostFailure('FLOW_NOT_FOUND');
  if (latestFlow.archived) throw new HostFailure('FLOW_ARCHIVED');
  if (latestFlow.permissionPolicy === 'trusted') return;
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
    confirmedHighRisk: true,
  });
}
