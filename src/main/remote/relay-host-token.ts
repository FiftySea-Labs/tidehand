import { createHash } from 'node:crypto';
import {
  parseRetryAfterMs,
  RELAY_REGISTER_SECRET_HEADER,
  RemoteProtocolError,
  signHostRegistration,
} from '@tidehand/remote-protocol';
import { nodeCryptoProvider } from '@tidehand/remote-protocol/node';
import type { RelayServerHandle } from '@tidehand/remote-relay';
import { createLogger } from '../diagnostics/logger';
import type { HostIdentity, SecretVault } from './identity';
import {
  isPrivateOrLoopbackHost,
  performRelayHttpRequest,
  resolveSystemProxyForUrl,
  type RelayProxyMode,
} from './proxy-agent';

const RELAY_REGISTER_TIMEOUT_MS = 12_000;
const remoteServiceLog = createLogger('remote:service');

function redactRelayOrigin(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return '<invalid-relay-url>';
  }
}

function relayHostTokenVaultKey(httpUrl: string): string {
  const hash = createHash('sha256').update(httpUrl, 'utf8').digest('hex').slice(0, 16);
  return `remote-relay-host-token-${hash}`;
}

export function relayRegisterSecretVaultKey(httpUrl: string): string {
  const hash = createHash('sha256').update(httpUrl, 'utf8').digest('hex').slice(0, 16);
  return `remote-relay-register-secret-${hash}`;
}

export interface RelayHostTokenResolverOptions {
  relayConfig?: { httpUrl: string; hostToken: string };
  getLocalRelay: () => RelayServerHandle | undefined;
  getIdentity: () => Promise<HostIdentity>;
  secrets?: SecretVault;
  getRelaySpkiPin?: (httpUrl: string) => string | undefined;
  getProxyMode?: () => RelayProxyMode;
  resolveSystemProxy?: (url: string) => Promise<string | undefined>;
  now: () => number;
  onRateLimited: (retryAfterMs: number) => void;
}

/**
 * Resolves, caches, and deduplicates per-origin Relay host tokens with
 * Ed25519 registration proof signing and redacted secret-vault diagnostics.
 */
