import type { ModelProtocol } from './provider-presets';

export type OAuthFlowKind = 'pkce' | 'device-code' | 'grok-oidc';

export type ProviderOAuthDescriptor = {
  presetId: string;
  familyKey: string;
  flow: OAuthFlowKind;
  clientId: string;
  scopes: string;
  authorizeUrl?: string;
  deviceAuthorizationUrl?: string;
  tokenUrl: string;
  oidcDiscoveryUrl?: string;
  callbackPort?: number;
  modelsDiscoveryUrl?: string;
  subscriptionBaseUrl?: string;
  subscriptionProtocol?: ModelProtocol;
  allowedAuthHosts: readonly string[];
  label: string;
  labelZh: string;
};

// Public-client OAuth, PKCE, and device-code provider contracts.
export const providerOAuthDescriptors: Readonly<Record<string, ProviderOAuthDescriptor>> = {
  'xai-api': {
    presetId: 'xai-api',
    familyKey: 'xai',
    flow: 'grok-oidc',
    clientId: 'b1a00492-073a-47ea-816f-4c329264a828',
    scopes: 'openid profile email offline_access grok-cli:access api:access',
    oidcDiscoveryUrl: 'https://auth.x.ai/.well-known/openid-configuration',
    authorizeUrl: 'https://auth.x.ai/oauth2/authorize',
    tokenUrl: 'https://auth.x.ai/oauth2/token',
    deviceAuthorizationUrl: 'https://auth.x.ai/oauth2/device/code',
    callbackPort: 56121,
    modelsDiscoveryUrl: 'https://api.x.ai/v1/models',
    subscriptionBaseUrl: 'https://api.x.ai/v1',
    subscriptionProtocol: 'openai-chat',
    allowedAuthHosts: ['auth.x.ai', 'accounts.x.ai'],
    label: 'Sign in with SuperGrok',
    labelZh: '使用 SuperGrok 订阅登录',
  },
  openrouter: {
    presetId: 'openrouter',
    familyKey: 'openrouter',
    flow: 'pkce',
    clientId: 'tidehand',
    scopes: '',
    authorizeUrl: 'https://openrouter.ai/auth',
    tokenUrl: 'https://openrouter.ai/api/v1/auth/keys',
    modelsDiscoveryUrl: 'https://openrouter.ai/api/v1/models',
    subscriptionBaseUrl: 'https://openrouter.ai/api/v1',
    subscriptionProtocol: 'openai-chat',
    allowedAuthHosts: ['openrouter.ai'],
    label: 'Sign in with OpenRouter',
    labelZh: '通过 OpenRouter 浏览器授权',
  },
  'github-copilot': {
    presetId: 'github-copilot',
    familyKey: 'github-copilot',
    flow: 'device-code',
    clientId: 'Iv1.b507a08c87ecfe98',
    scopes: 'read:user',
    deviceAuthorizationUrl: 'https://github.com/login/device/code',
    tokenUrl: 'https://github.com/login/oauth/access_token',
    subscriptionBaseUrl: 'https://api.individual.githubcopilot.com',
    subscriptionProtocol: 'anthropic-messages',
    allowedAuthHosts: ['github.com'],
    label: 'Sign in with GitHub Copilot',
    labelZh: '使用 GitHub 设备码登录',
  },
  'minimax-global': {
    presetId: 'minimax-global',
    familyKey: 'minimax',
    flow: 'device-code',
    clientId: '78257093-7e40-4613-99e0-527b14b39113',
    scopes: 'group_id profile model.completion',
    deviceAuthorizationUrl: 'https://api.minimax.io/oauth/code',
    tokenUrl: 'https://api.minimax.io/oauth/token',
    modelsDiscoveryUrl: 'https://api.minimax.io/anthropic/v1/models',
    subscriptionBaseUrl: 'https://api.minimax.io/anthropic',
    subscriptionProtocol: 'anthropic-messages',
    allowedAuthHosts: ['api.minimax.io', 'minimax.io', 'platform.minimax.io'],
    label: 'Sign in with MiniMax',
    labelZh: '使用 MiniMax 订阅设备码登录',
  },
  'minimax-cn': {
    presetId: 'minimax-cn',
    familyKey: 'minimax-cn',
    flow: 'device-code',
    clientId: '78257093-7e40-4613-99e0-527b14b39113',
    scopes: 'group_id profile model.completion',
    deviceAuthorizationUrl: 'https://api.minimaxi.com/oauth/code',
    tokenUrl: 'https://api.minimaxi.com/oauth/token',
    modelsDiscoveryUrl: 'https://api.minimaxi.com/anthropic/v1/models',
    subscriptionBaseUrl: 'https://api.minimaxi.com/anthropic',
    subscriptionProtocol: 'anthropic-messages',
    allowedAuthHosts: ['api.minimaxi.com', 'minimaxi.com', 'platform.minimaxi.com'],
    label: 'Sign in with MiniMax CN',
    labelZh: '使用 MiniMax 中国区订阅设备码登录',
  },
  'moonshot-kimi-code': {
    presetId: 'moonshot-kimi-code',
    familyKey: 'kimi-coding',
    flow: 'device-code',
    clientId: '17e5f671-d194-4dfb-9706-5516cb48c098',
    scopes: '',
    deviceAuthorizationUrl: 'https://auth.kimi.com/api/oauth/device_authorization',
    tokenUrl: 'https://auth.kimi.com/api/oauth/token',
    subscriptionBaseUrl: 'https://api.kimi.com/coding',
    subscriptionProtocol: 'anthropic-messages',
    allowedAuthHosts: ['auth.kimi.com', 'kimi.com', 'www.kimi.com'],
    label: 'Sign in with Kimi Code',
    labelZh: '使用 Kimi Code 设备码登录',
  },
  nous: {
    presetId: 'nous',
    familyKey: 'nous',
    flow: 'device-code',
    clientId: 'hermes-cli',
    scopes: 'inference:invoke',
    deviceAuthorizationUrl: 'https://portal.nousresearch.com/api/oauth/device/code',
    tokenUrl: 'https://portal.nousresearch.com/api/oauth/token',
    modelsDiscoveryUrl: 'https://inference-api.nousresearch.com/v1/models',
    subscriptionBaseUrl: 'https://inference-api.nousresearch.com/v1',
    subscriptionProtocol: 'openai-chat',
    allowedAuthHosts: ['portal.nousresearch.com', 'nousresearch.com'],
    label: 'Sign in with Nous Hermes',
    labelZh: '使用 Nous 设备码登录',
  },
};

export function providerOAuthDescriptor(presetId?: string): ProviderOAuthDescriptor | undefined {
  return presetId ? providerOAuthDescriptors[presetId] : undefined;
}

export const oauthAllowedHosts = new Set<string>([
  'auth.openai.com',
  'chatgpt.com',
  'claude.ai',
  'console.anthropic.com',
  'accounts.google.com',
  ...Object.values(providerOAuthDescriptors).flatMap((item) => item.allowedAuthHosts),
]);

export type OAuthSessionStatus = {
  sessionId: string;
  presetId: string;
  flow: OAuthFlowKind;
  phase: 'pending' | 'device-code' | 'authorized' | 'cancelled' | 'failed';
  authUrl?: string;
  verificationUrl?: string;
  userCode?: string;
  expiresAt?: number;
  accountLabel?: string;
  hasExistingPoolPeers?: boolean;
  existingPoolName?: string;
  error?: string;
};
