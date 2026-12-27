import { fileURLToPath } from 'node:url';
import { HostError, type Data } from '../../../shared/host';
import { normalizeGenericUsage } from '../../../shared/usage-normalize';
import { record, str, type ListedModel } from '../types';

export const ACP_PROTOCOL_VERSION = 1;

export const ACP_CLIENT_INFO = {
  name: 'tidehand',
  version: '0.1.0',
} as const;

/**
 * Standard ACP v1 client capabilities advertised during `initialize`.
 * Filesystem and terminal callbacks are intentionally disabled so TideHand
 * keeps execution boundaries explicit via controlled MCP tools and OS policy.
 */
export const ACP_CLIENT_CAPABILITIES = {
  fs: { readTextFile: false, writeTextFile: false },
  terminal: false,
  elicitation: { form: {} },
} as const;

export type AcpAgentCapabilities = {
  httpMcp: boolean;
  sseMcp: boolean;
  loadSession: boolean;
  resumeSession: boolean;
  closeSession: boolean;
  listSessions: boolean;
  imagePrompt: boolean;
  explicitSteer: boolean;
  promptSteer: boolean;
  permissionGateSupported: boolean | undefined;
};

const SEMVER_PREFIX_RE = /^v?(\d+)\.(\d+)(?:\.(\d+))?(?:[-+].*)?$/u;

/**
 * Compares two semantic version strings (`major.minor.patch`, optional leading `v` or prerelease suffix).
 * Returns `-1`, `0`, or `1`, or `undefined` when either value is not a valid semver prefix.
 */
export function compareSemver(a: string, b: string): number | undefined {
  const ma = SEMVER_PREFIX_RE.exec(a.trim());
  const mb = SEMVER_PREFIX_RE.exec(b.trim());
  if (!ma || !mb) return undefined;
  const partsA = [Number(ma[1]), Number(ma[2]), Number(ma[3] ?? '0')];
  const partsB = [Number(mb[1]), Number(mb[2]), Number(mb[3] ?? '0')];
  for (let i = 0; i < 3; i += 1) {
    if (partsA[i]! !== partsB[i]!) {
      return partsA[i]! > partsB[i]! ? 1 : -1;
    }
  }
  return 0;
}

export type ParseAcpCapabilitiesOptions = {
  /** Minimum `agentInfo.version` known to support concurrent `session/prompt` mid-turn steering. */
  steerByPromptSince?: string;
  /** Optional `agentCapabilities._meta` boolean flag indicating concurrent `session/prompt` steering. */
  steerByPromptCapability?: string;
};

export function parseAcpAgentCapabilities(hello: Data, options?: ParseAcpCapabilitiesOptions): AcpAgentCapabilities {
  const agentCaps = record(hello.agentCapabilities);
  const agentInfo = record(hello.agentInfo);
  const mcpCaps = record(agentCaps.mcpCapabilities);
  const sessionCaps = record(agentCaps.sessionCapabilities);
  const promptCaps = record(agentCaps.promptCapabilities);
  const meta = record(agentCaps._meta);
  const steeringMeta = record(meta.steering);
  const gateMeta = record(meta.permissionGate);

  const explicitSteer = meta.steering === true || steeringMeta.supported === true || meta.sameTurnSteer === true;
  const agentVersion = str(agentInfo.version);
  const promptSteerByVersion =
    options?.steerByPromptSince !== undefined &&
    agentVersion !== undefined &&
    (compareSemver(agentVersion, options.steerByPromptSince) ?? -1) >= 0;
  const promptSteerByCapability =
    options?.steerByPromptCapability !== undefined && meta[options.steerByPromptCapability] === true;
  const promptSteer = meta.steerByPrompt === true || promptSteerByCapability || promptSteerByVersion;
  const permissionGateSupported =
    typeof meta.permissionGate === 'boolean'
      ? meta.permissionGate
      : typeof gateMeta.supported === 'boolean'
        ? gateMeta.supported
        : undefined;

  return {
    httpMcp: mcpCaps.http === true,
    sseMcp: mcpCaps.sse === true,
    loadSession: agentCaps.loadSession === true,
    resumeSession: Boolean(sessionCaps.resume),
    closeSession: Boolean(sessionCaps.close),
    listSessions: Boolean(sessionCaps.list),
    imagePrompt: promptCaps.image === true,
    explicitSteer,
    promptSteer,
    permissionGateSupported,
  };
}

