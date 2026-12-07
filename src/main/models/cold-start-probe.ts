import { access } from 'node:fs/promises';
import { homedir, hostname } from 'node:os';
import { join } from 'node:path';
import { isCnRegionLocale, normalizeLocale, translateForShared, type SupportedLocale } from '@tidehand/i18n';
import { CHATGPT_SIWC_PRESET_ID } from '../../shared/chatgpt-siwc';
import type { Store } from '../../shared/host';
import type { ColdStartModelCandidate, ModelReadinessSummary } from '../../shared/onboarding';
import { probeEnvApiKeys } from './env-api-keys';
import { discoverLocalModelServers, type LocalModelServerProbe } from './local-servers';
import { TABLE } from './routes';
import { defaultSelection } from './settings';
import type { Connection, Kind, Model, Runtime } from './types';

const PROBE_CACHE_TTL_MS = 30_000;
const CLI_PROBE_TIMEOUT_MS = 900;
const LOCAL_SERVER_TIMEOUT_MS = 1_000;

export interface ColdStartProbeResult {
  candidates: ColdStartModelCandidate[];
  detectedLocalReadyCount: number;
  localImportCount: number;
  localImportSources: string[];
  probedAt: number;
}

export interface ColdStartProbePorts {
  store: Store;
  runtimes: Partial<Record<Kind, Runtime>>;
  fetchImpl?: typeof fetch;
  homeDir?: string;
  env?: Readonly<Record<string, string | undefined>>;
  now?: () => number;
  inspectDeepSeekHarness?: () => Promise<{ available: boolean; hasAuth?: boolean }>;
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, fallback: T): Promise<T> {
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        resolve(fallback);
      }
    }, timeoutMs);
    timer.unref?.();
    promise
      .then((value) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(value);
        }
      })
      .catch(() => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(fallback);
        }
      });
  });
}

async function fileExists(path: string): Promise<boolean> {
  return access(path).then(
    () => true,
    () => false,
  );
}

/**
 * Lightweight read-only existence check for external tool configurations supported by local-import.ts.
 * Never reads secret contents or triggers OS Keychain prompts.
 */
async function probeLocalImportSources(
  home: string,
  env: Readonly<Record<string, string | undefined>>,
): Promise<{ count: number; sources: string[] }> {
  const claudeDir = env.CLAUDE_CONFIG_DIR || join(home, '.claude');
  const codexDir = env.CODEX_HOME || join(home, '.codex');
  const xdgConfig = env.XDG_CONFIG_HOME || join(home, '.config');
  const xdgData = env.XDG_DATA_HOME || join(home, '.local', 'share');

  const checks: Array<{ source: string; paths: string[] }> = [
    { source: 'Claude Code', paths: [join(claudeDir, 'settings.json')] },
    { source: 'Codex', paths: [join(codexDir, 'config.toml'), join(codexDir, 'auth.json')] },
    {
      source: 'OpenCode',
      paths: [
        join(xdgConfig, 'opencode', 'opencode.json'),
        join(xdgConfig, 'opencode', 'opencode.jsonc'),
        join(xdgData, 'opencode', 'auth.json'),
      ],
    },
    { source: 'Alma', paths: [join(xdgConfig, 'alma', 'chat_threads.db')] },
    { source: 'CC Switch', paths: [join(home, '.cc-switch', 'cc-switch.db')] },
  ];

  const results = await Promise.all(
    checks.map(async (item) => {
      const hits = await Promise.all(item.paths.map((p) => fileExists(p)));
      return hits.some(Boolean) ? item.source : null;
    }),
  );

  const sources = results.filter((name): name is string => Boolean(name));
  return { count: sources.length, sources };
}

/**
 * Computes a sanitized, secret-free model readiness summary shared by Desktop Launchpad and Mobile.
 */
