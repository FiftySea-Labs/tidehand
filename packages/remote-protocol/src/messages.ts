import { validateRelayBaseUrl } from './relay-codec';
import { isValidRelaySpkiPin } from './relay-pin';
import {
  isValidRemoteTopic,
  MAX_PAYLOAD_DEPTH,
  MAX_PAYLOAD_NODES,
  MAX_PAYLOAD_STRING_CHARS,
  type EffectiveAclView,
  type RelayEndpointDescriptor,
  type RemoteTopic,
} from './types';

/**
 * Decrypted application-level messages exchanged between a paired mobile client
 * and the Mac desktop host gateway (M01).
 */
export type RemoteMessage =
  | {
      kind: 'session.hello';
      protocolVersion: number;
      appVersion: string;
      minHostVersion?: string;
      allowlistHash: string;
      capabilities: string[];
    }
  | {
      kind: 'session.ready';
      protocolVersion: number;
      hostId: string;
      hostName: string;
      hostVersion: string;
      hostCommit?: string;
      minClientVersion?: string;
      allowlistHash: string;
      allowlistMatched: boolean;
      capabilities: string[];
      serverTime: number;
      effectiveAcl?: EffectiveAclView;
      lanHint?: string;
      lanHints?: string[];
      overlayHints?: string[];
      relayEndpoint?: RelayEndpointDescriptor;
    }
  | {
      kind: 'rpc.invoke';
      id: string;
      action: string;
      input?: Record<string, unknown>;
      timeoutMs?: number;
    }
  | {
      kind: 'rpc.result';
      id: string;
      ok: true;
      value: unknown;
    }
  | {
      kind: 'rpc.result';
      id: string;
      ok: false;
      error: { code: string; details?: Record<string, unknown> };
    }
  | {
      kind: 'topic.subscribe';
      id: string;
      topics: RemoteTopic[];
    }
  | {
      kind: 'topic.unsubscribe';
      id: string;
      topics: RemoteTopic[];
    }
  | {
      kind: 'topic.event';
      topic: RemoteTopic;
      seq: number;
      type: string;
      payload: Record<string, unknown>;
    }
  | {
      kind: 'bulk.chunk';
      transferId: string;
      index: number;
      total: number;
      dataB64: string;
      sha256?: string;
    }
  | {
      kind: 'bulk.ack';
      transferId: string;
      receivedIndex: number;
      ok: boolean;
      errorCode?: string;
    };

/**
 * Recursively validates untrusted JSON payload structure against prototype
 * pollution, excessive nesting, node count exhaustion, and string bloat.
 */
export function isValidPayloadValue(
  value: unknown,
  depth = 0,
  state: { nodes: number; size: number } = { nodes: 0, size: 0 },
): boolean {
  if (++state.nodes > MAX_PAYLOAD_NODES || depth > MAX_PAYLOAD_DEPTH) return false;
  if (value === null || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (typeof value === 'string') {
    state.size += value.length;
    return state.size <= MAX_PAYLOAD_STRING_CHARS;
  }
  if (Array.isArray(value)) {
    return value.every((item) => isValidPayloadValue(item, depth + 1, state));
  }
  if (typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype) {
    return false;
  }
  return Object.entries(value as Record<string, unknown>).every(
    ([key, item]) =>
      key.length < 160 &&
      key !== '__proto__' &&
      key !== 'constructor' &&
      key !== 'prototype' &&
      (item === undefined || isValidPayloadValue(item, depth + 1, state)),
  );
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(
    value && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype,
  );
}

function isShortId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 160;
}

/** Validates an untrusted `RelayEndpointDescriptor` delivered over E2EE. */
export function isValidRelayEndpointDescriptor(raw: unknown): raw is RelayEndpointDescriptor {
  if (!isPlainRecord(raw)) return false;
  if (raw.mode !== 'default' && raw.mode !== 'custom' && raw.mode !== 'lan_only') return false;
  if (typeof raw.url !== 'string' || raw.url.length > 256) return false;
  if (raw.mode === 'lan_only') {
    if (raw.url !== '' || raw.spkiPin !== undefined) return false;
  } else {
    if (!raw.url) return false;
    try {
      validateRelayBaseUrl(raw.url);
    } catch {
      return false;
    }
  }
  if (raw.spkiPin !== undefined && (typeof raw.spkiPin !== 'string' || !isValidRelaySpkiPin(raw.spkiPin))) {
    return false;
  }
  if (typeof raw.revision !== 'number' || !Number.isSafeInteger(raw.revision) || raw.revision <= 0) return false;
  if (typeof raw.updatedAt !== 'number' || !Number.isFinite(raw.updatedAt) || raw.updatedAt < 0) return false;
  return true;
}

