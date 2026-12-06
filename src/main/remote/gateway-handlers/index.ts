import { ENTITY_MUTATION_HANDLERS } from './entity-mutations';
import { SYNC_AND_OPEN_HANDLERS } from './sync-and-open';
import { TRANSFERS_AND_SCOPED_HANDLERS } from './transfers-and-scoped';
import type { GatewayNativeActionHandler } from './types';

export type { GatewayNativeActionContext, GatewayNativeActionHandler, RemoteDeviceContext } from './types';

function buildUniqueHandlerMap(
  ...groups: ReadonlyArray<Record<string, GatewayNativeActionHandler>>
): ReadonlyMap<string, GatewayNativeActionHandler> {
  const map = new Map<string, GatewayNativeActionHandler>();
  for (const group of groups) {
    for (const [action, handler] of Object.entries(group)) {
      if (map.has(action)) {
        throw new Error(`Duplicate gateway native action handler registration for "${action}"`);
      }
      map.set(action, handler);
    }
  }
  return map;
}

export const GATEWAY_NATIVE_ACTION_HANDLERS: ReadonlyMap<string, GatewayNativeActionHandler> = buildUniqueHandlerMap(
  SYNC_AND_OPEN_HANDLERS,
  ENTITY_MUTATION_HANDLERS,
  TRANSFERS_AND_SCOPED_HANDLERS,
);
