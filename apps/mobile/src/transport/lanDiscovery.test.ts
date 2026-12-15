import assert from 'node:assert/strict';
import test from 'node:test';
import { encodeBase64Url } from '@tidehand/remote-protocol';
import type { ResolvedLanServiceEvent } from '../../modules/tidehand-lan-discovery';
import {
  buildPairedFingerprintIndex,
  computeHostFingerprint12,
  createLanDiscoveryCoordinator,
  isPrivateLanIpv4,
  LAN_DISCOVERY_FAILURE_BACKOFF_MS,
  LAN_DISCOVERY_MAX_HINTS_PER_HOST,
  mergeLanHintsForHost,
  validateResolvedLanService,
  type LanDiscoveryNativeAdapter,
} from './lanDiscovery';
import { mobileCryptoProvider } from './mobileCrypto';

function makeFakePubKey(seedByte: number): string {
  const bytes = new Uint8Array(32).fill(seedByte);
  return encodeBase64Url(bytes);
}

function createFakeNativeAdapter() {
  let startCount = 0;
  let stopCount = 0;
  let resolvedCb: ((ev: ResolvedLanServiceEvent) => void) | null = null;

  const adapter: LanDiscoveryNativeAdapter = {
    startDiscovery: () => {
      startCount += 1;
      return true;
    },
    stopDiscovery: () => {
      stopCount += 1;
      return true;
    },
    addResolvedListener: (cb) => {
      resolvedCb = cb;
      return {
        remove: () => {
          resolvedCb = null;
        },
      };
    },
    addLostListener: () => ({ remove: () => {} }),
  };

  return {
    adapter,
    get startCount() {
      return startCount;
    },
    get stopCount() {
      return stopCount;
    },
    emitResolved(ev: ResolvedLanServiceEvent) {
      resolvedCb?.(ev);
    },
  };
}

test('computeHostFingerprint12 matches desktop SHA-256 base64url 12-char identity fingerprint', () => {
  const rawPub = new Uint8Array(32);
  for (let i = 0; i < 32; i++) rawPub[i] = i + 1;
  const b64u = encodeBase64Url(rawPub);
  const expected = encodeBase64Url(mobileCryptoProvider.sha256(rawPub)).slice(0, 12);
  assert.equal(computeHostFingerprint12(b64u), expected);
  assert.equal(computeHostFingerprint12(''), null);
});

test('isPrivateLanIpv4 accepts only RFC1918 & link-local IPv4 and strictly rejects public/loopback/CGNAT/malformed IPs', () => {
  // Valid private RFC1918 & RFC3927 link-local
  assert.equal(isPrivateLanIpv4('10.0.0.1'), true);
  assert.equal(isPrivateLanIpv4('10.255.255.254'), true);
  assert.equal(isPrivateLanIpv4('172.16.0.5'), true);
  assert.equal(isPrivateLanIpv4('172.31.255.1'), true);
  assert.equal(isPrivateLanIpv4('192.168.1.42'), true);
  assert.equal(isPrivateLanIpv4('169.254.12.34'), true);

  // Rejected: loopback, public, CGNAT, zero-network, boundary misses, IPv6, leading zeros
  assert.equal(isPrivateLanIpv4('127.0.0.1'), false);
  assert.equal(isPrivateLanIpv4('8.8.8.8'), false);
  assert.equal(isPrivateLanIpv4('1.1.1.1'), false);
  assert.equal(isPrivateLanIpv4('172.15.0.1'), false);
  assert.equal(isPrivateLanIpv4('172.32.0.1'), false);
  assert.equal(isPrivateLanIpv4('100.64.0.1'), false);
  assert.equal(isPrivateLanIpv4('0.0.0.0'), false);
  assert.equal(isPrivateLanIpv4('192.168.01.1'), false);
  assert.equal(isPrivateLanIpv4('fe80::1'), false);
  assert.equal(isPrivateLanIpv4('192.168.1.256'), false);
});

