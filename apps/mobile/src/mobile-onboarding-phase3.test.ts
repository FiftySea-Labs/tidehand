import assert from 'node:assert/strict';
import test from 'node:test';
import { deviceOAuthProvidersForLocale } from './features/onboarding/onboardingTypes';
import { MOBILE_REMOTE_CAPABILITIES } from './transport/connectHost';

test('MOBILE_REMOTE_CAPABILITIES advertises onboarding-v1 and device-oauth-v1', () => {
  const caps = new Set<string>(MOBILE_REMOTE_CAPABILITIES);
  assert.equal(caps.has('onboarding-v1'), true);
  assert.equal(caps.has('device-oauth-v1'), true);
});

test('deviceOAuthProvidersForLocale orders RFC 8628 providers by locale region without PKCE/OIDC entries', () => {
  const cnList = deviceOAuthProvidersForLocale('zh-CN');
  assert.equal(cnList[0]?.presetId, 'moonshot-kimi-code');
  assert.equal(cnList[1]?.presetId, 'minimax-cn');

  const enList = deviceOAuthProvidersForLocale('en');
  assert.equal(enList[0]?.presetId, 'github-copilot');
  assert.ok(
    enList.findIndex((item) => item.presetId === 'minimax-global') <
      enList.findIndex((item) => item.presetId === 'minimax-cn'),
  );

  const allIds = new Set<string>([...cnList, ...enList].map((item) => item.presetId));
  assert.equal(allIds.has('openrouter'), false);
  assert.equal(allIds.has('xai-api'), false);
  assert.equal(allIds.has('openai-chatgpt'), false);
});
