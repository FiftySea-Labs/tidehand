import assert from 'node:assert/strict';
import test from 'node:test';
import {
  credToProfile,
  isActiveStatus,
  mapAppState,
  mapNetworkState,
  mergeOlderMessages,
  toCacheableMessages,
} from './helpers';
import type { MobileChatMessage } from '../../features/bots/botChatStore';
import type { PairedHostCredential } from '../../transport/secureStore';

test('mapNetworkState and mapAppState map platform enums to protocol states', () => {
  assert.equal(mapNetworkState({ isConnected: false, type: 'WIFI' }), 'none');
  assert.equal(mapNetworkState({ isConnected: true, type: 'NONE' }), 'none');
  assert.equal(mapNetworkState({ isConnected: true, type: 'WIFI' }), 'wifi');
  assert.equal(mapNetworkState({ isConnected: true, type: 'ETHERNET' }), 'wifi');
  assert.equal(mapNetworkState({ isConnected: true, type: 'CELLULAR' }), 'cellular');
  assert.equal(mapNetworkState({ isConnected: true, type: 'UNKNOWN' }), 'wifi');

  assert.equal(mapAppState('active'), 'active');
  assert.equal(mapAppState('inactive'), 'inactive');
  assert.equal(mapAppState('background'), 'background');
});

test('toCacheableMessages filters non-chat roles and mergeOlderMessages deduplicates by id', () => {
  const messages: MobileChatMessage[] = [
    { id: 'm1', role: 'user', text: 'hello', createdAt: 10 },
    { id: 'm2', role: 'system', text: 'compacted', createdAt: 20 },
    { id: 'm3', role: 'assistant', text: 'world', createdAt: 30 },
  ];
  assert.deepEqual(toCacheableMessages(messages), [
    { id: 'm1', role: 'user', text: 'hello', createdAt: 10 },
    { id: 'm3', role: 'assistant', text: 'world', createdAt: 30 },
  ]);

  const merged = mergeOlderMessages(
    [
      { id: 'm0', role: 'user', text: 'older', createdAt: 5 },
      { id: 'm1', role: 'user', text: 'dup', createdAt: 10 },
    ],
    messages,
  );
  assert.deepEqual(
    merged.map((m) => m.id),
    ['m0', 'm1', 'm2', 'm3'],
  );
});

test('isActiveStatus and credToProfile preserve run status and host profile semantics', () => {
  assert.equal(isActiveStatus('running'), true);
  assert.equal(isActiveStatus('queued'), true);
  assert.equal(isActiveStatus('preparing'), true);
  assert.equal(isActiveStatus('completed'), false);
  assert.equal(isActiveStatus(undefined), false);

  const profile = credToProfile(
    {
      hostId: 'host-1',
      hostName: '',
      hostPubKey: 'pk-1',
      relayUrl: 'https://relay.example.com',
      lanHint: '192.168.1.5:8080',
    } as PairedHostCredential,
    2,
  );
  assert.deepEqual(profile, {
    hostId: 'host-1',
    alias: 'host-1',
    hostPubKey: 'pk-1',
    relayUrl: 'https://relay.example.com',
    lanHint: '192.168.1.5:8080',
    order: 2,
  });
});
