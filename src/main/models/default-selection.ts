import type { Data, ModelSelection, Store } from '../../shared/host';
import { computeDefaultConnectionRank, findRecommendedModelId } from '../../shared/runtime-descriptors';
import { TABLE } from './routes';
import type { Connection, Model } from './types';

export type DefaultScope = 'bot' | 'flow';

/**
 * Checks whether a persisted direct default selection references a permanently
 * gone connection (missing, removed, or disconnected) rather than an active or
 * intentionally paused (`enabled === false`) connection. Explicit smart/provider
 * route selections are always preserved so removed-route diagnostics remain
 * intact.
 */
function isRemovedOrDisconnectedDirectSelection(store: Store, selection: ModelSelection): boolean {
  if (selection.kind !== 'direct') return false;
  const connection = store.get<Connection>(TABLE.connection, selection.connectionId);
  return !connection || connection.removed === true || connection.disconnected === true;
}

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

function resolveSavedOrAutomatic(store: Store, saved: Data | undefined): ModelSelection | undefined {
  if (!saved) return automaticDefaultSelection(store);
  const explicit = saved.selection as ModelSelection | undefined;
  // Respect an explicit clear (`models.setDefault({ selection: null })`).
  if (!explicit) return undefined;
  if (isRemovedOrDisconnectedDirectSelection(store, explicit)) {
    return automaticDefaultSelection(store) ?? explicit;
  }
  return explicit;
}

export function defaultSelection(store: Store, scope: DefaultScope = 'flow'): ModelSelection | undefined {
  const flow = resolveSavedOrAutomatic(store, store.get(TABLE.settings, 'default'));
  if (scope === 'flow') return flow;
  const bot = store.get(TABLE.settings, 'bot-default');
  if (!bot) return flow;
  const botSelection = bot.selection as ModelSelection | undefined;
  if (!botSelection) return undefined;
  if (isRemovedOrDisconnectedDirectSelection(store, botSelection)) {
    return flow ?? automaticDefaultSelection(store) ?? botSelection;
  }
  return botSelection;
}
