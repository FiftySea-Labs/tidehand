import assert from 'node:assert/strict';
import test from 'node:test';
import {
  resolveClientConnectionIndicator,
  resolveHostServiceIndicator,
  resolveRouteConnectionIndicator,
} from './connection-indicator';

test('resolveClientConnectionIndicator maps all client states to the unified 4-state contract', () => {
  assert.deepEqual(resolveClientConnectionIndicator(null), {
    status: 'disconnected',
    tone: 'neutral',
    pulse: false,
  });
  assert.deepEqual(resolveClientConnectionIndicator({ kind: 'unpaired' }), {
    status: 'disconnected',
    tone: 'neutral',
    pulse: false,
  });
  assert.deepEqual(resolveClientConnectionIndicator({ kind: 'host_offline', reason: 'offline' }), {
    status: 'disconnected',
    tone: 'neutral',
    pulse: false,
  });
  assert.deepEqual(resolveClientConnectionIndicator({ kind: 'network_offline' }), {
    status: 'disconnected',
    tone: 'neutral',
    pulse: false,
  });
  assert.deepEqual(resolveClientConnectionIndicator({ kind: 'revoked' }), {
    status: 'disconnected',
    tone: 'neutral',
    pulse: false,
  });
  assert.deepEqual(resolveClientConnectionIndicator({ kind: 'protocol_incompatible' }), {
    status: 'disconnected',
    tone: 'neutral',
    pulse: false,
  });

  assert.deepEqual(resolveClientConnectionIndicator({ kind: 'connecting', attempt: 1 }), {
    status: 'connecting',
    tone: 'warning',
    pulse: true,
  });
  assert.deepEqual(resolveClientConnectionIndicator({ kind: 'reconnecting', attempt: 2, nextRetryAt: 1000 }), {
    status: 'connecting',
    tone: 'warning',
    pulse: true,
  });

  assert.deepEqual(resolveClientConnectionIndicator({ kind: 'online', route: 'lan', connectedAt: 1 }), {
    status: 'lan',
    tone: 'success',
    pulse: false,
  });
  assert.deepEqual(resolveClientConnectionIndicator({ kind: 'online', route: 'overlay', connectedAt: 1 }), {
    status: 'lan',
    tone: 'success',
    pulse: false,
  });
  assert.deepEqual(resolveClientConnectionIndicator({ kind: 'online', route: 'relay', connectedAt: 1 }), {
    status: 'relay',
    tone: 'info',
    pulse: false,
  });
});

test('resolveRouteConnectionIndicator maps per-peer route states cleanly', () => {
  assert.equal(resolveRouteConnectionIndicator(false, undefined).status, 'disconnected');
  assert.equal(resolveRouteConnectionIndicator(false, undefined, true).status, 'connecting');
  assert.equal(resolveRouteConnectionIndicator(true, 'lan').status, 'lan');
  assert.equal(resolveRouteConnectionIndicator(true, 'overlay').status, 'lan');
  assert.equal(resolveRouteConnectionIndicator(true, 'relay').status, 'relay');
});

test('resolveHostServiceIndicator maps desktop host service status consistently', () => {
  assert.equal(
    resolveHostServiceIndicator({ enabled: false, lanListening: true, relayStatus: 'online' }).status,
    'disconnected',
  );
  assert.equal(
    resolveHostServiceIndicator({ enabled: true, lanListening: true, relayStatus: 'online' }).status,
    'relay',
  );
  assert.equal(
    resolveHostServiceIndicator({ enabled: true, lanListening: true, relayStatus: 'connecting' }).status,
    'connecting',
  );
  assert.equal(
    resolveHostServiceIndicator({ enabled: true, lanListening: true, relayStatus: 'stopped' }).status,
    'lan',
  );
  assert.equal(
    resolveHostServiceIndicator({ enabled: true, lanListening: false, relayStatus: 'error' }).status,
    'disconnected',
  );
});