/**
 * Normalizes ACP `configOptions` model entries across flat v1 lists and
 * provider-grouped v2 trees.
 */
export function flattenAcpConfigValues(raw: unknown): Data[] {
  if (!Array.isArray(raw)) return [];
  const items: Data[] = [];
  const visit = (entries: unknown) => {
    if (!Array.isArray(entries)) return;
    for (const entry of entries) {
      const obj = record(entry);
      if (str(obj.value) || str(obj.id)) {
        items.push(obj);
      } else if (Array.isArray(obj.options)) {
        visit(obj.options);
      }
    }
  };
  visit(raw);
  return items;
}

export type ParsedAcpSessionOptions = {
  models: ListedModel[];
  modelConfigId?: string;
  currentModel?: string;
  effortConfigId?: string;
  currentEffort?: string;
  efforts: string[];
  modeConfigId?: string;
  currentMode?: string;
  modes: string[];
};

const EFFORT_OPTION_IDS = new Set(['thought_level', 'reasoning_effort', 'thinking_level', 'effort']);

/**
 * Checks whether an ACP server's active `(model, effort)` matches the requested model ID,
 * accepting both exact matches and normalized effort-suffixed IDs (e.g. `model-high`
 * reported back as `currentModel: 'model'` + `currentEffort: 'high'`).
 */
export function matchesAcpModelSelection(
  actualModel: string | undefined,
  actualEffort: string | undefined,
  requestedModel: string,
): boolean {
  if (!actualModel) return true;
  if (actualModel === requestedModel) return true;
  if (actualEffort && `${actualModel}-${actualEffort}`.toLowerCase() === requestedModel.toLowerCase()) {
    return true;
  }
  return false;
}

/**
 * Extracts advertised models and reasoning effort selectors from an ACP
 * `session/new`, `session/resume`, `session/load`, or `session/set_config_option` payload.
 * Treats `configOptions` as authoritative when it advertises model entries, falling back
 * to legacy `models.availableModels` only when `configOptions` yields none.
 */
export function parseAcpSessionOptions(
  payload: Data,
  options: {
    modelKeyPrefix?: string;
    tools?: boolean;
    formatName?: (modelId: string, rawName?: string) => string;
  } = {},
): ParsedAcpSessionOptions {
  const configOptions = Array.isArray(payload.configOptions) ? payload.configOptions.map(record) : [];
  const effortOption = configOptions.find(
    (item) => item.category === 'thought_level' || (typeof item.id === 'string' && EFFORT_OPTION_IDS.has(item.id)),
  );
  const effortConfigId = str(effortOption?.id);
  const currentEffort = str(effortOption?.currentValue);
  const sessionEfforts = flattenAcpConfigValues(effortOption?.options)
    .map((item) => str(item.value) ?? str(item.id))
    .filter((value): value is string => Boolean(value));

  const modeOption = configOptions.find((item) => item.category === 'mode' || item.id === 'mode');
  const modeConfigId = str(modeOption?.id);
  const currentMode = str(modeOption?.currentValue);
  const modes = flattenAcpConfigValues(modeOption?.options)
    .map((item) => str(item.value) ?? str(item.id))
    .filter((value): value is string => Boolean(value));

  const modelOption = configOptions.find((item) => item.category === 'model' || item.id === 'model');
  const modelConfigId = str(modelOption?.id);
  const modelsNode = record(payload.models);
  const currentModel = str(modelOption?.currentValue) ?? str(modelsNode.currentModelId);

  const models: ListedModel[] = [];
  const seen = new Set<string>();
  const addEntry = (id: string | undefined, rawName: string | undefined, rawEfforts?: unknown) => {
    if (!id || seen.has(id)) return;
    seen.add(id);
    const entryEfforts = Array.isArray(rawEfforts)
      ? rawEfforts.filter((value): value is string => typeof value === 'string' && value.length > 0)
      : [];
    const efforts = entryEfforts.length > 0 ? entryEfforts : sessionEfforts;
    const formattedName = options.formatName ? options.formatName(id, rawName) : (rawName ?? id);
    models.push({
      modelId: id,
      name: formattedName,
      ...(options.modelKeyPrefix ? { modelKey: `${options.modelKeyPrefix}/${id}` } : {}),
      ...(efforts.length > 0 ? { efforts } : {}),
      tools: options.tools ?? true,
    });
  };

  for (const item of flattenAcpConfigValues(modelOption?.options)) {
    addEntry(str(item.value) ?? str(item.id), str(item.name), item.efforts);
  }

  // Fallback for ACP servers exposing only legacy `models.availableModels`.
  if (models.length === 0) {
    const availableModels = Array.isArray(modelsNode.availableModels) ? modelsNode.availableModels : [];
    for (const raw of availableModels) {
      const item = record(raw);
      addEntry(str(item.modelId) ?? str(item.id) ?? str(item.value), str(item.name), item.efforts);
    }
  }

  if (models.length === 0 && currentModel) {
    addEntry(currentModel, currentModel, sessionEfforts);
  }

  return {
    models,
    modelConfigId,
    currentModel,
    effortConfigId,
    currentEffort,
    efforts: sessionEfforts,
    modeConfigId,
    currentMode,
    modes,
  };
}