/** Validates an untrusted decrypted JSON object as a well-formed RemoteMessage. */
export function isValidRemoteMessage(raw: unknown): raw is RemoteMessage {
  if (!isPlainRecord(raw) || typeof raw.kind !== 'string') return false;
  switch (raw.kind) {
    case 'session.hello':
      return (
        typeof raw.protocolVersion === 'number' &&
        Number.isSafeInteger(raw.protocolVersion) &&
        raw.protocolVersion > 0 &&
        typeof raw.appVersion === 'string' &&
        raw.appVersion.length <= 64 &&
        (raw.minHostVersion === undefined ||
          (typeof raw.minHostVersion === 'string' && raw.minHostVersion.length <= 64)) &&
        typeof raw.allowlistHash === 'string' &&
        raw.allowlistHash.length <= 32 &&
        Array.isArray(raw.capabilities) &&
        raw.capabilities.length <= 64 &&
        raw.capabilities.every((c) => typeof c === 'string' && c.length <= 64)
      );
    case 'session.ready':
      return (
        typeof raw.protocolVersion === 'number' &&
        Number.isSafeInteger(raw.protocolVersion) &&
        isShortId(raw.hostId) &&
        typeof raw.hostName === 'string' &&
        typeof raw.hostVersion === 'string' &&
        (raw.hostCommit === undefined || (typeof raw.hostCommit === 'string' && raw.hostCommit.length <= 64)) &&
        (raw.minClientVersion === undefined ||
          (typeof raw.minClientVersion === 'string' && raw.minClientVersion.length <= 64)) &&
        typeof raw.allowlistHash === 'string' &&
        typeof raw.allowlistMatched === 'boolean' &&
        Array.isArray(raw.capabilities) &&
        typeof raw.serverTime === 'number' &&
        (raw.effectiveAcl === undefined || isPlainRecord(raw.effectiveAcl)) &&
        (raw.lanHint === undefined || (typeof raw.lanHint === 'string' && raw.lanHint.length <= 128)) &&
        (raw.lanHints === undefined ||
          (Array.isArray(raw.lanHints) &&
            raw.lanHints.length <= 16 &&
            raw.lanHints.every((item) => typeof item === 'string' && item.length <= 128))) &&
        (raw.overlayHints === undefined ||
          (Array.isArray(raw.overlayHints) &&
            raw.overlayHints.length <= 16 &&
            raw.overlayHints.every((item) => typeof item === 'string' && item.length <= 160))) &&
        (raw.relayEndpoint === undefined || isValidRelayEndpointDescriptor(raw.relayEndpoint))
      );
    case 'rpc.invoke':
      return (
        isShortId(raw.id) &&
        typeof raw.action === 'string' &&
        raw.action.length > 0 &&
        raw.action.length <= 128 &&
        (raw.input === undefined || (isPlainRecord(raw.input) && isValidPayloadValue(raw.input))) &&
        (raw.timeoutMs === undefined ||
          (typeof raw.timeoutMs === 'number' && Number.isFinite(raw.timeoutMs) && raw.timeoutMs > 0))
      );
    case 'rpc.result':
      if (!isShortId(raw.id) || typeof raw.ok !== 'boolean') return false;
      if (raw.ok) return true;
      return isPlainRecord(raw.error) && typeof raw.error.code === 'string';
    case 'topic.subscribe':
    case 'topic.unsubscribe':
      return (
        isShortId(raw.id) &&
        Array.isArray(raw.topics) &&
        raw.topics.length <= 64 &&
        raw.topics.every((topic) => isValidRemoteTopic(topic))
      );
    case 'topic.event':
      return (
        isValidRemoteTopic(raw.topic) &&
        typeof raw.seq === 'number' &&
        Number.isSafeInteger(raw.seq) &&
        raw.seq >= 0 &&
        typeof raw.type === 'string' &&
        raw.type.length > 0 &&
        raw.type.length <= 64 &&
        isPlainRecord(raw.payload)
      );
    case 'bulk.chunk':
      return (
        isShortId(raw.transferId) &&
        typeof raw.index === 'number' &&
        Number.isSafeInteger(raw.index) &&
        raw.index >= 0 &&
        typeof raw.total === 'number' &&
        Number.isSafeInteger(raw.total) &&
        raw.total > 0 &&
        raw.index < raw.total &&
        typeof raw.dataB64 === 'string' &&
        (raw.sha256 === undefined || typeof raw.sha256 === 'string')
      );
    case 'bulk.ack':
      return (
        isShortId(raw.transferId) &&
        typeof raw.receivedIndex === 'number' &&
        Number.isSafeInteger(raw.receivedIndex) &&
        typeof raw.ok === 'boolean' &&
        (raw.errorCode === undefined || typeof raw.errorCode === 'string')
      );
    default:
      return false;
  }
}
