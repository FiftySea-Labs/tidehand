import { ENTITY_MUTATION_HANDLERS } from './entity-mutations';
import { SYNC_AND_OPEN_HANDLERS } from './sync-and-open';
import { TRANSFERS_AND_SCOPED_HANDLERS } from './transfers-and-scoped';
import type { GatewayNativeActionHandler } from './types';

export type { GatewayNativeActionContext, GatewayNativeActionHandler, RemoteDeviceContext } from './types';

export const GATEWAY_NATIVE_ACTION_HANDLERS: ReadonlyMap<string, GatewayNativeActionHandler> = new Map<
  string,
  GatewayNativeActionHandler
>([
  ...Object.entries(SYNC_AND_OPEN_HANDLERS),
  ...Object.entries(ENTITY_MUTATION_HANDLERS),
  ...Object.entries(TRANSFERS_AND_SCOPED_HANDLERS),
]);