/**
 * Normalizes ACP token usage into TideHand's non-overlapping `RunUsage` buckets
 * (`inputTokens` = uncached input, `cacheReadTokens` = cached input, `contextTokens` = total prompt)
 * across both cache-exclusive (`input + output + cached = total`) and cache-inclusive
 * (`input + output = total`) reporting formats, plus `usage_update` snapshots.
 */
export function normalizeAcpUsage(raw: unknown): Data | undefined {
  const obj = record(raw);
  if (Object.keys(obj).length === 0) return undefined;

  // Handle ACP `usage_update` shape `{ used, size }`.
  if (typeof obj.used === 'number' && Number.isFinite(obj.used) && obj.used >= 0) {
    return {
      contextTokens: Math.round(obj.used),
      ...(typeof obj.size === 'number' && Number.isFinite(obj.size) && obj.size > 0
        ? { contextWindow: Math.round(obj.size) }
        : {}),
    };
  }

  const normalized = normalizeGenericUsage(raw);
  if (!normalized) return undefined;

  const input = typeof obj.inputTokens === 'number' ? Math.round(obj.inputTokens) : undefined;
  const output = typeof obj.outputTokens === 'number' ? Math.round(obj.outputTokens) : undefined;
  const cached =
    typeof obj.cachedReadTokens === 'number'
      ? Math.round(obj.cachedReadTokens)
      : typeof obj.cacheReadTokens === 'number'
        ? Math.round(obj.cacheReadTokens)
        : undefined;
  const thought = typeof obj.thoughtTokens === 'number' ? Math.round(obj.thoughtTokens) : undefined;
  const total = typeof obj.totalTokens === 'number' ? Math.round(obj.totalTokens) : undefined;

  if (cached !== undefined && cached > 0) {
    const isCacheExclusive =
      input !== undefined &&
      output !== undefined &&
      total !== undefined &&
      Math.abs(input + output + cached + (thought ?? 0) - total) <= 4;
    if (isCacheExclusive && input !== undefined) {
      normalized.inputTokens = input;
      normalized.cacheReadTokens = cached;
      normalized.cachedTokens = cached;
      normalized.contextTokens = input + cached;
      normalized.totalTokens = total;
    } else if (input !== undefined) {
      normalized.inputTokens = Math.max(0, input - cached);
      normalized.cacheReadTokens = cached;
      normalized.cachedTokens = cached;
      normalized.contextTokens = input;
    }
  }
  if (thought !== undefined && thought > 0 && !normalized.reasoningTokens) {
    normalized.reasoningTokens = thought;
    if (total !== undefined) normalized.totalTokens = total;
  }

  return normalized;
}

