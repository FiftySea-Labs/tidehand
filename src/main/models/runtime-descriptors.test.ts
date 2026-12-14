import assert from 'node:assert/strict';
import test from 'node:test';
import { isManagedRuntime, type ManagedRuntime } from '../../shared/model-runtimes';
import {
  canRenewSubscriptionConnection,
  classifyConnectionBilling,
  computeDefaultConnectionRank,
  DEFAULT_CONNECTION_PRIORITY_RANK,
  findPresetIdForWizardKind,
  findRecommendedModelId,
  getPresetOnboardingDescriptor,
  getRuntimeDescriptor,
  isModelRuntimeKind,
  isOfficialPresetId,
  isSubscriptionConnection,
  isWizardRuntimeKind,
  MODEL_RUNTIME_KINDS,
  PRESET_ONBOARDING_DESCRIPTORS,
  RUNTIME_DESCRIPTORS,
  resolveConnectionProviderKey,
  resolveDefaultCacheRateMultipliers,
  supportsAccountFingerprintDedupe,
  supportsQuotaByDescriptor,
  WIZARD_RUNTIME_KINDS,
} from '../../shared/runtime-descriptors';
import { MANAGED_RUNTIME_PROBE_SPECS, MIN_SUPPORTED_RUNTIME_VERSIONS } from './runtimes/probe-specs';

test('RUNTIME_DESCRIPTORS covers every ModelRuntimeKind exhaustively', () => {
  assert.deepEqual(Object.keys(RUNTIME_DESCRIPTORS).sort(), [...MODEL_RUNTIME_KINDS].sort());
  for (const kind of MODEL_RUNTIME_KINDS) {
    const desc = getRuntimeDescriptor(kind);
    assert.equal(desc.kind, kind);
    assert.ok(desc.displayNameKey.length > 0);
    assert.ok(desc.defaultProviderKey.length > 0);
    assert.equal(isModelRuntimeKind(kind), true);
  }
  assert.equal(isModelRuntimeKind('unknown-runtime'), false);
  for (const kind of WIZARD_RUNTIME_KINDS) {
    assert.equal(isWizardRuntimeKind(kind), true);
  }
  assert.equal(isWizardRuntimeKind('pi'), false);
  assert.equal(isWizardRuntimeKind('acp-plugin'), false);
});

test('computeDefaultConnectionRank and findRecommendedModelId preserve priority ordering', () => {
  assert.equal(computeDefaultConnectionRank({ kind: 'codex', accountFingerprint: 'acct-1' }), 0);
  assert.equal(computeDefaultConnectionRank({ kind: 'codex' }), DEFAULT_CONNECTION_PRIORITY_RANK);
  assert.equal(computeDefaultConnectionRank({ kind: 'pi', presetId: 'anthropic-api' }), 1);
  assert.equal(computeDefaultConnectionRank({ kind: 'pi', presetId: 'xai-api' }), 2);
  assert.equal(computeDefaultConnectionRank({ kind: 'pi', presetId: 'openrouter' }), 3);
  assert.equal(computeDefaultConnectionRank({ kind: 'opencode', authMode: 'free' }), 99);
  assert.equal(computeDefaultConnectionRank({ kind: 'opencode', authMode: 'api-key' }), 3);

  assert.equal(findRecommendedModelId('codex'), 'gpt-6.3-astra');
  assert.equal(findRecommendedModelId('antigravity'), 'gemini-4-neon');
  assert.equal(findRecommendedModelId('claude'), undefined);
  assert.equal(findRecommendedModelId('pi'), undefined);
});

test('isSubscriptionConnection classifies runtime, authMode, and OAuth presets consistently', () => {
  assert.equal(isSubscriptionConnection({ kind: 'codex' }), true);
  assert.equal(isSubscriptionConnection({ kind: 'claude', authMode: 'local' }), true);
  assert.equal(isSubscriptionConnection({ kind: 'claude', authMode: 'subscription' }), true);
  assert.equal(isSubscriptionConnection({ kind: 'claude', authMode: 'api-key' }), false);
  assert.equal(isSubscriptionConnection({ kind: 'antigravity', authMode: 'local' }), true);
  assert.equal(isSubscriptionConnection({ kind: 'antigravity', authMode: 'api-key' }), false);
  assert.equal(isSubscriptionConnection({ kind: 'pi', authMode: 'oauth' }), true);
  assert.equal(isSubscriptionConnection({ kind: 'pi', presetId: 'github-copilot', authMode: 'subscription' }), true);
  assert.equal(isSubscriptionConnection({ kind: 'pi', presetId: 'custom', authMode: 'subscription' }), false);
  assert.equal(isSubscriptionConnection({ kind: 'pi', authMode: 'api-key', subscription: true }), true);
});