test('validateResolvedLanService enforces version, paired host allowlist, port consistency, and RFC1918 filtering', () => {
  const hostPubKey = makeFakePubKey(7);
  const fp = computeHostFingerprint12(hostPubKey)!;
  const index = buildPairedFingerprintIndex([{ hostId: 'host-1', hostPubKey }]);

  // Valid match via txt.hid (mixed public + loopback + private addresses -> only private survives).
  const valid = validateResolvedLanService(
    {
      instanceName: `th-${fp}`,
      addresses: ['8.8.8.8', '127.0.0.1', '192.168.1.88'],
      port: 19412,
      txt: { v: '1', hid: fp, p: '19412' },
    },
    index,
  );
  assert.equal(valid.length, 1);
  assert.equal(valid[0]!.hostId, 'host-1');
  assert.equal(valid[0]!.endpoint, '192.168.1.88:19412');

  // Fallback to instanceName `th-<fp>` when txt.hid is omitted.
  const viaInstance = validateResolvedLanService(
    {
      instanceName: `th-${fp}`,
      addresses: ['10.0.0.15'],
      port: 19412,
      txt: { v: '1' },
    },
    index,
  );
  assert.equal(viaInstance.length, 1);
  assert.equal(viaInstance[0]!.endpoint, '10.0.0.15:19412');

  // Unpaired host rejected.
  const unpairedFp = computeHostFingerprint12(makeFakePubKey(99))!;
  assert.equal(
    validateResolvedLanService(
      {
        instanceName: `th-${unpairedFp}`,
        addresses: ['192.168.1.50'],
        port: 19412,
        txt: { v: '1', hid: unpairedFp, p: '19412' },
      },
      index,
    ).length,
    0,
  );

  // Port mismatch between SRV port and TXT p rejected.
  assert.equal(
    validateResolvedLanService(
      {
        instanceName: `th-${fp}`,
        addresses: ['192.168.1.88'],
        port: 19412,
        txt: { v: '1', hid: fp, p: '9999' },
      },
      index,
    ).length,
    0,
  );

  // Wrong protocol version rejected.
  assert.equal(
    validateResolvedLanService(
      {
        instanceName: `th-${fp}`,
        addresses: ['192.168.1.88'],
        port: 19412,
        txt: { v: '2', hid: fp, p: '19412' },
      },
      index,
    ).length,
    0,
  );
});

test('createLanDiscoveryCoordinator enforces Wi-Fi + active foreground battery guard, 10s cooldown, hint cap (4), and relay->LAN upgrade trigger', () => {
  const fake = createFakeNativeAdapter();
  const hostPubKey = makeFakePubKey(42);
  const fp = computeHostFingerprint12(hostPubKey)!;
  let nowVal = 1_000_000;
  const hintsByHost = new Map<string, string[]>([
    ['host-1', ['192.168.1.10:19412', '192.168.1.11:19412', '192.168.1.12:19412', '192.168.1.13:19412']],
  ]);
  const clearedHosts: string[] = [];
  const upgraded: Array<{ hostId: string; endpoint: string }> = [];

  const coordinator = createLanDiscoveryCoordinator({
    adapter: fake.adapter,
    now: () => nowVal,
    probeCooldownMs: 10_000,
    clearLanFailureCache: (hostId) => {
      if (hostId) clearedHosts.push(hostId);
    },
    getExistingHints: (hostId) => hintsByHost.get(hostId),
    setHostHints: (hostId, hints) => hintsByHost.set(hostId, hints),
    onCandidateDiscovered: (hostId, endpoint) => upgraded.push({ hostId, endpoint }),
  });

  // Cellular + active -> must NOT start discovery.
  coordinator.setPairedHosts([{ hostId: 'host-1', hostPubKey }]);
  coordinator.setEnvironment({ appState: 'active', networkKind: 'cellular' });
  assert.equal(coordinator.isDiscovering(), false);
  assert.equal(fake.startCount, 0);

  // Switch to Wi-Fi + active -> starts discovery.
  coordinator.setEnvironment({ networkKind: 'wifi' });
  assert.equal(coordinator.isDiscovering(), true);
  assert.equal(fake.startCount, 1);

  // Resolved paired host updates hints (capped at 4 with newest first), clears LAN failure cache, and triggers upgrade.
  fake.emitResolved({
    instanceName: `th-${fp}`,
    addresses: ['192.168.1.99'],
    port: 19412,
    txt: { v: '1', hid: fp, p: '19412' },
  });
  assert.equal(upgraded.length, 1);
  assert.deepEqual(upgraded[0], { hostId: 'host-1', endpoint: '192.168.1.99:19412' });
  assert.deepEqual(clearedHosts, ['host-1']);
  assert.equal(hintsByHost.get('host-1')?.length, LAN_DISCOVERY_MAX_HINTS_PER_HOST);
  assert.equal(hintsByHost.get('host-1')?.[0], '192.168.1.99:19412');

  // Re-announcement within 10s cooldown is suppressed.
  nowVal += 4_000;
  fake.emitResolved({
    instanceName: `th-${fp}`,
    addresses: ['192.168.1.99'],
    port: 19412,
    txt: { v: '1', hid: fp, p: '19412' },
  });
  assert.equal(upgraded.length, 1);

  // After 10s cooldown elapses, probe is allowed again.
  nowVal += 6_001;
  fake.emitResolved({
    instanceName: `th-${fp}`,
    addresses: ['192.168.1.99'],
    port: 19412,
    txt: { v: '1', hid: fp, p: '19412' },
  });
  assert.equal(upgraded.length, 2);

  // Moving to background immediately stops discovery for zero battery drain.
  coordinator.setEnvironment({ appState: 'background' });
  assert.equal(coordinator.isDiscovering(), false);
  assert.equal(fake.stopCount, 1);

  // Events delivered while backgrounded are ignored.
  nowVal += 20_000;
  fake.emitResolved({
    instanceName: `th-${fp}`,
    addresses: ['192.168.1.100'],
    port: 19412,
    txt: { v: '1', hid: fp, p: '19412' },
  });
  assert.equal(upgraded.length, 2);

  coordinator.dispose();
});

