/**
 * Source resolution (`project_glob` & `upstream_array`), mid-batch non-owner
 * quota enforcement, and deterministic valid-JSON output serialization for
 * DAG Flow `map` batch steps.
 */

import { readdirSync, realpathSync, statSync } from 'node:fs';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  FLOW_MAP_DEFAULT_MAX_ITEMS,
  FLOW_MAP_MAX_ITEMS,
  extractLastJsonArray,
  extractLastJsonObject,
  isSafeFlowMapRelPath,
  type FlowAnswerRecord,
  type FlowGraphStep,
  type FlowMapSource,
} from '../../shared/flow-graph';
import { HostError, type Run, type Store } from '../../shared/host';
import type { ProjectRecord } from '../../shared/projects';
import { STORE_TABLES } from '../../shared/store-tables';
import { TABLE } from '../models/routes';
import type { Connection } from '../models/types';
import { isProjectPrivacyIsolated } from '../policy/project-privacy';
import { isPathInExcludedSubdir, isProjectMetadataRelPath } from '../policy/project-scope';
import { redactInlineSecrets } from '../policy/redact';
import {
  isSensitiveCredentialPath,
  isSensitiveWorkspacePath,
  normalizePathForCompare,
} from '../policy/sensitive-paths';
import { resolveActiveProjectForRun, resolveExecutorWorkspace } from '../policy/workspace-scope';
import {
  defaultReadUsageFromStore,
  getProjectExcludedSubdirs,
  getProjectGrantMode,
  isOwnerPolicy,
  isProjectReadable,
  localDayKey,
  resolveEffectiveRunPolicy,
  type RemoteAclStore,
} from '../remote/acl';
import { classifyBillingKind, estimateRunCost, resolveModelTariff } from '../usage/pricing';
import { digest } from './common';
import { MAX_STEP_OUTPUT_CHARS, type StepRuntimeEntry } from './flow-dag-types';
import type { DagUsageAccumulator } from './flow-dag-usage';
import { safeSliceUtf16 } from './flows/dag-checkpoint';
import type { Flow } from './flows/types';
import { matchesSimpleGlob } from './watchers';

const MAX_FS_WALK_ENTRIES = 5_000;
const MAX_FS_WALK_DEPTH = 12;
const MAX_ITEM_LABEL_CHARS = 80;
const MAX_ITEM_ERROR_CHARS = 160;
const MAP_JSON_TARGET_BUDGET_CHARS = 28_000;
const IGNORED_WALK_DIRS = new Set(['.git', '.tidehand', 'node_modules']);

export interface ResolvedMapGlobFile {
  relPath: string;
  name: string;
  size: number;
  mtimeMs: number;
}

export interface NormalizedMapItem {
  index: number;
  label: string;
  rawItem: unknown;
  itemPath: string;
  itemName: string;
  isGlobFile: boolean;
}

export interface MapItemSettledOutput {
  index: number;
  label: string;
  status: 'succeeded' | 'failed' | 'skipped' | 'cancelled';
  output?: string;
  typedAnswer?: FlowAnswerRecord;
  error?: string;
  durationMs?: number;
  retries?: number;
}

function isContainedInRoot(realRoot: string, realCandidate: string): boolean {
  const normRoot = normalizePathForCompare(realRoot);
  const normCand = normalizePathForCompare(realCandidate);
  if (normRoot === normCand) return true;
  const rel = relative(normRoot, normCand);
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}

