import type { ModelSelection, Store } from '../../shared/host';
import { computeDefaultConnectionRank, findRecommendedModelId } from '../../shared/runtime-descriptors';
import { TABLE } from './routes';
import type { Connection, Model } from './types';

export type DefaultScope = 'bot' | 'flow';

export function automaticDefaultSelection(store: Store): ModelSelection | undefined {
  const connections = store
    .list<Connection>(TABLE.connection)
    .filter((item) => item.enabled && !item.removed && !item.disconnected && item.authStatus !== 'failed');
  // Keep anonymous free-tier connections strictly as the lowest-priority fallback so
  // any user-configured paid, subscription, or local model always takes precedence.
  connections.sort(
    (a, b) =>
      computeDefaultConnectionRank(a) - computeDefaultConnectionRank(b) || (a.createdAt ?? 0) - (b.createdAt ?? 0),
  );
  const models = store.list<Model>(TABLE.model);
  for (const item of connections) {
    const options = models
      .filter(
        (model) =>
          model.connectionId === item.id &&
          model.identityEpoch === item.identityEpoch &&
          model.available &&
          !model.disabled &&
          !model.hidden &&
          (model.configured || model.verified),
      )
      // Model record IDs are SHA-256 hashes of [connectionId, modelId], so sort
      // explicitly by modelId to keep fallback default selection deterministic.
      .sort((a, b) => (a.modelId < b.modelId ? -1 : a.modelId > b.modelId ? 1 : 0));
    const preferredModelId = findRecommendedModelId(item.kind);
    const recommended = preferredModelId ? options.find((model) => model.modelId === preferredModelId) : undefined;
    const model = recommended ?? options[0];
    if (model) return { kind: 'direct', connectionId: item.id, modelId: model.modelId };
  }
  return undefined;
}

export function defaultSelection(store: Store, scope: DefaultScope = 'flow'): ModelSelection | undefined {
  const saved = store.get(TABLE.settings, 'default');
  const flow = saved ? (saved.selection as ModelSelection | undefined) : automaticDefaultSelection(store);
  if (scope === 'flow') return flow;
  const bot = store.get(TABLE.settings, 'bot-default');
  return bot ? (bot.selection as ModelSelection | undefined) : flow;
}
