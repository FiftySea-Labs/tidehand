import { REMOTE_ACTION_CONTRACTS, type CoreHostActionName, type CoreHostActionSchemaMap } from './action-contracts';
import { computeAllowlistHash, getRemoteActionTimeoutMs } from './allowlist';
import type { EncryptedSession } from './crypto/session';
import type { RemoteCompressionProvider } from './crypto/types';
import type { RemoteMessage } from './messages';
import { DualLaneScheduler } from './scheduler';
import type { TransportLink, WirePacket } from './transport';
import {
  REMOTE_PROTOCOL_VERSION,
  RemoteProtocolError,
  type EffectiveAclView,
  type RelayEndpointDescriptor,
  type RemoteLane,
  type RemoteTopic,
} from './types';
import { compareRemoteVersion, MIN_SUPPORTED_HOST_VERSION } from './version';

export interface RpcClientError {
  code: string;
  details?: Record<string, unknown>;
}

export interface SessionReadyInfo {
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

export type TopicEventHandler = (event: Extract<RemoteMessage, { kind: 'topic.event' }>) => void;

export interface RemoteRpcClientOptions {
  session: EncryptedSession;
  link: TransportLink;
  /** Optional pre-E2EE raw DEFLATE provider activated when the host negotiates `compress-v1`. */
  compression?: RemoteCompressionProvider;
  appVersion?: string;
  minHostVersion?: string;
  capabilities?: readonly string[];
  onTopicEvent?: TopicEventHandler;
  onRpcTimeout?: (info: { action: string; id: string }) => void;
  onClosed?: (code: number, reason: string) => void;
}

/**
 * Typed encrypted RPC, topic subscription, and sliding-window bulk transfer
 * client shared by Expo Mobile and Node E2E integration tests (M09/M10/M11/M13).
 */
export class RemoteRpcClient {
  sessionReads?: import('./session-reads').SessionReads;
  private readonly scheduler = new DualLaneScheduler();
  private readonly pendingRpc = new Map<
    string,
    { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }
  >();
  private readonly topicListeners = new Set<TopicEventHandler>();
  private readonly bulkAckListeners = new Map<string, (ack: Extract<RemoteMessage, { kind: 'bulk.ack' }>) => void>();
  private pendingHello: { resolve: (info: SessionReadyInfo) => void; reject: (err: Error) => void } | undefined;
  private peerNoRedundantAck = false;
  private negotiatedCapabilities = new Set<string>();
  private nextId = 1;
  private closed = false;
  private readonly offFrame: () => void;
  private readonly offClose: () => void;

  constructor(private readonly options: RemoteRpcClientOptions) {
    if (options.onTopicEvent) this.topicListeners.add(options.onTopicEvent);
    this.scheduler.attachLink(options.link);
    this.offFrame = options.link.onFrame((raw) => this.handleWireText(raw));
    this.offClose = options.link.onClose((code, reason) => this.teardown(code, reason));
  }

  hasNegotiatedCapability(capability: string): boolean {
    return this.negotiatedCapabilities.has(capability);
  }

  onTopicEvent(listener: TopicEventHandler): () => void {
    this.topicListeners.add(listener);
    return () => this.topicListeners.delete(listener);
  }

  private sendEncrypted(message: RemoteMessage, lane: RemoteLane = 'control', idPrefix = 'msg'): void {
    if (this.closed) throw new RemoteProtocolError('TRANSPORT_CLOSED');
    const frame = this.options.session.encrypt(lane, message);
    const packet: WirePacket = { kind: 'frame', frame, msgId: `${lane}:${frame.seq}` };
    this.scheduler.enqueue({
      id: `${idPrefix}:${lane}:${frame.seq}`,
      lane,
      data: JSON.stringify(packet),
    });
  }