const EMBEDDED_ABS_PATH_RE =
  /(?:\/(?:Users|private|var|Volumes|Applications|opt|etc|home|tmp)\/[^\s"'`<>|)\]]+|[A-Za-z]:[\\/][^\s"'`<>|)\]]+|\\\\[^\s"'`<>|)\]]+)/g;
const LEADING_ABS_PATH_RE = /^(?:[\\/]|[a-zA-Z]:)/;

interface ExclusionRule {
  root: string;
  excludedSubdirs: string[];
}

function isExcludedByRules(candidatePath: string, rules: readonly ExclusionRule[]): boolean {
  for (const rule of rules) {
    if (rule.excludedSubdirs.length > 0 && isPathInExcludedSubdir(rule.root, candidatePath, rule.excludedSubdirs)) {
      return true;
    }
  }
  return false;
}

export function clipItemLabel(raw: string): string {
  let cleaned = redactInlineSecrets(raw, '[REDACTED]')
    .replace(/[\r\n\t]+/g, ' ')
    .trim();
  if (!cleaned) return 'item';
  if (LEADING_ABS_PATH_RE.test(cleaned)) {
    cleaned = basename(cleaned.replace(/\\/g, '/')) || 'item';
  } else {
    cleaned = cleaned.replace(EMBEDDED_ABS_PATH_RE, (match) => basename(match.replace(/\\/g, '/')) || '<path>');
  }
  return cleaned.length <= MAX_ITEM_LABEL_CHARS ? cleaned : `${safeSliceUtf16(cleaned, MAX_ITEM_LABEL_CHARS - 1)}…`;
}

export function clipItemError(raw: string | undefined): string {
  if (!raw) return 'Item failed';
  const cleaned = redactInlineSecrets(raw, '[REDACTED]')
    .replace(EMBEDDED_ABS_PATH_RE, (match) => {
      const leaf = basename(match.replace(/\\/g, '/'));
      return leaf ? `<host>/${leaf}` : '<host-path>';
    })
    .replace(/[\r\n\t]+/g, ' ')
    .trim();
  if (!cleaned) return 'Item failed';
  return cleaned.length <= MAX_ITEM_ERROR_CHARS ? cleaned : `${safeSliceUtf16(cleaned, MAX_ITEM_ERROR_CHARS - 1)}…`;
}

function resolveAuthorizedGlobWorkspace(params: {
  store: Store;
  run: Run;
  aclStore?: RemoteAclStore;
  dataRoot?: string;
}): { realRoot: string; exclusionRules: ExclusionRule[] } {
  const { store, run, aclStore, dataRoot } = params;
  const callerPolicy = aclStore ? resolveEffectiveRunPolicy(aclStore, run) : undefined;
  const isNonOwner = Boolean(callerPolicy && !isOwnerPolicy(callerPolicy));
  const activeProject = resolveActiveProjectForRun(store, run);

  if (activeProject && isNonOwner) {
    const grantMode = getProjectGrantMode(callerPolicy!, activeProject.id);
    if (!isProjectReadable(grantMode)) {
      throw new HostError('RESOURCE_OUT_OF_SCOPE', {
        projectId: activeProject.id,
        reason: 'Caller does not have read permission for this project.',
      });
    }
  }

  const ws = resolveExecutorWorkspace(store, run, callerPolicy, dataRoot);
  const wsRoot = ws.readWorkspacePath ?? ws.workspacePath;
  if (!wsRoot) {
    if (isNonOwner) {
      throw new HostError('RESOURCE_OUT_OF_SCOPE', {
        reason: 'Flow workspace is not accessible to caller principal.',
      });
    }
    throw new HostError('FLOW_MAP_WORKSPACE_REQUIRED', {
      reason: 'Map project_glob requires an authorized workspace or project bound to this Flow.',
    });
  }

  if (ws.projectId && isProjectPrivacyIsolated(store, ws.projectId) && isNonOwner) {
    const grantMode = getProjectGrantMode(callerPolicy!, ws.projectId);
    if (!isProjectReadable(grantMode)) {
      throw new HostError('RESOURCE_OUT_OF_SCOPE', {
        projectId: ws.projectId,
        reason: 'Caller is not authorized to read this privacy-isolated project.',
      });
    }
  }

  let realRoot: string;
  try {
    realRoot = realpathSync(wsRoot);
    if (!statSync(realRoot).isDirectory()) {
      throw new Error('Not a directory');
    }
  } catch {
    throw new HostError('FLOW_MAP_WORKSPACE_REQUIRED', {
      reason: 'Flow workspace directory does not exist or is unreadable.',
    });
  }

  const exclusionRules: ExclusionRule[] = [];
  if (ws.excludedSubdirs && ws.excludedSubdirs.length > 0) {
    exclusionRules.push({ root: ws.projectRootPath ?? realRoot, excludedSubdirs: ws.excludedSubdirs });
  }

  // Confused-deputy defense: inspect all active projects whose canonical rootPath overlaps
  // `realRoot` (whether bound to this Flow or not) so unbound Flows pointing at a project
  // directory can never bypass `privacyIsolated` ACLs or principal `excludedSubdirs`.
  if (isNonOwner && callerPolicy) {
    const projects = store.list<ProjectRecord>(STORE_TABLES.projects);
    for (const prj of projects) {
      if (prj.archived || !prj.rootPath) continue;
      let realPrjRoot: string;
      try {
        realPrjRoot = realpathSync(prj.rootPath);
      } catch {
        realPrjRoot = resolve(prj.rootPath);
      }
      const overlaps = isContainedInRoot(realRoot, realPrjRoot) || isContainedInRoot(realPrjRoot, realRoot);
      if (!overlaps) continue;
      const grantMode = getProjectGrantMode(callerPolicy, prj.id);
      if (!isProjectReadable(grantMode)) {
        throw new HostError('RESOURCE_OUT_OF_SCOPE', {
          projectId: prj.id,
          reason: 'Workspace overlaps a project that is not readable by caller principal.',
        });
      }
      const prjExcluded = getProjectExcludedSubdirs(callerPolicy, prj.id);
      if (prjExcluded.length > 0) {
        exclusionRules.push({ root: realPrjRoot, excludedSubdirs: prjExcluded });
      }
    }
    if (isExcludedByRules(realRoot, exclusionRules)) {
      throw new HostError('RESOURCE_OUT_OF_SCOPE', {
        reason: 'Flow workspace directory lies inside an excluded project subdirectory.',
      });
    }
  }

  return { realRoot, exclusionRules };
}

/**
 * Resolves workspace files matching a `project_glob` map source under all
 * workspace, symlink, excludedSubdir, metadata, sensitive-path, and item-cap guards.
 */
export function resolveMapProjectGlobFiles(params: {
  store: Store;
  run: Run;
  source: Extract<FlowMapSource, { kind: 'project_glob' }>;
  maxItems: number;
  aclStore?: RemoteAclStore;
  dataRoot?: string;
  enforceLimit?: boolean;
}): ResolvedMapGlobFile[] {
  const { store, run, source, aclStore, dataRoot } = params;
  const maxItems = Math.min(FLOW_MAP_MAX_ITEMS, Math.max(1, params.maxItems));

  if (!isSafeFlowMapRelPath(source.glob)) {
    throw new HostError('INVALID_FLOW_STEP', {
      field: 'mapSource.glob',
      reason: 'Unsafe project_glob pattern.',
    });
  }
  if (source.baseDir && !isSafeFlowMapRelPath(source.baseDir)) {
    throw new HostError('INVALID_FLOW_STEP', {
      field: 'mapSource.baseDir',
      reason: 'Unsafe project_glob baseDir.',
    });
  }

  const { realRoot, exclusionRules } = resolveAuthorizedGlobWorkspace({
    store,
    run,
    aclStore,
    dataRoot,
  });

  let scanRoot = realRoot;
  if (source.baseDir) {
    const cleanBase = source.baseDir
      .trim()
      .replace(/\\/g, '/')
      .replace(/^\/+|\/+$/g, '');
    if (isProjectMetadataRelPath(cleanBase) || isSensitiveWorkspacePath(cleanBase)) {
      throw new HostError('RESOURCE_OUT_OF_SCOPE', {
        field: 'mapSource.baseDir',
        reason: 'Target baseDir is protected.',
      });
    }
    const candidateBase = resolve(realRoot, cleanBase);
    if (isExcludedByRules(candidateBase, exclusionRules)) {
      throw new HostError('RESOURCE_OUT_OF_SCOPE', {
        field: 'mapSource.baseDir',
        reason: 'Target baseDir is excluded from caller scope.',
      });
    }
    let realBase: string;
    try {
      realBase = realpathSync(candidateBase);
    } catch {
      // Base directory does not exist yet -> deterministic empty batch.
      return [];
    }
    if (!isContainedInRoot(realRoot, realBase)) {
      throw new HostError('RESOURCE_OUT_OF_SCOPE', {
        field: 'mapSource.baseDir',
        reason: 'Target baseDir resolves outside the authorized workspace.',
      });
    }
    if (isExcludedByRules(realBase, exclusionRules)) {
      throw new HostError('RESOURCE_OUT_OF_SCOPE', {
        field: 'mapSource.baseDir',
        reason: 'Target baseDir resolves inside an excluded subdirectory.',
      });
    }
    try {
      if (!statSync(realBase).isDirectory()) return [];
    } catch {
      return [];
    }
    scanRoot = realBase;
  }

  const matched: ResolvedMapGlobFile[] = [];
  const visitedDirs = new Set<string>([normalizePathForCompare(scanRoot)]);
  let visitedEntries = 0;

  const walk = (dir: string, depth: number) => {
    if (depth > MAX_FS_WALK_DEPTH || visitedEntries >= MAX_FS_WALK_ENTRIES) return;
    let dirents: Array<{ name: string }>;
    try {
      dirents = readdirSync(dir, { withFileTypes: true });
    } catch {
      // Skip unreadable directories gracefully.
      return;
    }
    for (const dirent of dirents) {
      if (visitedEntries >= MAX_FS_WALK_ENTRIES) return;
      visitedEntries += 1;
      const name = String(dirent.name);
      if (IGNORED_WALK_DIRS.has(name.toLowerCase())) continue;

      const absEntry = join(dir, name);
      const relFromRoot = relative(realRoot, absEntry).split(sep).join('/');
      if (!relFromRoot || relFromRoot.startsWith('..') || isAbsolute(relFromRoot)) continue;
      if (isProjectMetadataRelPath(relFromRoot) || isSensitiveWorkspacePath(relFromRoot)) continue;
      if (isSensitiveCredentialPath(absEntry)) continue;
      if (isExcludedByRules(absEntry, exclusionRules)) {
        continue;
      }

      let realEntry: string;
      try {
        realEntry = realpathSync(absEntry);
      } catch {
        // Skip broken or inaccessible symlinks.
        continue;
      }
      if (!isContainedInRoot(realRoot, realEntry)) continue;

      const realRelPosix = relative(realRoot, realEntry).split(sep).join('/');
      if (
        !realRelPosix ||
        isProjectMetadataRelPath(realRelPosix) ||
        isSensitiveWorkspacePath(realRelPosix) ||
        isSensitiveCredentialPath(realEntry)
      ) {
        continue;
      }
      if (isExcludedByRules(realEntry, exclusionRules)) {
        continue;
      }

      let st: ReturnType<typeof statSync>;
      try {
        st = statSync(realEntry);
      } catch {
        // Skip entries that vanished mid-scan.
        continue;
      }

      if (st.isDirectory()) {
        const normDir = normalizePathForCompare(realEntry);
        if (visitedDirs.has(normDir)) continue;
        visitedDirs.add(normDir);
        walk(absEntry, depth + 1);
      } else if (st.isFile()) {
        const relFromScan = relative(scanRoot, absEntry).split(sep).join('/');
        if (matchesSimpleGlob(relFromScan, source.glob)) {
          matched.push({
            relPath: relFromRoot,
            name: basename(relFromRoot),
            size: st.size,
            mtimeMs: Math.trunc(st.mtimeMs),
          });
        }
      }
    }
  };

  walk(scanRoot, 0);
  matched.sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));

  if (params.enforceLimit !== false && matched.length > maxItems) {
    throw new HostError('FLOW_MAP_LIMIT_EXCEEDED', {
      matched: matched.length,
      limit: maxItems,
      glob: source.glob,
      reason: `Matched ${matched.length} files, exceeding mapMaxItems limit (${maxItems}). Narrow your glob pattern.`,
    });
  }

  return matched;
}

/**
 * Computes a deterministic digest of resolved `project_glob` file paths, sizes,
 * and mtimes for DAG step fingerprint caching. Never throws on missing workspaces.
 */
export function computeMapStepSourceDigest(params: {
  store: Store;
  run: Run;
  step: FlowGraphStep;
  aclStore?: RemoteAclStore;
  dataRoot?: string;
}): string | null {
  const { step } = params;
  if (step.kind !== 'map' || step.mapSource?.kind !== 'project_glob') return null;
  try {
    const files = resolveMapProjectGlobFiles({
      store: params.store,
      run: params.run,
      source: step.mapSource,
      maxItems: step.mapMaxItems ?? FLOW_MAP_DEFAULT_MAX_ITEMS,
      aclStore: params.aclStore,
      dataRoot: params.dataRoot,
      enforceLimit: false,
    });
    return digest(files.slice(0, FLOW_MAP_MAX_ITEMS + 1).map((f) => [f.relPath, f.size, f.mtimeMs]));
  } catch {
    // Workspace unavailable or out of scope; digest falls back cleanly.
    return null;
  }
}

function tryExtractArrayFromUnknown(raw: unknown, preferredField?: string): unknown[] | null {
  if (Array.isArray(raw)) return raw;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      const fromParsed = tryExtractArrayFromUnknown(parsed, preferredField);
      if (fromParsed) return fromParsed;
    } catch {
      // Fall through to loose JSON array/object extraction.
    }
    const arr = extractLastJsonArray(trimmed);
    if (arr) return arr;
    const obj = extractLastJsonObject(trimmed);
    if (obj) return tryExtractArrayFromUnknown(obj, preferredField);
    return null;
  }
  if (raw && typeof raw === 'object') {
    const rec = raw as Record<string, unknown>;
    if (preferredField && Object.hasOwn(rec, preferredField)) {
      const nested = tryExtractArrayFromUnknown(rec[preferredField]);
      if (nested) return nested;
    }
    if (Array.isArray(rec.items)) return rec.items;
    const arrayKeys = Object.keys(rec).filter((k) => Array.isArray(rec[k]));
    if (arrayKeys.length === 1) return rec[arrayKeys[0]!] as unknown[];
  }
  return null;
}

export function resolveUpstreamArrayItems(params: {
  source: Extract<FlowMapSource, { kind: 'upstream_array' }>;
  values: Readonly<Record<string, unknown>>;
  upstreamText: string;
  entries: ReadonlyMap<string, StepRuntimeEntry>;
  maxItems: number;
}): NormalizedMapItem[] {
  const { source, values, upstreamText, entries, maxItems } = params;
  let arr: unknown[] | null = null;

  if (source.fromStepId) {
    const srcState = entries.get(source.fromStepId)?.state;
    if (srcState) {
      if (source.field && srcState.typedAnswer && Object.hasOwn(srcState.typedAnswer, source.field)) {
        arr = tryExtractArrayFromUnknown(srcState.typedAnswer[source.field]);
      }
      if (!arr && srcState.output) {
        arr = tryExtractArrayFromUnknown(srcState.output, source.field);
      }
    }
  }

  if (!arr && source.field) {
    if (Object.hasOwn(values, source.field)) {
      arr = tryExtractArrayFromUnknown(values[source.field]);
    }
    if (!arr && upstreamText) {
      arr = tryExtractArrayFromUnknown(upstreamText, source.field);
    }
  }

  if (!arr) {
    arr = tryExtractArrayFromUnknown(upstreamText);
  }
  if (!arr && Object.hasOwn(values, 'items')) {
    arr = tryExtractArrayFromUnknown(values.items);
  }

  if (!arr) {
    throw new HostError('FLOW_MAP_INPUT_NOT_ARRAY', {
      ...(source.field ? { field: source.field } : {}),
      ...(source.fromStepId ? { fromStepId: source.fromStepId } : {}),
      reason: 'Could not resolve an input JSON array for map step.',
    });
  }

  if (arr.length > maxItems) {
    throw new HostError('FLOW_MAP_LIMIT_EXCEEDED', {
      matched: arr.length,
      limit: maxItems,
      reason: `Input array has ${arr.length} items, exceeding mapMaxItems limit (${maxItems}).`,
    });
  }

  return arr.map((rawItem, index) => {
    let label = `Item ${index + 1}`;
    let itemPath = '';
    let itemName = '';
    if (typeof rawItem === 'string') {
      label = rawItem;
      itemName = rawItem;
    } else if (typeof rawItem === 'number' || typeof rawItem === 'boolean') {
      label = String(rawItem);
      itemName = String(rawItem);
    } else if (rawItem && typeof rawItem === 'object' && !Array.isArray(rawItem)) {
      const obj = rawItem as Record<string, unknown>;
      const pathVal = typeof obj.path === 'string' ? obj.path : typeof obj.relPath === 'string' ? obj.relPath : '';
      const nameVal =
        typeof obj.name === 'string'
          ? obj.name
          : typeof obj.title === 'string'
            ? obj.title
            : typeof obj.id === 'string'
              ? obj.id
              : '';
      itemPath = pathVal;
      itemName = nameVal || (pathVal ? basename(pathVal) : '');
      label = nameVal || pathVal || label;
    }
    return {
      index,
      label: clipItemLabel(label),
      rawItem,
      itemPath,
      itemName,
      isGlobFile: false,
    };
  });
}

/**
 * Builds a mid-run non-owner quota checker that combines settled usage_ledger
 * totals with live in-flight DAG `usageAccumulator` totals.
 */
export function createDagMidRunQuotaChecker(params: {
  store: Store;
  run: Run;
  aclStore?: RemoteAclStore;
  usageAccumulator: DagUsageAccumulator;
  now?: () => number;
}): () => void {
  const { store, run, aclStore, usageAccumulator } = params;
  const now = params.now ?? Date.now;
  return () => {
    if (!aclStore) return;
    const policy = resolveEffectiveRunPolicy(aclStore, run);
    if (!policy || isOwnerPolicy(policy) || !policy.quota) return;
    const { dailyTokenLimit, monthlyUsdHardCap } = policy.quota;
    if (dailyTokenLimit === undefined && monthlyUsdHardCap === undefined) return;
    const day = localDayKey(now());
    const monthPrefix = day.slice(0, 7);
    const settled = defaultReadUsageFromStore(store, policy.id, day, monthPrefix);
    const live = usageAccumulator.getRunUsage();
    const liveTokens = live?.totalTokens ?? 0;
    const latestRun = store.get<Run>(STORE_TABLES.runs, run.id) ?? run;
    const actual = (
      latestRun.actualModel && typeof latestRun.actualModel === 'object' ? latestRun.actualModel : {}
    ) as Record<string, unknown>;
    const flowSelection =
      latestRun.request.executor.kind === 'flow'
        ? store.get<Flow>(STORE_TABLES.flows, latestRun.request.executor.id)?.selection
        : undefined;
    const overrideSel =
      latestRun.request.modelOverride && typeof latestRun.request.modelOverride === 'object'
        ? (latestRun.request.modelOverride as Record<string, unknown>)
        : undefined;
    const connectionId =
      (typeof actual.connectionId === 'string' && actual.connectionId ? actual.connectionId : undefined) ??
      (typeof overrideSel?.connectionId === 'string' && overrideSel.connectionId
        ? overrideSel.connectionId
        : undefined) ??
      (flowSelection?.kind === 'direct' && flowSelection.connectionId ? flowSelection.connectionId : undefined);
    const connection = connectionId ? store.get<Connection>(TABLE.connection, connectionId) : undefined;
    const modelId =
      (typeof actual.modelId === 'string' && actual.modelId ? actual.modelId : undefined) ??
      (typeof overrideSel?.modelId === 'string' && overrideSel.modelId ? overrideSel.modelId : undefined) ??
      (flowSelection?.kind === 'direct' && flowSelection.modelId ? flowSelection.modelId : undefined);
    const estimated = live
      ? estimateRunCost({
          billingKind: classifyBillingKind(connection),
          usage: live,
          modelId,
          tariff: resolveModelTariff({ store, connection, modelId }),
        })
      : undefined;
    const estimatedUsd =
      estimated?.costKind === 'actual_estimate' &&
      typeof estimated.costUsd === 'number' &&
      Number.isFinite(estimated.costUsd) &&
      estimated.costUsd > 0
        ? estimated.costUsd
        : 0;
    const reportedUsd =
      typeof live?.reportedCostUsd === 'number' && Number.isFinite(live.reportedCostUsd) && live.reportedCostUsd > 0
        ? live.reportedCostUsd
        : 0;
    const liveUsd = Math.max(estimatedUsd, reportedUsd);
    const dailyTokens = settled.dailyTokens + liveTokens;
    const monthlyUsd = settled.monthlyUsd + liveUsd;
    if (dailyTokenLimit !== undefined && dailyTokens >= dailyTokenLimit) {
      throw new HostError('QUOTA_EXCEEDED', {
        kind: 'daily_tokens',
        limit: dailyTokenLimit,
        used: dailyTokens,
      });
    }
    if (monthlyUsdHardCap !== undefined && monthlyUsd >= monthlyUsdHardCap) {
      throw new HostError('QUOTA_EXCEEDED', {
        kind: 'monthly_usd',
        limit: monthlyUsdHardCap,
        used: monthlyUsd,
      });
    }
  };
}

/**
 * Serializes the aggregated Map-Reduce output (`{ summary, items }`) with
 * pre-serialization per-item truncation so downstream Reduce steps ALWAYS
 * receive syntactically valid JSON within `MAX_STEP_OUTPUT_CHARS`.
 */
export function buildBoundedMapOutputJson(
  settledItems: readonly MapItemSettledOutput[],
  maxChars = MAX_STEP_OUTPUT_CHARS,
): string {
  let succeeded = 0;
  let failed = 0;
  let skipped = 0;
  let cancelled = 0;
  for (const item of settledItems) {
    if (item.status === 'succeeded') succeeded += 1;
    else if (item.status === 'failed') failed += 1;
    else if (item.status === 'cancelled') cancelled += 1;
    else skipped += 1;
  }
  const summary = {
    total: settledItems.length,
    succeeded,
    failed,
    skipped,
    cancelled,
  };

  const count = Math.max(1, settledItems.length);
  let perItemBudget = Math.max(80, Math.floor(Math.min(MAP_JSON_TARGET_BUDGET_CHARS, maxChars - 2_000) / count));
  let includeTypedAnswer = true;

  for (let pass = 0; pass < 6; pass++) {
    const compactItems = settledItems.map((item) => {
      let clippedOutput = item.output;
      if (typeof clippedOutput === 'string' && clippedOutput.length > perItemBudget) {
        clippedOutput = `${safeSliceUtf16(clippedOutput, Math.max(16, perItemBudget - 1))}…`;
      }
      const typed =
        includeTypedAnswer && item.typedAnswer
          ? JSON.stringify(item.typedAnswer).length <= Math.max(perItemBudget, 240)
            ? item.typedAnswer
            : undefined
          : undefined;
      return {
        index: item.index,
        label: item.label,
        status: item.status,
        ...(clippedOutput !== undefined ? { output: clippedOutput } : {}),
        ...(typed ? { typedAnswer: typed } : {}),
        ...(item.error ? { error: item.error } : {}),
        ...(item.durationMs !== undefined ? { durationMs: item.durationMs } : {}),
        ...(item.retries && item.retries > 0 ? { retries: item.retries } : {}),
      };
    });
    const serialized = JSON.stringify({ summary, items: compactItems });
    if (serialized.length <= maxChars) return serialized;
    if (includeTypedAnswer) {
      includeTypedAnswer = false;
    } else {
      perItemBudget = Math.max(24, Math.floor(perItemBudget * 0.5));
    }
  }

  return JSON.stringify({
    summary,
    items: settledItems.map((item) => ({
      index: item.index,
      label: item.label,
      status: item.status,
      ...(item.error ? { error: item.error } : {}),
    })),
  });
}
