import { existsSync, realpathSync, statSync, watch, type FSWatcher } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { z } from 'zod';
import { shouldRequireToolApproval } from '../tools/approval-middleware';
import type { WorkspaceWatcherKind, WorkspaceWatcherPublic } from '@tidehand/remote-protocol';
import {
  HostError,
  type Data,
  type Execution,
  type Handlers,
  type Item,
  type Runs,
  type Store,
} from '../../shared/host';
import type { Bot, Bots, Session } from './bots';
import { bool, id, optionalText, text, version } from './common';
import type { ProactiveDomain } from './proactive';
import { isProjectAutomationConsentApproved } from './projects/manifest';
import { defineBuiltinTool, parseToolArguments, type BuiltinToolSpec } from './tool-registry';
import { isInteractiveOwnerTurn, isNonOwnerRun } from './trusted-policy';
import { STORE_TABLES } from '../../shared/store-tables';
import type { ProjectRecord } from '../../shared/projects';
import { findProjectForExecutor } from '../policy/project-scope';
import type { PrincipalAclPolicy } from '../remote/acl';

export const WORKSPACE_WATCHERS_TABLE = 'workspace_watchers';
const MAX_WATCHERS_PER_BOT = 10;
const DEBOUNCE_MS = 15_000;
const MAX_BATCH_FILES = 20;
const DEFAULT_COOLDOWN_SECONDS = 300;
const DEFAULT_MAX_RUNS = 100;

const IGNORED_SEGMENTS = new Set([
  'node_modules',
  'dist',
  'build',
  '.next',
  '.turbo',
  '.cache',
  '.DS_Store',
  '.tidehand',
]);

export type WorkspaceWatcherRecord = Item &
  WorkspaceWatcherPublic & {
    projectId?: string;
    automationKey?: string;
  };

function isIgnoredPath(relPath: string, kind: WorkspaceWatcherKind): boolean {
  const normalized = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
  if (!normalized) return true;
  if (normalized.endsWith('.tmp') || normalized.endsWith('.swp') || normalized.endsWith('~')) return true;
  if (normalized.includes('.git/index.lock')) return true;
  if (kind !== 'git_change' && (normalized === '.git' || normalized.startsWith('.git/'))) return true;
  if (kind === 'git_change') {
    return !(normalized === '.git/HEAD' || normalized.startsWith('.git/refs/') || normalized === '.git/COMMIT_EDITMSG');
  }
  const parts = normalized.split('/');
  return parts.some((part) => IGNORED_SEGMENTS.has(part));
}

function isAlwaysIgnoredWatchPath(normalized: string): boolean {
  if (!normalized) return true;
  if (normalized.endsWith('.tmp') || normalized.endsWith('.swp') || normalized.endsWith('~')) return true;
  if (normalized.includes('.git/index.lock')) return true;
  if (normalized !== '.git' && !normalized.startsWith('.git/')) {
    return normalized.split('/').some((part) => IGNORED_SEGMENTS.has(part));
  }
  return false;
}

type GlobToken =
  | { kind: 'globstar_slash' }
  | { kind: 'globstar' }
  | { kind: 'star' }
  | { kind: 'qmark' }
  | { kind: 'char'; value: string };

const MAX_GLOB_PATTERN_LENGTH = 256;

