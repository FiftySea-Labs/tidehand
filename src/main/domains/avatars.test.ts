import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { HostError, type Item, type Store } from '../../shared/host';
import { createRemoteGateway } from '../remote/gateway';
import { createAvatars, MAX_AVATAR_BYTES, sniffAvatarImage } from './avatars';

function createMemoryStore(): Store {
  const tables = new Map<string, Map<string, Item>>();
  const table = (name: string) => {
    let map = tables.get(name);
    if (!map) {
      map = new Map();
      tables.set(name, map);
    }
    return map;
  };
  return {
    get<T extends Item = Item>(name: string, id: string) {
      return table(name).get(id) as T | undefined;
    },
    list<T extends Item = Item>(name: string) {
      return [...table(name).values()] as T[];
    },
    put<T extends Item = Item>(name: string, item: T) {
      table(name).set(item.id, item);
      return item;
    },
    remove(name: string, id: string) {
      table(name).delete(id);
    },
    transaction<T>(fn: () => T) {
      return fn();
    },
  };
}

const SAMPLE_WEBP = Buffer.concat([
  Buffer.from('RIFF', 'ascii'),
  Buffer.from([0x1a, 0x00, 0x00, 0x00]),
  Buffer.from('WEBP', 'ascii'),
  Buffer.from('VP8 ', 'ascii'),
  Buffer.alloc(16, 0x2a),
]);

const SAMPLE_PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.alloc(24, 0x11),
]);

const SAMPLE_JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(20, 0x33)]);