export function createRelayHostTokenResolver(options: RelayHostTokenResolverOptions) {
  const cachedTokens = new Map<string, string>();
  const inFlight = new Map<string, Promise<string | undefined>>();
  let lastErrorCode: string | undefined;

  async function persist(httpUrl: string, hostToken: string): Promise<void> {
    cachedTokens.set(httpUrl, hostToken);
    const vaultKey = relayHostTokenVaultKey(httpUrl);
    await options.secrets?.set(vaultKey, hostToken).catch((err) => {
      remoteServiceLog.warn('Failed to persist relay host token in secret vault', {
        origin: redactRelayOrigin(httpUrl),
        error: err instanceof Error ? err.message : String(err),
      });
    });
  }

  async function resolve(
    httpUrl: string,
    overrides?: { spkiPin?: string; registerSecret?: string; forceFresh?: boolean; persist?: boolean },
  ): Promise<string | undefined> {
    if (options.relayConfig && options.relayConfig.httpUrl === httpUrl) {
      return options.relayConfig.hostToken;
    }
    if (!overrides?.forceFresh) {
      const cached = cachedTokens.get(httpUrl);
      if (cached) return cached;
    }

    const existingFlight = inFlight.get(httpUrl);
    if (existingFlight && !overrides?.forceFresh) return existingFlight;

    const work = (async (): Promise<string | undefined> => {
      const localRelay = options.getLocalRelay();
      if (localRelay && localRelay.httpUrl === httpUrl) {
        const cachedLocal = cachedTokens.get(httpUrl);
        if (cachedLocal) return cachedLocal;
        const identity = await options.getIdentity();
        const registered = localRelay.registerHost(identity.hostId);
        cachedTokens.set(httpUrl, registered.hostToken);
        return registered.hostToken;
      }

      const vaultKey = relayHostTokenVaultKey(httpUrl);
      const origin = redactRelayOrigin(httpUrl);
      if (!overrides?.forceFresh) {
        const persisted = await options.secrets?.get(vaultKey).catch((err) => {
          remoteServiceLog.warn('Failed to read relay host token from secret vault', {
            origin,
            error: err instanceof Error ? err.message : String(err),
          });
          return undefined;
        });
        if (persisted && persisted.trim()) {
          lastErrorCode = undefined;
          cachedTokens.set(httpUrl, persisted.trim());
          return persisted.trim();
        }
      }

      lastErrorCode = undefined;
      const identity = await options.getIdentity();
      const seed = await identity.getSeed();
      let proof: ReturnType<typeof signHostRegistration>;
      try {
        proof = signHostRegistration(nodeCryptoProvider, seed, {
          hostId: identity.hostId,
          hostPubKey: identity.hostPubKeyB64u,
          ts: options.now(),
        });
      } finally {
        seed.fill(0);
      }

      const registerUrl = new URL('/v1/hosts/register', httpUrl);
      const registerBody = JSON.stringify({
        hostId: identity.hostId,
        hostPubKey: proof.hostPubKey,
        ts: proof.ts,
        sig: proof.sig,
      });
      const spkiPin = overrides?.spkiPin !== undefined ? overrides.spkiPin : options.getRelaySpkiPin?.(httpUrl);
      const registerSecret =
        overrides?.registerSecret !== undefined
          ? overrides.registerSecret.trim() || undefined
          : (await options.secrets?.get(relayRegisterSecretVaultKey(httpUrl)).catch(() => undefined))?.trim();
      const registerHeaders: Record<string, string> = {
        'content-type': 'application/json',
        ...(registerSecret ? { [RELAY_REGISTER_SECRET_HEADER]: registerSecret } : {}),
      };
      const proxyMode = options.getProxyMode?.() ?? 'direct';
      const targetIsPrivate = isPrivateOrLoopbackHost(registerUrl.hostname);
      const resolveProxy = async (): Promise<string | undefined> => {
        if (targetIsPrivate) return undefined;
        const resolver = options.resolveSystemProxy ?? ((url: string) => resolveSystemProxyForUrl(url));
        return resolver(httpUrl).catch(() => undefined);
      };

      try {
        const initialProxyUrl = proxyMode === 'system' ? await resolveProxy() : undefined;
        let res: Awaited<ReturnType<typeof performRelayHttpRequest>>;
        try {
          res = await performRelayHttpRequest({
            url: registerUrl,
            method: 'POST',
            headers: registerHeaders,
            body: registerBody,
            timeoutMs: RELAY_REGISTER_TIMEOUT_MS,
            proxyUrl: initialProxyUrl,
            ...(spkiPin ? { spkiPin } : {}),
          });
        } catch (firstErr) {
          if (firstErr instanceof RemoteProtocolError && firstErr.code === 'RELAY_TLS_PIN_MISMATCH') {
            lastErrorCode = 'RELAY_TLS_PIN_MISMATCH';
            throw firstErr;
          }
          if (!initialProxyUrl && proxyMode === 'auto') {
            const fallbackProxyUrl = await resolveProxy();
            if (fallbackProxyUrl) {
              res = await performRelayHttpRequest({
                url: registerUrl,
                method: 'POST',
                headers: registerHeaders,
                body: registerBody,
                timeoutMs: RELAY_REGISTER_TIMEOUT_MS,
                proxyUrl: fallbackProxyUrl,
                ...(spkiPin ? { spkiPin } : {}),
              });
            } else {
              throw firstErr;
            }
          } else {
            throw firstErr;
          }
        }
        if (res.status === 429) {
          const retryMs = parseRetryAfterMs(res.getHeader('retry-after'), options.now());
          lastErrorCode = 'RATE_LIMITED';
          remoteServiceLog.warn('Relay host registration rate limited', { origin, retryAfterMs: retryMs });
          if (retryMs !== undefined) options.onRateLimited(retryMs);
          return undefined;
        }
        if (!res.ok) {
          let errCode: string | undefined;
          try {
            const parsedErr = (await res.json()) as { error?: { code?: string } };
            errCode = parsedErr?.error?.code;
          } catch {
            // Non-JSON error body.
          }
          if (errCode === 'REGISTER_SECRET_REQUIRED' || errCode === 'REGISTER_SECRET_INVALID') {
            lastErrorCode = errCode;
          } else {
            lastErrorCode = res.status === 403 ? 'RELAY_REGISTRATION_REJECTED' : 'RELAY_UNREACHABLE';
          }
          remoteServiceLog.warn('Relay host registration rejected', {
            origin,
            status: res.status,
            errorCode: lastErrorCode,
          });
          return undefined;
        }
        const body = (await res.json()) as { hostToken?: string; rotated?: boolean };
        if (typeof body.hostToken === 'string' && body.hostToken) {
          lastErrorCode = undefined;
          if (overrides?.persist !== false) {
            await persist(httpUrl, body.hostToken);
          }
          remoteServiceLog.info(
            body.rotated ? 'Recovered relay host token via Ed25519 proof' : 'Registered host with relay',
            {
              origin,
            },
          );
          return body.hostToken;
        }
        lastErrorCode = 'RELAY_UNREACHABLE';
        remoteServiceLog.warn('Relay host registration returned empty hostToken', { origin });
        return undefined;
      } catch (err) {
        lastErrorCode =
          err instanceof RemoteProtocolError && err.code === 'RELAY_TLS_PIN_MISMATCH'
            ? 'RELAY_TLS_PIN_MISMATCH'
            : 'RELAY_UNREACHABLE';
        remoteServiceLog.warn('Relay host registration request failed', {
          origin,
          error: err instanceof Error ? err.message : String(err),
        });
        throw err;
      }
    })();

    inFlight.set(httpUrl, work);
    try {
      return await work;
    } finally {
      if (inFlight.get(httpUrl) === work) {
        inFlight.delete(httpUrl);
      }
    }
  }

  return {
    resolve,
    persist,
    get lastErrorCode(): string | undefined {
      return lastErrorCode;
    },
    delete(httpUrl: string): void {
      cachedTokens.delete(httpUrl);
    },
    clear(): void {
      cachedTokens.clear();
    },
  };
}
