import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { computeAllowlistHash, type RemoteMessage } from '@tidehand/remote-protocol';
import { createRemoteGateway } from './gateway';

test('P1-1: remote gateway advertises voice-host-stt-v1 and transcribes >800KB audio via chunked transferId', async () => {
  const items = new Map<string, Record<string, unknown>>();
  const store = {
    get: <T>(collection: string, id: string) => items.get(`${collection}:${id}`) as T | undefined,
    put: (collection: string, value: { id: string } & Record<string, unknown>) => {
      items.set(`${collection}:${value.id}`, value);
    },
    delete: (collection: string, id: string) => {
      items.delete(`${collection}:${id}`);
    },
    list: <T>(collection: string) =>
      [...items.entries()]
        .filter(([k]) => k.startsWith(`${collection}:`))
        .map(([, v]) => v as T),
  };

  store.put('bots', { id: 'bot-1', name: 'Test Bot' });

  let receivedWavLen = 0;
  const gateway = createRemoteGateway({
    store: store as never,
    hostVersion: '0.1.0',
    getHostIdentity: async () => ({ hostId: 'host-1', hostName: 'MacBook Pro' }),
    isEnabled: () => true,
    invokeHostAction: async (action, input) => {
      if (action === 'dictation.transcribe') {
        const b64 = String(input?.wavBase64 ?? '');
        receivedWavLen = Buffer.from(b64, 'base64').byteLength;
        return {
          ok: true,
          value: { text: 'Long voice dictation transcribed', rawText: 'Long voice dictation transcribed' },
        };
      }
      return { ok: true, value: {} };
    },
  });

  const device = {
    deviceId: 'dev-iphone-1',
    deviceName: 'iPhone',
    platform: 'ios',
    clientKind: 'mobile' as const,
  };

  const helloReplies: RemoteMessage[] = [];
  await gateway.handleMessage(
    device,
    {
      kind: 'session.hello',
      protocolVersion: 1,
      appVersion: '0.1.0',
      allowlistHash: computeAllowlistHash(new Set(['diff-v1', 'voice-host-stt-v1'])),
      capabilities: ['diff-v1', 'voice-host-stt-v1'],
    },
    (reply) => helloReplies.push(reply),
  );
  const ready = helloReplies.find((m) => m.kind === 'session.ready');
  assert.ok(ready && ready.kind === 'session.ready');
  assert.ok(ready.capabilities.includes('voice-host-stt-v1'));

  // Build a >800KB synthetic WAV payload (exceeds inline MAX_PAYLOAD_STRING_CHARS = 800_000).
  const audioBytes = Buffer.alloc(900_000, 0x2a);
  const sha256 = createHash('sha256').update(audioBytes).digest('hex');

  const initRes = await gateway.dispatchInvoke(device, 'remote.transferInit', {
    owner: { kind: 'bot', id: 'bot-1' },
    name: 'voice-memo.wav',
    mimeType: 'audio/wav',
    bytes: audioBytes.byteLength,
    sha256,
  });
  assert.equal(initRes.ok, true);
  const { transferId, chunkSize, totalChunks } = (
    initRes as { ok: true; value: { transferId: string; chunkSize: number; totalChunks: number } }
  ).value;
  assert.ok(totalChunks >= 4);

  for (let i = 0; i < totalChunks; i++) {
    const slice = audioBytes.subarray(i * chunkSize, Math.min((i + 1) * chunkSize, audioBytes.byteLength));
    const chunkReplies: RemoteMessage[] = [];
    await gateway.handleMessage(
      device,
      {
        kind: 'bulk.chunk',
        transferId,
        index: i,
        total: totalChunks,
        dataB64: slice.toString('base64'),
        sha256: createHash('sha256').update(slice).digest('hex'),
      },
      (reply) => chunkReplies.push(reply),
    );
    const ack = chunkReplies.find((m) => m.kind === 'bulk.ack');
    assert.ok(ack && ack.kind === 'bulk.ack' && ack.ok);
  }

  const sttRes = await gateway.dispatchInvoke(device, 'dictation.transcribe', {
    transferId,
    language: 'zh',
  });
  assert.equal(sttRes.ok, true);
  assert.equal(receivedWavLen, 900_000);
  assert.equal((sttRes as { ok: true; value: { text: string } }).value.text, 'Long voice dictation transcribed');
  assert.equal(gateway.transfers.activeTransferCount(), 0);
  gateway.close();
});
