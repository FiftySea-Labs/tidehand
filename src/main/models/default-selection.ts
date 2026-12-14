import type { Data, ModelSelection, Store } from '../../shared/host';
import { computeDefaultConnectionRank, findRecommendedModelId } from '../../shared/runtime-descriptors';
import { TABLE } from './routes';
import type { Connection, Model } from './types';

export type DefaultScope = 'bot' | 'flow';

function isAnonymousFreeConnection(connection: Connection | undefined): boolean {
  return Boolean(connection && connection.authMode === 'free' && !connection.secretId);
}

/**
 * Checks whether a persisted direct default selection references a permanently
 * removed or explicitly signed-out connection (excluding intentionally paused
 * `enabled === false` connections and passive auth-expiry `disconnected &&
 * authStatus === 'failed'` connections so renewal prompts still surface).
 * Explicit smart/provider route selections are always preserved.
 */
function recoverableGoneDirectConnection(
  store: Store,
  selection: ModelSelection,
): { recoverable: boolean; wasNonFree: boolean } {
  if (selection.kind !== 'direct') return { recoverable: false, wasNonFree: false };
  const connection = store.get<Connection>(TABLE.connection, selection.connectionId);
  if (!connection || connection.removed === true) {
    return { recoverable: true, wasNonFree: !isAnonymousFreeConnection(connection) };
  }
  if (connection.disconnected === true && connection.authStatus !== 'failed') {
    return { recoverable: true, wasNonFree: !isAnonymousFreeConnection(connection) };
  }
  return { recoverable: false, wasNonFree: false };
}

export function automaticDefaultSelection(
  store: Store,
  options?: { excludeAnonymousFree?: boolean },
): ModelSelection | undefined {
  const connections = store
    .list<Connection>(TABLE.connection)
    .filter(
      (item) =>
        item.enabled &&
        !item.removed &&
        !item.disconnected &&
        item.authStatus !== 'failed' &&
        (!options?.excludeAnonymousFree || !isAnonymousFreeConnection(item)),
    );
  // Keep anonymous free-tier connections strictly as the lowest-priority fallback so
  // any user-configured paid, subscription, or local model always takes precedence.
  connections.sort(
    (a, b) =>
      computeDefaultConnectionRank(a) - computeDefaultConnectionRank(b) || (a.createdAt ?? 0) - (b.createdAt ?? 0),
  );
  const models = store.list<Model>(TABLE.model);
  for (const item of connections) {
    const modelOptions = models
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
    const recommended = preferredModelId ? modelOptions.find((model) => model.modelId === preferredModelId) : undefined;
    const model = recommended ?? modelOptions[0];
    if (model) return { kind: 'direct', connectionId: item.id, modelId: model.modelId };
  }
  return undefined;
}

function resolveSavedOrAutomatic(store: Store, saved: Data | undefined): ModelSelection | undefined {
  if (!saved) return automaticDefaultSelection(store);
  const explicit = saved.selection as ModelSelection | undefined;
  // Respect an explicit clear (`models.setDefault({ selection: null })`).
  if (!explicit) return undefined;
  const status = recoverableGoneDirectConnection(store, explicit);
  if (status.recoverable) {
    return automaticDefaultSelection(store, { excludeAnonymousFree: status.wasNonFree }) ?? explicit;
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
  const status = recoverableGoneDirectConnection(store, botSelection);
  if (status.recoverable) {
    const flowConnection =
      flow?.kind === 'direct' ? store.get<Connection>(TABLE.connection, flow.connectionId) : undefined;
    const safeFlow = status.wasNonFree && isAnonymousFreeConnection(flowConnection) ? undefined : flow;
    return safeFlow ?? automaticDefaultSelection(store, { excludeAnonymousFree: status.wasNonFree }) ?? botSelection;
  }
  return botSelection;
}