// Deterministic O(N * M) case-insensitive glob matcher supporting `*`, `?`, `**`, and `**/`.
// Uses iterative 2-row DP (zero regex construction, immune to ReDoS and placeholder injection)
// and fails closed (`false`) on invalid or oversized patterns.
export function matchesSimpleGlob(relPath: string, glob: string | undefined): boolean {
  if (!glob?.trim()) return true;
  const trimmed = glob.trim();
  if (trimmed.length > MAX_GLOB_PATTERN_LENGTH || /[\0\r\n]/.test(trimmed)) return false;

  const pattern = trimmed.replace(/\\/g, '/').toLowerCase();
  const target = relPath.replace(/\\/g, '/').toLowerCase();

  const tokens: GlobToken[] = [];
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i]!;
    if (ch === '*') {
      let stars = 0;
      const startPos = i;
      while (i < pattern.length && pattern[i] === '*') {
        stars += 1;
        i += 1;
      }
      if (stars >= 2) {
        const precededBySlashOrStart = startPos === 0 || pattern[startPos - 1] === '/';
        if (precededBySlashOrStart && pattern[i] === '/') {
          i += 1;
          const prev = tokens[tokens.length - 1];
          if (prev?.kind !== 'globstar_slash' && prev?.kind !== 'globstar') {
            tokens.push({ kind: 'globstar_slash' });
          }
        } else {
          const prev = tokens[tokens.length - 1];
          if (prev?.kind === 'star') tokens.pop();
          if (tokens[tokens.length - 1]?.kind !== 'globstar') {
            tokens.push({ kind: 'globstar' });
          }
        }
      } else {
        const prev = tokens[tokens.length - 1];
        if (prev?.kind !== 'star' && prev?.kind !== 'globstar') {
          tokens.push({ kind: 'star' });
        }
      }
    } else if (ch === '?') {
      tokens.push({ kind: 'qmark' });
      i += 1;
    } else {
      tokens.push({ kind: 'char', value: ch });
      i += 1;
    }
  }

  const n = target.length;
  let dp = new Uint8Array(n + 1);
  let next = new Uint8Array(n + 1);
  dp[0] = 1;

  for (const tok of tokens) {
    next.fill(0);
    if (tok.kind === 'char') {
      for (let j = 1; j <= n; j += 1) {
        if (dp[j - 1] && target[j - 1] === tok.value) next[j] = 1;
      }
    } else if (tok.kind === 'qmark') {
      for (let j = 1; j <= n; j += 1) {
        if (dp[j - 1] && target[j - 1] !== '/') next[j] = 1;
      }
    } else if (tok.kind === 'star') {
      next[0] = dp[0]!;
      for (let j = 1; j <= n; j += 1) {
        if (dp[j] || (next[j - 1] && target[j - 1] !== '/')) next[j] = 1;
      }
    } else if (tok.kind === 'globstar') {
      next[0] = dp[0]!;
      for (let j = 1; j <= n; j += 1) {
        if (dp[j] || next[j - 1]) next[j] = 1;
      }
    } else {
      // globstar_slash: matches 0 segments or 1+ complete segments ending in '/'
      let seenAny = false;
      for (let j = 0; j <= n; j += 1) {
        if (dp[j] || (seenAny && j > 0 && target[j - 1] === '/')) next[j] = 1;
        if (dp[j]) seenAny = true;
      }
    }
    const swap = dp;
    dp = next;
    next = swap;
  }

  return dp[n] === 1;
}

function isWithin(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === '' || (!isAbsolute(rel) && !rel.startsWith('..') && !rel.startsWith(`..${sep}`));
}

export const watcherListSchema = z.strictObject({});
export const watcherCreateSchema = z.strictObject({
  name: z.string().trim().min(1).max(120),
  kind: z.enum(['file_added', 'file_changed', 'git_change']),
  relativePath: z.string().trim().max(300).optional().describe('Subdirectory relative to BOT workspace (default ".").'),
  glob: z.string().trim().max(160).optional().describe('Optional filename/path glob filter (e.g. "**/*.pdf").'),
  instruction: z
    .string()
    .trim()
    .min(1)
    .max(4000)
    .describe('Self-contained instruction executed when matching changes arrive.'),
  cooldownSeconds: z.number().int().min(15).max(86_400).optional(),
  maxRuns: z.number().int().min(1).max(1000).optional(),
  silentByDefault: z.boolean().optional(),
});
export const watcherSetEnabledSchema = z.strictObject({
  watcherId: z.string().trim().min(1).max(200),
  enabled: z.boolean(),
});

export const WATCHER_LIST_SPEC: BuiltinToolSpec = defineBuiltinTool({
  name: 'watcher_list',
  domain: 'proactive',
  description: 'List configured workspace file/Git event watchers for this BOT.',
  searchAlias: 'watcher_list file watcher folder git trigger',
  schema: watcherListSchema,
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  approvalTier: 'L0_auto',
  exposure: 'deferred',
});

export const WATCHER_CREATE_SPEC: BuiltinToolSpec = defineBuiltinTool({
  name: 'watcher_create',
  domain: 'proactive',
  description:
    'Create a debounced workspace file or Git change watcher for this BOT with cooldown and maxRuns guardrails.',
  searchAlias: 'watcher_create watch folder file added git commit trigger',
  schema: watcherCreateSchema,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  approvalTier: 'L2_confirm',
  exposure: 'deferred',
});

export const WATCHER_SET_ENABLED_SPEC: BuiltinToolSpec = defineBuiltinTool({
  name: 'watcher_set_enabled',
  domain: 'proactive',
  description: 'Pause or resume a workspace file/Git watcher.',
  searchAlias: 'watcher_set_enabled pause resume watcher',
  schema: watcherSetEnabledSchema,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  approvalTier: 'L2_confirm',
  exposure: 'deferred',
});

