import {
  createHostHandshake,
  DualLaneScheduler,
  RemoteProtocolError,
  type EncryptedSession,
  type RemoteCompressionProvider,
  type RemoteCryptoProvider,
  type RemoteLane,
  type RemoteMessage,
  type TransportLink,
  type WirePacket,
} from '@tidehand/remote-protocol';
import { nodeCompressionProvider, nodeCryptoProvider } from '@tidehand/remote-protocol/node';
import { createLogger } from '../diagnostics/logger';
import type { RemoteDeviceStore } from './devices';
import type { RemoteDeviceContext, RemoteGateway } from './gateway';
import type { HostIdentity } from './identity';

const sessionLog = createLogger('remote:session');

export interface HostSessionRunnerOptions {
  getIdentity: () => Promise<HostIdentity>;
  devices: RemoteDeviceStore;
  gateway: RemoteGateway;
  link: TransportLink;
  crypto?: RemoteCryptoProvider;
  /** Optional pre-E2EE raw DEFLATE compression provider (defaults to native `node:zlib`). */
  compression?: RemoteCompressionProvider | null;
  now?: () => number;
  onAuthenticated?: (device: RemoteDeviceContext) => void;
  onClosed?: (deviceId?: string) => void;
}

/**
 * Binds any TransportLink (LAN WebSocket or Relay virtual peer link) to the M05
 * 3-message E2EE handshake, DualLaneScheduler, and M01 RemoteGateway.
 */