export function buildModelReadinessSummary(
  store: Store,
  detectedLocalReadyCount = 0,
  hostName = hostname(),
): ModelReadinessSummary {
  const activeConnections = store
    .list<Connection>(TABLE.connection)
    .filter((c) => !c.removed && !c.disconnected && !c.pendingLogin && c.enabled);
  const activeConnMap = new Map(activeConnections.map((c) => [c.id, c]));
  const availableModels = store.list<Model>(TABLE.model).filter((m) => {
    const conn = activeConnMap.get(m.connectionId);
    return Boolean(conn && m.available && !m.disabled && m.identityEpoch === conn.identityEpoch);
  });

  const readyConnIds = new Set(availableModels.map((m) => m.connectionId));
  const readyCount = readyConnIds.size;

  let defaultModelLabel: string | undefined;
  let defaultConnectionKind: string | undefined;
  let isFreeDefault = false;

  const selection = defaultSelection(store, 'bot');
  if (selection?.kind === 'direct') {
    const conn = activeConnMap.get(selection.connectionId);
    const model = availableModels.find(
      (m) => m.connectionId === selection.connectionId && m.modelId === selection.modelId,
    );
    if (conn && model) {
      defaultModelLabel = `${conn.name} · ${model.name || model.modelId}`;
      defaultConnectionKind = conn.kind;
      isFreeDefault = conn.kind === 'opencode' && conn.authMode === 'free';
    }
  } else if (selection?.kind === 'providerRoute' || selection?.kind === 'modelRoute') {
    defaultModelLabel = 'Smart Route';
  } else if (availableModels.length > 0) {
    const first = availableModels[0]!;
    const conn = activeConnMap.get(first.connectionId);
    if (conn) {
      defaultModelLabel = `${conn.name} · ${first.name || first.modelId}`;
      defaultConnectionKind = conn.kind;
      isFreeDefault = conn.kind === 'opencode' && conn.authMode === 'free';
    }
  }

  return {
    readyCount,
    ...(defaultModelLabel ? { defaultModelLabel } : {}),
    ...(defaultConnectionKind ? { defaultConnectionKind } : {}),
    isFreeDefault,
    detectedLocalReadyCount,
    hostName,
  };
}

/**
 * Read-only, bounded-latency cold-start probe engine.
 * Invariants:
 * - Never calls safeStorage or triggers OS Keychain password dialogs on cold start.
 * - Promotes ONLY signed-in local CLIs and running local servers with >=1 model to Tier A.
 * - Keeps region-aware direct sign-in recommendations and local import counts non-blocking.
 */