test('mergeLanHintsForHost deduplicates and prioritizes newly discovered hints up to max limit', () => {
  const merged = mergeLanHintsForHost(
    ['192.168.1.2:19412', '192.168.1.3:19412', '192.168.1.4:19412', '192.168.1.5:19412'],
    ['192.168.1.3:19412', '192.168.1.9:19412'],
    4,
  );
  assert.deepEqual(merged, ['192.168.1.3:19412', '192.168.1.9:19412', '192.168.1.2:19412', '192.168.1.4:19412']);
});

test('mergeLanHintsForHost places the last verified LAN hint at index 0 ahead of unverified mDNS ads', () => {
  const verified = '192.168.1.50:19412';
  const merged = mergeLanHintsForHost(
    [verified],
    ['10.0.0.1:19412', '10.0.0.2:19412', '10.0.0.3:19412', '10.0.0.4:19412'],
    4,
    verified,
  );
  assert.equal(merged.length, 4);
  assert.equal(merged[0], verified);
  assert.deepEqual(merged, [verified, '10.0.0.1:19412', '10.0.0.2:19412', '10.0.0.3:19412']);
});

test('createLanDiscoveryCoordinator protects verified LAN hints and enforces 60s negative backoff on failed handshake candidates', () => {
  const fake = createFakeNativeAdapter();
  const hostPubKey = makeFakePubKey(77);
  const fp = computeHostFingerprint12(hostPubKey)!;
  let nowVal = 5_000_000;
  const realMac = '192.168.1.50:19412';
  const hintsByHost = new Map<string, string[]>([['host-1', [realMac]]]);
  const discovered: Array<{ hostId: string; endpoint: string }> = [];

  const coordinator = createLanDiscoveryCoordinator({
    adapter: fake.adapter,
    now: () => nowVal,
    probeCooldownMs: 10_000,
    failureBackoffMs: LAN_DISCOVERY_FAILURE_BACKOFF_MS,
    clearLanFailureCache: () => {},
    getExistingHints: (hostId) => hintsByHost.get(hostId),
    getVerifiedHint: (hostId) => (hostId === 'host-1' ? realMac : undefined),
    setHostHints: (hostId, hints) => hintsByHost.set(hostId, hints),
    onCandidateDiscovered: (hostId, endpoint) => discovered.push({ hostId, endpoint }),
  });

  coordinator.setPairedHosts([{ hostId: 'host-1', hostPubKey }]);
  coordinator.setEnvironment({ appState: 'active', networkKind: 'wifi' });
  coordinator.markEndpointVerified('host-1', realMac);

  // Attacker floods 4 distinct spoofed addresses in a single mDNS response -> realMac MUST stay at index 0.
  fake.emitResolved({
    instanceName: `th-${fp}`,
    addresses: ['10.0.0.1', '10.0.0.2', '10.0.0.3', '10.0.0.4'],
    port: 19412,
    txt: { v: '1', hid: fp, p: '19412' },
  });
  const hintsAfterFlood = hintsByHost.get('host-1') ?? [];
  assert.equal(hintsAfterFlood.length, 4);
  assert.equal(hintsAfterFlood[0], realMac);

  // Mark spoofed candidate as failed E2EE handshake -> suppressed for 60s even after 10s cooldown.
  const spoofed = '10.0.0.1:19412';
  coordinator.markEndpointFailed('host-1', spoofed);
  assert.equal(coordinator.isEndpointBackedOff('host-1', spoofed), true);
  assert.equal(coordinator.isHostRateLimited('host-1'), true);

  const countBefore = discovered.length;
  nowVal += 15_000; // Past 10s probe cooldown, still within 60s failure backoff.
  fake.emitResolved({
    instanceName: `th-${fp}`,
    addresses: ['10.0.0.1'],
    port: 19412,
    txt: { v: '1', hid: fp, p: '19412' },
  });
  assert.equal(discovered.length, countBefore);

  // After 60s failure backoff expires, candidate may be probed again.
  nowVal += LAN_DISCOVERY_FAILURE_BACKOFF_MS;
  assert.equal(coordinator.isEndpointBackedOff('host-1', spoofed), false);
  fake.emitResolved({
    instanceName: `th-${fp}`,
    addresses: ['10.0.0.1'],
    port: 19412,
    txt: { v: '1', hid: fp, p: '19412' },
  });
  assert.equal(discovered.length, countBefore + 1);

  // Marking verified promotes endpoint back to index 0 and clears host rate limiting.
  coordinator.markEndpointVerified('host-1', realMac);
  assert.equal(hintsByHost.get('host-1')?.[0], realMac);
  assert.equal(coordinator.isHostRateLimited('host-1'), false);

  coordinator.dispose();
});