  private handleWireText(raw: string): void {
    if (this.closed) return;
    let packet: WirePacket;
    try {
      packet = JSON.parse(raw) as WirePacket;
    } catch {
      return;
    }
    if (packet.kind === 'ack') {
      this.scheduler.acknowledge(`${packet.lane}:${packet.ackSeq}`);
      return;
    }
    if (packet.kind === 'session.reset') {
      // Unauthenticated reset signals never trigger credential wipe (`4410`);
      // close the stale E2EE session immediately so recovery performs a fresh handshake.
      this.close(1001, 'host_session_reset');
      return;
    }
    if (packet.kind !== 'frame') return;

    let decrypted: { lane: RemoteLane; seq: number; message: RemoteMessage };
    try {
      decrypted = this.options.session.decrypt(packet.frame);
    } catch {
      // Session cipher/replay state diverged from the host; tear down immediately
      // so the recovery controller rebuilds a clean E2EE session instead of waiting for RPC_TIMEOUT.
      this.close(1008, 'e2ee_decrypt_failed');
      return;
    }

    if (packet.msgId && !this.scheduler.acceptInboundId(packet.msgId)) return;

    const msg = decrypted.message;
    if (msg.kind === 'session.ready') {
      this.negotiatedCapabilities = new Set(msg.capabilities);
      if (this.negotiatedCapabilities.has('no-redundant-ack-v1')) {
        this.peerNoRedundantAck = true;
      }
      if (this.negotiatedCapabilities.has('compress-v1') && this.options.compression) {
        this.options.session.enableCompression(this.options.compression);
      }
    }

    // Only send wire-level ACKs to legacy peers or when explicitly requested on a frame.
    if (!this.peerNoRedundantAck || packet.ackRequired === true) {
      const ackPacket: WirePacket = { kind: 'ack', ackSeq: decrypted.seq, lane: decrypted.lane };
      this.scheduler.enqueue({
        id: `ack:${decrypted.lane}:${decrypted.seq}`,
        lane: 'control',
        data: JSON.stringify(ackPacket),
      });
    }

    if (msg.kind === 'session.ready') {
      const pending = this.pendingHello;
      this.pendingHello = undefined;
      const minHostVersion = this.options.minHostVersion ?? MIN_SUPPORTED_HOST_VERSION;
      if (compareRemoteVersion(msg.hostVersion, minHostVersion) < 0) {
        pending?.reject(
          new RemoteProtocolError('HOST_UPGRADE_REQUIRED', {
            hostVersion: msg.hostVersion,
            minHostVersion,
            direction: 'upgrade_desktop',
          }),
        );
        return;
      }
      pending?.resolve({
        protocolVersion: msg.protocolVersion,
        hostId: msg.hostId,
        hostName: msg.hostName,
        hostVersion: msg.hostVersion,
        ...(msg.hostCommit ? { hostCommit: msg.hostCommit } : {}),
        ...(msg.minClientVersion ? { minClientVersion: msg.minClientVersion } : {}),
        allowlistHash: msg.allowlistHash,
        allowlistMatched: msg.allowlistMatched,
        capabilities: msg.capabilities,
        serverTime: msg.serverTime,
        ...(msg.effectiveAcl ? { effectiveAcl: msg.effectiveAcl } : {}),
        ...(msg.lanHint ? { lanHint: msg.lanHint } : {}),
        ...(msg.lanHints?.length ? { lanHints: msg.lanHints } : {}),
        ...(msg.overlayHints?.length ? { overlayHints: msg.overlayHints } : {}),
        ...(msg.relayEndpoint ? { relayEndpoint: msg.relayEndpoint } : {}),
      });
      return;
    }

    if (msg.kind === 'rpc.result') {
      if (msg.id === 'session.hello' && !msg.ok && this.pendingHello) {
        const pending = this.pendingHello;
        this.pendingHello = undefined;
        pending.reject(new RemoteProtocolError(msg.error.code, msg.error.details));
        return;
      }
      const entry = this.pendingRpc.get(msg.id);
      if (!entry) return;
      this.pendingRpc.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.ok) {
        entry.resolve(msg.value);
      } else {
        entry.reject(new RemoteProtocolError(msg.error.code, msg.error.details));
      }
      return;
    }

