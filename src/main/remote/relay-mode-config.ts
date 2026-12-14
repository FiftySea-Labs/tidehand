import {
  isOfficialRelayUrl,
  isRelayEnvironment,
  isValidRelaySpkiPin,
  normalizeDirectEndpointHint,
  normalizeRelayRegisterSecret,
  OFFICIAL_PUSH_PROXY_URLS,
  OFFICIAL_RELAY_URLS,
  parseRelayConnectionInput,
  RemoteProtocolError,
  validateRelayBaseUrl,
  type RelayEndpointDescriptor,
  type RelayEnvironment,
} from '@tidehand/remote-protocol';
import { HostError, type Data, type WebhookPublicRelayStatus } from '../../shared/host';
import type { RelayMode, RemoteSettingsRecord } from './devices';
import type { SecretVault } from './identity';
import { MAX_CUSTOM_DIRECT_ENDPOINTS } from './overlay-network';
import { relayRegisterSecretVaultKey } from './relay-host-token';

export interface ParsedRelayModeMutation {
  mode: RelayMode;
  customRelayUrl?: string;
  shouldUpdatePin: boolean;
  customRelaySpkiPin?: string;
  registerSecretAction?: { kind: 'set'; value: string } | { kind: 'clear' };
}

/**
 * Validates and normalizes `remote.setRelayMode` inputs, supporting standard domain URLs,
 * bare `IP:port`, and `th-relay://IP:port#pin=...&key=...` setup URIs while keeping
 * optional host registration secrets strictly isolated from SQLite settings.
 */
export function parseSetRelayModeMutation(
  input: Data,
  previousSettings: RemoteSettingsRecord,
): ParsedRelayModeMutation {
  const mode = input.relayMode;
  if (mode !== 'default' && mode !== 'custom' && mode !== 'lan_only') {
    throw new HostError('INVALID_INPUT', { field: 'relayMode' });
  }
  if (mode !== 'custom') {
    return { mode, shouldUpdatePin: false };
  }
  if (typeof input.customRelayUrl !== 'string' || !input.customRelayUrl.trim()) {
    throw new HostError('INVALID_RELAY_URL');
  }
  let parsedInput: ReturnType<typeof parseRelayConnectionInput>;
  try {
    parsedInput = parseRelayConnectionInput(input.customRelayUrl);
  } catch (err) {
    if (err instanceof RemoteProtocolError && err.code === 'INVALID_RELAY_PIN') {
      throw new HostError('INVALID_RELAY_PIN');
    }
    throw new HostError('INVALID_RELAY_URL');
  }
  const customRelayUrl = parsedInput.baseUrl;
  const urlChanged = previousSettings.customRelayUrl !== customRelayUrl;

  let shouldUpdatePin = false;
  let customRelaySpkiPin: string | undefined;
  if (input.customRelaySpkiPin !== undefined) {
    shouldUpdatePin = true;
    if (typeof input.customRelaySpkiPin === 'string' && input.customRelaySpkiPin.trim()) {
      const trimmedPin = input.customRelaySpkiPin.trim();
      if (!isValidRelaySpkiPin(trimmedPin)) {
        throw new HostError('INVALID_RELAY_PIN');
      }
      customRelaySpkiPin = trimmedPin;
    } else {
      customRelaySpkiPin = undefined;
    }
  } else if (parsedInput.spkiPin) {
    shouldUpdatePin = true;
    customRelaySpkiPin = parsedInput.spkiPin;
  } else if (urlChanged) {
    shouldUpdatePin = true;
    customRelaySpkiPin = undefined;
  }

  let registerSecretAction: ParsedRelayModeMutation['registerSecretAction'];
  if (input.customRelayRegisterSecret !== undefined) {
    if (typeof input.customRelayRegisterSecret !== 'string') {
      throw new HostError('INVALID_INPUT', { field: 'customRelayRegisterSecret' });
    }
    if (!input.customRelayRegisterSecret.trim()) {
      registerSecretAction = { kind: 'clear' };
    } else {
      try {
        const normalizedSecret = normalizeRelayRegisterSecret(input.customRelayRegisterSecret);
        if (normalizedSecret) registerSecretAction = { kind: 'set', value: normalizedSecret };
      } catch {
        throw new HostError('INVALID_INPUT', { field: 'customRelayRegisterSecret' });
      }
    }
  } else if (parsedInput.registerSecret) {
    registerSecretAction = { kind: 'set', value: parsedInput.registerSecret };
  }

  return {
    mode,
    customRelayUrl,
    shouldUpdatePin,
    customRelaySpkiPin,
    registerSecretAction,
  };
}