test('sniffAvatarImage recognizes WebP, PNG, and JPEG and rejects SVG/arbitrary data', () => {
  assert.deepEqual(sniffAvatarImage(SAMPLE_WEBP), { mimeType: 'image/webp', ext: 'webp' });
  assert.deepEqual(sniffAvatarImage(SAMPLE_PNG), { mimeType: 'image/png', ext: 'png' });
  assert.deepEqual(sniffAvatarImage(SAMPLE_JPEG), { mimeType: 'image/jpeg', ext: 'jpg' });
  assert.equal(sniffAvatarImage(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>')), undefined);
  assert.equal(sniffAvatarImage(Buffer.from('GIF89a1234567890')), undefined);
});

test('createAvatars persists content-addressed WebP/PNG/JPEG files and deduplicates identical uploads', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-avatars-'));
  try {
    const avatars = createAvatars(dir);
    const first = avatars.upload({ dataBase64: SAMPLE_WEBP.toString('base64') });
    assert.match(first.assetId, /^[0-9a-f]{64}$/);
    assert.equal(first.mimeType, 'image/webp');
    assert.equal(first.bytes, SAMPLE_WEBP.byteLength);
    assert.equal(existsSync(join(dir, 'blobs', 'avatars', `${first.assetId}.webp`)), true);

    const dup = avatars.upload({ dataBase64: SAMPLE_WEBP.toString('base64') });
    assert.equal(dup.assetId, first.assetId);

    const fetched = avatars.get({ assetId: first.assetId });
    assert.equal(fetched.assetId, first.assetId);
    assert.equal(fetched.mimeType, 'image/webp');
    assert.equal(fetched.dataBase64, SAMPLE_WEBP.toString('base64'));
    assert.equal(fetched.bytes, SAMPLE_WEBP.byteLength);

    const pngRes = avatars.upload({ dataBase64: SAMPLE_PNG.toString('base64') });
    assert.equal(pngRes.mimeType, 'image/png');
    assert.equal(avatars.get({ assetId: pngRes.assetId }).mimeType, 'image/png');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('createAvatars rejects oversized payloads, unsupported formats, and path traversal assetIds', () => {
  const avatars = createAvatars();
  const oversized = Buffer.concat([SAMPLE_WEBP, Buffer.alloc(MAX_AVATAR_BYTES)]);
  assert.throws(
    () => avatars.upload({ dataBase64: oversized.toString('base64') }),
    (err: unknown) => err instanceof HostError && err.code === 'AVATAR_TOO_LARGE',
  );

  assert.throws(
    () => avatars.upload({ dataBase64: Buffer.from('<svg></svg><script>alert(1)</script>').toString('base64') }),
    (err: unknown) => err instanceof HostError && err.code === 'UNSUPPORTED_AVATAR_FORMAT',
  );

  assert.throws(
    () => avatars.upload({ dataBase64: 'not-valid-base64!!!' }),
    (err: unknown) => err instanceof HostError && err.code === 'INVALID_INPUT',
  );

  assert.throws(
    () => avatars.get({ assetId: '../../etc/passwd' }),
    (err: unknown) => err instanceof HostError && err.code === 'INVALID_INPUT',
  );

  assert.throws(
    () => avatars.get({ assetId: 'a'.repeat(64) }),
    (err: unknown) => err instanceof HostError && err.code === 'AVATAR_NOT_FOUND',
  );
});

test('remote gateway preserves avatar base64 bytes, enforces ACL on upload, and forwards flow avatar', async () => {
  const store = createMemoryStore();
  const avatars = createAvatars();
  let savedFlowPayload: Record<string, unknown> | undefined;

  const gateway = createRemoteGateway({
    store,
    hostVersion: '0.1.0',
    getHostIdentity: async () => ({ hostId: 'host-1', hostName: 'Mac' }),
    isEnabled: () => true,
    invokeHostAction: async (action, input = {}) => {
      if (action === 'avatars.upload') return { ok: true, value: avatars.upload(input) };
      if (action === 'avatars.get') return { ok: true, value: avatars.get(input) };
      if (action === 'flows.save') {
        savedFlowPayload = input;
        return { ok: true, value: { id: 'flow-1', version: 1, ...input } };
      }
      return { ok: false, error: { code: 'ACTION_UNSUPPORTED' } };
    },
  });

  const ownerDevice = {
    deviceId: 'dev-owner',
    deviceName: 'iPhone',
    platform: 'ios',
    capabilities: new Set(['mobile-manage-v1']),
  };

  const uploaded = await gateway.dispatchInvoke(ownerDevice, 'avatars.upload', {
    dataBase64: SAMPLE_WEBP.toString('base64'),
    mimeType: 'image/webp',
  });
  assert.equal(uploaded.ok, true);
  const assetId = (uploaded as { ok: true; value: { assetId: string } }).value.assetId;

  const fetched = await gateway.dispatchInvoke(ownerDevice, 'avatars.get', { assetId });
  assert.equal(fetched.ok, true);
  assert.equal(
    (fetched as { ok: true; value: { dataBase64: string } }).value.dataBase64,
    SAMPLE_WEBP.toString('base64'),
  );

  const flowAvatar = { kind: 'preset', id: 'timer', tone: 'cobalt' };
  const flowSaved = await gateway.dispatchInvoke(ownerDevice, 'remote.flowSave', {
    name: 'Nightly Check',
    goal: 'Check status',
    steps: [{ id: 's1', instruction: 'Inspect', required: true, kind: 'instruction' }],
    output: 'Summary',
    completion: 'Done',
    avatar: flowAvatar,
  });
  assert.equal(flowSaved.ok, true);
  assert.deepEqual(savedFlowPayload?.avatar, flowAvatar);
  const patch = { id: 'flow-1', expectedVersion: 1, avatar: flowAvatar };
  const patched = await gateway.dispatchInvoke(ownerDevice, 'remote.flowSave', patch);
  assert.equal(patched.ok, true);
  assert.deepEqual(savedFlowPayload, patch);

  // Non-owner without dedicated BOT permission can read avatars.get but is blocked from avatars.upload.
  const memberPolicy = gateway.aclStore.savePrincipal({
    displayName: 'Guest',
    preset: 'family',
    bots: { defaultMode: 'read_only', grants: {}, canCreateDedicatedBot: false },
    flows: { defaultMode: 'none', grants: {} },
  });
  const guestDevice = {
    deviceId: 'dev-guest',
    deviceName: 'Guest iPhone',
    platform: 'ios',
    principalId: memberPolicy.id,
    capabilities: new Set(['mobile-manage-v1']),
  };
  const guestEdit = await gateway.dispatchInvoke(guestDevice, 'remote.flowSave', {
    ...patch,
    avatar: { kind: 'preset', id: 'files', tone: 'amber' },
  });
  assert.equal(guestEdit.ok, false);
  assert.deepEqual(savedFlowPayload, patch);
  const guestRead = await gateway.dispatchInvoke(guestDevice, 'avatars.get', { assetId });
  assert.equal(guestRead.ok, true);
  const guestUpload = await gateway.dispatchInvoke(guestDevice, 'avatars.upload', {
    dataBase64: SAMPLE_PNG.toString('base64'),
  });
  assert.equal(guestUpload.ok, false);
  assert.equal((guestUpload as { ok: false; error: { code: string } }).error.code, 'ACL_FORBIDDEN');
});