    if (msg.kind === 'topic.event') {
      this.sessionReads?.event(msg.type, msg.payload);
      for (const fn of this.topicListeners) fn(msg);
      return;
    }

    if (msg.kind === 'bulk.ack') {
      this.bulkAckListeners.get(msg.transferId)?.(msg);
    }
  }

  async hello(timeoutMs = 10_000, signal?: AbortSignal): Promise<SessionReadyInfo> {
    if (signal?.aborted) {
      throw new RemoteProtocolError('TRANSPORT_ABORTED');
    }
    const caps = [...(this.options.capabilities ?? [])];
    const hash = computeAllowlistHash(new Set(caps));
    return new Promise<SessionReadyInfo>((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
      };
      const onAbort = () => {
        if (this.pendingHello) {
          this.pendingHello = undefined;
          cleanup();
          reject(new RemoteProtocolError('TRANSPORT_ABORTED'));
        }
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      const timer = setTimeout(() => {
        if (this.pendingHello) {
          this.pendingHello = undefined;
          cleanup();
          reject(new RemoteProtocolError('RPC_TIMEOUT'));
        }
      }, timeoutMs);
      timer.unref?.();
      this.pendingHello = {
        resolve: (info) => {
          cleanup();
          resolve(info);
        },
        reject: (err) => {
          cleanup();
          reject(err);
        },
      };
      this.sendEncrypted(
        {
          kind: 'session.hello',
          protocolVersion: REMOTE_PROTOCOL_VERSION,
          appVersion: this.options.appVersion ?? '0.1.0',
          minHostVersion: this.options.minHostVersion ?? MIN_SUPPORTED_HOST_VERSION,
          allowlistHash: hash,
          capabilities: caps,
        },
        'control',
        'hello',
      );
    });
  }

  async invoke<K extends CoreHostActionName>(
    action: K,
    input?: CoreHostActionSchemaMap[K]['input'],
    timeoutOverrideMs?: number,
  ): Promise<CoreHostActionSchemaMap[K]['output']>;
  async invoke<T = unknown>(action: string, input?: Record<string, unknown>, timeoutOverrideMs?: number): Promise<T>;
  async invoke<T = unknown>(
    action: string,
    input: Record<string, unknown> = {},
    timeoutOverrideMs?: number,
  ): Promise<T> {
    if (this.closed) throw new RemoteProtocolError('TRANSPORT_CLOSED');
    const send = () => this.invokeOnce<T>(action, input, timeoutOverrideMs);
    return this.sessionReads ? (this.sessionReads.invoke(action, input, send) as Promise<T>) : send();
  }

