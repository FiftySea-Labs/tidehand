import {
  isValidRelayEndpointDescriptor,
  isValidRelaySpkiPin,
  validateRelayBaseUrl,
  type RelayEndpointDescriptor,
  type RelayMigrationAckPayload,
  type RelayMigrationBlockedReason,
  type TransportMode,
} from '@tidehand/remote-protocol';
import type { PairedHostCredential } from './types';

export interface RelayEndpointTopicPayload {
  migrationId?: string;
  relayEndpoint: RelayEndpointDescriptor;
  cutoverImminent: boolean;
}

export type EvaluateRelayMigrationResult<
  TCred extends Pick<PairedHostCredential, 'relayUrl' | 'relayPin' | 'relayConfigRevision'>,
> =
  | {
      decision: 'ignore_stale';
      ack?: RelayMigrationAckPayload;
    }
  | {
      decision: 'blocked';
      reason: RelayMigrationBlockedReason;
      ack: RelayMigrationAckPayload;
    }
  | {
      decision: 'noop';
      nextCred: TCred;
      credChanged: boolean;
      ack: RelayMigrationAckPayload;
    }
  | {
      decision: 'apply';
      nextCred: TCred;
      endpointChanged: boolean;
      shouldReconnectRelay: boolean;
      ack: RelayMigrationAckPayload;
    };

/**
 * Extracts and validates a `relay.endpointUpdated` payload from a `host:status` topic event.
 */
export function parseRelayEndpointTopicEvent(event: {
  topic?: unknown;
  type?: unknown;
  payload?: unknown;
}): RelayEndpointTopicPayload | null {
  if (event.topic !== 'host:status' || event.type !== 'relay.endpointUpdated') return null;
  const payload = event.payload;
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  const rec = payload as Record<string, unknown>;
  if (!isValidRelayEndpointDescriptor(rec.relayEndpoint)) return null;
  return {
    ...(typeof rec.migrationId === 'string' && rec.migrationId.trim() ? { migrationId: rec.migrationId.trim() } : {}),
    relayEndpoint: rec.relayEndpoint,
    cutoverImminent: rec.cutoverImminent === true,
  };
}

/**
 * Evaluates an authenticated E2EE `RelayEndpointDescriptor` (delivered via
 * `session.ready` or `relay.endpointUpdated`) against the local host credential.
 *
 * Enforces:
 * 1. Monotonic `relayConfigRevision` anti-rollback;
 * 2. Strict URL (`https://` or loopback `http://`) & SPKI pin validation;
 * 3. Native pinned-transport availability guardrail so older mobile binaries
 *    never overwrite working credentials with an unreachable self-signed IP pin;
 * 4. Zero-disconnect silent persistence when connected over LAN/Overlay direct routes.
 */
export function evaluateIncomingRelayEndpoint<
  TCred extends Pick<PairedHostCredential, 'relayUrl' | 'relayPin' | 'relayConfigRevision'>,
>(
  currentCred: TCred,
  incoming: RelayEndpointDescriptor,
  context: {
    supportsPinnedTransport: boolean;
    currentRoute?: TransportMode;
    cutoverImminent?: boolean;
  },
): EvaluateRelayMigrationResult<TCred> {
  if (!isValidRelayEndpointDescriptor(incoming)) {
    const rawRevision = (incoming as { revision?: unknown } | null | undefined)?.revision;
    return {
      decision: 'blocked',
      reason: 'INVALID_ENDPOINT',
      ack: { revision: Math.max(1, Number(rawRevision) || 1), status: 'blocked', reason: 'INVALID_ENDPOINT' },
    };
  }

  const localRev = typeof currentCred.relayConfigRevision === 'number' ? currentCred.relayConfigRevision : 0;
  if (localRev > 0 && incoming.revision < localRev) {
    return { decision: 'ignore_stale' };
  }

  let normalizedUrl = '';
  let normalizedPin: string | undefined;
  if (incoming.mode !== 'lan_only') {
    try {
      normalizedUrl = validateRelayBaseUrl(incoming.url);
    } catch {
      return {
        decision: 'blocked',
        reason: 'INVALID_ENDPOINT',
        ack: { revision: incoming.revision, status: 'blocked', reason: 'INVALID_ENDPOINT' },
      };
    }
    if (incoming.spkiPin !== undefined) {
      if (!isValidRelaySpkiPin(incoming.spkiPin)) {
        return {
          decision: 'blocked',
          reason: 'INVALID_ENDPOINT',
          ack: { revision: incoming.revision, status: 'blocked', reason: 'INVALID_ENDPOINT' },
        };
      }
      normalizedPin = incoming.spkiPin;
    }
  }

  // Anti-lockout guardrail: never overwrite working credentials with a self-signed SPKI pin
  // when the mobile binary lacks `tidehand-pinned-transport`.
  if (normalizedPin && !context.supportsPinnedTransport) {
    return {
      decision: 'blocked',
      reason: 'PINNED_TRANSPORT_UNAVAILABLE',
      ack: {
        revision: incoming.revision,
        status: 'blocked',
        reason: 'PINNED_TRANSPORT_UNAVAILABLE',
      },
    };
  }

  const prevUrl = (currentCred.relayUrl ?? '').trim();
  const prevPin = currentCred.relayPin?.trim() || undefined;
  const endpointChanged = prevUrl !== normalizedUrl || prevPin !== normalizedPin;
  const revisionChanged = localRev !== incoming.revision;

  const nextCred: TCred = {
    ...currentCred,
    relayUrl: normalizedUrl,
    relayPin: normalizedPin,
    relayConfigRevision: incoming.revision,
  };
  if (normalizedPin === undefined) {
    delete (nextCred as { relayPin?: string }).relayPin;
  }

  if (!endpointChanged) {
    return {
      decision: 'noop',
      nextCred,
      credChanged: revisionChanged,
      ack: { revision: incoming.revision, status: 'applied' },
    };
  }

  // Only reconnect when currently riding the old relay; LAN/Overlay sessions stay uninterrupted.
  const shouldReconnectRelay = context.currentRoute === 'relay' && context.cutoverImminent === true;
  return {
    decision: 'apply',
    nextCred,
    endpointChanged: true,
    shouldReconnectRelay,
    ack: { revision: incoming.revision, status: 'applied' },
  };
}
