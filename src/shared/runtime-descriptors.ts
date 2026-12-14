import type { DesktopStaticKey } from '@tidehand/i18n/desktop';
import { providerOAuthDescriptor } from './provider-oauth';
import type { BillingKind } from './usage';

export const MODEL_RUNTIME_KINDS = ['codex', 'pi', 'opencode', 'claude', 'antigravity', 'acp-plugin'] as const;
export type ModelRuntimeKind = (typeof MODEL_RUNTIME_KINDS)[number];

export const WIZARD_RUNTIME_KINDS = ['codex', 'claude', 'antigravity', 'opencode'] as const;
export type WizardRuntimeKind = (typeof WIZARD_RUNTIME_KINDS)[number];

export type ConnectionAuthMode = 'local' | 'subscription' | 'oauth' | 'api-key' | 'free';

export type RuntimeBillingPolicy =
  | 'always_subscription'
  | 'local_or_secretless_subscription'
  | 'always_api'
  | 'api_if_credentialed';

export type RuntimeQuotaPolicy = 'always' | 'non_api_key' | 'non_free_hosted' | 'preset_only';

export type RuntimeRenewSignInSpec = {
  /** Allowed authModes for browser renewal. Omit to allow all unless excluded. */
  authModes?: readonly ConnectionAuthMode[];
  /** Auth modes where browser renewal should not be shown (e.g. local CLI sign-in). */
  excludeAuthModes?: readonly ConnectionAuthMode[];
  /** Optional fallback URL opened when `models.login` returns no dynamic authUrl. */
  fallbackUrl?: string;
};

export type RuntimeLocalReconnectSpec = {
  action: string;
  labelKey: DesktopStaticKey;
};

export type RuntimeDescriptor = {
  kind: ModelRuntimeKind;
  displayNameKey: DesktopStaticKey;
  /** Vendor display name override when no provider preset is attached (e.g. OpenAI for Codex). */
  defaultVendorName?: string;
  /** Default provider key used in analytics and quota views when `presetId` is absent. */
  defaultProviderKey: string;
  billingPolicy: RuntimeBillingPolicy;
  /** `'always'` when every connection of this kind is a subscription, or explicit auth modes. */
  subscriptionAuthModes: 'always' | readonly ConnectionAuthMode[];
  /** Whether multiple connections sharing an `accountFingerprint` deduplicate in quota views. */
  supportsAccountFingerprintDedupe: boolean;
  quotaPolicy: RuntimeQuotaPolicy;
  /** Optional priority rank when authenticated with an `accountFingerprint`. */
  authenticatedDefaultRank?: number;
  /** Optional lowest-priority fallback rank for anonymous free-tier connections. */
  freeTierFallbackRank?: number;
  /** Optional preferred model ID when picking an automatic default on a fresh connection. */
  recommendedModelId?: string;
  /** Optional lightweight model ID preferred for background auxiliary tasks. */
  recommendedAuxiliaryModelId?: string;
  /** IPC action used to poll/complete interactive browser sign-in renewal. */
  completeLoginAction?: string;
  renewSignIn?: RuntimeRenewSignInSpec;
  localReconnect?: RuntimeLocalReconnectSpec;
};

export const DEFAULT_CONNECTION_PRIORITY_RANK = 3;

