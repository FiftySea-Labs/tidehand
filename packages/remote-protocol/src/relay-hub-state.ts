/**
 * Platform-agnostic zero-knowledge Relay Hub frame routing and state machine.
 *
 * Shared by both the self-hosted Node Relay (`packages/remote-relay`) and the
 * Cloudflare Durable Object Relay (`services/relay-cf`) so both runtimes enforce
 * identical protocol version checks, frame size ceilings, sender `from` anti-spoofing,
 * burst/congestion guards, presence envelopes, and synchronous webhook reply tracking.
 */
import { RELAY_CLOSE_CONGESTED, RELAY_CLOSE_VERSION_MISMATCH, type RelayEnvelope } from './transport';
import { MAX_FRAME_BYTES, REMOTE_PROTOCOL_VERSION } from './types';
import { validateWebhookSyncReply, type WebhookSyncReply } from './webhook-seal';

export interface RelaySenderMeta {
  readonly peerId: string;
  readonly hostId: string;
  readonly role: 'host' | 'device';
}

export interface RelayBurstBucket {
  windowStart: number;
  count: number;
  bulkCount: number;
}

export interface RelayBurstLimits {
  readonly windowMs: number;
  readonly maxBulkFramesPerWindow: number;
  readonly maxHardFramesPerWindow: number;
}

export type RelayBurstVerdict = 'ok' | 'bulk_congested' | 'hard_congested';

export type RelayInboundDecision =
  | { readonly action: 'ignore' }
  | { readonly action: 'reply'; readonly envelope: RelayEnvelope }
  | { readonly action: 'close'; readonly code: number; readonly reason: string }
  | { readonly action: 'webhook_reply'; readonly reply: WebhookSyncReply }
  | { readonly action: 'forward'; readonly targetId: string; readonly envelope: RelayEnvelope };

export function buildRegisteredEnvelope(params: {
  peerId: string;
  hostId: string;
  role: 'host' | 'device';
  hostOnline: boolean;
  pendingWebhookCount?: number;
}): RelayEnvelope {
  return {
    v: 1,
    kind: 'registered',
    payload: {
      peerId: params.peerId,
      hostId: params.hostId,
      role: params.role,
      protocolVersion: REMOTE_PROTOCOL_VERSION,
      hostOnline: params.hostOnline,
      ...(params.pendingWebhookCount !== undefined ? { pendingWebhookCount: params.pendingWebhookCount } : {}),
    },
  };
}

export function buildPresenceEnvelope(params: { peerId: string; online: boolean; reason?: string }): RelayEnvelope {
  return {
    v: 1,
    kind: 'presence',
    payload: {
      peerId: params.peerId,
      online: params.online,
      ...(params.reason ? { reason: params.reason } : {}),
    },
  };
}

export function buildRelayErrorEnvelope(params: {
  code: string;
  msgId?: string;
  to?: string;
  maxBytes?: number;
}): RelayEnvelope {
  return {
    v: 1,
    kind: 'error',
    ...(params.msgId ? { msgId: params.msgId } : {}),
    ...(params.to ? { to: params.to } : {}),
    payload: {
      code: params.code,
      ...(params.maxBytes !== undefined ? { maxBytes: params.maxBytes } : {}),
    },
  };
}

/**
 * Evaluates a per-connection sliding-window burst guard (used by Cloudflare DO
 * and optional in self-hosted relays). Mutates or replaces the bucket in place.
 */
export function evaluateRelayBurstWindow(
  buckets: Map<string, RelayBurstBucket>,
  connId: string,
  lane: 'control' | 'bulk',
  now: number,
  limits: RelayBurstLimits,
): RelayBurstVerdict {
  let bucket = buckets.get(connId);
  if (!bucket || now - bucket.windowStart >= limits.windowMs) {
    bucket = { windowStart: now, count: 0, bulkCount: 0 };
    buckets.set(connId, bucket);
  }
  bucket.count++;
  if (lane === 'bulk') bucket.bulkCount++;
  if (bucket.count > limits.maxHardFramesPerWindow) return 'hard_congested';
  if (lane === 'bulk' && bucket.bulkCount > limits.maxBulkFramesPerWindow) return 'bulk_congested';
  return 'ok';
}

export interface RouteRelayInboundParams {
  readonly sender: RelaySenderMeta;
  readonly byteLength: number;
  readonly rawText: string;
  readonly maxFrameBytes?: number;
  readonly checkBurst?: (lane: 'control' | 'bulk') => RelayBurstVerdict;
  readonly resolveTarget: (targetId: string) => { exists: boolean; bulkCongested?: boolean };
}

/**
 * Single source of truth for inbound Relay WebSocket frame routing.
 * Parses and validates the outer RelayEnvelope, handles `ping` and `webhook.reply`,
 * enforces burst/target/congestion guards, and authoritatively overwrites `from`
 * on forwarded ciphertext envelopes so peers can never spoof sender identity.
 */