test('createLanDiscoveryCoordinator enforces per-hostId aggregate exponential backoff against rotating ip:port spoof storms', () => {
  const fake = createFakeNativeAdapter();
  const hostPubKey = makeFakePubKey(88);
  const fp = computeHostFingerprint12(hostPubKey)!;
  let nowVal = 9_000_000;
  const realMac = '192.168.1.50:19412';
  const hintsByHost = new Map<string, string[]>([['host-1', [realMac]]]);
  const discovered: Array<{ hostId: string; endpoint: string }> = [];

  const coordinator = createLanDiscoveryCoordinator({
    adapter: fake.adapter,
    now: () => nowVal,
    probeCooldownMs: 10_000,
    hostBackoffBaseMs: 10_000,
    hostBackoffMaxMs: 300_000,
    clearLanFailureCache: () => {},
    getExistingHints: (hostId) => hintsByHost.get(hostId),
    getVerifiedHint: (hostId) => (hostId === 'host-1' ? realMac : undefined),
    setHostHints: (hostId, hints) => hintsByHost.set(hostId, hints),
    onCandidateDiscovered: (hostId, endpoint) => discovered.push({ hostId, endpoint }),
  });

  coordinator.setPairedHosts([{ hostId: 'host-1', hostPubKey }]);
  coordinator.setEnvironment({ appState: 'active', networkKind: 'wifi' });
  coordinator.markEndpointVerified('host-1', realMac);

  // Burst of 10 distinct rotating ports within 1s: ONLY the first triggers a probe.
  for (let port = 20001; port <= 20010; port += 1) {
    nowVal += 50;
    fake.emitResolved({
      instanceName: `th-${fp}`,
      addresses: ['10.0.0.9'],
      port,
      txt: { v: '1', hid: fp, p: String(port) },
    });
  }
  assert.equal(discovered.length, 1);
  assert.equal(discovered[0]!.endpoint, '10.0.0.9:20001');
  assert.equal(hintsByHost.get('host-1')?.[0], realMac);

  // First failure escalates per-host aggregate backoff to 20s (base * 2^1).
  coordinator.markEndpointFailed('host-1', '10.0.0.9:20001');
  nowVal += 15_000; // Past 10s base cooldown, still inside 20s escalated host backoff.
  fake.emitResolved({
    instanceName: `th-${fp}`,
    addresses: ['10.0.0.9'],
    port: 20011,
    txt: { v: '1', hid: fp, p: '20011' },
  });
  assert.equal(discovered.length, 1);

  // Past 20s -> next probe allowed; failing it escalates host backoff further (80s).
  nowVal += 6_000;
  fake.emitResolved({
    instanceName: `th-${fp}`,
    addresses: ['10.0.0.9'],
    port: 20012,
    txt: { v: '1', hid: fp, p: '20012' },
  });
  assert.equal(discovered.length, 2);
  coordinator.markEndpointFailed('host-1', '10.0.0.9:20012');

  nowVal += 50_000;
  fake.emitResolved({
    instanceName: `th-${fp}`,
    addresses: ['10.0.0.9'],
    port: 20013,
    txt: { v: '1', hid: fp, p: '20013' },
  });
  assert.equal(discovered.length, 2);

  // Verified LAN connection resets aggregate backoff immediately.
  coordinator.markEndpointVerified('host-1', realMac);
  assert.equal(coordinator.isHostRateLimited('host-1'), false);

  coordinator.dispose();
});