  private async invokeOnce<T>(action: string, input: Record<string, unknown>, timeoutOverrideMs?: number): Promise<T> {
    if (this.closed) throw new RemoteProtocolError('TRANSPORT_CLOSED');
    const id = `rpc-${this.nextId++}`;
    const contractTimeout = Object.hasOwn(REMOTE_ACTION_CONTRACTS, action)
      ? REMOTE_ACTION_CONTRACTS[action]?.timeoutMs
      : undefined;
    const timeoutMs = timeoutOverrideMs ?? contractTimeout ?? getRemoteActionTimeoutMs(action);

    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pendingRpc.delete(id)) {
          this.options.onRpcTimeout?.({ action, id });
          reject(new RemoteProtocolError('RPC_TIMEOUT', { action }));
        }
      }, timeoutMs);
      timer.unref?.();

      this.pendingRpc.set(id, {
        resolve: (val) => resolve(val as T),
        reject,
        timer,
      });

      this.sendEncrypted({ kind: 'rpc.invoke', id, action, input, timeoutMs }, 'control', id);
    });
  }

  async subscribe(topics: RemoteTopic[], timeoutMs = 10_000): Promise<{ topics: RemoteTopic[] }> {
    const id = `sub-${this.nextId++}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pendingRpc.delete(id)) reject(new RemoteProtocolError('RPC_TIMEOUT'));
      }, timeoutMs);
      timer.unref?.();
      this.pendingRpc.set(id, {
        resolve: (val) => resolve(val as { topics: RemoteTopic[] }),
        reject,
        timer,
      });
      this.sendEncrypted({ kind: 'topic.subscribe', id, topics }, 'control', id);
    });
  }

  async unsubscribe(topics: RemoteTopic[], timeoutMs = 10_000): Promise<{ topics: RemoteTopic[] }> {
    const id = `unsub-${this.nextId++}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pendingRpc.delete(id)) reject(new RemoteProtocolError('RPC_TIMEOUT'));
      }, timeoutMs);
      timer.unref?.();
      this.pendingRpc.set(id, {
        resolve: (val) => resolve(val as { topics: RemoteTopic[] }),
        reject,
        timer,
      });
      this.sendEncrypted({ kind: 'topic.unsubscribe', id, topics }, 'control', id);
    });
  }

  /**
   * Immediately cancels all in-flight RPCs (e.g. when switching back to the local host)
   * without waiting for individual action timeouts to expire.
   */
  cancelPending(reason = 'rpc_cancelled'): void {
    for (const [id, entry] of this.pendingRpc) {
      clearTimeout(entry.timer);
      entry.reject(new RemoteProtocolError('RPC_CANCELLED', { id, reason }));
    }
    this.pendingRpc.clear();
  }

  /**
   * Sends a single bulk chunk and resolves on its corresponding `bulk.ack`.
   * Used by M13 sliding-window upload (max 4 in-flight chunks, 256 KiB each).
   */
  sendBulkChunk(
    chunk: Extract<RemoteMessage, { kind: 'bulk.chunk' }>,
    onAck: (ack: Extract<RemoteMessage, { kind: 'bulk.ack' }>) => void,
  ): void {
    this.bulkAckListeners.set(chunk.transferId, onAck);
    this.sendEncrypted(chunk, 'bulk', `bulk-${chunk.transferId}-${chunk.index}`);
  }

  clearBulkListener(transferId: string): void {
    this.bulkAckListeners.delete(transferId);
  }

  private teardown(code: number, reason: string): void {
    if (this.closed) return;
    this.closed = true;
    this.sessionReads?.close();
    this.scheduler.detachLink(false);
    if (this.pendingHello) {
      const p = this.pendingHello;
      this.pendingHello = undefined;
      p.reject(new RemoteProtocolError('TRANSPORT_CLOSED', { code, reason }));
    }
    for (const [id, entry] of this.pendingRpc) {
      clearTimeout(entry.timer);
      entry.reject(new RemoteProtocolError('TRANSPORT_CLOSED', { id, code, reason }));
    }
    this.pendingRpc.clear();
    // Notify any active bulk upload chunk listeners before clearing so callers fail fast
    // with TRANSPORT_CLOSED instead of hanging indefinitely when a socket drops mid-upload.
    const bulkListeners = [...this.bulkAckListeners.entries()];
    this.bulkAckListeners.clear();
    for (const [transferId, onAck] of bulkListeners) {
      try {
        onAck({
          kind: 'bulk.ack',
          transferId,
          receivedIndex: -1,
          ok: false,
          errorCode: 'TRANSPORT_CLOSED',
        });
      } catch {
        // Isolate listener exceptions during socket teardown.
      }
    }
    this.options.onClosed?.(code, reason);
  }

  close(code = 1000, reason = 'client_closed'): void {
    this.offFrame();
    this.offClose();
    this.options.link.close(code, reason);
    this.options.session.close();
    this.teardown(code, reason);
  }
}