export function nonEmptyStr(value: unknown): string | undefined {
  const s = str(value)?.trim();
  return s ? s : undefined;
}

export function extractAcpToolName(params: Data): string | undefined {
  const toolCall = record(params.toolCall);
  const meta = record(toolCall._meta);
  const dshMeta = record(meta.deepseekHarness);
  return (
    nonEmptyStr(dshMeta.toolName) ??
    nonEmptyStr(toolCall.name) ??
    nonEmptyStr(params.toolName) ??
    nonEmptyStr(params.name) ??
    nonEmptyStr(toolCall.title)
  );
}

export const ACP_PATH_INPUT_KEYS = new Set([
  'path',
  'file_path',
  'filepath',
  'targetpath',
  'target_path',
  'targetfile',
  'target_file',
  'absolutepath',
  'absolute_path',
  'directorypath',
  'directory_path',
  'searchpath',
  'search_path',
  'notebook_path',
  'notebookpath',
  'directory',
  'dir',
  'target',
  'cwd',
  'uri',
  'file_uri',
  'fileuri',
]);

export const ACP_PATH_COLLECTION_KEYS = new Set(['paths', 'files', 'targets', 'changes', 'edits']);

const MAX_PATH_EXTRACT_DEPTH = 4;

function normalizeExtractedPathScalar(raw: string, keyLower?: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (/^file:\/\//iu.test(trimmed)) {
    try {
      return fileURLToPath(trimmed);
    } catch {
      return trimmed;
    }
  }
  if (keyLower === 'uri' && /^https?:\/\//iu.test(trimmed)) {
    return undefined;
  }
  return trimmed;
}

/**
 * Case-insensitively extracts path targets from a tool input record with bounded recursion
 * (`depth <= 4`), covering scalar path keys (`TargetFile`, `AbsolutePath`, `path`, `file_path`,
 * `filePath`, `uri`, etc.) as well as array/object collections (`paths`, `files`, `targets`,
 * `changes`, `edits`).
 */
export function extractRawPathsFromInput(input: Data, maxDepth = MAX_PATH_EXTRACT_DEPTH): string[] {
  const found = new Set<string>();
  const seen = new WeakSet<object>();

  const addScalar = (value: unknown, keyLower?: string) => {
    if (typeof value !== 'string') return;
    const normalized = normalizeExtractedPathScalar(value, keyLower);
    if (normalized) found.add(normalized);
  };

  const visit = (node: unknown, depth: number, allowDirectStrings: boolean, keyLower?: string) => {
    if (depth > maxDepth || node === null || node === undefined) return;
    if (typeof node === 'string') {
      if (allowDirectStrings) addScalar(node, keyLower);
      return;
    }
    if (typeof node !== 'object') return;
    if (seen.has(node)) return;
    seen.add(node);

    if (Array.isArray(node)) {
      for (const item of node) {
        visit(item, depth + 1, allowDirectStrings, keyLower);
      }
      return;
    }

    const obj = node as Data;
    const hasStringReplacement = Object.entries(obj).some(
      ([k, v]) => k.toLowerCase() === 'replacement' && typeof v === 'string',
    );
    const hasExplicitSiblingFilePath = Object.entries(obj).some(
      ([k, v]) =>
        k.toLowerCase() !== 'target' &&
        ACP_PATH_INPUT_KEYS.has(k.toLowerCase()) &&
        typeof v === 'string' &&
        v.trim().length > 0,
    );
    for (const [key, value] of Object.entries(obj)) {
      const lower = key.toLowerCase();
      // In edit-snippet payloads such as `{ Path, Target, Replacement }` or `Edits: [{ Target, Replacement }]`,
      // `Target` holds the literal text snippet to replace rather than a filesystem path.
      const isEditSnippetTarget =
        lower === 'target' &&
        typeof value === 'string' &&
        hasStringReplacement &&
        (keyLower === 'edits' || hasExplicitSiblingFilePath);
      if (isEditSnippetTarget) {
        continue;
      }
      if (ACP_PATH_INPUT_KEYS.has(lower)) {
        if (typeof value === 'string') {
          addScalar(value, lower);
        } else {
          visit(value, depth + 1, true, lower);
        }
      } else if (ACP_PATH_COLLECTION_KEYS.has(lower)) {
        visit(value, depth + 1, true, lower);
      } else if (depth > 0 && value && typeof value === 'object') {
        if (key.startsWith('/') || key.startsWith('~/') || /^file:\/\//iu.test(key) || /^[A-Za-z]:[\\/]/u.test(key)) {
          addScalar(key);
        }
        visit(value, depth + 1, false);
      }
    }
  };

  visit(input, 0, false);
  return [...found];
}