export const RUNTIME_DESCRIPTORS: Readonly<Record<ModelRuntimeKind, RuntimeDescriptor>> = {
  codex: {
    kind: 'codex',
    displayNameKey: 'desktop.base.codex',
    defaultVendorName: 'OpenAI',
    defaultProviderKey: 'openai',
    billingPolicy: 'always_subscription',
    subscriptionAuthModes: 'always',
    supportsAccountFingerprintDedupe: true,
    quotaPolicy: 'always',
    authenticatedDefaultRank: 0,
    recommendedModelId: 'gpt-6.3-astra',
    recommendedAuxiliaryModelId: 'gpt-6.2-sol',
    completeLoginAction: 'models.completeCodexLogin',
    renewSignIn: { excludeAuthModes: ['local'] },
    localReconnect: {
      action: 'models.connectLocalCodex',
      labelKey: 'desktop.settingsModels.reconnectLocalCodex',
    },
  },
  claude: {
    kind: 'claude',
    displayNameKey: 'desktop.settingsModels.claudeCode',
    defaultProviderKey: 'claude',
    billingPolicy: 'local_or_secretless_subscription',
    subscriptionAuthModes: ['local', 'subscription'],
    supportsAccountFingerprintDedupe: false,
    quotaPolicy: 'non_api_key',
    completeLoginAction: 'models.completeClaudeLogin',
    renewSignIn: {
      authModes: ['subscription'],
      fallbackUrl: 'https://claude.ai/login',
    },
    localReconnect: {
      action: 'models.connectLocalClaude',
      labelKey: 'desktop.settingsModels.reconnectLocalClaudeCode',
    },
  },
  antigravity: {
    kind: 'antigravity',
    displayNameKey: 'desktop.settingsModels.antigravity',
    defaultProviderKey: 'antigravity',
    billingPolicy: 'local_or_secretless_subscription',
    subscriptionAuthModes: ['local', 'subscription'],
    supportsAccountFingerprintDedupe: true,
    quotaPolicy: 'non_api_key',
    recommendedModelId: 'gemini-4-neon',
    recommendedAuxiliaryModelId: 'gemini-3-flash',
    completeLoginAction: 'models.completeAntigravityLogin',
    renewSignIn: { authModes: ['subscription'] },
    localReconnect: {
      action: 'models.connectLocalAntigravity',
      labelKey: 'desktop.settingsModels.reconnectLocalAntigravity',
    },
  },
  opencode: {
    kind: 'opencode',
    displayNameKey: 'desktop.settingsModels.opencodeAcp',
    defaultProviderKey: 'opencode',
    billingPolicy: 'api_if_credentialed',
    subscriptionAuthModes: [],
    supportsAccountFingerprintDedupe: false,
    quotaPolicy: 'non_free_hosted',
    freeTierFallbackRank: 99,
  },
  pi: {
    kind: 'pi',
    displayNameKey: 'desktop.base.pi',
    defaultProviderKey: 'pi',
    billingPolicy: 'always_api',
    subscriptionAuthModes: [],
    supportsAccountFingerprintDedupe: false,
    quotaPolicy: 'preset_only',
  },
  'acp-plugin': {
    kind: 'acp-plugin',
    displayNameKey: 'desktop.settingsModels.acpPluginEngine',
    defaultProviderKey: 'acp-plugin',
    billingPolicy: 'api_if_credentialed',
    subscriptionAuthModes: [],
    supportsAccountFingerprintDedupe: false,
    quotaPolicy: 'preset_only',
  },
};

export type PresetOnboardingDescriptor = {
  presetId: string;
  official: boolean;
  subscriptionName?: string;
  capabilityBadgeKey?: DesktopStaticKey;
  defaultPriorityRank?: number;
  wizardKind?: WizardRuntimeKind;
  allowApiKeyFallback?: boolean;
};

export const PRESET_ONBOARDING_DESCRIPTORS: Readonly<Record<string, PresetOnboardingDescriptor>> = {
  'openai-api': {
    presetId: 'openai-api',
    official: true,
    subscriptionName: 'Codex',
    capabilityBadgeKey: 'desktop.settingsModels.codexApiKey',
    wizardKind: 'codex',
  },
  'anthropic-api': {
    presetId: 'anthropic-api',
    official: true,
    subscriptionName: 'Claude Code',
    capabilityBadgeKey: 'desktop.settingsModels.claudeCodeApiKey',
    defaultPriorityRank: 1,
    wizardKind: 'claude',
  },
  'xai-api': {
    presetId: 'xai-api',
    official: true,
    subscriptionName: 'SuperGrok',
    capabilityBadgeKey: 'desktop.settingsModels.supergrokOauthApiKey',
    defaultPriorityRank: 2,
  },
  'github-copilot': {
    presetId: 'github-copilot',
    official: false,
    capabilityBadgeKey: 'desktop.settingsModels.deviceCode',
    allowApiKeyFallback: false,
  },
};

export const QUOTA_CAPABLE_PRESET_IDS: ReadonlySet<string> = new Set([
  'openrouter',
  'moonshot-kimi-code',
  'kimi',
  'kimi-coding',
  'opencode-go',
  'opencode',
  'github-copilot',
  'github-copilot-enterprise',
  'deepseek',
  'zhipu-coding-plan-cn',
  'zai-coding-plan-global',
  'xiaomi-mimo-token-plan-cn',
  'xiaomi-token-plan-sgp',
  'xiaomi-token-plan-ams',
  'stepfun-plan-cn',
  'command-code',
]);