test('classifyConnectionBilling separates local, subscription, api, and unknown connections', () => {
  assert.equal(classifyConnectionBilling(undefined, false), 'unknown');
  assert.equal(classifyConnectionBilling({ kind: 'pi', secretId: 's1' }, true), 'local');
  assert.equal(classifyConnectionBilling({ kind: 'codex' }, false), 'subscription');
  assert.equal(classifyConnectionBilling({ kind: 'pi', authMode: 'oauth', secretId: 's1' }, false), 'subscription');
  assert.equal(classifyConnectionBilling({ kind: 'claude', authMode: 'local' }, false), 'subscription');
  assert.equal(classifyConnectionBilling({ kind: 'claude' }, false), 'subscription');
  assert.equal(classifyConnectionBilling({ kind: 'claude', authMode: 'api-key', secretId: 's1' }, false), 'api');
  assert.equal(classifyConnectionBilling({ kind: 'antigravity' }, false), 'subscription');
  assert.equal(classifyConnectionBilling({ kind: 'antigravity', authMode: 'api-key', secretId: 's1' }, false), 'api');
  assert.equal(classifyConnectionBilling({ kind: 'pi' }, false), 'api');
  assert.equal(classifyConnectionBilling({ kind: 'opencode', secretId: 's1' }, false), 'api');
  assert.equal(classifyConnectionBilling({ kind: 'opencode', authMode: 'free' }, false), 'unknown');
  assert.equal(classifyConnectionBilling({ kind: 'acp-plugin' }, false), 'unknown');
});

test('supportsQuotaByDescriptor and account fingerprint dedupe policies match runtime capabilities', () => {
  assert.equal(supportsQuotaByDescriptor({ kind: 'codex' }), true);
  assert.equal(supportsQuotaByDescriptor({ kind: 'antigravity', authMode: 'subscription' }), true);
  assert.equal(supportsQuotaByDescriptor({ kind: 'antigravity', authMode: 'api-key' }), false);
  assert.equal(supportsQuotaByDescriptor({ kind: 'opencode', authMode: 'api-key', secretId: 's1' }), true);
  assert.equal(supportsQuotaByDescriptor({ kind: 'opencode', authMode: 'free' }), false);
  assert.equal(
    supportsQuotaByDescriptor({ kind: 'opencode', authMode: 'api-key', secretId: 's1', baseUrl: 'https://x.test' }),
    false,
  );
  assert.equal(supportsQuotaByDescriptor({ kind: 'pi', presetId: 'openrouter' }), true);
  assert.equal(supportsQuotaByDescriptor({ kind: 'pi', presetId: 'kimi-coding' }), true);
  assert.equal(supportsQuotaByDescriptor({ kind: 'pi', presetId: 'openai-api' }), false);

  assert.equal(supportsAccountFingerprintDedupe('codex'), true);
  assert.equal(supportsAccountFingerprintDedupe('antigravity'), true);
  assert.equal(supportsAccountFingerprintDedupe('claude'), false);
  assert.equal(resolveConnectionProviderKey({ kind: 'codex' }), 'openai');
  assert.equal(resolveConnectionProviderKey({ kind: 'codex', presetId: 'openai-chatgpt' }), 'openai-chatgpt');
  assert.equal(resolveConnectionProviderKey({ kind: 'antigravity' }), 'antigravity');
});

test('canRenewSubscriptionConnection and preset onboarding descriptors expose declarative UI actions', () => {
  assert.equal(canRenewSubscriptionConnection({ kind: 'codex', authMode: 'subscription' }), true);
  assert.equal(canRenewSubscriptionConnection({ kind: 'codex', authMode: 'local' }), false);
  assert.equal(canRenewSubscriptionConnection({ kind: 'claude', authMode: 'subscription' }), true);
  assert.equal(canRenewSubscriptionConnection({ kind: 'claude', authMode: 'local' }), false);
  assert.equal(canRenewSubscriptionConnection({ kind: 'antigravity', authMode: 'subscription' }), true);
  assert.equal(canRenewSubscriptionConnection({ kind: 'pi', authMode: 'api-key' }), false);

  assert.equal(getRuntimeDescriptor('claude').renewSignIn?.fallbackUrl, 'https://claude.ai/login');
  assert.equal(getRuntimeDescriptor('codex').localReconnect?.action, 'models.connectLocalCodex');
  assert.equal(getRuntimeDescriptor('claude').localReconnect?.action, 'models.connectLocalClaude');
  assert.equal(getRuntimeDescriptor('antigravity').localReconnect?.action, 'models.connectLocalAntigravity');

  assert.equal(isOfficialPresetId('openai-api'), true);
  assert.equal(isOfficialPresetId('anthropic-api'), true);
  assert.equal(isOfficialPresetId('xai-api'), true);
  assert.equal(isOfficialPresetId('github-copilot'), false);
  assert.equal(getPresetOnboardingDescriptor('github-copilot')?.allowApiKeyFallback, false);
  assert.equal(findPresetIdForWizardKind('codex'), 'openai-api');
  assert.equal(findPresetIdForWizardKind('claude'), 'anthropic-api');
  assert.ok(Object.keys(PRESET_ONBOARDING_DESCRIPTORS).length >= 4);
});

