import { isLoopbackHostname, signBlindPushDispatch } from '@tidehand/remote-protocol';
import { nodeCryptoProvider } from '@tidehand/remote-protocol/node';
import type { createHostIdentityService, createRemoteService, OutboundPushDispatch } from '../../remote';

const PUSH_GATEWAY_TIMEOUT_MS = 12_000;

export interface HostPushDelivererDeps {
  customDeliver?: (payload: OutboundPushDispatch) => Promise<{ unregistered?: boolean } | void>;
  getRemoteService: () => ReturnType<typeof createRemoteService> | undefined;
  remoteIdentity: ReturnType<typeof createHostIdentityService>;
  logger: {
    info: (message: string, details?: Record<string, unknown>) => void;
    warn: (message: string, details?: Record<string, unknown>) => void;
  };
  fetchImpl?: typeof fetch;
}

export interface HostPushDeliveryResult {
  unregistered?: boolean;
  forwarded?: boolean;
  outcome?: string;
  error?: string;
}

/**
 * Delivers sealed mobile push notifications through either a custom test override,
 * an explicit `TIDEHAND_PUSH_GATEWAY_URL`, a blind-signed push proxy, or the active relay.
 */
export function createHostPushDeliverer(deps: HostPushDelivererDeps) {
  return async (payload: OutboundPushDispatch): Promise<HostPushDeliveryResult | void> => {
    const fetchFn = deps.fetchImpl ?? globalThis.fetch;
    if (deps.customDeliver) {
      return await deps.customDeliver(payload);
    }
    const remoteService = deps.getRemoteService();
    const remoteSettings = remoteService?.devices.getSettings();
    if (remoteSettings && (!remoteSettings.enabled || (remoteSettings.pushDeliveryMode ?? 'auto') === 'disabled')) {
      return { forwarded: false, outcome: 'disabled' };
    }

    const configuredGateway = process.env.TIDEHAND_PUSH_GATEWAY_URL?.trim();
    try {
      let endpoint: URL;
      const headers: Record<string, string> = { 'content-type': 'application/json' };
      let requestBody: Record<string, unknown>;

      if (configuredGateway) {
        if (remoteSettings?.relayMode === 'lan_only' && (remoteSettings.pushDeliveryMode ?? 'auto') === 'auto') {
          return { forwarded: false, outcome: 'lan_only_disabled' };
        }
        endpoint = new URL(configuredGateway);
        requestBody = {
          deviceId: payload.deviceId,
          platform: payload.platform,
          pushToken: payload.pushToken,
          ...(payload.apnsEnvironment ? { apnsEnvironment: payload.apnsEnvironment } : {}),
          collapseId: payload.collapseId,
          sealedPayload: payload.sealedPayload,
        };
      } else {
        const target = await remoteService?.resolvePushDeliveryTarget();
        if (!target || target.mode === 'disabled') return { forwarded: false, outcome: 'disabled' };
        if (target.mode === 'blind_proxy') {
          endpoint = new URL(target.endpointUrl);
          const identity = await deps.remoteIdentity.ensure();
          const seed = await identity.getSeed();
          try {
            requestBody = signBlindPushDispatch(nodeCryptoProvider, seed, {
              hostId: identity.hostId,
              hostPubKey: identity.hostPubKeyB64u,
              ts: Date.now(),
              deviceId: payload.deviceId,
              platform: payload.platform,
              pushToken: payload.pushToken,
              ...(payload.apnsEnvironment ? { apnsEnvironment: payload.apnsEnvironment } : {}),
              collapseId: payload.collapseId,
              sealedPayload: payload.sealedPayload,
            }) as unknown as Record<string, unknown>;
          } finally {
            seed.fill(0);
          }
        } else {
          endpoint = new URL('/v1/push/dispatch', target.httpUrl);
          if (target.hostToken) {
            headers.authorization = `Bearer ${target.hostToken}`;
          }
          requestBody = {
            deviceId: payload.deviceId,
            platform: payload.platform,
            pushToken: payload.pushToken,
            ...(payload.apnsEnvironment ? { apnsEnvironment: payload.apnsEnvironment } : {}),
            collapseId: payload.collapseId,
            sealedPayload: payload.sealedPayload,
          };
        }
      }

      const isLoopback = isLoopbackHostname(endpoint.hostname);
      if (endpoint.protocol !== 'https:' && !(endpoint.protocol === 'http:' && isLoopback)) {
        return { forwarded: false, outcome: 'invalid_endpoint' };
      }

      const serializedBody = JSON.stringify(requestBody);
      let res: Response | undefined;
      let lastError: unknown;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          res = await fetchFn(endpoint, {
            method: 'POST',
            headers,
            body: serializedBody,
            signal: AbortSignal.timeout(PUSH_GATEWAY_TIMEOUT_MS),
          });
          break;
        } catch (err) {
          lastError = err;
          if (attempt === 0) {
            await new Promise((resolve) => setTimeout(resolve, 500));
          }
        }
      }
      if (!res) {
        deps.logger.warn('Sealed push gateway delivery failed', {
          deviceId: payload.deviceId,
          endpoint: endpoint.origin + endpoint.pathname,
          error: lastError,
        });
        return {
          forwarded: false,
          error: lastError instanceof Error ? lastError.message : 'PUSH_GATEWAY_TIMEOUT',
        };
      }
      if (!res.ok) {
        deps.logger.warn('Sealed push gateway rejected dispatch', {
          status: res.status,
          deviceId: payload.deviceId,
          endpoint: endpoint.origin + endpoint.pathname,
        });
        return { forwarded: false, error: `HTTP_${res.status}` };
      }
      const body = (await res.json().catch(() => null)) as {
        unregistered?: boolean;
        forwarded?: boolean;
        outcome?: string;
      } | null;
      if (body?.unregistered === true) {
        deps.logger.info('Pruned unregistered mobile push token', { deviceId: payload.deviceId });
        return { unregistered: true, forwarded: false, outcome: 'unregistered' };
      }
      if (body?.forwarded === false) {
        deps.logger.warn('Sealed push gateway accepted dispatch but did not forward to APNs/FCM', {
          deviceId: payload.deviceId,
          outcome: body.outcome ?? 'unforwarded',
          endpoint: endpoint.origin + endpoint.pathname,
        });
      }
      return {
        forwarded: body?.forwarded !== false,
        ...(body?.outcome ? { outcome: body.outcome } : {}),
      };
    } catch (error) {
      deps.logger.warn('Sealed push gateway delivery failed', { deviceId: payload.deviceId, error });
      return {
        forwarded: false,
        error: error instanceof Error ? error.message : 'PUSH_DELIVERY_FAILED',
      };
    }
  };
}