export type ModelFamilyCacheRateRule = {
  family: string;
  matches: (lowerModelId: string) => boolean;
  cacheReadMultiplier: number;
  cacheWriteMultiplier: number;
};

export const MODEL_FAMILY_CACHE_RATE_RULES: readonly ModelFamilyCacheRateRule[] = [
  {
    family: 'anthropic',
    matches: (lower) => lower.includes('claude'),
    cacheReadMultiplier: 0.1,
    cacheWriteMultiplier: 1.25,
  },
  {
    family: 'openai',
    matches: (lower) => lower.includes('gpt-') || /^o[134]/u.test(lower) || lower.includes('codex'),
    cacheReadMultiplier: 0.1,
    cacheWriteMultiplier: 1.0,
  },
  {
    family: 'deepseek',
    matches: (lower) => lower.includes('deepseek'),
    cacheReadMultiplier: 0.25,
    cacheWriteMultiplier: 1.0,
  },
  {
    family: 'gemini',
    matches: (lower) => lower.includes('gemini'),
    cacheReadMultiplier: 0.25,
    cacheWriteMultiplier: 1.0,
  },
];

const DEFAULT_CACHE_READ_MULTIPLIER = 0.5;
const DEFAULT_CACHE_WRITE_MULTIPLIER = 1.0;

export function isModelRuntimeKind(value: unknown): value is ModelRuntimeKind {
  return typeof value === 'string' && (MODEL_RUNTIME_KINDS as readonly string[]).includes(value);
}

export function isWizardRuntimeKind(value: unknown): value is WizardRuntimeKind {
  return typeof value === 'string' && (WIZARD_RUNTIME_KINDS as readonly string[]).includes(value);
}

function lookupRuntimeDescriptor(kind: unknown): RuntimeDescriptor | undefined {
  return isModelRuntimeKind(kind) ? RUNTIME_DESCRIPTORS[kind] : undefined;
}

export function getRuntimeDescriptor(kind: ModelRuntimeKind): RuntimeDescriptor {
  return RUNTIME_DESCRIPTORS[kind];
}

export function getPresetOnboardingDescriptor(presetId?: string): PresetOnboardingDescriptor | undefined {
  return presetId && Object.hasOwn(PRESET_ONBOARDING_DESCRIPTORS, presetId)
    ? PRESET_ONBOARDING_DESCRIPTORS[presetId]
    : undefined;
}

export function isOfficialPresetId(presetId?: string): boolean {
  return Boolean(getPresetOnboardingDescriptor(presetId)?.official);
}

export function findPresetIdForWizardKind(kind: WizardRuntimeKind): string | undefined {
  for (const descriptor of Object.values(PRESET_ONBOARDING_DESCRIPTORS)) {
    if (descriptor.wizardKind === kind) return descriptor.presetId;
  }
  return undefined;
}

export function isSubscriptionConnection(connection: {
  kind: ModelRuntimeKind;
  authMode?: ConnectionAuthMode;
  presetId?: string;
  subscription?: boolean;
}): boolean {
  if (connection.subscription === true) return true;
  const descriptor = lookupRuntimeDescriptor(connection.kind);
  if (descriptor) {
    if (descriptor.subscriptionAuthModes === 'always') return true;
    if (connection.authMode && descriptor.subscriptionAuthModes.includes(connection.authMode)) return true;
  }
  if (connection.authMode === 'oauth') return true;
  if (connection.authMode === 'subscription' && connection.presetId && providerOAuthDescriptor(connection.presetId)) {
    return true;
  }
  return false;
}

