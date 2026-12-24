import { dirname } from 'node:path';
import type { McpAuthKind, McpTransportKind } from '../../../shared/app-catalog';
import { HostError, type Data, type Store } from '../../../shared/host';
import { STORE_TABLES } from '../../../shared/store-tables';
import { bool, digest, id, optionalText, text, version } from '../common';
import { normalizeRemoteMcpUrl } from '../mcp-http';
import type { McpOAuthManager } from '../mcp-oauth';
import { resolveExecutableBinary } from '../mcp-runtime';
import { cleanupConvertedHttpOAuth, resolveStdioSecretState } from '../mcp-save-helpers';
import { persistAndRegisterMcpSecrets, type SecretRedactionRegistry } from '../vault-redaction-registry';
import {
  environment,
  inspectDirectory,
  mergeSecretEntries,
  parseArguments,
  parseHeaders,
  parseRemovedSecretKeys,
} from './protocol';
import type { DomainSecrets, McpServerRecord } from './types';

export interface SaveMcpServerDeps {
  store: Store;
  secrets?: DomainSecrets;
  oauth: McpOAuthManager;
  redactionRegistry?: SecretRedactionRegistry;
  get: (serverId: string) => McpServerRecord;
  requested: (input: Data) => McpServerRecord;
  stop: (serverId: string) => void;
}

