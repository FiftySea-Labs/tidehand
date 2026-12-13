import {
  isValidRelaySpkiPin,
  normalizeDirectEndpointHint,
  normalizeRelayRegisterSecret,
  parseRelayConnectionInput,
  RemoteProtocolError,
} from '@tidehand/remote-protocol';
import { HostError, type Data } from '../../shared/host';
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