export function classifyConnectionBilling(
  connection:
    | {
        kind: ModelRuntimeKind;
        authMode?: ConnectionAuthMode;
        secretId?: string;
      }
    | undefined,
  isLocal: boolean,
): BillingKind {
  if (!connection) return 'unknown';
  if (isLocal) return 'local';
  const descriptor = lookupRuntimeDescriptor(connection.kind);
  if (descriptor?.billingPolicy === 'always_subscription') return 'subscription';
  if (connection.authMode === 'subscription' || connection.authMode === 'oauth') return 'subscription';
  if (
    descriptor?.billingPolicy === 'local_or_secretless_subscription' &&
    (connection.authMode === 'local' || !connection.secretId)
  ) {
    return 'subscription';
  }
  if (connection.authMode === 'api-key' || descriptor?.billingPolicy === 'always_api' || connection.secretId) {
    return 'api';
  }
  return 'unknown';
}

export function computeDefaultConnectionRank(connection: {
  kind: ModelRuntimeKind;
  authMode?: ConnectionAuthMode;
  accountFingerprint?: string;
  presetId?: string;
}): number {
  const descriptor = lookupRuntimeDescriptor(connection.kind);
  if (connection.authMode === 'free' && descriptor?.freeTierFallbackRank !== undefined) {
    return descriptor.freeTierFallbackRank;
  }
  if (connection.accountFingerprint && descriptor?.authenticatedDefaultRank !== undefined) {
    return descriptor.authenticatedDefaultRank;
  }
  const presetRank = getPresetOnboardingDescriptor(connection.presetId)?.defaultPriorityRank;
  if (presetRank !== undefined) return presetRank;
  return DEFAULT_CONNECTION_PRIORITY_RANK;
}

export function findRecommendedModelId(kind: ModelRuntimeKind): string | undefined {
  return lookupRuntimeDescriptor(kind)?.recommendedModelId;
}

export function findRecommendedAuxiliaryModelId(kind: ModelRuntimeKind): string | undefined {
  return lookupRuntimeDescriptor(kind)?.recommendedAuxiliaryModelId;
}

export function resolveConnectionProviderKey(connection: { kind: ModelRuntimeKind; presetId?: string }): string {
  return connection.presetId ?? lookupRuntimeDescriptor(connection.kind)?.defaultProviderKey ?? connection.kind;
}

export function supportsAccountFingerprintDedupe(kind: ModelRuntimeKind): boolean {
  return lookupRuntimeDescriptor(kind)?.supportsAccountFingerprintDedupe ?? false;
}

export function supportsQuotaByDescriptor(connection: {
  kind: ModelRuntimeKind;
  presetId?: string;
  authMode?: ConnectionAuthMode;
  secretId?: string;
  baseUrl?: string;
}): boolean {
  const descriptor = lookupRuntimeDescriptor(connection.kind);
  if (!descriptor) return false;
  switch (descriptor.quotaPolicy) {
    case 'always':
      return true;
    case 'non_api_key':
      return connection.authMode !== 'api-key';
    case 'non_free_hosted':
      if (connection.baseUrl) return false;
      return !(connection.authMode === 'free' && !connection.secretId);
    case 'preset_only': {
      const preset = (connection.presetId ?? '').toLowerCase();
      if (preset === 'xai-api') return connection.authMode === 'oauth';
      return QUOTA_CAPABLE_PRESET_IDS.has(preset);
    }
  }
}

export function canRenewSubscriptionConnection(connection: {
  kind: ModelRuntimeKind;
  authMode?: ConnectionAuthMode;
}): boolean {
  const spec = lookupRuntimeDescriptor(connection.kind)?.renewSignIn;
  if (!spec) return false;
  if (spec.authModes && (!connection.authMode || !spec.authModes.includes(connection.authMode))) {
    return false;
  }
  if (spec.excludeAuthModes && connection.authMode && spec.excludeAuthModes.includes(connection.authMode)) {
    return false;
  }
  return true;
}

export function resolveDefaultCacheRateMultipliers(modelId: string): {
  cacheReadMultiplier: number;
  cacheWriteMultiplier: number;
} {
  const lower = modelId.toLowerCase();
  for (const rule of MODEL_FAMILY_CACHE_RATE_RULES) {
    if (rule.matches(lower)) {
      return {
        cacheReadMultiplier: rule.cacheReadMultiplier,
        cacheWriteMultiplier: rule.cacheWriteMultiplier,
      };
    }
  }
  return {
    cacheReadMultiplier: DEFAULT_CACHE_READ_MULTIPLIER,
    cacheWriteMultiplier: DEFAULT_CACHE_WRITE_MULTIPLIER,
  };
}
