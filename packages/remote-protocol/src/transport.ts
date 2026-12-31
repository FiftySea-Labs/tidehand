import type { EncryptedFrame, HandshakeMessage } from './crypto/types';
import type { RemoteLane } from './types';

/** Standardized WebSocket close codes shared between relay, host, and mobile. */
export const RELAY_CLOSE_VERSION_MISMATCH = 4400;
export const RELAY_CLOSE_AUTH_FAILED = 4401;
export const RELAY_CLOSE_REPLACED = 4409;
export const RELAY_CLOSE_DEVICE_REMOVED = 4410;
export const RELAY_CLOSE_TOO_MANY_CONNECTIONS = 4429;
export const RELAY_CLOSE_CONGESTED = 1013;

export type TransportMode = 'lan' | 'overlay' | 'relay';

/** Returns true for direct host routes that bypass the public relay (physical LAN or virtual overlay LAN). */
export function isDirectTransportMode(mode: TransportMode): boolean {
  return mode === 'lan' || mode === 'overlay';
}

/**
 * Minimal routing metadata visible to the zero-knowledge WebSocket relay (M02).
 * All business payloads travel exclusively inside `ciphertext` or end-to-end
 * authenticated handshake envelopes.
 */
export interface RelayEnvelope {
  v: 1;
  kind:
    | 'register'
    | 'registered'
    | 'presence'
    | 'forward'
    | 'ping'
    | 'pong'
    | 'error'
    | 'webhook.deliver'
    | 'webhook.reply'
    | 'webhook.quota';
  /** Overwritten authoritatively by the relay from the authenticated socket. */
  from?: string;
  /** Target anonymous hostId or deviceId within the same pairing domain. */
  to?: string;
  msgId?: string;
  lane?: RemoteLane;
  /** Opaque end-to-end encrypted or handshake payload JSON string. */
  ciphertext?: string;
  /** Control-plane metadata for register/registered/presence/error only. */
  payload?: Record<string, unknown>;
}

/** End-to-end wire packet exchanged inside either LAN WS or Relay `forward.ciphertext`. */
export type WirePacket =
  | { kind: 'handshake'; message: HandshakeMessage }
  | { kind: 'frame'; frame: EncryptedFrame; msgId?: string; ackRequired?: boolean }
  | { kind: 'ack'; ackSeq: number; lane: RemoteLane }
  | { kind: 'session.reset'; code: number; reason: string; sessionId?: string };

/** Unified low-level transport link implemented by LAN WS and Relay WS adapters. */
export interface TransportLink {
  readonly mode: TransportMode;
  send(lane: RemoteLane, data: string): void;
  bufferedAmount(): number;
  close(code?: number, reason?: string): void;
  onOpen(listener: () => void): () => void;
  onFrame(listener: (data: string) => void): () => void;
  onDrain(listener: () => void): () => void;
  onClose(listener: (code: number, reason: string) => void): () => void;
  setHeartbeatPaused?(paused: boolean): void;
}