export function createColdStartProbe(ports: ColdStartProbePorts) {
  const now = ports.now ?? Date.now;
  let cached: { language: SupportedLocale; result: ColdStartProbeResult } | undefined;
  let cachedServers: { servers: LocalModelServerProbe[]; probedAt: number } | undefined;
  let inflightServers: Promise<LocalModelServerProbe[]> | undefined;

  async function getLocalServers(refresh = false): Promise<LocalModelServerProbe[]> {
    const currentNow = now();
    if (!refresh && cachedServers && currentNow - cachedServers.probedAt < PROBE_CACHE_TTL_MS) {
      return cachedServers.servers;
    }
    if (!refresh && inflightServers) {
      return inflightServers;
    }
    const existingConnections = ports.store.list<Connection>(TABLE.connection).filter((c) => !c.removed);
    const flight = withTimeout<LocalModelServerProbe[]>(
      discoverLocalModelServers({
        fetchImpl: ports.fetchImpl,
        timeoutMs: LOCAL_SERVER_TIMEOUT_MS,
        existingConnections,
        homeDir: ports.homeDir,
        env: ports.env,
        includeExtended: true,
      }),
      LOCAL_SERVER_TIMEOUT_MS + 200,
      [],
    )
      .then((servers) => {
        cachedServers = { servers, probedAt: now() };
        return servers;
      })
      .finally(() => {
        if (inflightServers === flight) inflightServers = undefined;
      });
    inflightServers = flight;
    return flight;
  }

  async function run(options: { language?: SupportedLocale; refresh?: boolean } = {}): Promise<ColdStartProbeResult> {
    const language = normalizeLocale(options.language);
    const t = translateForShared(language);
    const cnRegion = isCnRegionLocale(language);
    const currentNow = now();

    if (
      !options.refresh &&
      cached &&
      cached.language === language &&
      currentNow - cached.result.probedAt < PROBE_CACHE_TTL_MS
    ) {
      return cached.result;
    }

    const existingConnections = ports.store.list<Connection>(TABLE.connection).filter((c) => !c.removed);
    const connectedKinds = new Set(
      existingConnections.filter((c) => !c.pendingLogin && !c.disconnected && c.enabled).map((c) => c.kind),
    );
    const hasDeepSeekHarness = existingConnections.some(
      (c) =>
        !c.pendingLogin &&
        !c.disconnected &&
        c.enabled &&
        (c.presetId === 'deepseek-harness' ||
          (typeof c.pluginEngineId === 'string' && c.pluginEngineId.includes('deepseek-harness'))),
    );
    const home = ports.homeDir ?? homedir();
    const env = ports.env ?? process.env;

    const codexProbe = ports.runtimes.codex?.inspectLocal
      ? withTimeout(ports.runtimes.codex.inspectLocal(), CLI_PROBE_TIMEOUT_MS, { available: false })
      : ports.runtimes.codex?.hasLocalAccount
        ? withTimeout(
            ports.runtimes.codex.hasLocalAccount().then((available) => ({ available })),
            CLI_PROBE_TIMEOUT_MS,
            { available: false },
          )
        : Promise.resolve({ available: false });

    const [codexLocal, claudeLocal, antigravityLocal, dshLocal, servers, importInfo] = await Promise.all([
      codexProbe,
      ports.runtimes.claude?.inspectLocal
        ? withTimeout(ports.runtimes.claude.inspectLocal(), CLI_PROBE_TIMEOUT_MS, { available: false })
        : Promise.resolve({ available: false }),
      ports.runtimes.antigravity?.inspectLocal
        ? withTimeout(ports.runtimes.antigravity.inspectLocal(), CLI_PROBE_TIMEOUT_MS, { available: false })
        : Promise.resolve({ available: false }),
      ports.inspectDeepSeekHarness
        ? withTimeout(ports.inspectDeepSeekHarness(), CLI_PROBE_TIMEOUT_MS, { available: false })
        : Promise.resolve({ available: false }),
      getLocalServers(options.refresh === true),
      withTimeout(probeLocalImportSources(home, env), 400, { count: 0, sources: [] }),
    ]);

    const candidates: ColdStartModelCandidate[] = [];

    // Tier A: Strictly signed-in local CLIs (never promote installed-but-logged-out CLIs).
    if (codexLocal.available && !connectedKinds.has('codex')) {
      candidates.push({
        id: 'local-cli:codex',
        tier: 'ready_local',
        kind: 'local_cli_reuse',
        label: t('onboarding.probe.codexLabel'),
        subtitle: t('onboarding.probe.codexSubtitle'),
        badge: t('onboarding.probe.badgeSignedIn'),
        presetId: 'openai-api',
        runtimeKind: 'codex',
        actionType: 'one_click_connect',
      });
    }
    if (claudeLocal.available && !connectedKinds.has('claude')) {
      candidates.push({
        id: 'local-cli:claude',
        tier: 'ready_local',
        kind: 'local_cli_reuse',
        label: t('onboarding.probe.claudeLabel'),
        subtitle: t('onboarding.probe.claudeSubtitle'),
        badge: t('onboarding.probe.badgeSignedIn'),
        presetId: 'anthropic-api',
        runtimeKind: 'claude',
        actionType: 'one_click_connect',
      });
    }
    if (antigravityLocal.available && !connectedKinds.has('antigravity')) {
      candidates.push({
        id: 'local-cli:antigravity',
        tier: 'ready_local',
        kind: 'local_cli_reuse',
        label: t('onboarding.probe.antigravityLabel'),
        subtitle: t('onboarding.probe.antigravitySubtitle'),
        badge: t('onboarding.probe.badgeSignedIn'),
        runtimeKind: 'antigravity',
        actionType: 'one_click_connect',
      });
    }
    if (dshLocal.available && (dshLocal as { hasAuth?: boolean }).hasAuth === true && !hasDeepSeekHarness) {
      candidates.push({
        id: 'local-cli:deepseek-harness',
        tier: 'ready_local',
        kind: 'local_cli_reuse',
        label: t('onboarding.probe.dshLabel'),
        subtitle: t('onboarding.probe.dshSubtitle'),
        badge: t('onboarding.probe.badgeReadyLocally'),
        runtimeKind: 'deepseek-harness',
        actionType: 'open_wizard',
      });
    }

    // Tier A: Running local model servers with >= 1 loaded model.
    for (const server of servers) {
      if (!server.reachable || server.alreadyConnected || server.models.length === 0) continue;
      candidates.push({
        id: `local-server:${server.id}`,
        tier: 'ready_local',
        kind: 'local_server',
        label: server.name,
        subtitle: t('onboarding.probe.localServerSubtitle', { count: server.models.length }),
        badge: t('onboarding.probe.localServerBadge', { count: server.models.length }),
        ...(server.id === 'magpie' ? { presetId: 'magpie' } : {}),
        serverId: server.id,
        actionType: 'one_click_connect',
        detail: {
          baseUrl: server.baseUrl,
          protocol: server.protocol,
          models: server.models,
        },
      });
    }

    const detectedLocalReadyCount = candidates.filter((item) => item.tier === 'ready_local').length;

    // Tier B: Region-aware direct sign-in & quick API providers.
    const hasChatGptSiwc = existingConnections.some(
      (c) => c.presetId === CHATGPT_SIWC_PRESET_ID && !c.pendingLogin && !c.disconnected && c.enabled,
    );
    const chatGptSiwcCandidate: ColdStartModelCandidate[] = hasChatGptSiwc
      ? []
      : [
          {
            id: 'direct:chatgpt-siwc',
            tier: 'direct_signin',
            kind: 'chatgpt_siwc',
            label: t('onboarding.probe.chatgptSiwcLabel'),
            subtitle: t('onboarding.probe.chatgptSiwcSubtitle'),
            badge: t('onboarding.probe.badgeRecommended'),
            presetId: CHATGPT_SIWC_PRESET_ID,
            actionType: 'start_chatgpt_siwc',
          },
        ];

    const tierB: ColdStartModelCandidate[] = cnRegion
      ? [
          {
            id: 'direct:deepseek',
            tier: 'direct_signin',
            kind: 'oauth_provider',
            label: t('onboarding.probe.deepseekLabel'),
            subtitle: t('onboarding.probe.deepseekSubtitle'),
            presetId: 'deepseek',
            actionType: 'open_wizard',
          },
          {
            id: 'direct:kimi-code',
            tier: 'direct_signin',
            kind: 'oauth_provider',
            label: t('onboarding.probe.kimiLabel'),
            subtitle: t('onboarding.probe.kimiSubtitle'),
            badge: t('onboarding.probe.badgeSubscription'),
            presetId: 'moonshot-kimi-code',
            actionType: 'start_oauth',
          },
          {
            id: 'direct:minimax-cn',
            tier: 'direct_signin',
            kind: 'oauth_provider',
            label: t('onboarding.probe.minimaxCnLabel'),
            subtitle: t('onboarding.probe.minimaxCnSubtitle'),
            badge: t('onboarding.probe.badgeSubscription'),
            presetId: 'minimax-cn',
            actionType: 'start_oauth',
          },
          ...chatGptSiwcCandidate,
          {
            id: 'direct:openrouter',
            tier: 'direct_signin',
            kind: 'oauth_provider',
            label: t('onboarding.probe.openrouterLabel'),
            subtitle: t('onboarding.probe.openrouterSubtitle'),
            badge: t('onboarding.probe.badgeOAuth'),
            presetId: 'openrouter',
            actionType: 'start_oauth',
          },
        ]
      : [
          ...chatGptSiwcCandidate,
          {
            id: 'direct:anthropic',
            tier: 'direct_signin',
            kind: 'oauth_provider',
            label: t('onboarding.probe.anthropicLabel'),
            subtitle: t('onboarding.probe.anthropicSubtitle'),
            presetId: 'anthropic-api',
            runtimeKind: 'claude',
            actionType: 'open_wizard',
          },
          {
            id: 'direct:openrouter',
            tier: 'direct_signin',
            kind: 'oauth_provider',
            label: t('onboarding.probe.openrouterLabel'),
            subtitle: t('onboarding.probe.openrouterSubtitle'),
            badge: t('onboarding.probe.badgeOAuth'),
            presetId: 'openrouter',
            actionType: 'start_oauth',
          },
          {
            id: 'direct:github-copilot',
            tier: 'direct_signin',
            kind: 'oauth_provider',
            label: t('onboarding.probe.copilotLabel'),
            subtitle: t('onboarding.probe.copilotSubtitle'),
            badge: t('onboarding.probe.badgeSubscription'),
            presetId: 'github-copilot',
            actionType: 'start_oauth',
          },
          {
            id: 'direct:antigravity',
            tier: 'direct_signin',
            kind: 'oauth_provider',
            label: t('onboarding.probe.antigravityDirectLabel'),
            subtitle: t('onboarding.probe.antigravityDirectSubtitle'),
            runtimeKind: 'antigravity',
            actionType: 'open_wizard',
          },
        ];

    candidates.push(...tierB);

    // Zero-account free tier entry (used prominently in the C-position dual-track choice).
    candidates.push({
      id: 'free:opencode',
      tier: 'free_trial',
      kind: 'opencode_free',
      label: t('onboarding.probe.freeOpenCodeLabel'),
      subtitle: t('onboarding.probe.freeOpenCodeSubtitle'),
      badge: t('onboarding.probe.badgeFree'),
      presetId: 'opencode',
      runtimeKind: 'opencode',
      actionType: 'one_click_connect',
    });

    // Tier C: Masked shell environment API keys (strictly read-only existence hint; explicit confirmation required).
    const detectedEnvKeys = probeEnvApiKeys(env, existingConnections);
    for (const item of detectedEnvKeys) {
      candidates.push({
        id: `env:${item.envVar}`,
        tier: 'import_available',
        kind: 'env_api_key',
        label: t('onboarding.probe.envKeyLabel', { envVar: item.envVar, tail: item.maskedTail }),
        subtitle: t('onboarding.probe.envKeySubtitle', { provider: item.providerName }),
        badge: t('onboarding.probe.badgeEnv'),
        presetId: item.presetId,
        actionType: 'import_env_key',
        detail: {
          envVar: item.envVar,
          providerName: item.providerName,
          maskedTail: item.maskedTail,
        },
      });
    }

    if (importInfo.count > 0) {
      candidates.push({
        id: 'import:local-configs',
        tier: 'import_available',
        kind: 'local_config_import',
        label: t('onboarding.probe.localImportLabel', { count: importInfo.count }),
        subtitle: importInfo.sources.join(' · '),
        actionType: 'open_import_preview',
      });
    }

    const result: ColdStartProbeResult = {
      candidates,
      detectedLocalReadyCount,
      localImportCount: importInfo.count,
      localImportSources: importInfo.sources,
      probedAt: currentNow,
    };
    cached = { language, result };
    return result;
  }

  function invalidate() {
    cached = undefined;
    cachedServers = undefined;
  }

  return { run, getLocalServers, invalidate };
}