export function attachHostSessionRunner(options: HostSessionRunnerOptions) {
  const crypto = options.crypto ?? nodeCryptoProvider;
  const compression = options.compression === null ? undefined : (options.compression ?? nodeCompressionProvider);
  const now = options.now ?? Date.now;
  const scheduler = new DualLaneScheduler();
  scheduler.attachLink(options.link);

  let pendingVerifyConfirm:
    | ((confirm: Extract<WirePacket, { kind: 'handshake' }>['message']) => EncryptedSession)
    | undefined;
  let session: EncryptedSession | undefined;
  let deviceCtx: RemoteDeviceContext | undefined;
  let handshakeDeviceId: string | undefined;
  let peerNoRedundantAck = false;
  let closed = false;
  let inboundChain: Promise<void> = Promise.resolve();

  function sendPacket(lane: RemoteLane, packet: WirePacket, id: string, reliable = false): void {
    if (closed) return;
    scheduler.enqueue({ id, lane, data: JSON.stringify(packet), reliable });
  }

  function sendSessionReset(code: number, reason: string, sessionId?: string): void {
    if (closed || options.link.mode !== 'relay') return;
    try {
      const packet: WirePacket = {
        kind: 'session.reset',
        code,
        reason,
        ...(sessionId ? { sessionId } : {}),
      };
      options.link.send('control', JSON.stringify(packet));
    } catch {
      // Best-effort reset hint; client liveness probe still covers older relays/hosts.
    }
  }

  function sendEncrypted(message: RemoteMessage, lane: RemoteLane = 'control'): void {
    if (!session || closed) return;
    const frame = session.encrypt(lane, message);
    sendPacket(lane, { kind: 'frame', frame, msgId: `${lane}:${frame.seq}` }, `out:${lane}:${frame.seq}`);
  }

  function teardown(code?: number, reason?: string): void {
    if (closed) return;
    closed = true;
    const prevDeviceId = deviceCtx?.deviceId;
    session?.close();
    session = undefined;
    pendingVerifyConfirm = undefined;
    handshakeDeviceId = undefined;
    scheduler.detachLink(false);
    if (code !== undefined) options.link.close(code, reason);
    if (prevDeviceId) options.gateway.disconnectDevice(prevDeviceId);
    options.onClosed?.(prevDeviceId);
  }

  const offFrame = options.link.onFrame((raw) => {
    // Serialize handshake + frame decryption strictly in arrival order so async
    // `e2ee.client.init` / `e2ee.client.confirm` never race with `session.hello`.
    inboundChain = inboundChain
      .then(() => handleWireText(raw))
      .catch(() => {
        teardown(1011, 'internal_error');
      });
  });
  const offClose = options.link.onClose(() => teardown());

  async function handleWireText(raw: string): Promise<void> {
    if (closed) return;
    let packet: WirePacket;
    try {
      packet = JSON.parse(raw) as WirePacket;
    } catch {
      teardown(1008, 'malformed_packet');
      return;
    }

    if (packet.kind === 'ack') {
      scheduler.acknowledge(`${packet.lane}:${packet.ackSeq}`);
      return;
    }

    if (packet.kind === 'handshake') {
      try {
        if (packet.message.kind === 'e2ee.client.init') {
          if (typeof packet.message.deviceId === 'string' && packet.message.deviceId.trim()) {
            handshakeDeviceId = packet.message.deviceId.trim();
          }
          const identity = await options.getIdentity();
          const seed = await identity.getSeed();
          let acceptMessage: Extract<WirePacket, { kind: 'handshake' }>['message'];
          try {
            const hostHs = createHostHandshake({
              crypto,
              hostId: identity.hostId,
              hostSeed: seed,
              hostPubKey: identity.hostPubKey,
              lookupDevice: (id) => options.devices.lookupForHandshake(id),
              now,
            });
            const step = hostHs.accept(packet.message);
            acceptMessage = step.acceptMessage;
            const targetDeviceId = packet.message.deviceId;
            pendingVerifyConfirm = (confirmMsg) => {
              if (confirmMsg.kind !== 'e2ee.client.confirm') {
                throw new RemoteProtocolError('E2EE_HANDSHAKE_FAILED');
              }
              const established = step.verifyConfirm(confirmMsg);
              const record = options.devices.getDevice(targetDeviceId);
              deviceCtx = {
                deviceId: targetDeviceId,
                deviceName: record?.name ?? targetDeviceId,
                platform: record?.platform ?? 'unknown',
                clientKind:
                  record?.clientKind ??
                  (record?.platform === 'macos' || record?.platform === 'windows' || record?.platform === 'linux'
                    ? 'desktop'
                    : 'mobile'),
                principalId: record?.principalId || 'owner',
                transportMode: options.link.mode,
              };
              options.devices.touchDevice(targetDeviceId);
              return established;
            };
          } finally {
            seed.fill(0);
          }
          sendPacket('control', { kind: 'handshake', message: acceptMessage }, `hs:accept:${packet.message.sessionId}`);
          return;
        }

        if (packet.message.kind === 'e2ee.client.confirm' && pendingVerifyConfirm) {
          const verify = pendingVerifyConfirm;
          pendingVerifyConfirm = undefined;
          session = verify(packet.message);
          if (deviceCtx) options.onAuthenticated?.(deviceCtx);
          return;
        }

        sessionLog.warn('Remote session rejected unexpected handshake packet', {
          mode: options.link.mode,
          closeCode: 1008,
          code: 'unexpected_handshake',
          ...(handshakeDeviceId ? { deviceId: handshakeDeviceId } : {}),
        });
        teardown(1008, 'unexpected_handshake');
      } catch (error) {
        const code = error instanceof RemoteProtocolError ? error.code : 'E2EE_HANDSHAKE_FAILED';
        const closeCode = code === 'DEVICE_REVOKED' ? 4410 : 4401;
        const reportedDeviceId = deviceCtx?.deviceId ?? handshakeDeviceId;
        sessionLog.warn('Remote session handshake failed', {
          mode: options.link.mode,
          closeCode,
          code,
          ...(reportedDeviceId ? { deviceId: reportedDeviceId } : {}),
        });
        teardown(closeCode, code);
      }
      return;
    }

    if (packet.kind === 'frame') {
      if (!session || !deviceCtx) {
        sessionLog.warn('Remote session rejected unauthenticated frame', {
          mode: options.link.mode,
          closeCode: 4401,
          code: 'unauthenticated_frame',
          ...(handshakeDeviceId ? { deviceId: handshakeDeviceId } : {}),
        });
        sendSessionReset(4401, 'unauthenticated_frame', packet.frame?.sessionId);
        teardown(4401, 'unauthenticated_frame');
        return;
      }
      let decrypted: { lane: RemoteLane; seq: number; message: RemoteMessage };
      try {
        decrypted = session.decrypt(packet.frame);
      } catch (error) {
        const code = error instanceof RemoteProtocolError ? error.code : 'E2EE_DECRYPT_FAILED';
        sessionLog.warn('Remote session frame decryption failed', {
          mode: options.link.mode,
          closeCode: 1008,
          code,
          deviceId: deviceCtx.deviceId,
        });
        sendSessionReset(1008, code, packet.frame?.sessionId);
        teardown(1008, code);
        return;
      }

      if (packet.msgId && !scheduler.acceptInboundId(`${session.sessionId}:${packet.msgId}`)) {
        return;
      }

      options.devices.touchDevice(deviceCtx.deviceId);

      // Dispatch decrypted application messages concurrently after in-order decryption
      // so slow RPCs never head-of-line block subsequent interactive reads like `bots.list` / `flows.list`.
      const activeDevice = deviceCtx;
      const activeMessage = decrypted.message;
      const clientRequestedNoAckOnHello =
        activeMessage.kind === 'session.hello' && activeMessage.capabilities.includes('no-redundant-ack-v1');
      if ((!peerNoRedundantAck && !clientRequestedNoAckOnHello) || packet.ackRequired === true) {
        sendPacket(
          'control',
          { kind: 'ack', ackSeq: decrypted.seq, lane: decrypted.lane },
          `ack:${decrypted.lane}:${decrypted.seq}`,
        );
      }

      void options.gateway
        .handleMessage(activeDevice, activeMessage, (reply) => {
          const replyLane: RemoteLane =
            reply.kind === 'bulk.chunk' ||
            (activeMessage.kind === 'rpc.invoke' && activeMessage.action === 'remote.transferPullChunk')
              ? 'bulk'
              : 'control';
          // Send `session.ready` uncompressed BEFORE enabling compression on the session
          // so the client receives the negotiated capabilities and enables inflate first.
          sendEncrypted(reply, replyLane);
          if (reply.kind === 'session.ready') {
            if (reply.capabilities.includes('no-redundant-ack-v1')) {
              peerNoRedundantAck = true;
            }
            if (reply.capabilities.includes('compress-v1') && compression) {
              session?.enableCompression(compression);
            }
          }
        })
        .catch(() => {
          if (
            activeMessage.kind === 'rpc.invoke' ||
            activeMessage.kind === 'topic.subscribe' ||
            activeMessage.kind === 'topic.unsubscribe'
          ) {
            sendEncrypted({
              kind: 'rpc.result',
              id: activeMessage.id,
              ok: false,
              error: { code: 'APPLICATION_ERROR' },
            });
          } else if (activeMessage.kind === 'session.hello') {
            sendEncrypted({
              kind: 'rpc.result',
              id: 'session.hello',
              ok: false,
              error: { code: 'APPLICATION_ERROR' },
            });
          }
        });
    }
  }

  return {
    get deviceId() {
      return deviceCtx?.deviceId;
    },
    get authenticated() {
      return Boolean(session && deviceCtx);
    },
    close(code = 1000, reason = 'host_closed') {
      offFrame();
      offClose();
      teardown(code, reason);
    },
  };
}

export type HostSessionRunner = ReturnType<typeof attachHostSessionRunner>;
