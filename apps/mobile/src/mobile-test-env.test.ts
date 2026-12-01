import assert from 'node:assert/strict';
import test from 'node:test';
import {
  isMobileTestBuild,
  loadMobileTestRelayEnv,
  MOBILE_TEST_RELAY_ENV_STORAGE_KEY,
  probeMobileOfficialRelay,
  resolveMobileEffectiveRelayUrl,
  saveMobileTestRelayEnv,
} from './features/testing/testEnvironment';

test('AC-TEST-ENV-1 & AC-TEST-ENV-3: mobile test build gating, persistence, and custom-relay isolation', async () => {
  // Store production release builds never expose the test entry.
  assert.equal(isMobileTestBuild({ isDev: false, appEnv: 'production' }), false);
  assert.equal(isMobileTestBuild({ isDev: true, appEnv: 'production' }), true);
  assert.equal(isMobileTestBuild({ isDev: false, appEnv: 'preview' }), true);
  assert.equal(isMobileTestBuild({ isDev: false, appEnv: 'development' }), true);
  assert.equal(isMobileTestBuild({ isDev: false, appEnv: 'staging' }), true);

  const mem = new Map<string, string>();
  const storage = {
    getItem: (k: string) => mem.get(k) ?? null,
    setItem: (k: string, v: string) => {
      mem.set(k, v);
    },
  };

  assert.equal(await loadMobileTestRelayEnv(storage, true), 'production');
  await saveMobileTestRelayEnv(storage, 'staging');
  assert.equal(mem.get(MOBILE_TEST_RELAY_ENV_STORAGE_KEY), 'staging');
  assert.equal(await loadMobileTestRelayEnv(storage, true), 'staging');
  // Formal release build ignores persisted staging value.
  assert.equal(await loadMobileTestRelayEnv(storage, false), 'production');

  // Official relay URLs remap seamlessly; self-hosted custom relay URLs stay untouched.
  assert.equal(
    resolveMobileEffectiveRelayUrl('https://relay.tidehand.app', true, 'staging'),
    'https://relay-staging.tidehand.app',
  );
  assert.equal(
    resolveMobileEffectiveRelayUrl('https://relay-staging.tidehand.app', true, 'production'),
    'https://relay.tidehand.app',
  );
  assert.equal(
    resolveMobileEffectiveRelayUrl('https://relay.my-company.internal', true, 'staging'),
    'https://relay.my-company.internal',
  );
  assert.equal(
    resolveMobileEffectiveRelayUrl('https://relay.tidehand.app', false, 'staging'),
    'https://relay.tidehand.app',
  );

  // Probe official relay endpoint cleanly.
  const probed = await probeMobileOfficialRelay('staging', async (url) => {
    assert.equal(url, 'https://relay-staging.tidehand.app/v1/info');
    return new Response(JSON.stringify({ ok: true, protocolVersion: 1 }), { status: 200 });
  });
  assert.equal(probed.ok, true);
  assert.equal(probed.protocolVersion, 1);
  assert.equal(probed.url, 'https://relay-staging.tidehand.app');
});
