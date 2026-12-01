import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openWorkspace } from '../storage/sqlite';
import { createRemoteAuditStore, MAX_REMOTE_AUDIT_ROWS, REMOTE_AUDIT_TTL_MS } from './audit';
import { createHostIdentityService } from './identity';
import { createRemoteGateway } from './gateway';
import { createRemoteService } from './service';
import { createAppLockController } from '../../../apps/mobile/src/features/security/appLock';

function createMemoryVault() {
  const map = new Map<string, string>();
  return {
    get: async (id: string) => map.get(id),
    set: async (id: string, value: string) => {
      map.set(id, value);
    },
  };
}

test('M16 P2 Desktop Audit Log: records redacted remote operations, enforces 30d/2000-row retention, and blocks remote read access', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-p2-audit-'));
  const store = openWorkspace(dir, () => {});
  const vault = createMemoryVault();
  const identitySvc = createHostIdentityService(store, vault);
  const identity = await identitySvc.ensure();

  let nowMs = 1_760_000_000_000;
  const audit = createRemoteAuditStore(store, () => nowMs);
  store.put('remote_settings', {
    id: 'remote-mobile',
    version: 1,
    enabled: true,
    keepAwakeWhileConnected: false,
    relayMode: 'default',
    updatedAt: nowMs,
  });

  const gateway = createRemoteGateway({
    store,
    hostVersion: '0.1.0',
    audit,
    getHostIdentity: async () => ({ hostId: identity.hostId, hostName: identity.hostName }),
    isEnabled: () => true,
    invokeHostAction: async () => ({ ok: true, value: { runId: 'r-1' } }),
  });

  const service = createRemoteService({
    store,
    getIdentity: () => identitySvc.ensure(),
    gateway,
    audit,
    lanHost: '127.0.0.1',
    lanPort: 0,
    advertiseMdns: false,
    now: () => nowMs,
  });

  try {
    const dev = { deviceId: 'iphone-p2', deviceName: 'iPhone 16', platform: 'ios' };

    // 1. Allowed write logs only action metadata — never conversation text!
    const sendRes = await gateway.dispatchInvoke(dev, 'conversations.send', {
      botId: 'bot-1',
      sessionId: 'sess-1',
      text: 'TOP SECRET PRIVATE MESSAGE BODY DO NOT LOG',
    });
    assert.equal(sendRes.ok, true);

    // 2. Denied Tier D action & L0 privilege escalation are recorded with outcome='denied'.
    const deniedTierD = await gateway.dispatchInvoke(dev, 'remote.listAuditLogs', {});
    assert.equal(deniedTierD.ok, false);
    if (!deniedTierD.ok) assert.equal(deniedTierD.error.code, 'REMOTE_ACTION_NOT_ALLOWED');

    const deniedL0 = await gateway.dispatchInvoke(dev, 'conversations.send', {
      botId: 'bot-1',
      permissionPolicy: 'trusted',
    });
    assert.equal(deniedL0.ok, false);
    if (!deniedL0.ok) assert.equal(deniedL0.error.code, 'REMOTE_PRIVILEGE_REQUIRED');

    // 3. Direct redaction & path stripping check.
    audit.record({
      deviceId: 'iphone-p2',
      deviceName: 'iPhone 16',
      event: 'attention.responded',
      summary: 'Approved /Users/alice/secrets.txt with sk-test1234567890abcdef',
      outcome: 'ok',
    });

    const desktopLogs = service.handlers['remote.listAuditLogs']({ limit: 50 }) as Array<{
      event: string;
      summary: string;
      outcome: string;
    }>;
    assert.equal(desktopLogs.length, 4);
    const joined = JSON.stringify(desktopLogs);
    assert.equal(joined.includes('TOP SECRET PRIVATE MESSAGE BODY'), false, 'audit log must never store chat body');
    assert.equal(joined.includes('sk-test1234567890abcdef'), false, 'audit log must redact secrets');
    assert.equal(joined.includes('/Users/alice/secrets.txt'), false, 'audit log must strip absolute host paths');
    assert.equal(desktopLogs.filter((l) => l.event === 'privilege.denied').length, 2);

    // 4. 30-day TTL expiration pruning.
    nowMs += REMOTE_AUDIT_TTL_MS + 1000;
    const afterExpiry = audit.list({ limit: 50 });
    assert.equal(afterExpiry.length, 0);

    // 5. Rolling 2,000-row cap check (seed 2,005 rows -> prune keeps newest 2,000).
    for (let i = 0; i < MAX_REMOTE_AUDIT_ROWS + 5; i++) {
      store.put('remote_audit_logs', {
        id: `bulk-${i}`,
        ts: nowMs + i,
        deviceId: 'd1',
        deviceName: 'Phone',
        event: 'run.started',
        summary: `item ${i}`,
        outcome: 'ok',
      });
    }
    const pruned = audit.prune();
    assert.equal(pruned, 5);
    assert.equal(store.list('remote_audit_logs').length, MAX_REMOTE_AUDIT_ROWS);
  } finally {
    await service.close();
    gateway.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('M16 P2 Mobile Biometric App Lock & Privacy Shield: covers inactive/background, enforces monotonic 0s/1m/5m timeouts, and stays locked on failed auth', async () => {
  let mono = 10_000;
  let allowAuth = false;
  let authCalls = 0;

  const lock = createAppLockController({
    initialTimeout: '1m',
    monotonicNow: () => mono,
    authenticator: {
      isAvailable: async () => true,
      authenticate: async () => {
        authCalls++;
        return allowAuth ? { success: true } : { success: false, error: 'USER_CANCELLED' };
      },
    },
  });

  assert.equal(lock.state.locked, false);
  assert.equal(lock.state.privacyShieldVisible, false);

  // iOS inactive (app switcher) immediately raises privacy veil without forcing lock yet.
  lock.onAppStateChange('inactive');
  assert.equal(lock.state.privacyShieldVisible, true);
  assert.equal(lock.state.locked, false);
  lock.onAppStateChange('active');
  assert.equal(lock.state.privacyShieldVisible, false);

  // Background for 30s (< 1m threshold) -> returns unlocked, veil clears.
  lock.onAppStateChange('background');
  assert.equal(lock.state.privacyShieldVisible, true);
  mono += 30_000;
  lock.onAppStateChange('active');
  assert.equal(lock.state.locked, false);
  assert.equal(lock.state.privacyShieldVisible, false);

  // Background for 65s (>= 1m threshold) -> engages biometric lock and keeps privacy shield up!
  lock.onAppStateChange('background');
  mono += 65_000;
  lock.onAppStateChange('active');
  assert.equal(lock.state.locked, true);
  assert.equal(lock.state.privacyShieldVisible, true);

  // Failed / cancelled biometric auth MUST keep app locked!
  const failed = await lock.unlock();
  assert.equal(failed, false);
  assert.equal(lock.state.locked, true);
  assert.equal(lock.state.privacyShieldVisible, true);
  assert.equal(lock.state.lastError, 'USER_CANCELLED');

  // Successful biometric auth unlocks and lowers privacy shield.
  allowAuth = true;
  const ok = await lock.unlock();
  assert.equal(ok, true);
  assert.equal(authCalls, 2);
  assert.equal(lock.state.locked, false);
  assert.equal(lock.state.privacyShieldVisible, false);

  // Immediate (0s) timeout locks on any background entry.
  lock.setTimeoutPreset('immediate');
  lock.onAppStateChange('background');
  assert.equal(lock.state.locked, true);
  lock.onAppStateChange('active');
  assert.equal(lock.state.locked, true);
  assert.equal(lock.state.privacyShieldVisible, true);
});