test('resolveDefaultCacheRateMultipliers matches model family rules in order', () => {
  assert.deepEqual(resolveDefaultCacheRateMultipliers('claude-sonnet-4-6'), {
    cacheReadMultiplier: 0.1,
    cacheWriteMultiplier: 1.25,
  });
  assert.deepEqual(resolveDefaultCacheRateMultipliers('gpt-5.4'), {
    cacheReadMultiplier: 0.1,
    cacheWriteMultiplier: 1.0,
  });
  assert.deepEqual(resolveDefaultCacheRateMultipliers('o3-mini'), {
    cacheReadMultiplier: 0.1,
    cacheWriteMultiplier: 1.0,
  });
  assert.deepEqual(resolveDefaultCacheRateMultipliers('deepseek-reasoner'), {
    cacheReadMultiplier: 0.25,
    cacheWriteMultiplier: 1.0,
  });
  assert.deepEqual(resolveDefaultCacheRateMultipliers('gemini-2.5-pro'), {
    cacheReadMultiplier: 0.25,
    cacheWriteMultiplier: 1.0,
  });
  assert.deepEqual(resolveDefaultCacheRateMultipliers('custom-model'), {
    cacheReadMultiplier: 0.5,
    cacheWriteMultiplier: 1.0,
  });
});

test('MANAGED_RUNTIME_PROBE_SPECS covers every managed runtime with consistent version rules', () => {
  const managedKinds = MODEL_RUNTIME_KINDS.filter((kind): kind is ManagedRuntime => isManagedRuntime(kind));
  assert.deepEqual(Object.keys(MANAGED_RUNTIME_PROBE_SPECS).sort(), [...managedKinds].sort());
  for (const kind of managedKinds) {
    const spec = MANAGED_RUNTIME_PROBE_SPECS[kind];
    assert.equal(spec.kind, kind);
    assert.equal(MIN_SUPPORTED_RUNTIME_VERSIONS[kind], spec.minSupportedVersion);
    assert.ok(spec.binaryNames.length > 0);
    assert.ok(spec.buildProbeArgs('/tmp/profile').length > 0);
    assert.ok(Object.keys(spec.buildProbeEnv('/tmp/profile')).length > 0);
  }
  assert.equal(MANAGED_RUNTIME_PROBE_SPECS.codex.matchManagedVersion('codex-cli 0.175.0', '0.175.0', '0.175.0'), true);
  assert.equal(MANAGED_RUNTIME_PROBE_SPECS.opencode.matchManagedVersion('opencode 2.1.0', '2.1.0', '2.1.0'), true);
  assert.equal(MANAGED_RUNTIME_PROBE_SPECS.pi.matchManagedVersion('1.6.0', '1.6.0', '1.5.0'), false);
  assert.deepEqual(MANAGED_RUNTIME_PROBE_SPECS.antigravity.binaryNames, ['antigravity', 'agy']);
});

test('runtime descriptors guard unknown/future kinds and prototype keys safely', () => {
  const futureKind = 'future-runtime' as unknown as (typeof MODEL_RUNTIME_KINDS)[number];
  assert.equal(isSubscriptionConnection({ kind: futureKind }), false);
  assert.equal(isSubscriptionConnection({ kind: futureKind, authMode: 'oauth' }), true);
  assert.equal(classifyConnectionBilling({ kind: futureKind }, false), 'unknown');
  assert.equal(classifyConnectionBilling({ kind: futureKind, authMode: 'api-key' }, false), 'api');
  assert.equal(
    computeDefaultConnectionRank({ kind: futureKind, authMode: 'free', accountFingerprint: 'fp' }),
    DEFAULT_CONNECTION_PRIORITY_RANK,
  );
  assert.equal(findRecommendedModelId(futureKind), undefined);
  assert.equal(resolveConnectionProviderKey({ kind: futureKind }), 'future-runtime');
  assert.equal(supportsAccountFingerprintDedupe(futureKind), false);
  assert.equal(supportsQuotaByDescriptor({ kind: futureKind }), false);
  assert.equal(canRenewSubscriptionConnection({ kind: futureKind, authMode: 'subscription' }), false);

  assert.equal(getPresetOnboardingDescriptor('toString'), undefined);
  assert.equal(getPresetOnboardingDescriptor('__proto__'), undefined);
  assert.equal(getPresetOnboardingDescriptor('constructor'), undefined);
});
