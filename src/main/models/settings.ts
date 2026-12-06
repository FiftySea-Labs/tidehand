import { createHash, randomUUID } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { CHATGPT_SIWC_PRESET_ID } from '../../shared/chatgpt-siwc';
import {
  HostError,
  type CrossProviderHandoffPolicy,
  type Data,
  type Handlers,
  type ModelSelection,
  type Store,
} from '../../shared/host';
import type { ModelPrice } from '../../shared/model-routing';
import { isManagedRuntime, type ManagedRuntime, type RuntimeStatus } from '../../shared/model-runtimes';
import { refreshAccountQuota } from './account-quota';
import { stableExposedToolName } from './acp';
import { readExternalConnectionQuota, supportsConnectionQuota } from './quota-providers';
import { providerPreset, modelProtocol } from '../../shared/provider-presets';
import {
  applyConnectionEnvVarPatch,
  connectionEnvSecretKey,
  parseEnvVarPatch,
  readConnectionEnvVars,
  removeConnectionEnvVars,
} from './env-vars';
import { readPromptCachePreferences, savePromptCachePreferences } from './cache-compat';
import type { ChatGptSiwcService } from './chatgpt-siwc';
import type { LocalScanContext } from './local-import';
import { discoverLocalModelServers, type LocalModelServerProbe } from './local-servers';
import type { OAuthService } from './oauth';
import { readPickerPrefs, recordRecentSelection, toggleFavoriteSelection } from './picker-prefs';
import {
  catalogIdentity,
  isSubscriptionConnection,
  modelRoutes,
  providerFamily,
  providerIdentity,
} from './provider-pools';
import { HANDOFF_POLICIES, readCrossProviderHandoffPolicy } from './handoff-policy';
import { routeSettings } from './route-settings';
import { normalizeBase, readCredentials } from './network';
import { modelSupportsTools, parseSelection, readQuota, resolve, writeQuota, TABLE } from './routes';
import { onboardingSettings } from './settings-onboarding';
import {
  asText,
  checkVersion,
  failureCode,
  record,
  str,
  type Connection,
  type Credentials,
  type Kind,
  type ListedModel,
  type Model,
  validModelId as modelId,
  type PoolMode,
  type Runtime,
  type RuntimeOutput,
  type Secrets,
} from './types';

const kinds: Kind[] = ['codex', 'pi', 'opencode', 'claude', 'antigravity', 'acp-plugin'];
const SECOND_BATCH: Kind[] = [];

function key(connectionId: string, id: string): string {
  return createHash('sha256')
    .update(JSON.stringify([connectionId, id]))
    .digest('hex');
}
function publicConnection(connection: Connection, models?: Model[]): Data {
  const { secretId, profileId: _profileId, accountFingerprint: _accountFingerprint, ...view } = connection;
  return { ...view, hasCredential: !!secretId, models: models?.map((item) => publicModel(item, connection)) };
}
function publicModel(model: Model, connection?: Connection): Data {
  const tools = connection ? modelSupportsTools(connection, model) : model.tools;
  return { ...model, ...model.overrides, tools, id: model.modelId, fast: !!model.fastTier };
}
type DefaultScope = 'bot' | 'flow';
function automaticDefault(store: Store): ModelSelection | undefined {
  const connections = store
    .list<Connection>(TABLE.connection)
    .filter((item) => item.enabled && !item.removed && !item.disconnected && item.authStatus !== 'failed');
  // Keep anonymous free-tier OpenCode strictly as the lowest-priority fallback so
  // any user-configured paid, subscription, or local model always takes precedence.
  const rank = (item: Connection) =>
    item.kind === 'opencode' && item.authMode === 'free'
      ? 99
      : item.kind === 'codex' && item.accountFingerprint
        ? 0
        : item.presetId === 'anthropic-api'
          ? 1
          : item.presetId === 'xai-api'
            ? 2
            : 3;
  connections.sort((a, b) => rank(a) - rank(b) || (a.createdAt ?? 0) - (b.createdAt ?? 0));
  const models = store.list<Model>(TABLE.model);
  for (const item of connections) {
    const options = models.filter(
      (model) =>
        model.connectionId === item.id &&
        model.identityEpoch === item.identityEpoch &&
        model.available &&
        !model.disabled &&
        !model.hidden &&
        (model.configured || model.verified),
    );
    const recommended = item.kind === 'codex' ? options.find((model) => model.modelId === 'gpt-6.2-sol') : undefined;
    const model = recommended ?? options[0];
    if (model) return { kind: 'direct', connectionId: item.id, modelId: model.modelId };
  }
  return undefined;
}
function selected(store: Store, scope: DefaultScope = 'flow'): ModelSelection | undefined {
  const saved = store.get(TABLE.settings, 'default');
  const flow = saved ? (saved.selection as ModelSelection | undefined) : automaticDefault(store);
  if (scope === 'flow') return flow;
  const bot = store.get(TABLE.settings, 'bot-default');
  return bot ? (bot.selection as ModelSelection | undefined) : flow;
}
export { readCrossProviderHandoffPolicy };

export function defaultSelection(store: Store, scope?: DefaultScope): ModelSelection | undefined {
  return selected(store, scope);
}

function canonicalKey(connection: Connection, id: string, supplied?: string): string {
  if (supplied) return supplied;
  return (providerFamily(connection)?.key ?? connection.id) + '/' + id;
}

function priceOf(value: unknown): ModelPrice | undefined {
  if (value === null || value === undefined) return undefined;
  const { input, output, cacheRead, cacheWrite, currency } = record(value);
  const valid = (amount: unknown): amount is number =>
    typeof amount === 'number' && Number.isFinite(amount) && amount >= 0 && amount <= 1_000_000;
  if (!valid(input) || !valid(output)) throw new HostError('MODEL_PRICE_INVALID');
  if (cacheRead !== undefined && cacheRead !== null && !valid(cacheRead)) throw new HostError('MODEL_PRICE_INVALID');
  if (cacheWrite !== undefined && cacheWrite !== null && !valid(cacheWrite)) throw new HostError('MODEL_PRICE_INVALID');
  if (currency !== undefined && currency !== 'USD' && currency !== 'CNY') throw new HostError('MODEL_PRICE_INVALID');
  return {
    input,
    output,
    ...(typeof cacheRead === 'number' ? { cacheRead } : {}),
    ...(typeof cacheWrite === 'number' ? { cacheWrite } : {}),
    ...(currency === 'USD' || currency === 'CNY' ? { currency } : {}),
  };
}
export async function credentialsFor(
  secrets: Secrets,
  connection: Connection,
  oauth?: OAuthService,
  options?: { chatGptSiwc?: ChatGptSiwcService; forceRefresh?: boolean },
): Promise<Credentials> {
  const envVars = await readConnectionEnvVars(secrets, connection.id);
  const withEnv = (creds: Credentials): Credentials => (envVars ? { ...creds, envVars } : creds);
  if (!connection.secretId) return withEnv({});
  if (connection.presetId === CHATGPT_SIWC_PRESET_ID && options?.chatGptSiwc) {
    const resolved = await options.chatGptSiwc.resolveCredentials(connection.secretId, {
      forceRefresh: options.forceRefresh,
    });
    if (resolved) return withEnv(resolved);
  }
  if (connection.authMode === 'oauth' && oauth) {
    const resolved = await oauth.resolveCredentials(connection.secretId, {
      forceRefresh: options?.forceRefresh,
    });
    if (resolved) return withEnv(resolved);
  }
  let raw: string | undefined;
  try {
    raw = await secrets.get(connection.secretId);
  } catch {
    throw new HostError('MODEL_CREDENTIAL_UNAVAILABLE');
  }
  if (!raw) throw new HostError('MODEL_CREDENTIAL_UNAVAILABLE');
  try {
    return withEnv(readCredentials(record(JSON.parse(raw))));
  } catch {
    throw new HostError('MODEL_CREDENTIAL_UNAVAILABLE');
  }
}