export function routeRelayInboundFrame(params: RouteRelayInboundParams): RelayInboundDecision {
  const maxBytes = params.maxFrameBytes ?? MAX_FRAME_BYTES;
  if (params.byteLength > maxBytes) {
    return {
      action: 'reply',
      envelope: buildRelayErrorEnvelope({ code: 'PAYLOAD_TOO_LARGE', maxBytes }),
    };
  }

  let env: RelayEnvelope;
  try {
    env = JSON.parse(params.rawText) as RelayEnvelope;
  } catch {
    return { action: 'reply', envelope: buildRelayErrorEnvelope({ code: 'BAD_REQUEST' }) };
  }

  if (!env || typeof env !== 'object' || env.v !== 1 || typeof env.kind !== 'string') {
    return {
      action: 'close',
      code: RELAY_CLOSE_VERSION_MISMATCH,
      reason: 'unsupported protocol version',
    };
  }

  if (env.kind === 'ping') {
    return {
      action: 'reply',
      envelope: {
        v: 1,
        kind: 'pong',
        ...(env.msgId ? { msgId: env.msgId } : {}),
      },
    };
  }

  if (env.kind === 'webhook.reply' && params.sender.role === 'host') {
    const reply = validateWebhookSyncReply(env.payload);
    return reply ? { action: 'webhook_reply', reply } : { action: 'ignore' };
  }

  if (env.kind !== 'forward') {
    return { action: 'ignore' };
  }

  const lane: 'control' | 'bulk' = env.lane === 'bulk' ? 'bulk' : 'control';
  const targetId = typeof env.to === 'string' ? env.to : '';

  if (params.checkBurst) {
    const burst = params.checkBurst(lane);
    if (burst === 'hard_congested') {
      return { action: 'close', code: RELAY_CLOSE_CONGESTED, reason: 'relay congested' };
    }
    if (burst === 'bulk_congested') {
      return {
        action: 'reply',
        envelope: buildRelayErrorEnvelope({
          code: 'BULK_CONGESTED',
          msgId: env.msgId,
          to: targetId || undefined,
        }),
      };
    }
  }

  const target = targetId ? params.resolveTarget(targetId) : { exists: false };
  if (!target.exists) {
    return {
      action: 'reply',
      envelope: buildRelayErrorEnvelope({
        code: 'PEER_OFFLINE',
        msgId: env.msgId,
        to: targetId || undefined,
      }),
    };
  }

  if (typeof env.ciphertext !== 'string' || env.ciphertext.length === 0) {
    return {
      action: 'reply',
      envelope: buildRelayErrorEnvelope({ code: 'BAD_REQUEST', msgId: env.msgId }),
    };
  }

  if (lane === 'bulk' && target.bulkCongested) {
    return {
      action: 'reply',
      envelope: buildRelayErrorEnvelope({
        code: 'BULK_CONGESTED',
        msgId: env.msgId,
        to: targetId,
      }),
    };
  }

  // Authoritatively overwrite `from` from the authenticated sender metadata.
  const outbound: RelayEnvelope = {
    v: 1,
    kind: 'forward',
    from: params.sender.peerId,
    to: targetId,
    ...(env.msgId ? { msgId: env.msgId } : {}),
    lane,
    ciphertext: env.ciphertext,
  };
  return { action: 'forward', targetId, envelope: outbound };
}

export interface WebhookReplyTracker {
  wait(deliveryId: string, timeoutMs: number): Promise<WebhookSyncReply | null>;
  resolve(reply: WebhookSyncReply): boolean;
  cancel(deliveryId: string): void;
  clear(): void;
}

/**
 * Shared synchronous online webhook reply waiter with bounded timeout cleanup.
 */
export function createWebhookReplyTracker(): WebhookReplyTracker {
  const waiters = new Map<
    string,
    { resolve: (reply: WebhookSyncReply | null) => void; timer: ReturnType<typeof setTimeout> }
  >();
  const cancel = (deliveryId: string) => {
    const entry = waiters.get(deliveryId);
    if (!entry) return;
    waiters.delete(deliveryId);
    clearTimeout(entry.timer);
    entry.resolve(null);
  };
  return {
    wait(deliveryId, timeoutMs) {
      cancel(deliveryId);
      return new Promise<WebhookSyncReply | null>((resolve) => {
        const timer = setTimeout(() => {
          if (waiters.get(deliveryId)?.timer === timer) {
            waiters.delete(deliveryId);
            resolve(null);
          }
        }, timeoutMs);
        waiters.set(deliveryId, { resolve, timer });
      });
    },
    resolve(reply) {
      const entry = waiters.get(reply.deliveryId);
      if (!entry) return false;
      waiters.delete(reply.deliveryId);
      clearTimeout(entry.timer);
      entry.resolve(reply);
      return true;
    },
    cancel,
    clear() {
      for (const entry of waiters.values()) {
        clearTimeout(entry.timer);
        entry.resolve(null);
      }
      waiters.clear();
    },
  };
}