export async function saveMcpServer(deps: SaveMcpServerDeps, input: Data): Promise<McpServerRecord> {
  const { store, secrets, oauth, redactionRegistry, get, requested, stop } = deps;
  const serverId = optionalText(input.id ?? input.serverId, 'serverId', 200);
  const previous = serverId ? requested(input) : undefined;
  const transport: McpTransportKind =
    input.transport === 'http' || (!input.transport && typeof input.url === 'string' && !input.command)
      ? 'http'
      : 'stdio';
  const name = text(input.name, 'name', 120);
  const enabled = input.enabled === undefined ? (previous?.enabled ?? true) : bool(input.enabled, 'enabled');
  const catalogId = optionalText(input.catalogId, 'catalogId', 80) ?? previous?.catalogId;
  const accountLabel = optionalText(input.accountLabel, 'accountLabel', 80) ?? previous?.accountLabel;

  if (transport === 'http') {
    const rawUrl = text(input.url, 'url', 4096);
    const normalized = normalizeRemoteMcpUrl(rawUrl);
    const authKind: McpAuthKind =
      input.authKind === 'oauth' || input.authKind === 'headers' || input.authKind === 'none'
        ? input.authKind
        : (previous?.authKind ?? 'none');
    const headers = input.headers === undefined ? (previous?.headers ?? {}) : parseHeaders(input.headers, false);
    const hasSecretInput = Object.hasOwn(input, 'secretHeaders') && input.secretHeaders !== undefined;
    const supplied = hasSecretInput ? parseHeaders(input.secretHeaders, true) : {};
    const removedSecretKeys = parseRemovedSecretKeys(input.removeSecretHeaders, 'removeSecretHeaders');
    const clearAllSecrets =
      input.clearSecretHeaders === true ||
      (hasSecretInput && Object.keys(supplied).length === 0 && removedSecretKeys.length === 0);
    const replaceSecrets = input.replaceSecrets === true;
    const mutatingSecrets = clearAllSecrets || hasSecretInput || removedSecretKeys.length > 0;
    const urlChanged = Boolean(previous && previous.url !== normalized.upstreamUrl);

    if (previous?.secretRef && urlChanged && !clearAllSecrets && !hasSecretInput) {
      throw new HostError('MCP_SECRET_CONFIRM_REQUIRED');
    }

    let mergedSecrets: Record<string, string> | undefined;
    if (mutatingSecrets) {
      if (clearAllSecrets) {
        mergedSecrets = {};
      } else if (replaceSecrets || !previous?.secretRef) {
        mergedSecrets = supplied;
      } else {
        const rawExisting = await secrets?.get(previous.secretRef);
        if (!rawExisting) throw new HostError('MCP_SECRET_UNAVAILABLE');
        const existing = parseHeaders(JSON.parse(rawExisting), true);
        mergedSecrets = parseHeaders(mergeSecretEntries(existing, supplied, removedSecretKeys, true), true);
      }
    }

    const secretHeaderNames =
      mergedSecrets !== undefined ? Object.keys(mergedSecrets) : (previous?.secretHeaderNames ?? []);
    if (secretHeaderNames.some((key) => Object.keys(headers).some((h) => h.toLowerCase() === key.toLowerCase()))) {
      throw new HostError('MCP_HEADER_INVALID');
    }
    const secretRef =
      mergedSecrets !== undefined
        ? secretHeaderNames.length
          ? 'mcp-headers:' + id()
          : undefined
        : previous?.secretRef;
    const oauthClientId = optionalText(input.oauthClientId, 'oauthClientId', 300) ?? previous?.oauthClientId;

    // Multi-account isolation: append a local-only fragment when saving a second server for the same URL.
    const nextId = previous?.id ?? id();
    let accountKey =
      previous?.accountKey && previous.url === normalized.upstreamUrl ? previous.accountKey : normalized.accountKey;
    if (!previous) {
      const sameUrlExists = store
        .list<McpServerRecord>(STORE_TABLES.mcp_servers)
        .some((row) => row.status !== 'removed' && row.transport === 'http' && row.url === normalized.upstreamUrl);
      if (sameUrlExists && !accountKey.includes('#')) {
        accountKey = `${normalized.upstreamUrl}#account-${nextId.slice(0, 8)}`;
      }
    }

    const oauthRef = authKind === 'oauth' ? (previous?.oauthRef ?? `mcp-oauth:${nextId}`) : undefined;
    const identity = digest(['http', normalized.upstreamUrl, accountKey, authKind, headers, secretRef, oauthClientId]);
    const unchanged = previous && previous.transport === 'http' && previous.environmentIdentity === identity;
    await persistAndRegisterMcpSecrets(secrets, secretRef, mergedSecrets, redactionRegistry, () => {
      throw new HostError('MCP_SECRET_UNAVAILABLE');
    });

    let saved: McpServerRecord;
    try {
      saved = store.transaction(() => {
        if (previous) version(get(previous.id), previous.version);
        return store.put<McpServerRecord>(STORE_TABLES.mcp_servers, {
          id: nextId,
          version: (previous?.version ?? 0) + 1,
          name,
          transport: 'http',
          catalogId,
          accountLabel,
          command: '',
          commandFingerprint: '',
          args: [],
          cwd: '',
          env: {},
          secretNames: [],
          url: normalized.upstreamUrl,
          accountKey,
          authKind,
          headers,
          secretHeaderNames,
          oauthClientId,
          oauthRef,
          oauthStatus: authKind === 'oauth' ? (urlChanged ? 'none' : (previous?.oauthStatus ?? 'none')) : 'none',
          oauthExpiresAt: authKind === 'oauth' && !urlChanged ? previous?.oauthExpiresAt : undefined,
          oauthLastError: undefined,
          mcpAuthRequired: authKind === 'oauth' && !urlChanged && unchanged ? previous?.mcpAuthRequired : undefined,
          enabled,
          status: unchanged ? previous.status : 'configured',
          tools: unchanged ? previous.tools : [],
          ...(previous?.disabledTools?.length ? { disabledTools: previous.disabledTools } : {}),
          ...(previous?.progressiveDiscovery ? { progressiveDiscovery: previous.progressiveDiscovery } : {}),
          ...(previous?.trustReadOnlyHint === true ? { trustReadOnlyHint: true } : {}),
          protocol: unchanged ? previous.protocol : undefined,
          environmentIdentity: identity,
          secretRef,
          updatedAt: Date.now(),
        });
      });
    } catch (error) {
      if (mergedSecrets !== undefined && secretRef) await secrets?.remove(secretRef).catch(() => {});
      throw error;
    }
    if (previous) {
      stop(previous.id);
      if (previous.secretRef && previous.secretRef !== secretRef) {
        redactionRegistry?.unregisterPrefix(previous.secretRef);
        await secrets?.remove(previous.secretRef).catch(() => {});
      }
      if (previous.oauthRef && (authKind !== 'oauth' || urlChanged)) {
        await oauth.signOut(previous.id, previous.oauthRef);
      }
      if (urlChanged) {
        await oauth.clearDcrClient(previous.id);
      }
    }
    return saved;
  }

  // Stdio transport (backwards-compatible with F11 v1 plus bare command resolution)
  const binary = resolveExecutableBinary(input.command);
  const cwd = inspectDirectory(optionalText(input.cwd, 'cwd', 4096) ?? dirname(binary.command));
  const args = parseArguments(input.args);
  const env = input.env === undefined ? (previous?.env ?? {}) : environment(input.env, false);
  const commandChanged = Boolean(previous && previous.commandFingerprint !== binary.commandFingerprint);
  const { mergedSecrets, secretNames, secretRef } = await resolveStdioSecretState({
    previous,
    input,
    env,
    commandChanged,
    secrets,
    parseEnv: environment,
    parseRemovedKeys: parseRemovedSecretKeys,
    mergeEntries: mergeSecretEntries,
  });
  const identity = digest([binary.commandFingerprint, cwd, args, env, secretRef]);
  const unchanged = previous && previous.transport === 'stdio' && previous.environmentIdentity === identity;
  await persistAndRegisterMcpSecrets(secrets, secretRef, mergedSecrets, redactionRegistry, () => {
    throw new HostError('MCP_SECRET_UNAVAILABLE');
  });
  let saved: McpServerRecord;
  try {
    saved = store.transaction(() => {
      if (previous) version(get(previous.id), previous.version);
      return store.put<McpServerRecord>(STORE_TABLES.mcp_servers, {
        id: previous?.id ?? id(),
        version: (previous?.version ?? 0) + 1,
        name,
        transport: 'stdio',
        catalogId,
        accountLabel,
        ...binary,
        cwd,
        args,
        enabled,
        status: unchanged ? previous.status : 'configured',
        tools: unchanged ? previous.tools : [],
        ...(previous?.disabledTools?.length ? { disabledTools: previous.disabledTools } : {}),
        ...(previous?.progressiveDiscovery ? { progressiveDiscovery: previous.progressiveDiscovery } : {}),
        ...(previous?.trustReadOnlyHint === true ? { trustReadOnlyHint: true } : {}),
        protocol: unchanged ? previous.protocol : undefined,
        environmentIdentity: identity,
        env,
        secretNames,
        secretRef,
        mcpAuthRequired: undefined,
        updatedAt: Date.now(),
      });
    });
  } catch (error) {
    if (mergedSecrets !== undefined && secretRef) await secrets?.remove(secretRef).catch(() => {});
    throw error;
  }
  if (previous) stop(previous.id);
  if (previous?.secretRef && previous.secretRef !== secretRef)
    await secrets?.remove(previous.secretRef).catch(() => {});
  await cleanupConvertedHttpOAuth(previous, oauth);
  return saved;
}

export function retrustMcpCommand(deps: Pick<SaveMcpServerDeps, 'store' | 'requested' | 'stop'>, input: Data) {
  const { store, requested, stop } = deps;
  const server = requested(input);
  if (server.transport !== 'stdio') throw new HostError('INVALID_FIELD', { field: 'transport' });
  const binary = resolveExecutableBinary(server.command);
  const cwd = inspectDirectory(server.cwd);
  const identity = digest([binary.commandFingerprint, cwd, server.args, server.env, server.secretRef]);
  stop(server.id);
  return store.put<McpServerRecord>(STORE_TABLES.mcp_servers, {
    ...server,
    ...binary,
    cwd,
    environmentIdentity: identity,
    status: 'configured',
    lastErrorDetail: undefined,
    version: server.version + 1,
    updatedAt: Date.now(),
  });
}