/**
 * Applies a parsed registration secret mutation to the encrypted host `SecretVault`.
 */
export async function applyRelayRegisterSecretMutation(
  mutation: ParsedRelayModeMutation,
  secrets?: SecretVault,
): Promise<void> {
  if (mutation.mode !== 'custom' || !mutation.customRelayUrl || !mutation.registerSecretAction || !secrets) {
    return;
  }
  const secretKey = relayRegisterSecretVaultKey(mutation.customRelayUrl);
  await secrets.set(secretKey, mutation.registerSecretAction.kind === 'set' ? mutation.registerSecretAction.value : '');
}

export function resolveEffectiveRelayEnv(settings: RemoteSettingsRecord, testEntryEnabled: boolean): RelayEnvironment {
  if (testEntryEnabled && isRelayEnvironment(settings.relayEnv)) {
    return settings.relayEnv;
  }
  return 'production';
}

export function resolveBlindPushEndpointUrl(
  settings: RemoteSettingsRecord,
  options: {
    testEntryEnabled: boolean;
    officialPushProxyUrls: Readonly<Record<RelayEnvironment, string>>;
  },
): string {
  const envOverride = process.env.TIDEHAND_BLIND_PUSH_URL?.trim();
  if (envOverride) {
    let normalized: string;
    try {
      normalized = validateRelayBaseUrl(envOverride);
    } catch {
      throw new HostError('INVALID_RELAY_URL');
    }
    const parsed = new URL(envOverride);
    return parsed.pathname && parsed.pathname !== '/'
      ? `${normalized}${parsed.pathname}`
      : `${normalized}/v1/push/blind-dispatch`;
  }
  const env = resolveEffectiveRelayEnv(settings, options.testEntryEnabled);
  const base = options.officialPushProxyUrls[env] ?? OFFICIAL_PUSH_PROXY_URLS.production;
  return `${base.replace(/\/+$/, '')}/v1/push/blind-dispatch`;
}

export function resolveEffectiveRelayHttpUrl(
  settings: RemoteSettingsRecord,
  options: {
    localRelayHttpUrl?: string;
    relayConfigHttpUrl?: string;
    defaultRelayUrl?: string;
    testEntryEnabled: boolean;
    officialRelayUrls: Readonly<Record<RelayEnvironment, string>>;
  },
): string {
  if (settings.relayMode === 'custom' && settings.customRelayUrl) return settings.customRelayUrl;
  if (options.localRelayHttpUrl) return options.localRelayHttpUrl;
  if (options.relayConfigHttpUrl) return options.relayConfigHttpUrl;
  const env = resolveEffectiveRelayEnv(settings, options.testEntryEnabled);
  const officialUrl = options.officialRelayUrls[env] ?? OFFICIAL_RELAY_URLS.production;
  if (options.defaultRelayUrl?.trim()) {
    try {
      const normalized = validateRelayBaseUrl(options.defaultRelayUrl);
      if (options.testEntryEnabled && isOfficialRelayUrl(normalized)) {
        return officialUrl;
      }
      return normalized;
    } catch {
      // Fall through to official relay URL when env override is malformed.
    }
  }
  return officialUrl;
}

export function buildRelayEndpointDescriptor(
  settings: RemoteSettingsRecord,
  resolveRelayHttpUrl: (s: RemoteSettingsRecord) => string,
  now: () => number,
): RelayEndpointDescriptor {
  const revision = settings.relayConfigRevision ?? 1;
  const updatedAt = settings.updatedAt || now();
  if (settings.relayMode === 'lan_only') {
    return { mode: 'lan_only', url: '', revision, updatedAt };
  }
  const url = resolveRelayHttpUrl(settings);
  const spkiPin =
    settings.relayMode === 'custom' && settings.customRelaySpkiPin && isValidRelaySpkiPin(settings.customRelaySpkiPin)
      ? settings.customRelaySpkiPin
      : undefined;
  return { mode: settings.relayMode, url, ...(spkiPin ? { spkiPin } : {}), revision, updatedAt };
}

