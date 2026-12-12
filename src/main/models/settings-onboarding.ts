import { createHash, randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { HostError, type Data, type Handlers, type Store } from '../../shared/host';
import { OPENCODE_FREE_FALLBACK_MODELS } from '../../shared/opencode-models';
import { providerOAuthDescriptor } from '../../shared/provider-oauth';
import { providerPreset } from '../../shared/provider-presets';
import {
  DEEPSEEK_HARNESS_CAPABILITIES,
  DEEPSEEK_HARNESS_ENGINE_ID,
  DEEPSEEK_HARNESS_MIN_NODE_VERSION,
  DEEPSEEK_HARNESS_PLUGIN_ID,
  DEEPSEEK_HARNESS_PRESET_ID,
  DEFAULT_DEEPSEEK_HARNESS_MODELS,
  ensureDeepSeekHarnessHome,
  inspectLocalDeepSeekHarness,
} from './acp';
import { parseAcpPluginManifest, pluginEngineId } from './acp-plugins';
import { inspectCloudAndLocalGuidance } from './cloud-guidance';
import { applyConnectionEnvVarPatch, readConnectionEnvVars, removeConnectionEnvVars } from './env-vars';
import type { LocalModelServerProbe } from './local-servers';
import type { OAuthService } from './oauth';
import { isSubscriptionConnection, providerFamily } from './provider-pools';
import { TABLE } from './routes';
import { createAcpRegistryService } from './runtimes/acp-registry';
import {
  asText,
  checkVersion,
  failureCode,
  str,
  type Connection,
  type Kind,
  type ListedModel,
  type PoolMode,
  type Runtime,
  type Secrets,
} from './types';

export type OnboardingPorts = {
  store: Store;
  secrets: Secrets;
  runtime: Record<Kind, Runtime>;
  oauth: OAuthService;
  runtimeRoot?: string;
  dataRoot?: string;
  connectionOf(id: unknown): Connection;
  publicConnection(connection: Connection): Data;
  storeCatalog(connection: Connection, models: ListedModel[], fingerprint?: string): Data[];
  onAuthUrl?: (url: string) => void;
  onConnectionsChanged?: () => void;
  getLocalServers?: (refresh?: boolean) => Promise<LocalModelServerProbe[]>;
};

/**
 * Cohesive onboarding handlers for Claude Code, OpenCode ACP, standalone local
 * ACP plugin engines, subscription OAuth / device-code flows, cloud/local guidance,
 * and subscription account pool membership management.
 */
export function onboardingSettings(ports: OnboardingPorts): Handlers {
  const { store, secrets, runtime, oauth, connectionOf, publicConnection, storeCatalog } = ports;
  const runtimeRoot =
    ports.runtimeRoot ?? join(homedir(), 'Library', 'Application Support', 'TideHand', 'model-runtimes');
  const dataRoot = ports.dataRoot ?? join(homedir(), 'Library', 'Application Support', 'TideHand');
  const acpRegistry = createAcpRegistryService({ runtimeRoot, dataRoot });
  let claudeLinking: Promise<Data> | undefined;
  let antigravityLinking: Promise<Data> | undefined;
  let openCodeFreeLinking: Promise<Data> | undefined;

  function findPoolPeers(familyKey: string, excludeId?: string): Connection[] {
    return store
      .list<Connection>(TABLE.connection)
      .filter(
        (item) =>
          !item.removed &&
          !item.pendingLogin &&
          item.id !== excludeId &&
          isSubscriptionConnection(item) &&
          providerFamily(item)?.key === familyKey,
      );
  }

  function parsePoolMode(value: unknown): PoolMode {
    if (value === 'standalone') return 'standalone';
    return 'pooled';
  }

  async function connectLocalClaude(poolMode: PoolMode): Promise<Data> {
    const claude = runtime.claude;
    if (!claude.inspectAccount) throw new HostError('MODEL_AUTH_FLOW_UNAVAILABLE');
    const draft: Connection = {
      id: randomUUID(),
      profileId: randomUUID(),
      authMode: 'local',
      poolMode,
      acceptTasks: true,
      version: 1,
      name: 'Anthropic · Claude Code',
      kind: 'claude',
      presetId: 'anthropic-api',
      enabled: true,
      identityEpoch: 1,
      createdAt: Date.now(),
      configStatus: 'passed',
      catalogStatus: 'unverified',
      authStatus: 'unverified',
    };
    try {
      const observed = await claude.inspectAccount(draft);
      const previous = store
        .list<Connection>(TABLE.connection)
        .find(
          (item) =>
            item.kind === 'claude' &&
            !item.removed &&
            item.authMode === 'local' &&
            item.accountFingerprint === observed.fingerprint,
        );
      const target: Connection =
        previous && !previous.removed
          ? {
              ...previous,
              disconnected: false,
              enabled: true,
              poolMode,
              accountLabel: observed.label ?? previous.accountLabel,
              version: previous.version + 1,
            }
          : { ...draft, accountLabel: observed.label };
      store.transaction(() => {
        store.put(TABLE.connection, target);
        storeCatalog(target, observed.models, observed.fingerprint);
      });
      return publicConnection(connectionOf(target.id));
    } catch (error) {
      const code = failureCode(error);
      throw new HostError(code === 'MODEL_AUTH_REQUIRED' ? 'MODEL_LOCAL_ACCOUNT_REAUTHORIZE' : code);
    }
  }

  return {
    // ── Claude Code local & standalone subscription ──────────────────────────
    'models.localClaude': async () => {
      const info = (await runtime.claude.inspectLocal?.()) ?? { available: false };
      const peers = findPoolPeers('anthropic');
      return {
        ...info,
        hasExistingPoolPeers: peers.length > 0,
        existingPoolName: peers.length > 0 ? 'Anthropic' : undefined,
      };
    },
    'models.connectLocalClaude': (input) => {
      const poolMode = parsePoolMode(input.poolMode);
      claudeLinking ??= connectLocalClaude(poolMode).finally(() => {
        claudeLinking = undefined;
      });
      return claudeLinking;
    },
    'models.prepareClaudeLogin': (input) => {
      const poolMode = parsePoolMode(input.poolMode);
      const existing = store
        .list<Connection>(TABLE.connection)
        .find((item) => item.kind === 'claude' && item.pendingLogin);
      if (existing) {
        const updated = store.put<Connection>(TABLE.connection, {
          ...existing,
          poolMode,
          version: existing.version + 1,
        });
        return publicConnection(updated);
      }
      const peers = findPoolPeers('anthropic');
      const suffix = peers.length ? ` #${peers.length + 1}` : '';
      return publicConnection(
        store.put<Connection>(TABLE.connection, {
          id: randomUUID(),
          kind: 'claude',
          presetId: 'anthropic-api',
          profileId: randomUUID(),
          authMode: 'subscription',
          poolMode,
          acceptTasks: true,
          pendingLogin: true,
          name: `Anthropic · Claude Code${suffix}`,
          enabled: true,
          identityEpoch: 1,
          version: 1,
          createdAt: Date.now(),
          configStatus: 'passed',
          catalogStatus: 'unverified',
          authStatus: 'unverified',
        }),
      );
    },
    'models.connectClaudeSetupToken': async (input) => {
      const token = asText(input.token, 512).trim();
      if (!/^sk-ant-[A-Za-z0-9._-]{16,}$/u.test(token)) {
        throw new HostError('INVALID_FIELD', { field: 'token' });
      }
      const poolMode = parsePoolMode(input.poolMode);
      const peers = findPoolPeers('anthropic');
      const suffix = peers.length ? ` #${peers.length + 1}` : '';
      const name = asText(input.name ?? `Anthropic · Claude Setup Token${suffix}`, 128);
      const connectionId = randomUUID();
      const customEnvKeys = await applyConnectionEnvVarPatch(secrets, connectionId, [
        { key: 'CLAUDE_CODE_OAUTH_TOKEN', value: token },
      ]);

      const preset = providerPreset('anthropic-api');
      const defaultModels: ListedModel[] = (preset?.models ?? [])
        .filter((item) => item.available)
        .map((item) => ({
          modelId: item.modelId,
          name: item.name,
          contextWindow: item.contextWindow,
          maxOutput: item.maxOutput,
          efforts: item.efforts ?? ['low', 'medium', 'high'],
          tools: true,
        }));

      // Leave accountFingerprint unset until the first real claude runtime inspection binds the official fingerprint.
      const connection: Connection = {
        id: connectionId,
        kind: 'claude',
        presetId: 'anthropic-api',
        profileId: randomUUID(),
        authMode: 'subscription',
        poolMode,
        acceptTasks: true,
        accountLabel: `setup-token (…${token.slice(-4)})`,
        customEnvKeys,
        name,
        enabled: true,
        identityEpoch: 1,
        version: 1,
        createdAt: Date.now(),
        configuredModels: true,
        configStatus: 'passed',
        catalogStatus: 'passed',
        authStatus: 'passed',
      };
      try {
        store.transaction(() => {
          store.put(TABLE.connection, connection);
          if (defaultModels.length > 0) {
            storeCatalog(connection, defaultModels);
          }
        });
      } catch (error) {
        await removeConnectionEnvVars(secrets, connectionId).catch(() => {});
        throw error;
      }
      ports.onConnectionsChanged?.();
      return publicConnection(connectionOf(connection.id));
    },
    'models.cancelClaudeLogin': (input) => {
      const connection = connectionOf(input.connectionId);
      if (connection.pendingLogin) runtime.claude.cancelLogin?.(connection);
      return { ok: true };
    },
    'models.completeClaudeLogin': async (input) => {
      const connection = connectionOf(input.connectionId);
      const inspect = runtime.claude.inspectAccount;
      if (connection.kind !== 'claude' || !inspect || (!connection.enabled && !connection.disconnected)) {
        throw new HostError('MODEL_AUTH_FLOW_UNAVAILABLE');
      }
      const poolMode =
        input.poolMode === 'standalone' || input.poolMode === 'pooled'
          ? input.poolMode
          : (connection.poolMode ?? 'pooled');
      try {
        const customEnv = await readConnectionEnvVars(secrets, connection.id);
        const observed = await inspect(
          connection.disconnected ? { ...connection, accountFingerprint: undefined } : connection,
          customEnv ? { envVars: customEnv } : undefined,
        );
        store.transaction(() => {
          checkVersion(store.get<Connection>(TABLE.connection, connection.id), connection.version);
          const reconnect: Connection = {
            ...connection,
            disconnected: false,
            enabled: true,
            pendingLogin: false,
            poolMode,
            accountLabel: observed.label ?? connection.accountLabel,
            identityEpoch: connection.disconnected
              ? connection.identityEpoch + Number(connection.accountFingerprint !== observed.fingerprint)
              : connection.identityEpoch,
            version: connection.version + 1,
          };
          store.put(TABLE.connection, reconnect);
          storeCatalog(reconnect, observed.models, observed.fingerprint);
        });
        return { ready: true, connection: publicConnection(connectionOf(connection.id)) };
      } catch (error) {
        const code = failureCode(error);
        if (code === 'MODEL_AUTH_REQUIRED' || code === 'MODEL_LOCAL_ACCOUNT_REAUTHORIZE') return { ready: false };
        throw error;
      }
    },

    // ── Antigravity local & standalone Google sign-in ────────────────────────
    'models.localAntigravity': async () => {
      const info = (await runtime.antigravity.inspectLocal?.()) ?? { available: false };
      const peers = findPoolPeers('antigravity');
      return {
        ...info,
        hasExistingPoolPeers: peers.length > 0,
        existingPoolName: peers.length > 0 ? 'Antigravity' : undefined,
      };
    },
    'models.connectLocalAntigravity': (input) => {
      const poolMode = parsePoolMode(input.poolMode);
      antigravityLinking ??= (async () => {
        const antigravity = runtime.antigravity;
        if (!antigravity.inspectAccount) throw new HostError('MODEL_AUTH_FLOW_UNAVAILABLE');
        const draft: Connection = {
          id: randomUUID(),
          profileId: randomUUID(),
          authMode: 'local',
          poolMode,
          acceptTasks: true,
          version: 1,
          name: 'Google · Antigravity',
          kind: 'antigravity',
          enabled: true,
          identityEpoch: 1,
          createdAt: Date.now(),
          configStatus: 'passed',
          catalogStatus: 'unverified',
          authStatus: 'unverified',
        };
        try {
          const observed = await antigravity.inspectAccount(draft);
          const previous = store
            .list<Connection>(TABLE.connection)
            .find(
              (item) =>
                item.kind === 'antigravity' &&
                !item.removed &&
                item.authMode === 'local' &&
                item.accountFingerprint === observed.fingerprint,
            );
          const target: Connection =
            previous && !previous.removed
              ? {
                  ...previous,
                  disconnected: false,
                  enabled: true,
                  poolMode,
                  accountLabel: observed.label ?? previous.accountLabel,
                  version: previous.version + 1,
                }
              : { ...draft, accountLabel: observed.label };
          store.transaction(() => {
            store.put(TABLE.connection, target);
            storeCatalog(target, observed.models, observed.fingerprint);
          });
          return publicConnection(connectionOf(target.id));
        } catch (error) {
          const code = failureCode(error);
          throw new HostError(code === 'MODEL_AUTH_REQUIRED' ? 'MODEL_LOCAL_ACCOUNT_REAUTHORIZE' : code);
        }
      })().finally(() => {
        antigravityLinking = undefined;
      });
      return antigravityLinking;
    },
    'models.prepareAntigravityLogin': (input) => {
      const poolMode = parsePoolMode(input.poolMode);
      const existing = store
        .list<Connection>(TABLE.connection)
        .find((item) => item.kind === 'antigravity' && item.pendingLogin);
      if (existing) {
        const updated = store.put<Connection>(TABLE.connection, {
          ...existing,
          poolMode,
          version: existing.version + 1,
        });
        return publicConnection(updated);
      }
      const peers = findPoolPeers('antigravity');
      const suffix = peers.length ? ` #${peers.length + 1}` : '';
      return publicConnection(
        store.put<Connection>(TABLE.connection, {
          id: randomUUID(),
          kind: 'antigravity',
          profileId: randomUUID(),
          authMode: 'subscription',
          poolMode,
          acceptTasks: true,
          pendingLogin: true,
          name: `Google · Antigravity${suffix}`,
          enabled: true,
          identityEpoch: 1,
          version: 1,
          createdAt: Date.now(),
          configStatus: 'passed',
          catalogStatus: 'unverified',
          authStatus: 'unverified',
        }),
      );
    },
    'models.cancelAntigravityLogin': (input) => {
      const connection = connectionOf(input.connectionId);
      if (connection.kind === 'antigravity') runtime.antigravity.cancelLogin?.(connection);
      return { ok: true };
    },
    'models.submitAntigravityCode': (input) => {
      const connection = connectionOf(input.connectionId);
      if (connection.kind !== 'antigravity' || !runtime.antigravity.submitLoginCode) {
        throw new HostError('MODEL_AUTH_FLOW_UNAVAILABLE');
      }
      const code = asText(input.code, 2048);
      runtime.antigravity.submitLoginCode(connection, code);
      return { ok: true };
    },
    'models.completeAntigravityLogin': async (input) => {
      const connection = connectionOf(input.connectionId);
      const inspect = runtime.antigravity.inspectAccount;
      if (connection.kind !== 'antigravity' || !inspect || (!connection.enabled && !connection.disconnected)) {
        throw new HostError('MODEL_AUTH_FLOW_UNAVAILABLE');
      }
      const loginState = runtime.antigravity.loginStatus?.(connection);
      if (loginState) {
        if (
          loginState.phase === 'starting' ||
          loginState.phase === 'waiting_browser' ||
          loginState.phase === 'waiting_code' ||
          loginState.phase === 'verifying'
        ) {
          return {
            ready: false,
            phase: loginState.phase,
            ...(loginState.authUrl ? { authUrl: loginState.authUrl } : {}),
          };
        }
        if (loginState.phase === 'failed') {
          return {
            ready: false,
            phase: 'failed',
            error: loginState.errorCode ?? 'MODEL_AUTH_FAILED',
            ...(loginState.errorDetail ? { detail: loginState.errorDetail } : {}),
            ...(loginState.validationUrl ? { validationUrl: loginState.validationUrl } : {}),
          };
        }
        if (loginState.phase === 'cancelled') {
          return { ready: false, phase: 'cancelled' };
        }
      }
      const poolMode =
        input.poolMode === 'standalone' || input.poolMode === 'pooled'
          ? input.poolMode
          : (connection.poolMode ?? 'pooled');
      try {
        const customEnv = await readConnectionEnvVars(secrets, connection.id);
        const observed = await inspect(
          connection.disconnected ? { ...connection, accountFingerprint: undefined } : connection,
          customEnv ? { envVars: customEnv } : undefined,
        );
        store.transaction(() => {
          checkVersion(store.get<Connection>(TABLE.connection, connection.id), connection.version);
          const reconnect: Connection = {
            ...connection,
            disconnected: false,
            enabled: true,
            pendingLogin: false,
            poolMode,
            accountLabel: observed.label ?? connection.accountLabel,
            identityEpoch: connection.disconnected
              ? connection.identityEpoch + Number(connection.accountFingerprint !== observed.fingerprint)
              : connection.identityEpoch,
            version: connection.version + 1,
          };
          store.put(TABLE.connection, reconnect);
          storeCatalog(reconnect, observed.models, observed.fingerprint);
        });
        runtime.antigravity.cancelLogin?.(connection);
        return { ready: true, phase: 'completed', connection: publicConnection(connectionOf(connection.id)) };
      } catch (error) {
        const code = failureCode(error);
        if (code === 'MODEL_AUTH_REQUIRED' || code === 'MODEL_LOCAL_ACCOUNT_REAUTHORIZE') return { ready: false };
        throw error;
      }
    },

    // ── OpenCode ACP discovery & opt-in zero-key free tier ───────────────────
    'models.localOpenCode': async () => {
      return (await runtime.opencode.inspectLocal?.()) ?? { available: false };
    },
    'models.connectFreeOpenCode': () => {
      openCodeFreeLinking ??= (async () => {
        const previous = store
          .list<Connection>(TABLE.connection)
          .find(
            (item) =>
              item.kind === 'opencode' && !item.removed && item.authMode === 'free' && !item.baseUrl && !item.secretId,
          );
        const target: Connection = previous
          ? {
              ...previous,
              disconnected: false,
              enabled: true,
              presetId: 'opencode',
              authMode: 'free',
              accountLabel: 'OpenCode Zen (Free)',
              configuredModels: true,
              configStatus: 'passed',
              authStatus: 'passed',
              error: undefined,
              version: previous.version + 1,
            }
          : {
              id: randomUUID(),
              version: 1,
              name: 'OpenCode · Free',
              kind: 'opencode',
              presetId: 'opencode',
              authMode: 'free',
              accountLabel: 'OpenCode Zen (Free)',
              enabled: true,
              identityEpoch: 1,
              createdAt: Date.now(),
              configuredModels: true,
              configStatus: 'passed',
              catalogStatus: 'unverified',
              authStatus: 'passed',
            };
        let discovered: ListedModel[] = [];
        try {
          if (runtime.opencode.catalog) {
            discovered = await runtime.opencode.catalog(target, {});
          }
        } catch (error) {
          const code = failureCode(error, '');
          // Re-throw explicit runtime installation/binary errors instead of saving an unusable connection.
          if (code.startsWith('MODEL_RUNTIME_')) {
            throw error;
          }
        }
        const usedFallback = discovered.length === 0;
        const models: ListedModel[] = !usedFallback
          ? discovered
          : OPENCODE_FREE_FALLBACK_MODELS.map((item) => ({
              modelId: item.modelId,
              name: item.name,
              price: item.price,
              tools: item.tools,
            }));
        store.transaction(() => {
          store.put(TABLE.connection, target);
          storeCatalog(target, models);
          if (usedFallback) {
            // Keep catalogStatus explicitly unverified when live discovery fell back to curated defaults.
            const latest = connectionOf(target.id);
            store.put(TABLE.connection, { ...latest, catalogStatus: 'unverified' });
          }
        });
        return publicConnection(connectionOf(target.id));
      })().finally(() => {
        openCodeFreeLinking = undefined;
      });
      return openCodeFreeLinking;
    },

    // ── Standalone local ACP plugin engines ──────────────────────────────────
    'models.registerAcpPlugin': async (input) => {
      const manifest = parseAcpPluginManifest(input);
      const engineKey = pluginEngineId(manifest.pluginId, manifest.engineId);
      const existing = store
        .list<Connection>(TABLE.connection)
        .find((item) => item.kind === 'acp-plugin' && !item.removed && item.pluginEngineId === engineKey);
      const connection: Connection = {
        id: existing?.id ?? randomUUID(),
        version: (existing?.version ?? 0) + 1,
        name: manifest.name,
        kind: 'acp-plugin',
        executable: manifest.command,
        executableArgs: manifest.args,
        pluginEngineId: engineKey,
        pluginCapabilities: manifest.capabilities,
        enabled: true,
        identityEpoch: (existing?.identityEpoch ?? 0) + 1,
        createdAt: existing?.createdAt ?? Date.now(),
        configuredModels: manifest.models.length > 0,
        configStatus: 'passed',
        catalogStatus: manifest.models.length > 0 ? 'passed' : 'unverified',
        authStatus: 'passed',
      };
      store.transaction(() => {
        store.put(TABLE.connection, connection);
        if (manifest.models.length) {
          storeCatalog(connection, manifest.models);
        }
      });
      return publicConnection(connectionOf(connection.id));
    },
    'models.listAcpPlugins': () => {
      return store
        .list<Connection>(TABLE.connection)
        .filter((item) => item.kind === 'acp-plugin' && !item.removed)
        .map(publicConnection);
    },

    // ── DeepSeek Harness (ACP preset, local Node >= 24.9.0 detection & guidance) ──
    'models.localDeepSeekHarness': async (input) => {
      const dshOverride = str(input?.executable);
      return inspectLocalDeepSeekHarness(dshOverride ? { dshOverride } : {});
    },
    'models.connectDeepSeekHarness': async (input) => {
      const override = str(input?.executable);
      const probed = await inspectLocalDeepSeekHarness(override ? { dshOverride: override } : {});
      if (probed.detail === 'NODE_MISSING') {
        throw new HostError('MODEL_RUNTIME_MISSING', {
          missingTool: 'node',
          minVersion: DEEPSEEK_HARNESS_MIN_NODE_VERSION,
          installCommand: probed.nodeInstallCommand,
        });
      }
      if (probed.detail === 'NODE_TOO_OLD') {
        throw new HostError('MODEL_NODE_VERSION_TOO_OLD', {
          currentVersion: probed.nodeVersion,
          minVersion: DEEPSEEK_HARNESS_MIN_NODE_VERSION,
          installCommand: probed.nodeInstallCommand,
        });
      }
      if (!probed.available || !probed.dshExecutable) {
        throw new HostError('MODEL_RUNTIME_MISSING', {
          missingTool: 'dsh',
          installCommand: probed.installCommand,
        });
      }

      const engineKey = pluginEngineId(DEEPSEEK_HARNESS_PLUGIN_ID, DEEPSEEK_HARNESS_ENGINE_ID);
      const existing = store
        .list<Connection>(TABLE.connection)
        .find((item) => item.kind === 'acp-plugin' && !item.removed && item.pluginEngineId === engineKey);
      const profileId = existing?.profileId ?? randomUUID();
      await ensureDeepSeekHarnessHome(runtimeRoot, profileId);

      const apiKey = str(input?.apiKey)?.trim();
      let secretId = existing?.secretId;
      let effectiveApiKey = apiKey;
      if (apiKey) {
        secretId = 'model-' + randomUUID();
        await secrets.set(secretId, JSON.stringify({ apiKey }));
      } else if (secretId) {
        try {
          const rawStored = await secrets.get(secretId);
          if (rawStored) {
            const parsed = JSON.parse(rawStored) as { apiKey?: unknown };
            if (typeof parsed.apiKey === 'string' && parsed.apiKey.trim()) {
              effectiveApiKey = parsed.apiKey.trim();
            }
          }
        } catch {
          // Proceed with local auth if stored secret cannot be decoded.
        }
      }

      const displayName = str(input?.name)?.trim() || existing?.name || 'DeepSeek Harness (ACP)';
      const connection: Connection = {
        id: existing?.id ?? randomUUID(),
        version: (existing?.version ?? 0) + 1,
        name: asText(displayName, 128),
        kind: 'acp-plugin',
        presetId: DEEPSEEK_HARNESS_PRESET_ID,
        profileId,
        executable: probed.dshExecutable,
        executableArgs: ['--profile', 'acp'],
        pluginEngineId: engineKey,
        pluginCapabilities: { ...DEEPSEEK_HARNESS_CAPABILITIES },
        ...(secretId ? { secretId } : {}),
        authMode: secretId ? 'api-key' : 'local',
        accountLabel: probed.dshVersion ? `dsh v${probed.dshVersion}` : 'DeepSeek Harness',
        enabled: true,
        disconnected: false,
        identityEpoch: (existing?.identityEpoch ?? 0) + 1,
        createdAt: existing?.createdAt ?? Date.now(),
        configuredModels: true,
        configStatus: 'passed',
        catalogStatus: 'unverified',
        authStatus: 'passed',
        error: undefined,
      };

      let discovered: ListedModel[] = [];
      try {
        if (runtime['acp-plugin'].catalog) {
          discovered = await runtime['acp-plugin'].catalog(
            connection,
            effectiveApiKey ? { apiKey: effectiveApiKey } : {},
          );
        }
      } catch {
        // Fall back to default DeepSeek Harness models if live catalog requires login first.
      }
      const usedFallback = discovered.length === 0;
      const models: ListedModel[] = !usedFallback
        ? discovered
        : DEFAULT_DEEPSEEK_HARNESS_MODELS.map((item) => ({
            ...item,
            modelKey: `${engineKey}/${item.modelId}`,
          }));

      try {
        store.transaction(() => {
          store.put(TABLE.connection, connection);
          storeCatalog(connection, models);
          if (usedFallback) {
            const latest = connectionOf(connection.id);
            store.put(TABLE.connection, { ...latest, catalogStatus: 'unverified' });
          }
        });
      } catch (error) {
        if (apiKey && secretId && secretId !== existing?.secretId) {
          await secrets.remove(secretId).catch(() => {});
        }
        throw error;
      }
      if (apiKey && existing?.secretId && existing.secretId !== secretId) {
        await secrets.remove(existing.secretId).catch(() => {});
      }
      if (existing) {
        runtime['acp-plugin'].evictConnection?.(existing.id);
      }
      return publicConnection(connectionOf(connection.id));
    },

    // ── Official ACP Registry catalog & one-click installation ───────────────
    'models.listAcpRegistry': async (input) => {
      return acpRegistry.list({
        query: str(input?.query),
        refresh: input?.refresh === true,
        existingConnections: store.list<Connection>(TABLE.connection),
      });
    },
    'models.installAcpRegistryAgent': async (input) => {
      const agentId = asText(input?.agentId, 64);
      const installed = await acpRegistry.install(agentId);
      const engineKey = pluginEngineId('acp-registry', installed.agent.id);
      const existing = store
        .list<Connection>(TABLE.connection)
        .find((item) => item.kind === 'acp-plugin' && !item.removed && item.pluginEngineId === engineKey);

      const connection: Connection = {
        id: existing?.id ?? randomUUID(),
        version: (existing?.version ?? 0) + 1,
        name: asText(str(input?.name) ?? existing?.name ?? installed.agent.name, 128),
        kind: 'acp-plugin',
        presetId: `acp-registry:${installed.agent.id}`,
        executable: installed.command,
        executableArgs: installed.args,
        pluginEngineId: engineKey,
        pluginCapabilities: {
          tools: true,
          permissionGate: false,
          sameTurnSteer: false,
          efforts: true,
          models: true,
        },
        authMode: 'local',
        accountLabel: installed.agent.version
          ? /^\d/u.test(installed.agent.version)
            ? `v${installed.agent.version}`
            : installed.agent.version
          : installed.distributionKind,
        enabled: true,
        disconnected: false,
        identityEpoch: (existing?.identityEpoch ?? 0) + 1,
        createdAt: existing?.createdAt ?? Date.now(),
        configuredModels: false,
        configStatus: 'passed',
        catalogStatus: 'unverified',
        authStatus: 'passed',
        error: undefined,
      };

      let discovered: ListedModel[] = [];
      try {
        if (runtime['acp-plugin'].catalog) {
          discovered = await runtime['acp-plugin'].catalog(connection, {});
        }
      } catch {
        // Many registry agents require provider login or env setup before first catalog discovery.
      }

      store.transaction(() => {
        store.put(TABLE.connection, connection);
        if (discovered.length > 0) {
          storeCatalog(connection, discovered);
        }
      });
      if (existing) {
        runtime['acp-plugin'].evictConnection?.(existing.id);
      }

      return {
        connection: publicConnection(connectionOf(connection.id)),
        distributionKind: installed.distributionKind,
        discoveredModelCount: discovered.length,
      };
    },

    // ── Subscription OAuth & Device Code flows ───────────────────────────────
    'models.startRemoteDeviceOAuth': async (input) => {
      const presetId = asText(input.presetId, 128);
      const descriptor = providerOAuthDescriptor(presetId);
      if (!descriptor || descriptor.flow !== 'device-code') {
        throw new HostError('MODEL_AUTH_FLOW_UNAVAILABLE');
      }
      const connectionId = str(input.connectionId);
      if (connectionId) connectionOf(connectionId);
      const peers = findPoolPeers(descriptor.familyKey, connectionId);
      // Do NOT open browser on desktop host when initiated remotely from Mobile.
      return oauth.start(presetId, {
        connectionId,
        hasExistingPoolPeers: peers.length > 0,
        existingPoolName: peers.length > 0 ? (providerPreset(presetId)?.name ?? descriptor.familyKey) : undefined,
        suppressAuthUrlCallback: true,
      });
    },
    'models.startOAuth': async (input) => {
      const presetId = asText(input.presetId, 128);
      const descriptor = providerOAuthDescriptor(presetId);
      if (!descriptor) throw new HostError('MODEL_AUTH_FLOW_UNAVAILABLE');
      const connectionId = str(input.connectionId);
      if (connectionId) connectionOf(connectionId);
      const peers = findPoolPeers(descriptor.familyKey, connectionId);
      const result = await oauth.start(presetId, {
        connectionId,
        hasExistingPoolPeers: peers.length > 0,
        existingPoolName: peers.length > 0 ? (providerPreset(presetId)?.name ?? descriptor.familyKey) : undefined,
      });
      return result;
    },
    'models.oauthStatus': (input) => {
      const sessionId = asText(input.sessionId, 128);
      return oauth.status(sessionId);
    },
    'models.cancelOAuth': (input) => {
      return oauth.cancel(asText(input.sessionId, 128));
    },
    'models.submitOAuthCallbackUrl': (input) => {
      return oauth.submitCallbackUrl(asText(input.sessionId, 128), asText(input.callbackUrl, 4_096));
    },
    'models.commitOAuthConnection': async (input) => {
      const sessionId = asText(input.sessionId, 128);
      const poolMode = parsePoolMode(input.poolMode);
      const authorized = oauth.consumeAuthorized(sessionId);
      const preset = providerPreset(authorized.presetId);
      const { descriptor, blob } = authorized;
      const baseUrl = descriptor.subscriptionBaseUrl ?? preset?.baseUrl;
      if (!baseUrl) throw new HostError('INVALID_MODEL_DESTINATION');
      const protocol = descriptor.subscriptionProtocol ?? preset?.protocol ?? 'openai-chat';
      const fingerprint = createHash('sha256')
        .update(`oauth:${descriptor.familyKey}:${blob.identity ?? blob.access_token.slice(0, 12)}`)
        .digest('hex');

      const existing = authorized.connectionId ? connectionOf(authorized.connectionId) : undefined;
      const secretId = 'model-' + randomUUID();
      await secrets.set(secretId, JSON.stringify({ apiKey: blob.access_token, oauth: blob }));

      const peers = findPoolPeers(descriptor.familyKey, existing?.id);
      const baseName = asText(input.name ?? existing?.name ?? preset?.name ?? descriptor.familyKey, 128);
      const displayName = existing
        ? baseName
        : peers.length > 0 && !input.name
          ? `${baseName} #${peers.length + 1}`
          : baseName;

      const connection: Connection = existing
        ? {
            ...existing,
            name: displayName,
            baseUrl,
            protocol,
            secretId,
            authMode: 'oauth',
            poolMode: existing.poolMode ?? poolMode,
            acceptTasks: existing.acceptTasks ?? true,
            accountLabel: blob.identity ?? existing.accountLabel,
            accountFingerprint: fingerprint,
            disconnected: false,
            enabled: true,
            authStatus: 'passed',
            configStatus: 'passed',
            error: undefined,
            identityEpoch: existing.identityEpoch + Number(existing.accountFingerprint !== fingerprint),
            version: existing.version + 1,
          }
        : {
            id: randomUUID(),
            version: 1,
            name: displayName,
            kind: 'pi',
            presetId: authorized.presetId,
            baseUrl,
            protocol,
            secretId,
            authMode: 'oauth',
            poolMode,
            acceptTasks: true,
            accountLabel: blob.identity,
            accountFingerprint: fingerprint,
            enabled: true,
            identityEpoch: 1,
            createdAt: Date.now(),
            configuredModels: true,
            configStatus: 'passed',
            catalogStatus: 'unverified',
            authStatus: 'passed',
          };

      const presetModels: ListedModel[] = (preset?.models ?? [])
        .filter((item) => item.available)
        .map((item) => ({
          modelId: item.modelId,
          name: item.name,
          contextWindow: item.contextWindow,
          maxOutput: item.maxOutput,
          images: item.images,
          efforts: item.efforts,
          price: item.price,
          protocol: item.protocol ?? protocol,
          ...(item.endpoint ? { endpoint: item.endpoint } : {}),
        }));

      let initialModels = presetModels;
      let liveDiscovered = false;
      if (runtime.pi.catalog) {
        try {
          const resolvedCreds = (await oauth.resolveCredentials(secretId)) ?? { apiKey: blob.access_token };
          const catalogTarget: Connection = resolvedCreds.baseUrl
            ? { ...connection, baseUrl: resolvedCreds.baseUrl }
            : connection;
          const discovered = await new Promise<ListedModel[]>((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error('OAUTH_INITIAL_CATALOG_TIMEOUT')), 8_000);
            timer.unref?.();
            Promise.resolve(runtime.pi.catalog!(catalogTarget, resolvedCreds))
              .then((models) => {
                clearTimeout(timer);
                resolve(models);
              })
              .catch((err) => {
                clearTimeout(timer);
                reject(err);
              });
          });
          if (discovered.length > 0) {
            const presetById = new Map(presetModels.map((item) => [item.modelId.toLowerCase(), item]));
            initialModels = discovered.map((item) => {
              const matched = presetById.get(item.modelId.toLowerCase());
              if (!matched) return { ...item, protocol: item.protocol ?? protocol };
              return {
                ...matched,
                ...item,
                name: item.name && item.name !== item.modelId ? item.name : matched.name,
                contextWindow: item.contextWindow ?? matched.contextWindow,
                maxOutput: item.maxOutput ?? matched.maxOutput,
                images: item.images ?? matched.images,
                efforts: item.efforts ?? matched.efforts,
                price: item.price ?? matched.price,
                protocol: item.protocol ?? matched.protocol ?? protocol,
                ...(item.endpoint || matched.endpoint ? { endpoint: item.endpoint ?? matched.endpoint } : {}),
              };
            });
            liveDiscovered = true;
            if (resolvedCreds.baseUrl) connection.baseUrl = resolvedCreds.baseUrl;
          }
        } catch {
          // Fall back cleanly to static preset models when initial live discovery fails or times out.
        }
      }
      if (initialModels.length === 0) {
        connection.catalogStatus = 'failed';
      } else if (liveDiscovered) {
        connection.catalogStatus = 'passed';
      } else {
        connection.catalogStatus = 'unverified';
      }

      try {
        store.transaction(() => {
          store.put(TABLE.connection, connection);
          if (initialModels.length) {
            storeCatalog(connection, initialModels, fingerprint);
            if (!liveDiscovered) {
              const afterCatalog = store.get<Connection>(TABLE.connection, connection.id) ?? connection;
              store.put(TABLE.connection, { ...afterCatalog, catalogStatus: 'unverified' });
            }
          }
        });
      } catch (error) {
        await secrets.remove(secretId).catch(() => {});
        throw error;
      }
      if (existing?.secretId && existing.secretId !== secretId) {
        await secrets.remove(existing.secretId).catch(() => {});
      }
      ports.onConnectionsChanged?.();
      return publicConnection(connectionOf(connection.id));
    },

    // ── Cloud & local service read-only guidance (shares cold-start 30s local server cache) ──
    'models.cloudGuidance': () => inspectCloudAndLocalGuidance(undefined, undefined, true, ports.getLocalServers),

    // ── Multi-account pool membership (merge / split) ────────────────────────
    'models.setPoolMembership': (input) => {
      const connection = connectionOf(input.connectionId);
      checkVersion(connection, input.expectedVersion);
      if (!isSubscriptionConnection(connection)) throw new HostError('MODEL_SOURCE_INCOMPATIBLE');
      const pooled = input.pooled === true;
      const nextPoolMode: PoolMode = pooled ? 'pooled' : 'standalone';
      const updated = store.put<Connection>(TABLE.connection, {
        ...connection,
        poolMode: nextPoolMode,
        version: connection.version + 1,
      });
      return publicConnection(updated);
    },
  };
}