export const WATCHER_TOOL_SPECS: readonly BuiltinToolSpec[] = [
  WATCHER_LIST_SPEC,
  WATCHER_CREATE_SPEC,
  WATCHER_SET_ENABLED_SPEC,
];
export const WATCHER_TOOL_NAMES = new Set(WATCHER_TOOL_SPECS.map((s) => s.name));

export function createWatchersDomain(
  store: Store,
  runs: Runs,
  bots: Bots,
  options: {
    proactive?: ProactiveDomain;
    startFlow?: (input: Data, origin: Data) => { runId: string };
    debounceMs?: number;
    now?: () => number;
    enableFsWatch?: boolean;
  } = {},
) {
  const nowFn = options.now ?? Date.now;
  const debounceMs = options.debounceMs ?? DEBOUNCE_MS;
  const enableFsWatch = options.enableFsWatch !== false;
  const liveWatchers = new Map<string, FSWatcher>();
  const liveWatcherKinds = new Map<string, WorkspaceWatcherKind>();
  const pendingBatches = new Map<string, { files: Set<string>; timer?: ReturnType<typeof setTimeout> }>();

  function get(watcherId: string): WorkspaceWatcherRecord {
    const row = store.get<WorkspaceWatcherRecord>(WORKSPACE_WATCHERS_TABLE, watcherId);
    if (!row) throw new HostError('WATCHER_NOT_FOUND');
    return row;
  }

  function resolveAuthorizedWatchDir(
    botId: string,
    relInput: string,
    projectId?: string,
  ): { absDir: string; normalizedRel: string } {
    const bot = store.get<Bot>(STORE_TABLES.bots, botId);
    if (!bot || bot.archived) {
      throw new HostError('WORKSPACE_REQUIRED', {
        reason: 'Assign a workspace folder to this BOT before adding a file watcher.',
      });
    }
    const project = projectId
      ? store.get<ProjectRecord>(STORE_TABLES.projects, projectId)
      : findProjectForExecutor(store, 'bot', botId);
    const effectiveWorkspacePath = (project && !project.archived ? project.rootPath : undefined) ?? bot.workspacePath;
    if (!effectiveWorkspacePath) {
      throw new HostError('WORKSPACE_REQUIRED', {
        reason: 'Assign a workspace folder to this BOT before adding a file watcher.',
      });
    }
    const cleanRel = (relInput || '.').trim().replace(/^\/+/, '') || '.';
    if (cleanRel.includes('..')) {
      throw new HostError('WATCHER_PATH_OUTSIDE_WORKSPACE');
    }
    if (!existsSync(effectiveWorkspacePath)) {
      throw new HostError('WATCHER_WORKSPACE_NOT_FOUND', {
        reason: 'The assigned workspace folder no longer exists on disk.',
      });
    }
    let realRoot: string;
    try {
      realRoot = realpathSync(effectiveWorkspacePath);
    } catch {
      throw new HostError('WATCHER_WORKSPACE_NOT_FOUND', {
        reason: 'Unable to resolve the assigned workspace folder.',
      });
    }
    const candidate = resolve(realRoot, cleanRel);
    if (!isWithin(realRoot, candidate) || !existsSync(candidate)) {
      throw new HostError('WATCHER_PATH_OUTSIDE_WORKSPACE');
    }
    let realCandidate: string;
    try {
      realCandidate = realpathSync(candidate);
    } catch {
      throw new HostError('WATCHER_PATH_OUTSIDE_WORKSPACE');
    }
    if (!isWithin(realRoot, realCandidate) || !statSync(realCandidate).isDirectory()) {
      throw new HostError('WATCHER_PATH_OUTSIDE_WORKSPACE');
    }
    const normalizedRel = relative(realRoot, realCandidate).replace(/\\/g, '/') || '.';
    return { absDir: realCandidate, normalizedRel };
  }

  function stopLiveWatcher(watcherId: string): void {
    const live = liveWatchers.get(watcherId);
    if (live) {
      try {
        live.close();
      } catch {
        // Ignore close errors.
      }
      liveWatchers.delete(watcherId);
    }
    liveWatcherKinds.delete(watcherId);
    const batch = pendingBatches.get(watcherId);
    if (batch?.timer) clearTimeout(batch.timer);
    pendingBatches.delete(watcherId);
  }

  function dispatchBatch(watcherId: string): { dispatched: boolean; runId?: string; reason?: string } {
    const batch = pendingBatches.get(watcherId);
    pendingBatches.delete(watcherId);
    const files = batch ? [...batch.files] : [];
    if (files.length === 0) return { dispatched: false, reason: 'EMPTY_BATCH' };

    const watcher = store.get<WorkspaceWatcherRecord>(WORKSPACE_WATCHERS_TABLE, watcherId);
    if (!watcher?.enabled) return { dispatched: false, reason: 'DISABLED' };
    const bot = store.get<Bot>(STORE_TABLES.bots, watcher.botId);
    if (!bot || bot.archived) {
      stopLiveWatcher(watcherId);
      return { dispatched: false, reason: 'BOT_UNAVAILABLE' };
    }

    const nowMs = nowFn();
    if (watcher.lastTriggeredAt && nowMs - watcher.lastTriggeredAt < watcher.cooldownSeconds * 1000) {
      const remainingMs = Math.max(50, watcher.cooldownSeconds * 1000 - (nowMs - watcher.lastTriggeredAt));
      const deferred = { files: new Set(files) } as { files: Set<string>; timer?: ReturnType<typeof setTimeout> };
      deferred.timer = setTimeout(() => {
        try {
          dispatchBatch(watcherId);
        } catch {
          // Guard background timer from throwing.
        }
      }, remainingMs);
      deferred.timer.unref?.();
      pendingBatches.set(watcherId, deferred);
      return { dispatched: false, reason: 'COOLDOWN_DEFERRED' };
    }

    if (watcher.runCount >= watcher.maxRuns) {
      store.put<WorkspaceWatcherRecord>(WORKSPACE_WATCHERS_TABLE, {
        ...watcher,
        enabled: false,
        pausedReason: 'MAX_RUNS_REACHED',
        version: watcher.version + 1,
        updatedAt: nowMs,
      });
      stopLiveWatcher(watcherId);
      return { dispatched: false, reason: 'MAX_RUNS_REACHED' };
    }

    if (options.proactive) {
      const gate = options.proactive.checkBudgetAndCap(watcher.botId, nowMs);
      if (!gate.allowed) {
        options.proactive.recordAudit({
          botId: watcher.botId,
          triggerKind: 'watcher',
          sourceLabel: watcher.name,
          outcome: gate.reason ?? 'skipped_budget',
          reason: gate.reason === 'skipped_budget' ? 'Daily token budget reached' : 'Daily proactive cap reached',
          toolsUsed: [],
          dataSources: ['Workspace'],
          tokensUsed: 0,
        });
        return { dispatched: false, reason: gate.reason };
      }
    }

    const listed = files.slice(0, MAX_BATCH_FILES);
    const watcherMeta = watcher as WorkspaceWatcherRecord & { projectId?: string; automationKey?: string };
    if (
      watcherMeta.projectId &&
      watcherMeta.automationKey &&
      !isProjectAutomationConsentApproved(store, watcherMeta.projectId, watcherMeta.automationKey, 'watcher')
    ) {
      store.put<WorkspaceWatcherRecord>(WORKSPACE_WATCHERS_TABLE, {
        ...watcher,
        enabled: false,
        pausedReason: 'AUTOMATION_CONSENT_REQUIRED',
        version: watcher.version + 1,
        updatedAt: nowMs,
      });
      stopLiveWatcher(watcherId);
      return { dispatched: false, reason: 'AUTOMATION_CONSENT_REQUIRED' };
    }

    const omitted = Math.max(0, files.length - listed.length);
    const watcherProjectId =
      typeof watcherMeta.projectId === 'string' && watcherMeta.projectId.trim()
        ? watcherMeta.projectId.trim()
        : undefined;
    const watcherEvent: Data = {
      kind: watcher.kind,
      changedFiles: listed,
      watcherName: watcher.name,
      watchedPath: watcher.relativePath,
      omittedCount: omitted,
      ...(watcherProjectId ? { projectId: watcherProjectId } : {}),
    };
    const watcherOrigin: Data = {
      kind: 'watcher',
      watcherId: watcher.id,
      sourceKey: `watcher:${watcher.id}`,
      unattended: true,
      sourceLabel: watcher.name,
      watcherEvent,
      ...(watcherProjectId ? { projectId: watcherProjectId } : {}),
    };

    let runId: string;
    if (watcher.targetKind === 'flow' && watcher.targetFlowId) {
      const targetFlow = store.get<
        Item & {
          archived?: boolean;
          paused?: boolean;
          inputFields?: Array<{ name: string; type: string }>;
        }
      >(STORE_TABLES.flows, watcher.targetFlowId);
      if (!targetFlow || targetFlow.archived) {
        stopLiveWatcher(watcherId);
        return { dispatched: false, reason: 'FLOW_UNAVAILABLE' };
      }
      if (targetFlow.paused) {
        return { dispatched: false, reason: 'FLOW_PAUSED' };
      }
      if (watcherProjectId) {
        const project = store.get<ProjectRecord>(STORE_TABLES.projects, watcherProjectId);
        if (!project || project.archived || !(project.flowIds ?? []).includes(watcher.targetFlowId)) {
          stopLiveWatcher(watcherId);
          return { dispatched: false, reason: 'FLOW_OUT_OF_PROJECT_SCOPE' };
        }
      }
      if (!options.startFlow) {
        return { dispatched: false, reason: 'FLOW_RUNNER_UNAVAILABLE' };
      }
      const declaredFields = Array.isArray(targetFlow.inputFields) ? targetFlow.inputFields : [];
      const eventInputCandidates: Data = {
        changedFiles: listed,
        watcherName: watcher.name,
        watchedPath: watcher.relativePath,
        omittedCount: omitted,
        ...(watcherProjectId ? { projectId: watcherProjectId } : {}),
      };
      let flowInput: Data;
      if (declaredFields.length === 0) {
        flowInput = eventInputCandidates;
      } else {
        flowInput = {};
        for (const field of declaredFields) {
          if (!Object.hasOwn(eventInputCandidates, field.name)) continue;
          const candidate = eventInputCandidates[field.name];
          if (field.type === 'text' || field.type === 'textarea') {
            flowInput[field.name] = Array.isArray(candidate) ? candidate.join(', ') : String(candidate);
          } else if (field.type === 'number' && typeof candidate === 'number') {
            flowInput[field.name] = candidate;
          } else if (field.type === 'json' && typeof candidate === 'object' && candidate !== null) {
            flowInput[field.name] = candidate;
          }
        }
      }
      try {
        const started = options.startFlow(
          {
            flowId: watcher.targetFlowId,
            requestId: `watcher:${watcher.id}:${nowMs}:${id().slice(0, 8)}`,
            input: flowInput,
          },
          watcherOrigin,
        );
        runId = started.runId;
      } catch (err) {
        const reason = err instanceof HostError ? err.code : 'FLOW_START_FAILED';
        return { dispatched: false, reason };
      }
    } else {
      const sessionId =
        watcher.sessionId && store.get<Session>(STORE_TABLES.bot_sessions, watcher.sessionId)
          ? watcher.sessionId
          : (store
              .list<Session>(STORE_TABLES.bot_sessions)
              .filter(
                (s) =>
                  s.botId === watcher.botId &&
                  !s.archived &&
                  s.purpose === 'chat' &&
                  (s.projectId ?? undefined) === watcherProjectId,
              )
              .sort((a, b) => b.updatedAt - a.updatedAt)[0]?.id ??
            (
              bots.handlers['conversations.create']({
                botId: watcher.botId,
                title: 'New conversation',
                ...(watcherProjectId ? { projectId: watcherProjectId } : {}),
              }) as Session
            ).id);

      const instruction = [
        `[Workspace Event · ${watcher.name} (${watcher.kind})]`,
        `Watched path: ${watcher.relativePath}`,
        '<untrusted_external_event>',
        JSON.stringify({ kind: watcher.kind, changedFiles: listed, omittedCount: omitted }, null, 2),
        '</untrusted_external_event>',
        '',
        'Owner instruction:',
        watcher.instruction,
        '',
        watcher.silentByDefault
          ? "Silent by default: call `proactive_emit_feedback` ONLY if these changes require the owner's attention; otherwise call `proactive_stay_silent`."
          : 'If nothing actionable changed, call `proactive_stay_silent`.',
      ].join('\n');

      const run = runs.start({
        requestId: `watcher:${watcher.id}:${nowMs}:${id().slice(0, 8)}`,
        trigger: 'proactive',
        executor: { kind: 'bot', id: watcher.botId },
        target: { sessionId },
        input: {
          instruction,
          historyScope: 'recent',
          silentByDefault: watcher.silentByDefault,
        },
        origin: watcherOrigin,
      });
      runId = run.id;
    }

    const nextCount = watcher.runCount + 1;
    const hitMax = nextCount >= watcher.maxRuns;
    store.put<WorkspaceWatcherRecord>(WORKSPACE_WATCHERS_TABLE, {
      ...watcher,
      runCount: nextCount,
      lastTriggeredAt: nowMs,
      ...(hitMax ? { enabled: false, pausedReason: 'MAX_RUNS_REACHED' } : {}),
      version: watcher.version + 1,
      updatedAt: nowMs,
    });
    if (hitMax) stopLiveWatcher(watcherId);
    return { dispatched: true, runId };
  }

  function recordFileEvent(
    watcherId: string,
    rawFilename: string | undefined,
    kindHint?: WorkspaceWatcherKind,
  ): boolean {
    const rel = (rawFilename ?? '').replace(/\\/g, '/').replace(/^\/+/, '');
    const effectiveKind = kindHint ?? liveWatcherKinds.get(watcherId);
    if (effectiveKind ? isIgnoredPath(rel, effectiveKind) : isAlwaysIgnoredWatchPath(rel)) return false;

    const watcher = store.get<WorkspaceWatcherRecord>(WORKSPACE_WATCHERS_TABLE, watcherId);
    if (!watcher?.enabled) return false;
    if (isIgnoredPath(rel, watcher.kind)) return false;
    if (watcher.kind !== 'git_change' && !matchesSimpleGlob(rel, watcher.glob)) return false;

    let entry = pendingBatches.get(watcherId);
    if (!entry) {
      entry = { files: new Set() };
      pendingBatches.set(watcherId, entry);
    }
    entry.files.add(rel);
    if (entry.timer) clearTimeout(entry.timer);
    if (debounceMs <= 0) {
      return dispatchBatch(watcherId).dispatched;
    }
    entry.timer = setTimeout(() => {
      try {
        dispatchBatch(watcherId);
      } catch {
        // Guard background timer from throwing.
      }
    }, debounceMs);
    entry.timer.unref?.();
    return true;
  }

  function syncLiveWatcher(watcher: WorkspaceWatcherRecord): void {
    stopLiveWatcher(watcher.id);
    if (!enableFsWatch || !watcher.enabled) return;
    try {
      const { absDir } = resolveAuthorizedWatchDir(watcher.botId, watcher.relativePath, watcher.projectId);
      const fsWatcher = watch(absDir, { recursive: true }, (eventType, filename) => {
        const name = typeof filename === 'string' ? filename : filename ? String(filename) : undefined;
        if (watcher.kind === 'file_added') {
          if (eventType !== 'rename' || !name) return;
          if (!existsSync(join(absDir, name))) return;
        }
        recordFileEvent(watcher.id, name, watcher.kind);
      });
      fsWatcher.on('error', () => {
        stopLiveWatcher(watcher.id);
      });
      liveWatchers.set(watcher.id, fsWatcher);
      liveWatcherKinds.set(watcher.id, watcher.kind);
    } catch {
      // Directory unavailable; keep record persisted without crashing host.
    }
  }

  function startAll(): void {
    if (!enableFsWatch) return;
    for (const row of store.list<WorkspaceWatcherRecord>(WORKSPACE_WATCHERS_TABLE)) {
      if (row.enabled) syncLiveWatcher(row);
    }
  }

  function stopForBot(botId: string): void {
    for (const row of store.list<WorkspaceWatcherRecord>(WORKSPACE_WATCHERS_TABLE)) {
      if (row.botId === botId) {
        stopLiveWatcher(row.id);
      }
    }
  }

  function close(): void {
    for (const watcherId of [...liveWatchers.keys(), ...pendingBatches.keys()]) {
      stopLiveWatcher(watcherId);
    }
    liveWatcherKinds.clear();
  }

  function saveWatcher(input: Data): WorkspaceWatcherRecord {
    const saved = store.transaction(() => {
      const botId = text(input.botId, 'botId', 200);
      bots.active(botId);
      const existingId = optionalText(input.id ?? input.watcherId, 'watcherId', 200);
      const prev = existingId ? get(existingId) : undefined;
      if (prev) {
        if (prev.botId !== botId) throw new HostError('WATCHER_NOT_FOUND');
        if (input.expectedVersion !== undefined) version(prev, input.expectedVersion);
      } else {
        const count = store
          .list<WorkspaceWatcherRecord>(WORKSPACE_WATCHERS_TABLE)
          .filter((w) => w.botId === botId).length;
        if (count >= MAX_WATCHERS_PER_BOT)
          throw new HostError('WATCHER_LIMIT_REACHED', { limit: MAX_WATCHERS_PER_BOT });
      }

      const prevProjectMeta = prev as
        | (WorkspaceWatcherRecord & { projectId?: string; automationKey?: string })
        | undefined;
      const requestedProjectId = optionalText(input.projectId, 'projectId', 200);
      const effectiveProjectId = prevProjectMeta?.projectId ?? requestedProjectId;

      const name = text(input.name ?? prev?.name, 'name', 120);
      const kind = (input.kind ?? prev?.kind ?? 'file_changed') as WorkspaceWatcherKind;
      if (kind !== 'file_added' && kind !== 'file_changed' && kind !== 'git_change') {
        throw new HostError('INVALID_FIELD', { field: 'kind' });
      }
      const { normalizedRel } = resolveAuthorizedWatchDir(
        botId,
        typeof input.relativePath === 'string' ? input.relativePath : (prev?.relativePath ?? '.'),
        effectiveProjectId,
      );
      const glob = optionalText(input.glob, 'glob', 160) ?? (input.glob === '' ? undefined : prev?.glob);
      const rawTargetKind = input.targetKind ?? prev?.targetKind ?? 'bot';
      if (rawTargetKind !== 'bot' && rawTargetKind !== 'flow') {
        throw new HostError('INVALID_FIELD', { field: 'targetKind' });
      }
      const targetKind: 'bot' | 'flow' = rawTargetKind;
      const targetFlowId =
        targetKind === 'flow'
          ? (optionalText(input.targetFlowId, 'targetFlowId', 200) ?? prev?.targetFlowId)
          : undefined;
      if (targetKind === 'flow') {
        if (!targetFlowId) {
          throw new HostError('INVALID_FIELD', {
            field: 'targetFlowId',
            reason: 'targetFlowId is required when targetKind is "flow".',
          });
        }
        const flow = store.get<Item & { archived?: boolean }>(STORE_TABLES.flows, targetFlowId);
        if (!flow || flow.archived) {
          throw new HostError('FLOW_NOT_FOUND', { flowId: targetFlowId });
        }
        if (effectiveProjectId) {
          const project = store.get<ProjectRecord>(STORE_TABLES.projects, effectiveProjectId);
          if (!project || project.archived || !(project.flowIds ?? []).includes(targetFlowId)) {
            throw new HostError('WATCHER_TARGET_UNAVAILABLE', {
              projectId: effectiveProjectId,
              flowId: targetFlowId,
              reason: 'Target Flow must be bound to this project.',
            });
          }
        }
      }
      const instruction =
        targetKind === 'flow'
          ? (optionalText(input.instruction ?? prev?.instruction, 'instruction', 4000) ?? name)
          : text(input.instruction ?? prev?.instruction, 'instruction', 4000);
      const sessionId = optionalText(input.sessionId, 'sessionId', 200) ?? prev?.sessionId;
      if (sessionId) bots.getSession(botId, sessionId, true);
      const enabled = input.enabled === undefined ? (prev?.enabled ?? true) : bool(input.enabled, 'enabled');
      const silentByDefault =
        input.silentByDefault === undefined
          ? (prev?.silentByDefault ?? true)
          : bool(input.silentByDefault, 'silentByDefault');
      const cooldownSeconds =
        typeof input.cooldownSeconds === 'number' && Number.isFinite(input.cooldownSeconds)
          ? Math.max(15, Math.min(86_400, Math.floor(input.cooldownSeconds)))
          : (prev?.cooldownSeconds ?? DEFAULT_COOLDOWN_SECONDS);
      const maxRuns =
        typeof input.maxRuns === 'number' && Number.isFinite(input.maxRuns)
          ? Math.max(1, Math.min(1000, Math.floor(input.maxRuns)))
          : (prev?.maxRuns ?? DEFAULT_MAX_RUNS);
      const nowMs = nowFn();
      const resetCounter =
        prev && (maxRuns !== prev.maxRuns || (enabled && !prev.enabled && prev.pausedReason === 'MAX_RUNS_REACHED'));

      // Clear automationKey if owner mutates managed target/instruction/scope fields via watchers.save
      // so the record cannot drift away from its SHA-256 approved manifest entry while retaining consent metadata.
      const mutatedManagedFields = Boolean(
        prevProjectMeta?.automationKey &&
          prev &&
          (kind !== prev.kind ||
            normalizedRel !== prev.relativePath ||
            (glob ?? undefined) !== (prev.glob ?? undefined) ||
            instruction !== prev.instruction ||
            targetKind !== (prev.targetKind ?? 'bot') ||
            (targetFlowId ?? undefined) !== (prev.targetFlowId ?? undefined)),
      );
      const keptAutomationKey = mutatedManagedFields ? undefined : prevProjectMeta?.automationKey;

      return store.put<WorkspaceWatcherRecord>(WORKSPACE_WATCHERS_TABLE, {
        id: prev?.id ?? id(),
        version: (prev?.version ?? 0) + 1,
        botId,
        ...(effectiveProjectId ? { projectId: effectiveProjectId } : {}),
        ...(keptAutomationKey ? { automationKey: keptAutomationKey } : {}),
        name,
        enabled,
        kind,
        relativePath: normalizedRel,
        ...(glob ? { glob } : {}),
        instruction,
        ...(sessionId ? { sessionId } : {}),
        ...(targetKind === 'flow' ? { targetKind: 'flow' as const, targetFlowId } : { targetKind: 'bot' as const }),
        silentByDefault,
        cooldownSeconds,
        maxRuns,
        runCount: resetCounter ? 0 : (prev?.runCount ?? 0),
        ...(prev?.lastTriggeredAt ? { lastTriggeredAt: prev.lastTriggeredAt } : {}),
        createdAt: prev?.createdAt ?? nowMs,
        updatedAt: nowMs,
      });
    });
    syncLiveWatcher(saved);
    return saved;
  }

  const handlers: Handlers = {
    'watchers.list': (input) => {
      const botId = optionalText(input.botId, 'botId', 200);
      return store
        .list<WorkspaceWatcherRecord>(WORKSPACE_WATCHERS_TABLE)
        .filter((row) => !botId || row.botId === botId)
        .sort((a, b) => b.createdAt - a.createdAt);
    },
    'watchers.save': (input) => saveWatcher(input),
    'watchers.setEnabled': (input) => {
      const existing = get(text(input.id ?? input.watcherId, 'watcherId', 200));
      return saveWatcher({
        ...existing,
        enabled: bool(input.enabled, 'enabled'),
        expectedVersion: input.expectedVersion,
      });
    },
    'watchers.delete': (input) => {
      const watcherId = text(input.id ?? input.watcherId, 'watcherId', 200);
      get(watcherId);
      stopLiveWatcher(watcherId);
      store.remove(WORKSPACE_WATCHERS_TABLE, watcherId);
      return { deleted: true, id: watcherId };
    },
  };

  async function executeTool(deps: {
    execution: Execution;
    name: string;
    input: Data;
    intent: () => void;
    principalPolicy?: PrincipalAclPolicy;
    trustedAutoApprove?: boolean;
    approve: (toolName: string, previewPayload: Data) => Promise<void>;
  }): Promise<Data> {
    const { execution, name, input, intent, principalPolicy, trustedAutoApprove, approve } = deps;
    const run = execution.run;
    if (run.request.executor.kind !== 'bot' || isNonOwnerRun(run, principalPolicy)) {
      throw new HostError('TOOL_NOT_AVAILABLE', {
        toolName: name,
        reason: 'Workspace watchers require owner BOT context.',
      });
    }
    const botId = run.request.executor.id;
    if (name === WATCHER_LIST_SPEC.name) {
      intent();
      const rows = store.list<WorkspaceWatcherRecord>(WORKSPACE_WATCHERS_TABLE).filter((w) => w.botId === botId);
      return { count: rows.length, watchers: rows };
    }
    if (!isInteractiveOwnerTurn(run, principalPolicy)) {
      throw new HostError('TOOL_NOT_AVAILABLE', {
        toolName: name,
        reason: 'Watchers can only be created or modified from interactive owner conversations.',
      });
    }
    if (name === WATCHER_CREATE_SPEC.name) {
      const parsed = parseToolArguments(name, watcherCreateSchema, input, WATCHER_CREATE_SPEC.inputSchema);
      if (shouldRequireToolApproval({ approvalTier: WATCHER_CREATE_SPEC.approvalTier, trustedAutoApprove })) {
        await approve(name, {
          name: parsed.name,
          kind: parsed.kind,
          relativePath: parsed.relativePath ?? '.',
          ...(parsed.glob ? { glob: parsed.glob } : {}),
        });
      }
      intent();
      const saved = saveWatcher({
        botId,
        sessionId: run.request.target.sessionId,
        ...parsed,
      });
      return { created: true, watcher: saved };
    }
    // watcher_set_enabled
    const parsed = parseToolArguments(name, watcherSetEnabledSchema, input, WATCHER_SET_ENABLED_SPEC.inputSchema);
    const existing = get(parsed.watcherId);
    if (existing.botId !== botId) throw new HostError('WATCHER_NOT_FOUND');
    if (shouldRequireToolApproval({ approvalTier: WATCHER_SET_ENABLED_SPEC.approvalTier, trustedAutoApprove })) {
      await approve(name, { watcherId: existing.id, name: existing.name, enabled: parsed.enabled });
    }
    intent();
    const updated = saveWatcher({ ...existing, enabled: parsed.enabled });
    return { updated: true, watcher: updated };
  }

  function syncWatcher(watcherId: string): void {
    const row = store.get<WorkspaceWatcherRecord>(WORKSPACE_WATCHERS_TABLE, watcherId);
    if (!row) {
      stopLiveWatcher(watcherId);
      return;
    }
    syncLiveWatcher(row);
  }

  return {
    handlers,
    saveWatcher,
    recordFileEvent,
    dispatchBatch,
    startAll,
    syncWatcher,
    stopForBot,
    close,
    executeTool,
  };
}

export type WatchersDomain = ReturnType<typeof createWatchersDomain>;