/**
 * Extracts file path targets referenced by an ACP `tool_call` or `session/request_permission` payload.
 */
export function extractAcpToolPaths(params: Data): string[] {
  const toolCall = record(params.toolCall);
  const paths = new Set<string>();
  const addPath = (value: unknown, keyLower?: string) => {
    const raw = str(value);
    if (!raw) return;
    const normalized = normalizeExtractedPathScalar(raw, keyLower);
    if (normalized) paths.add(normalized);
  };
  const locations = Array.isArray(toolCall.locations) ? toolCall.locations : [];
  for (const loc of locations) {
    const locObj = record(loc);
    addPath(locObj.path, 'path');
    addPath(locObj.uri, 'uri');
  }
  for (const p of extractRawPathsFromInput(record(toolCall.rawInput))) {
    paths.add(p);
  }
  for (const p of extractRawPathsFromInput(record(toolCall.args))) {
    paths.add(p);
  }
  return [...paths];
}

export const DEFAULT_PARKED_HANDOFF_TTL_MS = 5 * 60_000;

export type PendingHandoffEntry<TOutcome> = {
  exposedName: string;
  originalName: string;
  startedAt: number;
  abortController: AbortController;
  promise: Promise<TOutcome>;
  settled?: TOutcome;
  parkedTimer?: NodeJS.Timeout;
};

/**
 * Tracks parked `TOOL_WAIT_HANDOFF` tool calls across agent retries with bounded
 * TTL expiry so orphaned background tool calls and approvals abort cleanly.
 */
export function createPendingHandoffStore<TOutcome>(
  ttlMs: number,
  onExpired?: (entry: PendingHandoffEntry<TOutcome>) => void,
) {
  const entries = new Map<string, PendingHandoffEntry<TOutcome>[]>();

  function clearTimer(entry: PendingHandoffEntry<TOutcome>): void {
    if (entry.parkedTimer) {
      clearTimeout(entry.parkedTimer);
      entry.parkedTimer = undefined;
    }
  }

  function remove(key: string, entry: PendingHandoffEntry<TOutcome>): void {
    clearTimer(entry);
    const queue = entries.get(key);
    if (!queue) return;
    const idx = queue.indexOf(entry);
    if (idx >= 0) queue.splice(idx, 1);
    if (queue.length === 0) entries.delete(key);
  }

  return {
    take(key: string): PendingHandoffEntry<TOutcome> | undefined {
      const queue = entries.get(key);
      if (!queue || queue.length === 0) return undefined;
      const next = queue.shift();
      if (next) clearTimer(next);
      if (queue.length === 0) entries.delete(key);
      return next;
    },
    park(key: string, entry: PendingHandoffEntry<TOutcome>): void {
      clearTimer(entry);
      const queue = entries.get(key);
      if (queue) queue.push(entry);
      else entries.set(key, [entry]);
      entry.parkedTimer = setTimeout(() => {
        entry.parkedTimer = undefined;
        remove(key, entry);
        if (!entry.settled && !entry.abortController.signal.aborted) {
          onExpired?.(entry);
          entry.abortController.abort(new HostError('EXECUTION_CANCELLED'));
        }
      }, ttlMs);
      entry.parkedTimer.unref?.();
    },
    abortAll(): void {
      for (const list of entries.values()) {
        for (const entry of list) {
          clearTimer(entry);
          entry.abortController.abort(new HostError('EXECUTION_CANCELLED'));
        }
      }
      entries.clear();
    },
  };
}
