import { HostError, type Data } from '../../shared/host';
import { id } from './common';
import type { McpOAuthManager } from './mcp-oauth';
import type { McpServerRecord } from './mcp';

export type McpSecretBackend = {
  get(key: string): Promise<string | undefined>;
  set(key: string, value: string): Promise<void>;
  remove(key: string): Promise<void>;
};

export async function resolveStdioSecretState(params: {
  previous?: McpServerRecord;
  input: Data;
  env: Record<string, string>;
  commandChanged: boolean;
  secrets?: McpSecretBackend;
  parseEnv: (value: unknown, secret: boolean) => Record<string, string>;
  parseRemovedKeys: (value: unknown, field: string) => string[];
  mergeEntries: (
    existing: Record<string, string>,
    supplied: Record<string, string>,
    removedKeys: string[],
    replace: boolean,
  ) => Record<string, string>;
}): Promise<{
  mergedSecrets?: Record<string, string>;
  secretNames: string[];
  secretRef?: string;
}> {
  const { previous, input, env, commandChanged, secrets, parseEnv, parseRemovedKeys, mergeEntries } = params;
  const hasSecretInput = Object.hasOwn(input, 'secretEnv') && input.secretEnv !== undefined;
  const supplied = hasSecretInput ? parseEnv(input.secretEnv, true) : {};
  const removedSecretKeys = parseRemovedKeys(input.removeSecretEnv, 'removeSecretEnv');
  const clearAllSecrets =
    input.clearSecretEnv === true ||
    (hasSecretInput && Object.keys(supplied).length === 0 && removedSecretKeys.length === 0);
  const replaceSecrets = input.replaceSecrets === true;
  const mutatingSecrets = clearAllSecrets || hasSecretInput || removedSecretKeys.length > 0;
  const canReusePreviousStdioSecrets = previous?.transport === 'stdio';

  if (canReusePreviousStdioSecrets && previous?.secretRef && commandChanged && !clearAllSecrets && !hasSecretInput) {
    throw new HostError('MCP_SECRET_CONFIRM_REQUIRED');
  }

  let mergedSecrets: Record<string, string> | undefined;
  if (mutatingSecrets) {
    if (clearAllSecrets) {
      mergedSecrets = {};
    } else if (replaceSecrets || !canReusePreviousStdioSecrets || !previous?.secretRef) {
      mergedSecrets = supplied;
    } else {
      const rawExisting = await secrets?.get(previous.secretRef);
      if (!rawExisting) throw new HostError('MCP_SECRET_UNAVAILABLE');
      const existing = parseEnv(JSON.parse(rawExisting), true);
      mergedSecrets = parseEnv(mergeEntries(existing, supplied, removedSecretKeys, false), true);
    }
  }

  const secretNames =
    mergedSecrets !== undefined
      ? Object.keys(mergedSecrets)
      : canReusePreviousStdioSecrets
        ? (previous?.secretNames ?? [])
        : [];
  if (secretNames.some((key) => Object.hasOwn(env, key))) throw new HostError('MCP_ENV_INVALID');
  const secretRef =
    mergedSecrets !== undefined
      ? secretNames.length
        ? 'mcp-env:' + id()
        : undefined
      : canReusePreviousStdioSecrets
        ? previous?.secretRef
        : undefined;

  return { mergedSecrets, secretNames, secretRef };
}

export async function cleanupConvertedHttpOAuth(
  previous: McpServerRecord | undefined,
  oauth: McpOAuthManager,
): Promise<void> {
  if (previous?.transport !== 'http') return;
  if (previous.oauthRef) {
    await oauth.signOut(previous.id, previous.oauthRef).catch(() => {});
  }
  await oauth.clearDcrClient(previous.id).catch(() => {});
}