function configuredEntries(raw: unknown): ListedModel[] {
  if (!Array.isArray(raw) || raw.length > 2_000) throw new HostError('INVALID_MODEL_INPUT');
  return raw.map((item) => {
    const entry = record(item);
    const id = modelId(entry.modelId);
    return {
      modelId: id,
      name: asText(entry.name ?? id, 256),
      ...(entry.thinking === true ? { efforts: ['medium', 'high'] } : {}),
      ...(entry.vision === true ? { images: true } : {}),
      ...(entry.tools === true ? { tools: true } : {}),
      ...(typeof entry.contextWindow === 'number' && Number.isInteger(entry.contextWindow) && entry.contextWindow > 0
        ? { contextWindow: entry.contextWindow }
        : {}),
    };
  });
}

export function modelSettings(
  store: Store,
  secrets: Secrets,
  runtime: Record<Kind, Runtime>,
  runtimeStatus?: (kind: ManagedRuntime) => RuntimeStatus,
  extras?: {
    oauth: OAuthService;
    chatGptSiwc?: ChatGptSiwcService;
    runtimeRoot?: string;
    dataRoot?: string;
    localScanContext?: () => LocalScanContext;
    onAuthUrl?: (url: string) => void;
    onConnectionsChanged?: () => void;
    getLocalServers?: (refresh?: boolean) => Promise<LocalModelServerProbe[]>;
  },
): Handlers {
  function orderConnections(connections: Connection[]) {
    return connections.sort(
      (a, b) => (a.sortOrder ?? Infinity) - (b.sortOrder ?? Infinity) || (a.createdAt ?? 0) - (b.createdAt ?? 0),
    );
  }
  function connectionOf(id: unknown): Connection {
    const connection = store.get<Connection>(TABLE.connection, asText(id, 128));
    if (!connection || connection.removed) throw new HostError('MODEL_CONNECTION_MISSING');
    return connection;
  }
  function modelOf(connection: Connection, id: unknown): Model {
    const model = store.get<Model>(TABLE.model, key(connection.id, modelId(id)));
    if (!model?.available || model.identityEpoch !== connection.identityEpoch) throw new HostError('MODEL_NOT_FOUND');
    return model;
  }
  function writeProbe(connection: Connection, changes: Partial<Connection>): void {
    const current = store.get<Connection>(TABLE.connection, connection.id);
    if (!current || current.version !== connection.version) throw new HostError('MODEL_VERSION_CONFLICT');
    store.put(TABLE.connection, { ...current, ...changes });
  }
  function storedPreset(connection: Connection) {
    const preset = connection.presetId ? providerPreset(connection.presetId) : undefined;
    return preset && preset.baseUrl === connection.baseUrl && preset.protocol === connection.protocol
      ? preset
      : undefined;
  }
  function modelFacts(connection: Connection, entry: ListedModel): ListedModel {
    const preset = storedPreset(connection);
    const declared = preset?.models.find((item) => item.modelId === entry.modelId && item.available);
    const endpoint = declared?.endpoint;
    const baseUrl = preset?.baseUrl;
    const sameOrigin = endpoint && baseUrl && new URL(endpoint).origin === new URL(baseUrl).origin;
    return {
      ...entry,
      ...declared,
      name: entry.name,
      endpoint: sameOrigin ? normalizeBase(endpoint) : undefined,
      protocol: declared?.protocol,
    };
  }
  function storeCatalog(connection: Connection, models: ListedModel[], fingerprint?: string) {
    writeProbe(connection, {
      catalogStatus: 'passed',
      error: undefined,
      ...(fingerprint
        ? {
            authStatus: 'passed',
            accountFingerprint: fingerprint,
            pendingLogin: false,
          }
        : {}),
    });
    const existing = store
      .list<Model>(TABLE.model)
      .filter((item) => item.connectionId === connection.id && item.identityEpoch === connection.identityEpoch);
    const incoming = new Map(models.map((model) => [modelId(model.modelId), model]));
    const oldById = new Map(existing.map((item) => [item.modelId, item]));
    for (const item of existing) {
      if (
        (connection.kind === 'codex' || connection.kind === 'opencode') &&
        item.source === 'catalog' &&
        !incoming.has(item.modelId)
      ) {
        store.put(TABLE.model, { ...item, available: false });
      }
    }
    for (const [id, listed] of incoming) {
      const entry = modelFacts(connection, listed);
      const old = oldById.get(id);
      store.put<Model>(TABLE.model, {
        id: key(connection.id, id),
        connectionId: connection.id,
        identityEpoch: connection.identityEpoch,
        modelId: id,
        name: asText(entry.name, 256),
        modelKey: canonicalKey(connection, id, entry.modelKey),
        source: old?.source ?? 'catalog',
        available: true,
        verified: old?.verified ?? false,
        configured: !!fingerprint || connection.configuredModels || old?.configured,
        tools: Boolean(old?.tools || entry.tools === true),
        images: entry.images ?? old?.images,
        efforts: entry.efforts ?? old?.efforts ?? [],
        fastTier: entry.fastTier,
        price: old?.price ?? entry.price,
        contextWindow: entry.contextWindow ?? old?.contextWindow,
        maxOutput: entry.maxOutput ?? old?.maxOutput,
        hidden: old?.hidden,
        disabled: old?.disabled,
        overrides: old?.overrides,
        endpoint: entry.endpoint ?? old?.endpoint,
        protocol: entry.protocol ?? old?.protocol,
      });
    }
    return store
      .list<Model>(TABLE.model)
      .filter(
        (item) =>
          item.connectionId === connection.id && item.identityEpoch === connection.identityEpoch && item.available,
      )
      .map((item) => publicModel(item, connection));
  }

  let linking: Promise<Data> | undefined;
  async function connectLocal(poolMode: PoolMode = 'pooled') {
    const codex = runtime.codex;
    if (!codex.inspectAccount || !(await codex.hasLocalAccount?.())) throw new HostError('MODEL_LOCAL_ACCOUNT_MISSING');
    const draft: Connection = {
      id: randomUUID(),
      profileId: randomUUID(),
      authMode: 'local',
      poolMode,
      acceptTasks: true,
      version: 1,
      name: 'OpenAI · Codex',
      kind: 'codex',
      enabled: true,
      identityEpoch: 1,
      createdAt: Date.now(),
      configStatus: 'passed',
      catalogStatus: 'unverified',
      authStatus: 'unverified',
    };
    try {
      const observed = await codex.inspectAccount(draft);
      const previous = store
        .list<Connection>(TABLE.connection)
        .find(
          (item) =>
            item.kind === 'codex' &&
            !item.removed &&
            item.authMode === 'local' &&
            item.accountFingerprint === observed.fingerprint,
        );
      const target =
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
      if (target.id !== draft.id) await codex.forgetProfile?.(draft).catch(() => {});
      return publicConnection(connectionOf(target.id));
    } catch (error) {
      await codex.forgetProfile?.(draft).catch(() => {});
      const code = failureCode(error);
      throw new HostError(code === 'MODEL_AUTH_REQUIRED' ? 'MODEL_LOCAL_ACCOUNT_REAUTHORIZE' : code);
    }
  }

  function impacts(id: string, kind: 'connection' | 'route') {
    const uses = (value: unknown) => {
      const config = record(value);
      return kind === 'route' ? config.routeId === id : config.connectionId === id;
    };
    const affected: Data[] = [];
    if (uses(selected(store))) affected.push({ type: 'default' });
    if (uses(selected(store, 'bot'))) affected.push({ type: 'bot-default' });
    for (const table of ['bots', 'flows', 'schedules']) {
      for (const item of store.list(table)) {
        if (uses(item.modelSelection) || uses(item.selection) || uses(item.modelOverride)) {
          affected.push({ type: table, id: item.id, name: item.name });
        }
      }
    }
    for (const route of modelRoutes(store)) {
      if (
        !route.removed &&
        (kind === 'connection'
          ? route.candidates.some((candidate) => candidate.connectionId === id)
          : route.windows?.some((window) => window.routeId === id))
      ) {
        affected.push({ type: 'routes', id: route.id, name: route.name });
      }
    }
    const defaults = store.get(TABLE.settings, 'role-defaults');
    if (uses(defaults?.subagent)) affected.push({ type: 'subagent' });
    if (Array.isArray(defaults?.auxiliary))
      defaults.auxiliary.forEach((item, index) => {
        if (uses(item)) affected.push({ type: 'auxiliary', name: String(index + 1) });
      });
    return affected;
  }
  return {
    'models.list': () => {
      const connections = orderConnections(
        store.list<Connection>(TABLE.connection).filter((item) => !item.pendingLogin),
      );
      const byId = new Map(connections.map((connection) => [connection.id, connection]));
      const models = store.list<Model>(TABLE.model).flatMap((model) => {
        const connection = byId.get(model.connectionId);
        return connection?.identityEpoch === model.identityEpoch
          ? [{ ...model, modelKey: catalogIdentity(connection, model) }]
          : [];
      });
      return {
        connections: connections.map((connection) => ({
          ...publicConnection(
            connection,
            models.filter((item) => item.connectionId === connection.id && item.available),
          ),
          providerKey: providerIdentity(connection),
          subscription: isSubscriptionConnection(connection),
          quota: readQuota(store, connection),
          reportsQuota:
            connection.kind === 'antigravity'
              ? supportsConnectionQuota(connection) && !!runtime[connection.kind].quota
              : !!runtime[connection.kind].quota,
        })),
        models: models.map((model) => publicModel(model, byId.get(model.connectionId))),
        routes: modelRoutes(store),
        roleDefaults: store.get(TABLE.settings, 'role-defaults'),
        pickerPrefs: readPickerPrefs(store),
        routingCapabilities: { remoteDevices: false, images: false },
        selection: selected(store),
        botSelection: selected(store, 'bot'),
        botInheritsFlow: !store.get(TABLE.settings, 'bot-default'),
        runtimes: kinds.map((kind) => ({
          kind,
          tools: runtime[kind].tools,
          secondBatch: SECOND_BATCH.includes(kind),
          status: isManagedRuntime(kind) ? runtimeStatus?.(kind) : undefined,
        })),
      };
    },
    'models.localCodex': async () => {
      const peers = store
        .list<Connection>(TABLE.connection)
        .filter((item) => !item.removed && !item.pendingLogin && item.kind === 'codex');
      return {
        available: (await runtime.codex.hasLocalAccount?.()) ?? false,
        ...(peers.length > 0 ? { hasExistingPoolPeers: true, existingPoolName: 'OpenAI' } : {}),
      };
    },
    'models.connectLocalCodex': (input) => {
      const poolMode: PoolMode = input.poolMode === 'standalone' ? 'standalone' : 'pooled';
      linking ??= connectLocal(poolMode).finally(() => {
        linking = undefined;
      });
      return linking;
    },
    'models.saveConnection': async (input) => {
      const previous = input.id == null ? undefined : connectionOf(input.id);
      checkVersion(previous, input.expectedVersion ?? input.version);
      const kind = input.kind ?? previous?.kind;
      if (!kinds.includes(kind as Kind)) throw new HostError('INVALID_MODEL_RUNTIME');
      const currentKind = kind as Kind;
      const name = asText(input.name ?? previous?.name, 128);
      const preset = typeof input.presetId === 'string' ? providerPreset(input.presetId) : undefined;
      if (typeof input.presetId === 'string' && !preset?.available) throw new HostError('INVALID_MODEL_INPUT');
      const suppliedProtocol = input.protocol ?? previous?.protocol ?? preset?.protocol;
      if (input.protocol !== undefined && modelProtocol(input.protocol) !== input.protocol)
        throw new HostError('MODEL_PROTOCOL_UNAVAILABLE');
      const protocol = currentKind === 'pi' ? modelProtocol(suppliedProtocol) : undefined;
      const baseUrl =
        currentKind === 'pi' || (currentKind === 'opencode' && (input.baseUrl || previous?.baseUrl))
          ? normalizeBase(input.baseUrl ?? previous?.baseUrl ?? preset?.baseUrl)
          : undefined;
      const executable =
        input.executable === ''
          ? undefined
          : input.executable !== undefined
            ? asText(input.executable, 1_024)
            : previous?.executable;
      if (executable && !isAbsolute(executable)) throw new HostError('MODEL_RUNTIME_PATH_REQUIRED');
      const replacement =
        Object.hasOwn(input, 'apiKey') || Object.hasOwn(input, 'headers') || input.clearCredentials === true;
      if (currentKind === 'codex' && replacement && (input.apiKey || input.headers))
        throw new HostError('INVALID_MODEL_AUTH_KIND');
      const destinationChanged =
        !!previous &&
        (currentKind !== previous.kind ||
          previous.baseUrl !== baseUrl ||
          executable !== previous.executable ||
          (protocol !== modelProtocol(previous.protocol) && currentKind === 'pi'));
      if (previous?.secretId && destinationChanged && !replacement) {
        throw new HostError('MODEL_CONFIRM_CREDENTIALS', { affected: impacts(previous.id, 'connection') });
      }
      const identityChanged = destinationChanged || replacement || input.resetAccount === true;
      const credentials = replacement ? readCredentials(input.clearCredentials === true ? {} : input) : undefined;
      const id = previous?.id ?? randomUUID();
      const envPatch = Object.hasOwn(input, 'envVars') ? parseEnvVarPatch(input.envVars) : undefined;
      let customEnvKeys = previous?.customEnvKeys;
      const newSecret = credentials?.apiKey || credentials?.headers ? 'model-' + randomUUID() : undefined;
      const secretId = replacement ? newSecret : previous?.secretId;
      const connection: Connection = {
        id,
        name,
        kind: currentKind,
        baseUrl,
        executable,
        secretId,
        protocol,
        presetId: preset?.id ?? previous?.presetId,
        ...(customEnvKeys ? { customEnvKeys } : {}),
        authMode:
          currentKind === 'codex' || currentKind === 'claude' || currentKind === 'antigravity'
            ? (previous?.authMode ?? (secretId ? 'api-key' : undefined))
            : currentKind === 'opencode'
              ? secretId
                ? 'api-key'
                : baseUrl
                  ? undefined
                  : input.authMode === 'free' || input.clearCredentials === true || previous?.authMode === 'free'
                    ? 'free'
                    : previous?.authMode
              : previous?.authMode,
        poolMode: previous?.poolMode,
        acceptTasks: previous?.acceptTasks ?? true,
        accountLabel:
          currentKind === 'opencode' && secretId && previous?.authMode === 'free'
            ? 'OpenCode API Key'
            : currentKind === 'opencode' && baseUrl && !secretId && previous?.authMode === 'free'
              ? undefined
              : currentKind === 'opencode' && input.clearCredentials === true && !secretId
                ? !baseUrl
                  ? 'OpenCode Zen (Free)'
                  : undefined
                : previous?.accountLabel,
        pluginEngineId: previous?.pluginEngineId,
        pluginCapabilities: previous?.pluginCapabilities,
        executableArgs: previous?.executableArgs,
        concurrency: previous?.concurrency,
        allowCredits: identityChanged ? undefined : previous?.allowCredits,
        sortOrder: previous?.sortOrder,
        disconnected:
          currentKind === 'codex' || currentKind === 'claude' || currentKind === 'antigravity'
            ? previous?.disconnected
            : undefined,
        configuredModels: previous?.configuredModels ?? input.configuredModels === true,
        version: (previous?.version ?? 0) + 1,
        createdAt: previous ? (previous.createdAt ?? 0) : Date.now(),
        profileId:
          currentKind === 'codex' || currentKind === 'claude' || currentKind === 'antigravity'
            ? (!identityChanged && previous?.profileId) || randomUUID()
            : currentKind === 'acp-plugin'
              ? input.resetAccount === true
                ? randomUUID()
                : previous?.profileId
              : undefined,
        accountFingerprint: !identityChanged ? previous?.accountFingerprint : undefined,
        enabled:
          typeof input.enabled === 'boolean'
            ? input.enabled
            : previous?.disconnected && currentKind !== 'codex'
              ? true
              : (previous?.enabled ?? true),
        identityEpoch: (previous?.identityEpoch ?? 0) + Number(!previous || identityChanged),
        configStatus: 'passed',
        catalogStatus: identityChanged ? 'unverified' : (previous?.catalogStatus ?? 'unverified'),
        authStatus: identityChanged ? 'unverified' : (previous?.authStatus ?? 'unverified'),
        error: identityChanged ? undefined : previous?.error,
      };
      const configured =
        (currentKind === 'pi' ||
          currentKind === 'opencode' ||
          currentKind === 'claude' ||
          currentKind === 'antigravity') &&
        input.configuredModels === true
          ? configuredEntries(input.models)
          : [];
      const matchingPreset = storedPreset(connection);
      if (
        configured.some((item) =>
          matchingPreset?.models.some((known) => known.modelId === item.modelId && !known.available),
        )
      ) {
        throw new HostError('MODEL_PROTOCOL_UNAVAILABLE');
      }
      const envSecretKey = connectionEnvSecretKey(id);
      let envMutated = false;
      let previousEnvRaw: string | undefined;
      const rollbackEnvVars = async () => {
        if (!envMutated) return;
        if (previousEnvRaw !== undefined) {
          await secrets.set(envSecretKey, previousEnvRaw).catch(() => {});
        } else {
          await secrets.remove(envSecretKey).catch(() => {});
        }
      };
      if (envPatch) {
        try {
          previousEnvRaw = await secrets.get(envSecretKey);
          const nextKeys = await applyConnectionEnvVarPatch(secrets, id, envPatch);
          envMutated = true;
          customEnvKeys = nextKeys.length > 0 ? nextKeys : undefined;
          if (customEnvKeys) connection.customEnvKeys = customEnvKeys;
          else delete connection.customEnvKeys;
        } catch (error) {
          await rollbackEnvVars();
          if (error instanceof HostError) throw error;
          throw new HostError('MODEL_CREDENTIAL_UNAVAILABLE');
        }
      }
      if (newSecret) {
        try {
          await secrets.set(newSecret, JSON.stringify(credentials));
        } catch {
          await secrets.remove(newSecret).catch(() => {});
          await rollbackEnvVars();
          throw new HostError('MODEL_CREDENTIAL_UNAVAILABLE');
        }
      }
      try {
        store.transaction(() => {
          checkVersion(previous ? store.get<Connection>(TABLE.connection, id) : undefined, previous?.version);
          store.put(TABLE.connection, connection);
          if (configured.length) {
            storeCatalog(connection, configured);
            writeProbe(connection, { catalogStatus: 'unverified' });
          }
        });
      } catch (error) {
        if (newSecret) await secrets.remove(newSecret).catch(() => {});
        await rollbackEnvVars();
        throw error;
      }
      if (replacement && previous?.secretId) await secrets.remove(previous.secretId).catch(() => {});
      if (previous && (identityChanged || envMutated || connection.enabled === false)) {
        runtime[previous.kind]?.evictConnection?.(previous.id);
        if (currentKind !== previous.kind) {
          runtime[currentKind]?.evictConnection?.(connection.id);
        }
      }
      return publicConnection(connection);
    },
    'models.setEnabled': (input) => {
      const connection = connectionOf(input.id ?? input.connectionId);
      checkVersion(connection, input.expectedVersion ?? input.version);
      if (input.enabled === true && connection.disconnected) throw new HostError('MODEL_AUTH_REQUIRED');
      if (typeof input.enabled !== 'boolean') throw new HostError('INVALID_MODEL_INPUT');
      const next = store.put(TABLE.connection, {
        ...connection,
        version: connection.version + 1,
        enabled: input.enabled,
      });
      if (!next.enabled) {
        runtime[next.kind]?.evictConnection?.(next.id);
      }
      return { ...publicConnection(next), affected: impacts(next.id, 'connection') };
    },
    'models.moveConnection': (input) => {
      const connection = connectionOf(input.connectionId ?? input.id);
      checkVersion(connection, input.expectedVersion ?? input.version);
      if (input.direction !== -1 && input.direction !== 1) throw new HostError('INVALID_MODEL_INPUT');
      const ordered = orderConnections(
        store.list<Connection>(TABLE.connection).filter((item) => !item.pendingLogin && !item.removed),
      );
      const at = ordered.findIndex((item) => item.id === connection.id);
      const next = at + input.direction;
      if (at < 0 || !ordered[next]) return;
      [ordered[at], ordered[next]] = [ordered[next], ordered[at]];
      store.transaction(() =>
        ordered.forEach((item, index) => {
          if (item.sortOrder !== index) store.put(TABLE.connection, { ...item, sortOrder: index });
        }),
      );
    },
    'models.reorderConnections': (input) => {
      if (!Array.isArray(input.connectionIds) || !input.connectionIds.length)
        throw new HostError('INVALID_MODEL_INPUT');
      const requested = input.connectionIds.map((value) => asText(value, 128));
      const all = orderConnections(
        store.list<Connection>(TABLE.connection).filter((item) => !item.pendingLogin && !item.removed),
      );
      const byId = new Map(all.map((item) => [item.id, item]));
      const seen = new Set<string>();
      const ordered: Connection[] = [];
      for (const id of requested) {
        const item = byId.get(id);
        if (!item || seen.has(id)) continue;
        seen.add(id);
        ordered.push(item);
      }
      for (const item of all) {
        if (!seen.has(item.id)) ordered.push(item);
      }
      store.transaction(() =>
        ordered.forEach((item, index) => {
          if (item.sortOrder !== index) store.put(TABLE.connection, { ...item, sortOrder: index });
        }),
      );
      return { ok: true };
    },
    'models.setAccountPolicy': (input) => {
      const connection = connectionOf(input.connectionId ?? input.id);
      checkVersion(connection, input.expectedVersion ?? input.version);
      if (!isSubscriptionConnection(connection)) throw new HostError('MODEL_SOURCE_INCOMPATIBLE');
      const limit = input.limit === undefined ? connection.concurrency : input.limit;
      if (limit != null && (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 100)) {
        throw new HostError('INVALID_MODEL_INPUT');
      }
      if (input.allowCredits !== undefined && typeof input.allowCredits !== 'boolean')
        throw new HostError('INVALID_MODEL_INPUT');
      if (input.acceptTasks !== undefined && typeof input.acceptTasks !== 'boolean')
        throw new HostError('INVALID_MODEL_INPUT');
      return publicConnection(
        store.put<Connection>(TABLE.connection, {
          ...connection,
          concurrency: limit ?? undefined,
          allowCredits: typeof input.allowCredits === 'boolean' ? input.allowCredits : connection.allowCredits,
          acceptTasks: typeof input.acceptTasks === 'boolean' ? input.acceptTasks : connection.acceptTasks,
          version: connection.version + 1,
        }),
      );
    },
    'models.disconnect': async (input) => {
      const connection = connectionOf(input.connectionId ?? input.id);
      checkVersion(connection, input.expectedVersion ?? input.version);
      const removed = input.remove === true;
      const affected = impacts(connection.id, 'connection');
      store.transaction(() => {
        if (removed)
          for (const route of modelRoutes(store)) {
            if (
              route.automatic &&
              route.candidates.some((candidate) => candidate.connectionId === connection.id) &&
              !store.get(TABLE.route, route.id)
            )
              store.put(TABLE.route, route);
          }
        store.put<Connection>(TABLE.connection, {
          ...connection,
          disconnected: true,
          removed,
          enabled: false,
          secretId: undefined,
          version: connection.version + 1,
          authStatus: 'unverified',
        });
        if (removed) {
          store.remove(TABLE.quota, `${connection.id}:${connection.identityEpoch}`);
        }
      });
      if (connection.secretId) await secrets.remove(connection.secretId).catch(() => {});
      if (removed) await removeConnectionEnvVars(secrets, connection.id);
      runtime[connection.kind]?.evictConnection?.(connection.id);
      if (connection.kind === 'codex') await runtime.codex.forgetProfile?.(connection).catch(() => {});
      if (connection.kind === 'claude') await runtime.claude.forgetProfile?.(connection).catch(() => {});
      if (connection.kind === 'antigravity') await runtime.antigravity.forgetProfile?.(connection).catch(() => {});
      if (connection.kind === 'opencode') await runtime.opencode.forgetProfile?.(connection).catch(() => {});
      if (connection.kind === 'acp-plugin') await runtime['acp-plugin'].forgetProfile?.(connection).catch(() => {});
      return { affected, removed };
    },
    'models.editModel': (input) => {
      const connection = connectionOf(input.connectionId);
      const stored = store.get<Model>(TABLE.model, key(connection.id, modelId(input.modelId)));
      if (!stored || stored.identityEpoch !== connection.identityEpoch) throw new HostError('MODEL_NOT_FOUND');
      const overrides = input.reset === true ? {} : { ...stored.overrides };
      if (!input.reset && input.name !== undefined) overrides.name = asText(input.name, 256);
      for (const field of ['contextWindow', 'maxOutput'] as const) {
        if (input.reset === true || input[field] === undefined) continue;
        const value = input[field];
        if (value === null) delete overrides[field];
        else if (typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= 100_000_000)
          overrides[field] = value;
        else throw new HostError('INVALID_MODEL_INPUT');
      }
      if (!input.reset && typeof input.images === 'boolean') overrides.images = input.images;
      if (!input.reset && input.defaultEffort !== undefined) {
        if (input.defaultEffort === null) delete overrides.defaultEffort;
        else if (typeof input.defaultEffort === 'string' && stored.efforts.includes(input.defaultEffort)) {
          overrides.defaultEffort = input.defaultEffort;
        } else throw new HostError('MODEL_EFFORT_UNAVAILABLE');
      }
      return publicModel(
        store.put<Model>(TABLE.model, {
          ...stored,
          overrides,
          hidden: typeof input.hidden === 'boolean' ? input.hidden : stored.hidden,
          disabled: typeof input.disabled === 'boolean' ? input.disabled : stored.disabled,
        }),
        connection,
      );
    },
    'models.setModelsVisibility': (input) => {
      const connection = connectionOf(input.connectionId ?? input.id);
      if (typeof input.visible !== 'boolean') throw new HostError('INVALID_MODEL_INPUT');
      const targetIds = Array.isArray(input.modelIds)
        ? new Set(input.modelIds.map((value) => modelId(value)))
        : undefined;
      const hidden = !input.visible;
      let updated = 0;
      store.transaction(() => {
        const models = store
          .list<Model>(TABLE.model)
          .filter(
            (item) =>
              item.connectionId === connection.id && item.identityEpoch === connection.identityEpoch && item.available,
          );
        for (const item of models) {
          if (targetIds && !targetIds.has(item.modelId)) continue;
          if (Boolean(item.hidden) === hidden) continue;
          store.put<Model>(TABLE.model, { ...item, hidden });
          updated += 1;
        }
      });
      return { updated, visible: input.visible };
    },
    'models.previewImpact': (input) =>
      impacts(asText(input.id ?? input.connectionId, 128), input.kind === 'route' ? 'route' : 'connection'),
    'models.saveManualModel': (input) => {
      const connection = connectionOf(input.connectionId);
      const id = modelId(input.modelId ?? input.id);
      const existing = store.get<Model>(TABLE.model, key(connection.id, id));
      const sameVersion = existing?.identityEpoch === connection.identityEpoch;
      return publicModel(
        store.put<Model>(TABLE.model, {
          id: key(connection.id, id),
          connectionId: connection.id,
          identityEpoch: connection.identityEpoch,
          modelId: id,
          name: asText(input.name ?? id, 256),
          modelKey: canonicalKey(connection, id),
          source: 'manual',
          available: true,
          verified: sameVersion && existing.verified,
          configured: connection.configuredModels || (sameVersion && existing.configured),
          tools: sameVersion && existing.tools,
          efforts: sameVersion ? existing.efforts : [],
          fastTier: sameVersion ? existing.fastTier : undefined,
          price: sameVersion ? existing.price : undefined,
          hidden: sameVersion && existing.hidden,
          overrides: sameVersion ? existing.overrides : undefined,
        }),
        connection,
      );
    },
    'models.setPrice': (input) => {
      const connection = connectionOf(input.connectionId);
      const model = modelOf(connection, input.modelId);
      return publicModel(store.put(TABLE.model, { ...model, price: priceOf(input.price) }), connection);
    },
    'models.refreshQuota': async (input) => {
      const connection = connectionOf(input.connectionId);
      if (connection.kind === 'antigravity' && connection.authMode === 'api-key') {
        throw new HostError('MODEL_QUOTA_UNAVAILABLE');
      }
      const force = input.force !== false;
      const nativeRuntime = runtime[connection.kind];
      if (nativeRuntime.quota) {
        await refreshAccountQuota(store, connection, nativeRuntime, { force });
      } else if (connection.kind !== 'antigravity' && supportsConnectionQuota(connection)) {
        const externalRuntime: Runtime = {
          tools: false,
          run: nativeRuntime.run.bind(nativeRuntime),
          async quota(conn) {
            const creds = await credentialsFor(secrets, conn, extras?.oauth, { chatGptSiwc: extras?.chatGptSiwc });
            const resolved = await readExternalConnectionQuota(conn, creds);
            if (!resolved) throw new HostError('MODEL_QUOTA_UNAVAILABLE');
            return resolved;
          },
        };
        await refreshAccountQuota(store, connection, externalRuntime, { force });
      } else {
        throw new HostError('MODEL_QUOTA_UNAVAILABLE');
      }
      return { quota: readQuota(store, connectionOf(connection.id)) };
    },
    'models.refreshCatalog': async (input) => {
      const connection = connectionOf(input.connectionId ?? input.id);
      if (!connection.enabled) throw new HostError('MODEL_CONNECTION_DISABLED');
      const detect = runtime[connection.kind].catalog;
      if (!detect) throw new HostError('MODEL_CATALOG_UNAVAILABLE');
      let models: ListedModel[];
      let fingerprint: string | undefined;
      try {
        const creds = await credentialsFor(secrets, connection, extras?.oauth, { chatGptSiwc: extras?.chatGptSiwc });
        const inspect = runtime[connection.kind].inspectAccount;
        if (inspect) ({ models, fingerprint } = await inspect(connection, creds));
        else models = await detect(connection, creds);
        if (models.length > 2_000) throw new HostError('MODEL_CATALOG_TOO_LARGE');
      } catch (error) {
        const code = failureCode(error, 'MODEL_CATALOG_FAILED');
        writeProbe(connection, {
          catalogStatus: 'failed',
          error: code,
          ...([
            'MODEL_AUTH_FAILED',
            'MODEL_AUTH_REQUIRED',
            'MODEL_ACCOUNT_CHANGED',
            'MODEL_LOCAL_ACCOUNT_MISSING',
          ].includes(code)
            ? { authStatus: 'failed' }
            : {}),
        });
        throw new HostError(code);
      }
      return store.transaction(() => storeCatalog(connection, models, fingerprint));
    },
    'models.catalogPreview': async (input) => {
      const baseUrl = normalizeBase(input.baseUrl);
      const protocol = modelProtocol(input.protocol);
      const catalog = runtime.pi.catalog;
      if (!catalog) throw new HostError('MODEL_CATALOG_UNAVAILABLE');
      const presetId = typeof input.presetId === 'string' ? providerPreset(input.presetId)?.id : undefined;
      const draft = { baseUrl, protocol, presetId } as Connection;
      const models = await catalog(draft, readCredentials(input));
      if (models.length > 2_000) throw new HostError('MODEL_CATALOG_TOO_LARGE');
      return models.map((item) => ({ ...item, modelId: modelId(item.modelId) }));
    },
    'models.prepareCodexLogin': (input) => {
      const poolMode: PoolMode = input.poolMode === 'standalone' ? 'standalone' : 'pooled';
      const existing = store
        .list<Connection>(TABLE.connection)
        .find((item) => item.kind === 'codex' && item.pendingLogin);
      if (existing) {
        return publicConnection(
          store.put<Connection>(TABLE.connection, { ...existing, poolMode, version: existing.version + 1 }),
        );
      }
      const peers = store
        .list<Connection>(TABLE.connection)
        .filter((item) => !item.removed && !item.pendingLogin && item.kind === 'codex');
      const suffix = peers.length ? ` #${peers.length + 1}` : '';
      return publicConnection(
        store.put<Connection>(TABLE.connection, {
          id: randomUUID(),
          kind: 'codex',
          profileId: randomUUID(),
          pendingLogin: true,
          poolMode,
          acceptTasks: true,
          name: `OpenAI · Codex${suffix}`,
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
    'models.cancelCodexLogin': async (input) => {
      const connection = connectionOf(input.connectionId);
      if (connection.pendingLogin) {
        runtime.codex.cancelLogin?.(connection);
        await runtime.codex.forgetProfile?.(connection).catch(() => {});
        store.put<Connection>(TABLE.connection, {
          ...connection,
          enabled: false,
          removed: true,
          pendingLogin: false,
          version: connection.version + 1,
        });
      }
      return { ok: true };
    },
    'models.completeCodexLogin': async (input) => {
      const connection = connectionOf(input.connectionId);
      const inspect = runtime.codex.inspectAccount;
      if (connection.kind !== 'codex' || !inspect || (!connection.enabled && !connection.disconnected))
        throw new HostError('MODEL_AUTH_FLOW_UNAVAILABLE');
      const failed = runtime.codex.loginError?.(connection);
      if (failed) throw new HostError(failed);
      const poolMode: PoolMode =
        input.poolMode === 'standalone'
          ? 'standalone'
          : input.poolMode === 'pooled'
            ? 'pooled'
            : (connection.poolMode ?? 'pooled');
      try {
        const observed = await inspect(
          connection.disconnected ? { ...connection, accountFingerprint: undefined } : connection,
        );
        let discardedPending: Connection | undefined;
        store.transaction(() => {
          checkVersion(store.get<Connection>(TABLE.connection, connection.id), connection.version);
          // Avoid creating a duplicate active Codex connection when completing login for an already-connected account.
          const duplicatePeer =
            connection.pendingLogin && observed.fingerprint
              ? store
                  .list<Connection>(TABLE.connection)
                  .find(
                    (item) =>
                      item.id !== connection.id &&
                      !item.removed &&
                      !item.pendingLogin &&
                      item.kind === 'codex' &&
                      item.accountFingerprint === observed.fingerprint,
                  )
              : undefined;
          if (duplicatePeer) {
            const merged: Connection = {
              ...duplicatePeer,
              disconnected: false,
              enabled: true,
              poolMode,
              accountLabel: observed.label ?? duplicatePeer.accountLabel,
              version: duplicatePeer.version + 1,
            };
            store.put(TABLE.connection, merged);
            storeCatalog(merged, observed.models, observed.fingerprint);
            store.put<Connection>(TABLE.connection, {
              ...connection,
              enabled: false,
              removed: true,
              pendingLogin: false,
              version: connection.version + 1,
            });
            discardedPending = connection;
            return;
          }
          const reconnect = {
            ...connection,
            poolMode,
            accountLabel: observed.label ?? connection.accountLabel,
            ...(connection.disconnected
              ? {
                  disconnected: false,
                  enabled: true,
                  identityEpoch:
                    connection.identityEpoch + Number(connection.accountFingerprint !== observed.fingerprint),
                  allowCredits:
                    connection.accountFingerprint === observed.fingerprint ? connection.allowCredits : undefined,
                  version: connection.version + 1,
                }
              : {}),
          };
          store.put(TABLE.connection, reconnect);
          storeCatalog(reconnect, observed.models, observed.fingerprint);
        });
        if (discardedPending) {
          await runtime.codex.forgetProfile?.(discardedPending).catch(() => {});
        }
        return { ready: true };
      } catch (error) {
        if (failureCode(error) === 'MODEL_AUTH_REQUIRED') return { ready: false };
        throw error;
      }
    },
    'models.login': async (input) => {
      const connection = connectionOf(input.connectionId ?? input.id);
      if (!connection.enabled && !connection.disconnected) throw new HostError('MODEL_CONNECTION_DISABLED');
      const login = runtime[connection.kind].login;
      if (!login) throw new HostError('MODEL_AUTH_FLOW_UNAVAILABLE');
      const mode = input.mode === 'code' ? 'code' : 'browser';
      try {
        const result = await login(connection, { mode });
        const authUrl = str(result.authUrl);
        if (authUrl) extras?.onAuthUrl?.(authUrl);
        return result;
      } catch (error) {
        throw new HostError(failureCode(error, 'MODEL_AUTH_FAILED'));
      }
    },
    'models.testConnection': async (input) => {
      const connection = connectionOf(input.connectionId ?? input.id);
      if (!connection.enabled) throw new HostError('MODEL_CONNECTION_DISABLED');
      const started = Date.now();
      const rt = runtime[connection.kind];
      const safeWriteProbe = (patch: Partial<Connection>) => {
        try {
          writeProbe(connection, patch);
        } catch (err) {
          if (err instanceof HostError && err.code === 'MODEL_VERSION_CONFLICT') return;
          throw err;
        }
      };
      try {
        let modelCount: number | undefined;
        const creds = await credentialsFor(secrets, connection, extras?.oauth, { chatGptSiwc: extras?.chatGptSiwc });
        if (rt.catalog) {
          const models = await rt.catalog(connection, creds);
          modelCount = models.length;
          safeWriteProbe({ authStatus: 'passed', catalogStatus: 'passed', error: undefined });
        } else if (rt.inspectAccount) {
          const observed = await rt.inspectAccount(connection, creds);
          modelCount = observed.models.length;
          safeWriteProbe({
            authStatus: 'passed',
            catalogStatus: 'passed',
            accountFingerprint: observed.fingerprint,
            error: undefined,
          });
        } else if (rt.inspectLocal) {
          const probed = await rt.inspectLocal();
          if (!probed.available) throw new HostError('MODEL_RUNTIME_MISSING');
          safeWriteProbe({ authStatus: 'passed', error: undefined });
        } else {
          throw new HostError('MODEL_TEST_UNAVAILABLE');
        }
        return {
          ok: true,
          latencyMs: Math.max(1, Date.now() - started),
          ...(modelCount !== undefined ? { modelCount } : {}),
        };
      } catch (error) {
        const code = failureCode(error, 'MODEL_TEST_FAILED');
        safeWriteProbe({
          ...(code === 'MODEL_AUTH_FAILED' || code === 'MODEL_AUTH_REQUIRED' || code === 'MODEL_ACCOUNT_CHANGED'
            ? { authStatus: 'failed' }
            : {}),
          error: code,
        });
        return {
          ok: false,
          latencyMs: Math.max(1, Date.now() - started),
          error: code,
        };
      }
    },
    'models.test': async (input) => {
      const connection = connectionOf(input.connectionId ?? input.id);
      if (!connection.enabled) throw new HostError('MODEL_CONNECTION_DISABLED');
      if (input.modelId == null) {
        const detect = runtime[connection.kind].catalog;
        if (!detect) throw new HostError('MODEL_EXACT_ID_REQUIRED');
        await detect(
          connection,
          await credentialsFor(secrets, connection, extras?.oauth, { chatGptSiwc: extras?.chatGptSiwc }),
        );
        writeProbe(connection, { authStatus: 'passed', error: undefined });
        return { ok: true };
      }
      const stored = modelOf(connection, input.modelId);
      if (stored.disabled) throw new HostError('MODEL_DISABLED');
      const model = { ...stored, ...stored.overrides };
      const effort = input.effort == null ? undefined : asText(input.effort, 64);
      const probeTools = input.verifyTools === true;
      if (probeTools && !runtime[connection.kind].tools) throw new HostError('MODEL_TOOLS_UNVERIFIED');
      let toolInvoked = false;
      let verification: RuntimeOutput;
      try {
        verification = await runtime[connection.kind].run({
          connection,
          modelId: model.modelId,
          effort,
          endpoint: model.endpoint,
          protocol: model.protocol,
          allowWebSearch: false,
          contextWindow: model.contextWindow,
          maxOutput: model.maxOutput,
          probe: true,
          onQuota: (quota) => writeQuota(store, connection, quota),
          credentials: await credentialsFor(secrets, connection, extras?.oauth, { chatGptSiwc: extras?.chatGptSiwc }),
          messages: [
            {
              role: 'user',
              content: probeTools
                ? `Call the ${
                    connection.kind === 'codex' || connection.kind === 'pi'
                      ? 'tidehand_probe'
                      : connection.kind === 'claude'
                        ? 'tidehand_0'
                        : stableExposedToolName('tidehand_probe')
                  } tool once.`
                : 'Reply with OK.',
            },
          ],
          tools: probeTools ? [{ name: 'tidehand_probe', inputSchema: { type: 'object', properties: {} } }] : [],
          signal: AbortSignal.timeout(45_000),
          sessionMode: 'new_ephemeral',
          sent: () => {
            const current = connectionOf(connection.id);
            if (current.version !== connection.version || !current.enabled)
              throw new HostError('MODEL_VERSION_CONFLICT');
          },
          accepted: () => {},
          delta: () => {},
          callTool: async (_id, name) => {
            if (!probeTools || name !== 'tidehand_probe') throw new HostError('MODEL_TOOL_DENIED');
            toolInvoked = true;
            return { ok: true };
          },
          ask: async () => {
            throw new HostError('MODEL_TEST_INPUT_REQUIRED');
          },
        });
      } catch (error) {
        const code = failureCode(error, 'MODEL_TEST_FAILED');
        writeProbe(connection, {
          ...(code === 'MODEL_AUTH_FAILED' || code === 'MODEL_AUTH_REQUIRED' || code === 'MODEL_ACCOUNT_CHANGED'
            ? { authStatus: 'failed' }
            : {}),
          error: code,
        });
        throw new HostError(code);
      }
      const updated = store.transaction(() => {
        writeProbe(connection, {
          authStatus: 'passed',
          error: undefined,
          accountFingerprint: verification.accountFingerprint ?? connection.accountFingerprint,
        });
        const current = modelOf(connection, model.modelId);
        return store.put<Model>(TABLE.model, {
          ...current,
          verified: true,
          tools: current.tools || toolInvoked,
          efforts: effort ? [...new Set([...current.efforts, effort])] : current.efforts,
        });
      });
      return { ok: true, model: publicModel(updated, connection), toolInvoked };
    },
    'models.setDefault': (input) => {
      const selection = input.selection === null ? undefined : parseSelection(input.selection ?? input);
      if (selection) {
        if (selection.kind === 'direct') modelOf(connectionOf(selection.connectionId), selection.modelId);
        else resolve(store, selection);
      }
      const id = input.scope === 'bot' ? 'bot-default' : 'default';
      if (id === 'bot-default' && (input.inheritFlow === true || input.inheritTask === true))
        store.remove(TABLE.settings, id);
      else store.put(TABLE.settings, { id, selection });
      return { selection };
    },
    'models.getHandoffPolicy': () => ({ policy: readCrossProviderHandoffPolicy(store) }),
    'models.setHandoffPolicy': (input) => {
      const raw = input.policy;
      if (typeof raw !== 'string' || !HANDOFF_POLICIES.has(raw as CrossProviderHandoffPolicy)) {
        throw new HostError('INVALID_MODEL_INPUT', { field: 'policy' });
      }
      const policy = raw as CrossProviderHandoffPolicy;
      store.put(TABLE.settings, { id: 'handoff-policy', policy, updatedAt: Date.now() });
      return { policy };
    },
    'models.getPromptCacheSettings': () => readPromptCachePreferences(store),
    'models.savePromptCacheSettings': (input) => {
      const ttl = input.ttl;
      if (ttl !== undefined && ttl !== '5m' && ttl !== '1h') {
        throw new HostError('INVALID_MODEL_INPUT', { field: 'ttl' });
      }
      const expiryCompactionEnabled = input.expiryCompactionEnabled;
      if (expiryCompactionEnabled !== undefined && typeof expiryCompactionEnabled !== 'boolean') {
        throw new HostError('INVALID_MODEL_INPUT', { field: 'expiryCompactionEnabled' });
      }
      return savePromptCachePreferences(store, {
        ...(ttl ? { ttl } : {}),
        ...(expiryCompactionEnabled !== undefined ? { expiryCompactionEnabled } : {}),
      });
    },
    'models.toggleFavorite': (input) => toggleFavoriteSelection(store, input),
    'models.recordRecent': (input) => recordRecentSelection(store, input),
    'models.discoverLocalServers': async () => ({
      servers: await discoverLocalModelServers({
        existingConnections: store.list<Connection>(TABLE.connection),
      }),
    }),
    ...(extras?.oauth
      ? onboardingSettings({
          store,
          secrets,
          runtime,
          oauth: extras.oauth,
          runtimeRoot: extras.runtimeRoot,
          dataRoot: extras.dataRoot,
          connectionOf,
          publicConnection: (connection) => publicConnection(connection),
          storeCatalog,
          onAuthUrl: extras.onAuthUrl,
          onConnectionsChanged: extras.onConnectionsChanged,
          getLocalServers: extras.getLocalServers,
        })
      : {}),
    ...routeSettings(store, {
      validateModel: (connectionId, id) => {
        modelOf(connectionOf(connectionId), id);
      },
      defaultSelection: () => selected(store),
      impact: (id) => impacts(id, 'route'),
    }),
  };
}