export function resolvePublicWebhookRelayStatus(params: {
  settings: RemoteSettingsRecord;
  localBaseUrl?: string;
  activeRelayOrigin?: string;
  relayConnected: boolean;
  relaySupportsWebhooks: boolean;
  resolveRelayHttpUrl: (s: RemoteSettingsRecord) => string;
  webhookQuotaState: {
    dailyUsed?: number;
    dailyLimit?: number;
    dailyResetAt?: number;
    droppedSinceLastDrain?: number;
  };
}): WebhookPublicRelayStatus {
  const { settings, localBaseUrl } = params;
  if (!settings.enabled) {
    return {
      relayConnected: false,
      relayMode: 'disabled',
      relaySupportsWebhooks: false,
      ...(localBaseUrl ? { localBaseUrl } : {}),
    };
  }
  if (settings.relayMode === 'lan_only') {
    return {
      relayConnected: false,
      relayMode: 'lan_only',
      relaySupportsWebhooks: false,
      ...(localBaseUrl ? { localBaseUrl } : {}),
    };
  }
  const relayOrigin =
    params.activeRelayOrigin ??
    (settings.relayMode === 'custom' ? settings.customRelayUrl || undefined : params.resolveRelayHttpUrl(settings));
  return {
    relayConnected: params.relayConnected,
    relayMode: settings.relayMode,
    ...(relayOrigin ? { relayOrigin } : {}),
    relaySupportsWebhooks: params.relaySupportsWebhooks,
    ...(localBaseUrl ? { localBaseUrl } : {}),
    ...params.webhookQuotaState,
  };
}

/**
 * Validates and normalizes `remote.setDirectAccess` inputs.
 */
export function parseSetDirectAccessPatch(input: Data): {
  allowOverlayDirect?: boolean;
  allowPublicIpv6Direct?: boolean;
  customDirectEndpoints?: string[];
} {
  const patch: {
    allowOverlayDirect?: boolean;
    allowPublicIpv6Direct?: boolean;
    customDirectEndpoints?: string[];
  } = {};
  if (input.allowOverlayDirect !== undefined) {
    if (typeof input.allowOverlayDirect !== 'boolean') {
      throw new HostError('INVALID_INPUT', { field: 'allowOverlayDirect' });
    }
    patch.allowOverlayDirect = input.allowOverlayDirect;
  }
  if (input.allowPublicIpv6Direct !== undefined) {
    if (typeof input.allowPublicIpv6Direct !== 'boolean') {
      throw new HostError('INVALID_INPUT', { field: 'allowPublicIpv6Direct' });
    }
    patch.allowPublicIpv6Direct = input.allowPublicIpv6Direct;
  }
  if (input.customDirectEndpoints !== undefined) {
    if (!Array.isArray(input.customDirectEndpoints)) {
      throw new HostError('INVALID_INPUT', { field: 'customDirectEndpoints' });
    }
    if (input.customDirectEndpoints.length > MAX_CUSTOM_DIRECT_ENDPOINTS) {
      throw new HostError('INVALID_INPUT', { field: 'customDirectEndpoints', max: MAX_CUSTOM_DIRECT_ENDPOINTS });
    }
    const normalizedList: string[] = [];
    for (const entry of input.customDirectEndpoints) {
      if (typeof entry !== 'string') {
        throw new HostError('INVALID_DIRECT_ENDPOINT', { endpoint: String(entry) });
      }
      const trimmed = entry.trim();
      if (!trimmed) continue;
      const normalized = normalizeDirectEndpointHint(trimmed);
      if (!normalized) {
        throw new HostError('INVALID_DIRECT_ENDPOINT', { endpoint: trimmed });
      }
      if (!normalizedList.includes(normalized)) {
        normalizedList.push(normalized);
      }
    }
    patch.customDirectEndpoints = normalizedList;
  }
  return patch;
}
