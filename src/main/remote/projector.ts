import { basename } from 'node:path';
import { ACTIVE_RUN_STATUSES } from '@tidehand/remote-protocol';
import { redactOutboundText } from '../channels/redact';
import { projectRemoteControlActionRow } from './control-action-projection';

/**
 * Keys that must never leave the Mac host over the remote protocol because they
 * contain credentials, local filesystem paths, or internal secret references.
 */
const STRIPPED_KEYS: ReadonlySet<string> = new Set([
  'apiKey',
  'api_key',
  'secretId',
  'secretRef',
  'secret',
  'tokenHash',
  'relayTokenHash',
  'accessToken',
  'refreshToken',
  'password',
  'headers',
  'env',
  'sensitiveEnv',
  'executable',
  'discoveryPath',
  'dataRoot',
  'cwd',
  'filePath',
  'localPath',
  'resourcePath',
  'resourceIdentity',
  'directoryIdentity',
  'nativeSessionId',
  'sessionRef',
]);

// Matches POSIX/macOS/Windows absolute paths embedded inside free-form strings.
const HOST_ABS_PATH_PATTERN =
  /(?:\/(?:Users|private|var|Volumes|Applications|opt|etc|home|tmp)\/[^\s"'`<>|)\]]+|[A-Za-z]:\\[^\s"'`<>|)\]]+)/g;

function sanitizeFreeText(value: string): string {
  const redacted = redactOutboundText(value);
  return redacted.replace(HOST_ABS_PATH_PATTERN, (match) => {
    const leaf = basename(match.replace(/\\/g, '/'));
    return leaf ? `<host>/${leaf}` : '<host-path>';
  });
}

function projectBot(bot: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const botId = typeof bot.id === 'string' ? bot.id.trim() : '';
  for (const [key, value] of Object.entries(bot)) {
    if (key === 'workspacePath') {
      if (typeof value === 'string' && value.trim()) {
        out.hasWorkspace = true;
        const leaf = basename(value.trim());
        // Never project an auto-provisioned default `<dataRoot>/bots/<botId>` folder name as a display label.
        if (leaf && leaf !== botId) {
          out.workspaceLabel = leaf;
        }
      } else {
        out.hasWorkspace = false;
      }
      continue;
    }
    if (STRIPPED_KEYS.has(key)) continue;
    out[key] = sanitizeGenericValue(value);
  }
  if (!Object.hasOwn(out, 'hasWorkspace')) out.hasWorkspace = false;
  return out;
}

function sanitizeGenericValue(value: unknown, depth = 0): unknown {
  if (depth > 20 || value === null || value === undefined) return value;
  if (typeof value === 'string') return sanitizeFreeText(value);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (Array.isArray(value)) return value.map((item) => sanitizeGenericValue(item, depth + 1));
  if (typeof value !== 'object') return undefined;

  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (STRIPPED_KEYS.has(key)) continue;
    if (key === 'workspacePath' && typeof item === 'string') {
      out.hasWorkspace = Boolean(item.trim());
      if (item.trim()) out.workspaceLabel = basename(item.trim()) || 'workspace';
      continue;
    }
    if (key === 'rootPath' && typeof item === 'string') {
      out.hasRootFolder = Boolean(item.trim());
      if (item.trim()) out.folderLabel = basename(item.trim()) || 'project';
      continue;
    }
    if (key === 'extraReadPaths' && Array.isArray(item)) {
      out.extraFolderLabels = item
        .filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
        .map((p) => basename(p.trim()) || 'folder');
      continue;
    }
    if (key === 'path' && typeof item === 'string' && (item.startsWith('/') || /^[A-Za-z]:\\/.test(item))) {
      out.path = basename(item.replace(/\\/g, '/')) || '<file>';
      continue;
    }
    out[key] = sanitizeGenericValue(item, depth + 1);
  }
  return out;
}

/**
 * Projects a desktop host action return value into a safe remote DTO (M01):
 * strips absolute macOS paths, strips credential/env fields, and redacts any
 * secret tokens embedded in summaries, attention details, or error strings.
 */
function stripUrlQuery(rawUrl: unknown): string | undefined {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return undefined;
  try {
    const parsed = new URL(rawUrl);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return undefined;
  }
}

export interface ProjectRemoteResultOptions {
  grantedToolNames?: ReadonlySet<string>;
}

function projectMcpServer(raw: unknown, grantedToolNames?: ReadonlySet<string>): unknown {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
  const item = raw as Record<string, unknown>;
  const disabledSet = new Set(Array.isArray(item.disabledTools) ? item.disabledTools.map(String) : []);
  const holdsSecrets = Boolean(
    item.secretRef ||
      item.oauthRef ||
      (Array.isArray(item.secretNames) && item.secretNames.length > 0) ||
      (Array.isArray(item.secretHeaderNames) && item.secretHeaderNames.length > 0) ||
      item.oauthStatus === 'signed_in',
  );
  const allTools = Array.isArray(item.tools) ? item.tools : [];
  const totalToolsCount = allTools.length;
  const selectedTools: unknown[] = [];
  const seenKeys = new Set<string>();
  const toolKeyOf = (entry: unknown, idx: number): string => {
    if (!entry || typeof entry !== 'object') return `idx:${idx}`;
    const t = entry as Record<string, unknown>;
    const qualifiedName = typeof t.qualifiedName === 'string' ? t.qualifiedName : '';
    const name = typeof t.name === 'string' ? t.name : '';
    return qualifiedName || name || `idx:${idx}`;
  };
  const isToolGranted = (entry: unknown): boolean => {
    if (!grantedToolNames || grantedToolNames.size === 0 || !entry || typeof entry !== 'object') return false;
    const t = entry as Record<string, unknown>;
    const qualifiedName = typeof t.qualifiedName === 'string' ? t.qualifiedName : '';
    const name = typeof t.name === 'string' ? t.name : '';
    return (qualifiedName !== '' && grantedToolNames.has(qualifiedName)) || (name !== '' && grantedToolNames.has(name));
  };
  const isToolDisabled = (entry: unknown): boolean => {
    if (!entry || typeof entry !== 'object') return false;
    const t = entry as Record<string, unknown>;
    const qualifiedName = typeof t.qualifiedName === 'string' ? t.qualifiedName : '';
    const name = typeof t.name === 'string' ? t.name : '';
    return disabledSet.has(name) || disabledSet.has(qualifiedName);
  };

  // Preserve all currently granted tools first so large MCP servers (>80 tools) never show granted tools as missing remotely.
  for (let i = 0; i < allTools.length; i++) {
    const entry = allTools[i];
    if (!isToolGranted(entry)) continue;
    const key = toolKeyOf(entry, i);
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    selectedTools.push(entry);
  }
  // Then include up to the first 80 enabled (available) tools.
  let availableCount = 0;
  for (let i = 0; i < allTools.length && availableCount < 80; i++) {
    const entry = allTools[i];
    if (isToolDisabled(entry)) continue;
    availableCount++;
    const key = toolKeyOf(entry, i);
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    selectedTools.push(entry);
  }
  // Preserve disabled tool entries within the 80-tool budget when the server has fewer than 80 selected entries.
  for (let i = 0; i < allTools.length && selectedTools.length < 80; i++) {
    const entry = allTools[i];
    const key = toolKeyOf(entry, i);
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    selectedTools.push(entry);
  }

  const tools = selectedTools.map((entry) => {
    if (!entry || typeof entry !== 'object') return entry;
    const t = entry as Record<string, unknown>;
    const name = typeof t.name === 'string' ? t.name : '';
    const qualifiedName = typeof t.qualifiedName === 'string' ? t.qualifiedName : name;
    return {
      name: sanitizeFreeText(name),
      qualifiedName: sanitizeFreeText(qualifiedName),
      ...(typeof t.schemaDigest === 'string' ? { schemaDigest: sanitizeFreeText(t.schemaDigest) } : {}),
      ...(t.riskEscalated === true ? { riskEscalated: true } : {}),
      ...(typeof t.reviewedSchemaDigest === 'string'
        ? { reviewedSchemaDigest: sanitizeFreeText(t.reviewedSchemaDigest) }
        : {}),
      description: typeof t.description === 'string' ? sanitizeFreeText(t.description.slice(0, 200)) : undefined,
      disabled: disabledSet.has(name) || disabledSet.has(qualifiedName),
    };
  });
  const safeUrl = stripUrlQuery(item.url);
  const serverIdentity =
    typeof item.serverIdentity === 'string'
      ? item.serverIdentity
      : typeof item.environmentIdentity === 'string'
        ? item.environmentIdentity
        : undefined;
  return {
    id: item.id,
    version: item.version,
    name: typeof item.name === 'string' ? sanitizeFreeText(item.name) : item.name,
    transport: item.transport,
    ...(safeUrl ? { url: safeUrl } : {}),
    ...(serverIdentity ? { serverIdentity: sanitizeFreeText(serverIdentity) } : {}),
    ...(typeof item.oauthStatus === 'string' ? { oauthStatus: item.oauthStatus } : {}),
    enabled: item.enabled === true,
    status: typeof item.status === 'string' ? sanitizeFreeText(item.status) : item.status,
    holdsSecrets,
    progressiveDiscovery: item.progressiveDiscovery ?? 'auto',
    trustReadOnlyHint: item.trustReadOnlyHint === true,
    disabledTools: [...disabledSet],
    totalToolsCount,
    tools,
    updatedAt: item.updatedAt,
  };
}

function projectSkill(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
  const item = raw as Record<string, unknown>;
  const safeSourceUrl = stripUrlQuery(item.sourceUrl);
  return {
    id: item.id,
    version: item.version,
    name: typeof item.name === 'string' ? sanitizeFreeText(item.name) : item.name,
    ...(typeof item.description === 'string' ? { description: sanitizeFreeText(item.description.slice(0, 200)) } : {}),
    ...(typeof item.origin === 'string' ? { origin: item.origin } : {}),
    ...(typeof item.capabilityId === 'string' ? { capabilityId: item.capabilityId } : {}),
    ...(typeof item.sourceLabel === 'string' ? { sourceLabel: sanitizeFreeText(item.sourceLabel) } : {}),
    ...(typeof item.slug === 'string' ? { slug: sanitizeFreeText(item.slug) } : {}),
    ...(typeof item.fileCount === 'number' ? { fileCount: item.fileCount } : {}),
    ...(typeof item.active === 'boolean' ? { active: item.active } : {}),
    ...(typeof item.readonly === 'boolean' ? { readonly: item.readonly } : {}),
    enabled: item.enabled === true,
    status: typeof item.status === 'string' ? sanitizeFreeText(item.status) : item.status,
    ...(safeSourceUrl ? { sourceUrl: safeSourceUrl } : {}),
    bindings: Array.isArray(item.bindings) ? item.bindings : [],
    optOuts: Array.isArray(item.optOuts) ? item.optOuts : [],
    updatedAt: item.updatedAt,
  };
}

function projectGrant(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
  const item = raw as Record<string, unknown>;
  const rawExecutor =
    item.executor && typeof item.executor === 'object' && !Array.isArray(item.executor)
      ? (item.executor as Record<string, unknown>)
      : undefined;
  const executorKind = rawExecutor?.kind === 'bot' || rawExecutor?.kind === 'flow' ? rawExecutor.kind : undefined;
  const executorId = typeof rawExecutor?.id === 'string' ? rawExecutor.id : undefined;
  const toolName = typeof item.toolName === 'string' ? sanitizeFreeText(item.toolName) : '';
  return {
    id: item.id,
    ...(typeof item.version === 'number' ? { version: item.version } : {}),
    ...(executorKind && executorId ? { executor: { kind: executorKind, id: executorId } } : {}),
    toolName,
    ...(typeof item.serverId === 'string' ? { serverId: item.serverId } : {}),
    ...(typeof item.serverIdentity === 'string' ? { serverIdentity: sanitizeFreeText(item.serverIdentity) } : {}),
    ...(typeof item.schemaDigest === 'string' ? { schemaDigest: sanitizeFreeText(item.schemaDigest) } : {}),
    ...(item.access === 'read' || item.access === 'write' ? { access: item.access } : {}),
    revoked: item.revoked === true,
    ...(typeof item.expiresAt === 'number' ? { expiresAt: item.expiresAt } : {}),
    ...(typeof item.ruleId === 'string' ? { ruleId: item.ruleId } : {}),
    ...(typeof item.purpose === 'string' ? { purpose: sanitizeFreeText(item.purpose) } : {}),
    ...(typeof item.updatedAt === 'number' ? { updatedAt: item.updatedAt } : {}),
  };
}

function projectWorkspaceTree(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
  const obj = raw as Record<string, unknown>;
  const items = Array.isArray(obj.items)
    ? obj.items.map((entry) => {
        if (!entry || typeof entry !== 'object') return entry;
        const row = entry as Record<string, unknown>;
        return {
          displayPath: row.displayPath,
          name: row.name,
          rootLabel: row.rootLabel,
          size: row.size,
          ...(typeof row.mtimeMs === 'number' ? { mtimeMs: row.mtimeMs } : {}),
          kind: row.kind,
          depth: row.depth,
          writable: row.writable,
        };
      })
    : [];
  return {
    roots: Array.isArray(obj.roots) ? obj.roots : [],
    items,
    truncated: obj.truncated === true,
  };
}

const ACTIVE_RUN_TEXT_MAX_CHARS = 64 * 1024;
const ACTIVE_RUN_REASONING_MAX_CHARS = 8 * 1024;
const SETTLED_RUN_TEXT_MAX_CHARS = 400;
const SETTLED_RUN_PROMPT_MAX_CHARS = 400;
const RUN_STEP_FIELD_MAX_CHARS = 1_024;
const RUN_UI_BLOCK_HTML_MAX_CHARS = 16 * 1024;

function truncateSanitizedText(value: unknown, maxChars: number): string {
  if (typeof value !== 'string') return '';
  const sanitized = sanitizeFreeText(value);
  return sanitized.length > maxChars ? `${sanitized.slice(0, maxChars)}…` : sanitized;
}

function projectRunStepCompact(step: unknown): unknown {
  if (!step || typeof step !== 'object' || Array.isArray(step)) return step;
  const raw = step as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (STRIPPED_KEYS.has(key)) continue;
    if (
      (key === 'input' ||
        key === 'output' ||
        key === 'result' ||
        key === 'args' ||
        key === 'detail' ||
        key === 'inputPreview' ||
        key === 'outputPreview') &&
      value !== undefined
    ) {
      if (typeof value === 'string') {
        out[key] = truncateSanitizedText(value, RUN_STEP_FIELD_MAX_CHARS);
      } else {
        const sanitized = sanitizeGenericValue(value);
        try {
          const serialized = JSON.stringify(sanitized);
          if (serialized && serialized.length <= RUN_STEP_FIELD_MAX_CHARS) {
            out[key] = sanitized;
          }
        } catch {
          // Omit non-serializable bulky step fields in list summary.
        }
      }
      continue;
    }
    out[key] = sanitizeGenericValue(value);
  }
  return out;
}

function projectRunRequestForList(request: unknown, isActive: boolean): unknown {
  if (!request || typeof request !== 'object' || Array.isArray(request)) {
    return sanitizeGenericValue(request);
  }
  const raw = request as Record<string, unknown>;
  const sanitized = sanitizeGenericValue(raw) as Record<string, unknown>;
  if (!isActive && typeof sanitized.prompt === 'string' && sanitized.prompt.length > SETTLED_RUN_PROMPT_MAX_CHARS) {
    sanitized.prompt = `${sanitized.prompt.slice(0, SETTLED_RUN_PROMPT_MAX_CHARS)}…`;
  }
  return sanitized;
}

function projectRunResultForList(result: unknown, isActive: boolean): unknown {
  if (!result || typeof result !== 'object' || Array.isArray(result)) {
    return isActive ? sanitizeGenericValue(result) : undefined;
  }
  const raw = result as Record<string, unknown>;
  if (isActive) {
    if (!Object.hasOwn(raw, 'dagCheckpoint')) return sanitizeGenericValue(raw);
    const { dagCheckpoint: _internalCheckpoint, ...visible } = raw;
    return sanitizeGenericValue(visible);
  }
  const compact: Record<string, unknown> = {};
  if (typeof raw.definitionVersion === 'number') compact.definitionVersion = raw.definitionVersion;
  if (raw.noUpdate !== undefined) compact.noUpdate = raw.noUpdate;
  if (raw.preRunSkipped !== undefined) compact.preRunSkipped = raw.preRunSkipped;
  if (raw.outputMode !== undefined) compact.outputMode = raw.outputMode;
  if (Array.isArray(raw.handoffs) && raw.handoffs.length > 0) {
    compact.handoffs = raw.handoffs.slice(0, 10).flatMap((entry) => {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return [];
      const link = entry as Record<string, unknown>;
      return [
        {
          ...(link.targetKind === 'bot' || link.targetKind === 'group' ? { targetKind: link.targetKind } : {}),
          ...(typeof link.targetId === 'string' ? { targetId: link.targetId } : {}),
          ...(typeof link.targetName === 'string' ? { targetName: truncateSanitizedText(link.targetName, 80) } : {}),
          ...(typeof link.sessionId === 'string' ? { sessionId: link.sessionId } : {}),
          ...(typeof link.createdAt === 'number' ? { createdAt: link.createdAt } : {}),
        },
      ];
    });
  }
  if (
    raw.browserAuthRequired &&
    typeof raw.browserAuthRequired === 'object' &&
    !Array.isArray(raw.browserAuthRequired)
  ) {
    const auth = raw.browserAuthRequired as Record<string, unknown>;
    compact.browserAuthRequired = {
      ...(typeof auth.profileKey === 'string' ? { profileKey: auth.profileKey } : {}),
      ...(typeof auth.profileName === 'string' ? { profileName: truncateSanitizedText(auth.profileName, 80) } : {}),
      ...(typeof auth.domain === 'string' ? { domain: truncateSanitizedText(auth.domain, 120) } : {}),
      ...(typeof auth.detectedAt === 'number' ? { detectedAt: auth.detectedAt } : {}),
    };
  }
  if (raw.mcpAuthRequired && typeof raw.mcpAuthRequired === 'object' && !Array.isArray(raw.mcpAuthRequired)) {
    const auth = raw.mcpAuthRequired as Record<string, unknown>;
    compact.mcpAuthRequired = {
      ...(typeof auth.serverId === 'string' ? { serverId: auth.serverId } : {}),
      ...(typeof auth.serverName === 'string' ? { serverName: truncateSanitizedText(auth.serverName, 80) } : {}),
      ...(auth.code === 'MCP_AUTH_REQUIRED' || auth.code === 'MCP_AUTH_EXPIRED' ? { code: auth.code } : {}),
      ...(typeof auth.detectedAt === 'number' ? { detectedAt: auth.detectedAt } : {}),
    };
  }
  if (raw.unattendedBlocked && typeof raw.unattendedBlocked === 'object' && !Array.isArray(raw.unattendedBlocked)) {
    const blocked = raw.unattendedBlocked as Record<string, unknown>;
    const blockedExec =
      blocked.executor &&
      typeof blocked.executor === 'object' &&
      !Array.isArray(blocked.executor) &&
      ((blocked.executor as Record<string, unknown>).kind === 'bot' ||
        (blocked.executor as Record<string, unknown>).kind === 'flow') &&
      typeof (blocked.executor as Record<string, unknown>).id === 'string'
        ? {
            kind: (blocked.executor as Record<string, unknown>).kind as 'bot' | 'flow',
            id: (blocked.executor as Record<string, unknown>).id as string,
          }
        : undefined;
    compact.unattendedBlocked = {
      ...(typeof blocked.toolName === 'string' ? { toolName: truncateSanitizedText(blocked.toolName, 80) } : {}),
      ...(typeof blocked.reason === 'string' ? { reason: truncateSanitizedText(blocked.reason, 80) } : {}),
      ...(typeof blocked.domain === 'string' ? { domain: truncateSanitizedText(blocked.domain, 120) } : {}),
      ...(typeof blocked.riskLevel === 'string' ? { riskLevel: blocked.riskLevel } : {}),
      ...(blockedExec ? { executor: blockedExec } : {}),
      ...(typeof blocked.executorName === 'string'
        ? { executorName: truncateSanitizedText(blocked.executorName, 80) }
        : {}),
      ...(typeof blocked.executorPolicy === 'string' ? { executorPolicy: blocked.executorPolicy } : {}),
      ...(typeof blocked.canUpgradeToTrusted === 'boolean' ? { canUpgradeToTrusted: blocked.canUpgradeToTrusted } : {}),
      ...(typeof blocked.blockedAt === 'number' ? { blockedAt: blocked.blockedAt } : {}),
    };
  }
  if (raw.summary !== undefined && typeof raw.summary === 'string') {
    compact.summary = truncateSanitizedText(raw.summary, SETTLED_RUN_TEXT_MAX_CHARS);
  }
  if (raw.stepResults && typeof raw.stepResults === 'object' && !Array.isArray(raw.stepResults)) {
    const compactSteps: Record<string, unknown> = {};
    for (const [stepId, entry] of Object.entries(raw.stepResults as Record<string, unknown>)) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
      const item = entry as Record<string, unknown>;
      compactSteps[stepId] = {
        ...(item.status !== undefined ? { status: item.status } : {}),
        ...(item.startedAt !== undefined ? { startedAt: item.startedAt } : {}),
        ...(item.endedAt !== undefined ? { endedAt: item.endedAt } : {}),
        ...(typeof item.durationMs === 'number' ? { durationMs: item.durationMs } : {}),
        ...(typeof item.error === 'string' ? { error: truncateSanitizedText(item.error, 240) } : {}),
      };
    }
    compact.stepResults = compactSteps;
  }
  return Object.keys(compact).length > 0 ? compact : undefined;
}

/**
 * Projects a single Run record for `runs.list` so historical settled runs never
 * bloat list RPCs past the 700 KiB relay frame budget while keeping active runs
 * rich enough for live desktop/mobile rendering. Full details remain available
 * via `runs.get`.
 */
export function projectRunSummary(raw: unknown, options: { includeFailedDetail?: boolean } = {}): unknown {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
  const run = raw as Record<string, unknown>;
  const status = typeof run.status === 'string' ? run.status : '';
  const isActive = ACTIVE_RUN_STATUSES.has(status);

  const out: Record<string, unknown> = {
    id: run.id,
    version: run.version,
    status: run.status,
    lastSeq: run.lastSeq,
    createdAt: run.createdAt,
    request: projectRunRequestForList(run.request, isActive),
    text: truncateSanitizedText(run.text, isActive ? ACTIVE_RUN_TEXT_MAX_CHARS : SETTLED_RUN_TEXT_MAX_CHARS),
  };

  if (run.queueOrder !== undefined) out.queueOrder = run.queueOrder;
  if (run.editLockedAt !== undefined) out.editLockedAt = run.editLockedAt;
  if (run.restorePaused === true) out.restorePaused = true;
  if (typeof run.restorePauseReason === 'string') out.restorePauseReason = run.restorePauseReason;
  if (run.startedAt !== undefined) out.startedAt = run.startedAt;
  if (run.endedAt !== undefined) out.endedAt = run.endedAt;
  if (run.updatedAt !== undefined) out.updatedAt = run.updatedAt;
  if (run.usage !== undefined) out.usage = sanitizeGenericValue(run.usage);
  if (run.timing !== undefined) out.timing = sanitizeGenericValue(run.timing);
  if (typeof run.error === 'string') out.error = truncateSanitizedText(run.error, 500);
  if (run.errorDetail !== undefined) out.errorDetail = sanitizeGenericValue(run.errorDetail);
  if (run.errorDismissed === true) out.errorDismissed = true;
  if (run.modelRetryAt !== undefined) out.modelRetryAt = run.modelRetryAt;
  if (run.needsVerification !== undefined) out.needsVerification = run.needsVerification;
  if (run.actualModel !== undefined) out.actualModel = sanitizeGenericValue(run.actualModel);
  if (run.switchOffer !== undefined) out.switchOffer = sanitizeGenericValue(run.switchOffer);
  if (typeof run.totalStepCount === 'number' && Number.isFinite(run.totalStepCount)) {
    out.totalStepCount = run.totalStepCount;
  }
  if (Array.isArray(run.steeredInputs) && run.steeredInputs.length > 0) {
    out.steeredInputs = sanitizeGenericValue(run.steeredInputs);
  }

  const isFailedDetail = options.includeFailedDetail === true && (status === 'failed' || status === 'interrupted');
  if (isActive || isFailedDetail) {
    if (typeof run.reasoning === 'string' && run.reasoning.length > 0) {
      out.reasoning = truncateSanitizedText(run.reasoning, isActive ? ACTIVE_RUN_REASONING_MAX_CHARS : 4_000);
    }
    if (Array.isArray(run.steps)) {
      out.steps = run.steps.map(projectRunStepCompact);
    }
    if (Array.isArray(run.stepNotes) && run.stepNotes.length > 0) {
      out.stepNotes = projectRunStepNotes(run.stepNotes, 40, 600).notes;
    }
  }
  if (isActive) {
    if (Array.isArray(run.uiBlocks)) {
      out.uiBlocks = run.uiBlocks.map((block) => {
        if (!block || typeof block !== 'object' || Array.isArray(block)) return block;
        const b = sanitizeGenericValue(block) as Record<string, unknown>;
        if (typeof b.html === 'string' && b.html.length > RUN_UI_BLOCK_HTML_MAX_CHARS) {
          b.html = b.html.slice(0, RUN_UI_BLOCK_HTML_MAX_CHARS);
        }
        return b;
      });
    }
  }

  const projectedResult = projectRunResultForList(run.result, isActive);
  if (projectedResult !== undefined) {
    out.result = projectedResult;
  }

  return out;
}

function projectRunStepNotes(
  rawNotes: readonly unknown[],
  maxItems: number,
  maxTextChars: number,
): { notes: unknown[]; truncated: boolean } {
  let truncated = rawNotes.length > maxItems;
  const notes = rawNotes.slice(-maxItems).map((note) => {
    if (!note || typeof note !== 'object' || Array.isArray(note)) return note;
    const n = note as Record<string, unknown>;
    let text: string | undefined;
    if (typeof n.text === 'string') {
      text = truncateSanitizedText(n.text, maxTextChars);
      if (text.length < n.text.length) truncated = true;
    }
    return {
      ...(n.id !== undefined ? { id: n.id } : {}),
      ...(text !== undefined ? { text } : {}),
      ...(n.createdAt !== undefined ? { createdAt: n.createdAt } : {}),
      ...(n.afterStepCount !== undefined ? { afterStepCount: n.afterStepCount } : {}),
    };
  });
  return { notes, truncated };
}
const RUN_DETAIL_SOFT_MAX_BYTES = 550 * 1024;
const RUN_DETAIL_REASONING_TAIL_CHARS = 24 * 1024;
const RUN_DETAIL_STEP_OUTPUT_FALLBACK_CHARS = 4 * 1024;
const RUN_DETAIL_TEXT_HARD_FALLBACK_CHARS = 32 * 1024;
const RUN_DETAIL_STEP_NOTES_TIER1_MAX_ITEMS = 40;
const RUN_DETAIL_STEP_NOTES_TIER1_MAX_CHARS = 600;
const RUN_DETAIL_STEP_NOTES_TIER2_MAX_ITEMS = 20;
const RUN_DETAIL_STEP_NOTES_TIER2_MAX_CHARS = 240;

function projectSubagentMeta(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  if (typeof rec.subagentId !== 'string' || typeof rec.childRunId !== 'string' || typeof rec.role !== 'string') {
    return undefined;
  }
  return {
    subagentId: rec.subagentId,
    ...(typeof rec.batchId === 'string' ? { batchId: rec.batchId } : {}),
    childRunId: rec.childRunId,
    role: truncateSanitizedText(rec.role, 80),
    ...(typeof rec.preset === 'string' ? { preset: rec.preset } : {}),
    ...(typeof rec.toolProfile === 'string' ? { toolProfile: rec.toolProfile } : {}),
    ...(typeof rec.mode === 'string' ? { mode: rec.mode } : {}),
    ...(typeof rec.readOnly === 'boolean' ? { readOnly: rec.readOnly } : {}),
    ...(typeof rec.maxSteps === 'number' ? { maxSteps: rec.maxSteps } : {}),
    ...(typeof rec.stepsCount === 'number' ? { stepsCount: rec.stepsCount } : {}),
    ...(typeof rec.modelId === 'string' ? { modelId: truncateSanitizedText(rec.modelId, 120) } : {}),
    ...(typeof rec.latestActivity === 'string'
      ? { latestActivity: truncateSanitizedText(rec.latestActivity, 240) }
      : {}),
    ...(rec.stepLimitReached === true ? { stepLimitReached: true } : {}),
    ...(rec.timedOut === true ? { timedOut: true } : {}),
  };
}

function projectRunStepMetadataOnly(step: unknown): unknown {
  if (!step || typeof step !== 'object' || Array.isArray(step)) return step;
  const raw = step as Record<string, unknown>;
  const subagent = projectSubagentMeta(raw.subagent);
  return {
    ...(raw.id !== undefined ? { id: raw.id } : {}),
    ...(raw.kind !== undefined ? { kind: raw.kind } : {}),
    ...(raw.name !== undefined ? { name: raw.name } : {}),
    ...(typeof raw.label === 'string' ? { label: truncateSanitizedText(raw.label, 160) } : {}),
    ...(raw.status !== undefined ? { status: raw.status } : {}),
    ...(typeof raw.error === 'string' ? { error: truncateSanitizedText(raw.error, 240) } : {}),
    ...(typeof raw.summary === 'string' ? { summary: truncateSanitizedText(raw.summary, 240) } : {}),
    ...(raw.startedAt !== undefined ? { startedAt: raw.startedAt } : {}),
    ...(raw.endedAt !== undefined ? { endedAt: raw.endedAt } : {}),
    ...(subagent ? { subagent } : {}),
  };
}

/**
 * Projects a single Run record for remote `runs.get`. Preserves the full sanitized
 * payload whenever it fits comfortably within the 700 KiB relay frame budget, and
 * progressively trims bulky diagnostic fields (`steps` previews, `reasoning` head)
 * when a single run would otherwise trigger `PAYLOAD_TOO_LARGE`.
 */
export function projectRunDetail(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return sanitizeGenericValue(raw);
  const projected = sanitizeGenericValue(raw) as Record<string, unknown>;
  if (
    projected.result &&
    typeof projected.result === 'object' &&
    !Array.isArray(projected.result) &&
    Object.hasOwn(projected.result as Record<string, unknown>, 'dagCheckpoint')
  ) {
    const { dagCheckpoint: _internalCheckpoint, ...visibleResult } = projected.result as Record<string, unknown>;
    projected.result = visibleResult;
  }
  const measure = () => Buffer.byteLength(JSON.stringify(projected), 'utf8');
  if (measure() <= RUN_DETAIL_SOFT_MAX_BYTES) return projected;

  if (Array.isArray(projected.steps)) {
    projected.steps = projected.steps.map(projectRunStepCompact);
  }
  if (measure() <= RUN_DETAIL_SOFT_MAX_BYTES) return projected;

  if (Array.isArray(projected.stepNotes) && projected.stepNotes.length > 0) {
    const compacted = projectRunStepNotes(
      projected.stepNotes,
      RUN_DETAIL_STEP_NOTES_TIER1_MAX_ITEMS,
      RUN_DETAIL_STEP_NOTES_TIER1_MAX_CHARS,
    );
    projected.stepNotes = compacted.notes;
    if (compacted.truncated) projected.stepNotesTruncated = true;
  }
  if (measure() <= RUN_DETAIL_SOFT_MAX_BYTES) return projected;

  if (typeof projected.reasoning === 'string' && projected.reasoning.length > RUN_DETAIL_REASONING_TAIL_CHARS) {
    projected.reasoning = `…${projected.reasoning.slice(-RUN_DETAIL_REASONING_TAIL_CHARS)}`;
    projected.reasoningTruncated = true;
  }
  if (measure() <= RUN_DETAIL_SOFT_MAX_BYTES) return projected;

  if (Array.isArray(projected.steps)) {
    projected.steps = projected.steps.map(projectRunStepMetadataOnly);
    projected.stepsTruncated = true;
  }
  if (measure() <= RUN_DETAIL_SOFT_MAX_BYTES) return projected;

  if (Array.isArray(projected.stepNotes) && projected.stepNotes.length > 0) {
    const compacted = projectRunStepNotes(
      projected.stepNotes,
      RUN_DETAIL_STEP_NOTES_TIER2_MAX_ITEMS,
      RUN_DETAIL_STEP_NOTES_TIER2_MAX_CHARS,
    );
    projected.stepNotes = compacted.notes;
    projected.stepNotesTruncated = true;
  }
  if (measure() <= RUN_DETAIL_SOFT_MAX_BYTES) return projected;

  if (projected.result && typeof projected.result === 'object' && !Array.isArray(projected.result)) {
    const res = projected.result as Record<string, unknown>;
    if (res.stepResults && typeof res.stepResults === 'object' && !Array.isArray(res.stepResults)) {
      const nextStepResults: Record<string, unknown> = {};
      for (const [stepId, entry] of Object.entries(res.stepResults as Record<string, unknown>)) {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
          nextStepResults[stepId] = entry;
          continue;
        }
        const item = { ...(entry as Record<string, unknown>) };
        if (typeof item.output === 'string' && item.output.length > RUN_DETAIL_STEP_OUTPUT_FALLBACK_CHARS) {
          item.output = `${item.output.slice(0, RUN_DETAIL_STEP_OUTPUT_FALLBACK_CHARS)}…`;
        }
        nextStepResults[stepId] = item;
      }
      projected.result = { ...res, stepResults: nextStepResults };
    }
  }
  if (measure() <= RUN_DETAIL_SOFT_MAX_BYTES) return projected;

  if (Array.isArray(projected.uiBlocks)) {
    projected.uiBlocks = projected.uiBlocks.map((block) => {
      if (!block || typeof block !== 'object' || Array.isArray(block)) return block;
      const item = { ...(block as Record<string, unknown>) };
      if (typeof item.html === 'string' && item.html.length > RUN_UI_BLOCK_HTML_MAX_CHARS) {
        item.html = `${item.html.slice(0, RUN_UI_BLOCK_HTML_MAX_CHARS)}…`;
      }
      return item;
    });
    projected.uiBlocksTruncated = true;
  }
  if (measure() <= RUN_DETAIL_SOFT_MAX_BYTES) return projected;

  if (Array.isArray(projected.uiBlocks)) {
    projected.uiBlocks = projected.uiBlocks.map((block) => {
      if (!block || typeof block !== 'object' || Array.isArray(block)) return block;
      const { html, ...rest } = block as Record<string, unknown>;
      return typeof html === 'string' && html.length > 0 ? { ...rest, htmlOmitted: true } : rest;
    });
    projected.uiBlocksTruncated = true;
  }
  if (measure() <= RUN_DETAIL_SOFT_MAX_BYTES) return projected;

  const compactResult = projectRunResultForList(projected.result, false);
  if (compactResult !== undefined) {
    projected.result = compactResult;
  }
  if (typeof projected.text === 'string' && projected.text.length > RUN_DETAIL_TEXT_HARD_FALLBACK_CHARS) {
    projected.text = `${projected.text.slice(0, RUN_DETAIL_TEXT_HARD_FALLBACK_CHARS)}…`;
  }
  return projected;
}

export function projectRemoteResult(action: string, value: unknown, options?: ProjectRemoteResultOptions): unknown {
  if (value === null || value === undefined) return value;

  // Binary chunk transfer, workspace images, and content-addressed avatar payloads must not be modified by text redaction.
  if (
    action === 'remote.transferPullChunk' ||
    action === 'remote.workspaceReadImage' ||
    action === 'remote.attachmentPreview' ||
    action === 'avatars.get' ||
    action === 'avatars.upload'
  ) {
    return value;
  }

  if ((action === 'runs.list' || action === 'flows.history') && Array.isArray(value)) {
    return value.map((item) => projectRunSummary(item));
  }

  if (action === 'runs.get' && value && typeof value === 'object' && !Array.isArray(value)) {
    return projectRunDetail(value);
  }

  if (action === 'runs.listAllSteps' && value && typeof value === 'object' && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    const rawSteps = Array.isArray(obj.steps) ? obj.steps : [];
    const base = {
      steps: rawSteps.map(projectRunStepCompact),
      total: typeof obj.total === 'number' ? obj.total : 0,
      offset: typeof obj.offset === 'number' ? obj.offset : 0,
      hasMore: obj.hasMore === true,
    };
    if (Buffer.byteLength(JSON.stringify(base), 'utf8') <= RUN_DETAIL_SOFT_MAX_BYTES) {
      return base;
    }
    return { ...base, steps: rawSteps.map(projectRunStepMetadataOnly) };
  }

  if (action === 'conversations.openBot' && value && typeof value === 'object' && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    return {
      ...(sanitizeGenericValue({
        activeSessionId: obj.activeSessionId,
        etag: obj.etag,
      }) as Record<string, unknown>),
      ...(obj.pageUnchanged === true ? { pageUnchanged: true } : {}),
      sessions: projectRemoteResult('conversations.list', obj.sessions ?? []),
      page: obj.page ? projectRemoteResult('conversations.page', obj.page) : null,
      activeRuns: Array.isArray(obj.activeRuns) ? obj.activeRuns.map((item) => projectRunSummary(item)) : [],
      latestFailedRun: obj.latestFailedRun
        ? projectRunSummary(obj.latestFailedRun, { includeFailedDetail: true })
        : null,
      turnChanges: projectRemoteResult('turnChanges.list', obj.turnChanges ?? []),
      controlActions: projectRemoteResult('controlActions.list', obj.controlActions ?? []),
    };
  }

  if (action === 'controlActions.list' && Array.isArray(value)) {
    return value.map((item) => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
      const projected = projectRemoteControlActionRow(item as Record<string, unknown>, {
        includeSettingsLinkWatch: true,
      });
      return sanitizeGenericValue(projected);
    });
  }

  if (action === 'bots.list' && Array.isArray(value)) {
    return value.map((item) => (item && typeof item === 'object' ? projectBot(item as Record<string, unknown>) : item));
  }

  if (
    (action === 'bots.get' ||
      action === 'remote.botCreate' ||
      action === 'remote.botUpdate' ||
      action === 'remote.botArchive' ||
      action === 'remote.botRestore') &&
    value &&
    typeof value === 'object' &&
    !Array.isArray(value)
  ) {
    return projectBot(value as Record<string, unknown>);
  }

  if (action === 'onboarding.probe' && value && typeof value === 'object' && !Array.isArray(value)) {
    const raw = value as Record<string, unknown>;
    return sanitizeGenericValue({
      workspaceEmpty: raw.workspaceEmpty === true,
      activeBotCount: typeof raw.activeBotCount === 'number' ? raw.activeBotCount : 0,
      activeFlowCount: typeof raw.activeFlowCount === 'number' ? raw.activeFlowCount : 0,
      activeGroupChatCount: typeof raw.activeGroupChatCount === 'number' ? raw.activeGroupChatCount : 0,
      modelReadiness: raw.modelReadiness,
      localImportCount: typeof raw.localImportCount === 'number' ? raw.localImportCount : 0,
      probedAt: typeof raw.probedAt === 'number' ? raw.probedAt : Date.now(),
      candidates: [],
      localImportSources: [],
    });
  }

  if (action === 'models.list' && value && typeof value === 'object' && !Array.isArray(value)) {
    const raw = value as Record<string, unknown>;
    const rawConnections = Array.isArray(raw.connections) ? raw.connections : [];
    const activeConnectionIds = new Set<string>();
    const sanitizePluginCapabilities = (caps: unknown): Record<string, unknown> | undefined => {
      if (!caps || typeof caps !== 'object' || Array.isArray(caps)) return undefined;
      const obj = caps as Record<string, unknown>;
      const out: Record<string, unknown> = {};
      if (typeof obj.tools === 'boolean') out.tools = obj.tools;
      if (typeof obj.permissionGate === 'boolean') out.permissionGate = obj.permissionGate;
      if (typeof obj.sameTurnSteer === 'boolean') out.sameTurnSteer = obj.sameTurnSteer;
      if (typeof obj.efforts === 'boolean') out.efforts = obj.efforts;
      if (typeof obj.models === 'boolean') out.models = obj.models;
      if (obj.streamingMode === 'token' || obj.streamingMode === 'step-committed') {
        out.streamingMode = obj.streamingMode;
      }
      return Object.keys(out).length > 0 ? out : undefined;
    };
    const connections = rawConnections.flatMap((conn) => {
      if (!conn || typeof conn !== 'object') return [];
      const item = conn as Record<string, unknown>;
      if (item.removed === true || item.disconnected === true || item.enabled === false) {
        return [];
      }
      if (typeof item.id === 'string' && item.id) {
        activeConnectionIds.add(item.id);
      }
      const pluginCapabilities = sanitizePluginCapabilities(item.pluginCapabilities);
      return [
        {
          id: item.id,
          name: item.name,
          kind: item.kind,
          presetId: item.presetId,
          protocol: item.protocol,
          providerKey: item.providerKey,
          ...(pluginCapabilities ? { pluginCapabilities } : {}),
          enabled: item.enabled !== false,
          disconnected: item.disconnected === true,
          removed: item.removed === true,
          hasCredential: item.hasCredential === true,
          status: item.status,
          configStatus: item.configStatus,
          authMode: item.authMode,
          authStatus: item.authStatus,
          catalogStatus: item.catalogStatus,
          poolMode: item.poolMode,
          acceptNewTasks: item.acceptNewTasks,
          maxConcurrency: item.maxConcurrency,
          allowPaidOverflow: item.allowPaidOverflow,
          subscription: item.subscription,
          reportsQuota: item.reportsQuota,
          quota: sanitizeGenericValue(item.quota),
        },
      ];
    });
    // Non-owner M18 ACL responses intentionally scrub `connections` to `[]` after filtering models
    // against active host connections, so only require `activeConnectionIds` membership when
    // connections were supplied in the payload.
    const filterByActiveConnection = rawConnections.length > 0;
    const filteredModels = Array.isArray(raw.models)
      ? raw.models.filter((entry) => {
          if (!entry || typeof entry !== 'object') return false;
          const m = entry as Record<string, unknown>;
          if (
            filterByActiveConnection &&
            (typeof m.connectionId !== 'string' || !activeConnectionIds.has(m.connectionId))
          ) {
            return false;
          }
          if (m.disabled === true || m.hidden === true || m.available === false) return false;
          return true;
        })
      : [];
    const filteredRoutes = Array.isArray(raw.routes)
      ? raw.routes.filter((entry) => {
          if (!entry || typeof entry !== 'object') return false;
          const r = entry as Record<string, unknown>;
          if (r.enabled === false || r.available === false) return false;
          if (Array.isArray(r.connectionIds) && r.connectionIds.length > 0) {
            return r.connectionIds.some((id) => typeof id === 'string' && activeConnectionIds.has(id));
          }
          if (Array.isArray(r.targets) && r.targets.length > 0) {
            return r.targets.some((t) => {
              if (!t || typeof t !== 'object') return false;
              const connId = (t as Record<string, unknown>).connectionId;
              return typeof connId === 'string' && activeConnectionIds.has(connId);
            });
          }
          if (Array.isArray(r.candidates) && r.candidates.length > 0) {
            return r.candidates.some((c) => {
              if (!c || typeof c !== 'object') return false;
              const cand = c as Record<string, unknown>;
              return (
                cand.enabled !== false &&
                typeof cand.connectionId === 'string' &&
                activeConnectionIds.has(cand.connectionId)
              );
            });
          }
          return true;
        })
      : [];
    return {
      connections,
      ...(raw.connectionsScrubbed === true ? { connectionsScrubbed: true } : {}),
      models: sanitizeGenericValue(filteredModels),
      routes: sanitizeGenericValue(filteredRoutes),
      selection: sanitizeGenericValue(raw.selection),
      botSelection: sanitizeGenericValue(raw.botSelection),
      botInheritsFlow: raw.botInheritsFlow,
    };
  }

  if (action === 'tools.list' && Array.isArray(value)) {
    return value.map((item) => projectMcpServer(item, options?.grantedToolNames));
  }
  if (action === 'tools.setEnabled' && value && typeof value === 'object' && !Array.isArray(value)) {
    return projectMcpServer(value, options?.grantedToolNames);
  }
  if ((action === 'skills.list' || action === 'skills.listSystem') && Array.isArray(value)) {
    return value.map(projectSkill);
  }
  if (action === 'skills.listForExecutor' && value && typeof value === 'object' && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    return {
      globalSkills: Array.isArray(obj.globalSkills) ? obj.globalSkills.map(projectSkill) : [],
      workspaceSkills: Array.isArray(obj.workspaceSkills) ? obj.workspaceSkills.map(projectSkill) : [],
      ...(Array.isArray(obj.systemSkills) ? { systemSkills: obj.systemSkills.map(projectSkill) } : {}),
      ...(typeof obj.workspaceTrusted === 'boolean' ? { workspaceTrusted: obj.workspaceTrusted } : {}),
      ...(typeof obj.workspaceSkillCount === 'number' ? { workspaceSkillCount: obj.workspaceSkillCount } : {}),
    };
  }
  if (action === 'skills.trustWorkspace' && value && typeof value === 'object' && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    return {
      trusted: obj.trusted === true,
    };
  }
  if (action === 'skills.inspect' && value && typeof value === 'object' && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    return {
      ...(projectSkill(obj) as Record<string, unknown>),
      content: typeof obj.content === 'string' ? obj.content : '',
      files: Array.isArray(obj.files) ? obj.files.filter((f): f is string => typeof f === 'string') : [],
    };
  }
  if (action === 'skills.setEnabled' && value && typeof value === 'object' && !Array.isArray(value)) {
    return projectSkill(value);
  }
  if (action === 'skills.suggestions.list' && Array.isArray(value)) {
    const clipUtf8 = (input: string, maxBytes: number): string => {
      if (Buffer.byteLength(input, 'utf8') <= maxBytes) return input;
      const suffix = '\n…';
      const budget = Math.max(0, maxBytes - Buffer.byteLength(suffix, 'utf8'));
      let lo = 0;
      let hi = input.length;
      while (lo < hi) {
        const mid = (lo + hi + 1) >>> 1;
        if (Buffer.byteLength(input.slice(0, mid), 'utf8') <= budget) lo = mid;
        else hi = mid - 1;
      }
      // Avoid splitting a UTF-16 surrogate pair at the boundary.
      if (lo > 0 && lo < input.length) {
        const code = input.charCodeAt(lo - 1);
        if (code >= 0xd800 && code <= 0xdbff) lo -= 1;
      }
      return `${input.slice(0, lo)}${suffix}`;
    };
    return value.slice(0, 20).map((item) => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
      const obj = item as Record<string, unknown>;
      const draft = typeof obj.draftContent === 'string' ? obj.draftContent : '';
      const diff = typeof obj.diffPreview === 'string' ? obj.diffPreview : '';
      return {
        ...obj,
        draftContent: clipUtf8(draft, 8_192),
        diffPreview: clipUtf8(diff, 2_048),
      };
    });
  }
  if (action === 'grants.list' && Array.isArray(value)) {
    return value.map(projectGrant);
  }
  if (action === 'channels.list' && Array.isArray(value)) {
    return value.map(projectChannelSummary);
  }
  if (action === 'workspace.tree') {
    return projectWorkspaceTree(value);
  }
  if (
    (action === 'projects.hostDirs.list' || action === 'projects.hostDirs.create') &&
    value &&
    typeof value === 'object' &&
    !Array.isArray(value)
  ) {
    // Owner-only host directory browsing: preserve validated home-confined directory paths verbatim.
    const raw = value as Record<string, unknown>;
    const projectHostDirEntry = (entry: unknown) => {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return undefined;
      const e = entry as Record<string, unknown>;
      return {
        name: typeof e.name === 'string' ? e.name : '',
        path: typeof e.path === 'string' ? e.path : '',
        hasGit: e.hasGit === true,
        isObsidian: e.isObsidian === true,
        ...(typeof e.alreadyBoundProjectId === 'string' ? { alreadyBoundProjectId: e.alreadyBoundProjectId } : {}),
        canBind: e.canBind === true,
      };
    };
    if (action === 'projects.hostDirs.create') {
      return { entry: projectHostDirEntry(raw.entry) };
    }
    return {
      currentPath: typeof raw.currentPath === 'string' ? raw.currentPath : '',
      parentPath: typeof raw.parentPath === 'string' ? raw.parentPath : null,
      canBindCurrent: raw.canBindCurrent === true,
      roots: Array.isArray(raw.roots)
        ? raw.roots
            .filter((r): r is Record<string, unknown> => Boolean(r && typeof r === 'object' && !Array.isArray(r)))
            .map((r) => ({
              name: typeof r.name === 'string' ? r.name : '',
              path: typeof r.path === 'string' ? r.path : '',
            }))
        : [],
      entries: Array.isArray(raw.entries) ? raw.entries.map(projectHostDirEntry).filter(Boolean) : [],
    };
  }
  if (action === 'projects.files.compileExport' && value && typeof value === 'object' && !Array.isArray(value)) {
    const raw = value as Record<string, unknown>;
    const { contentBase64, textContent: _omitTextContent, _rawBytes: _omitRawBytes, ...rest } = raw;
    const projected = sanitizeGenericValue(rest) as Record<string, unknown>;
    if (typeof contentBase64 === 'string' && /^[A-Za-z0-9+/]*={0,2}$/.test(contentBase64)) {
      projected.contentBase64 = contentBase64;
    }
    return projected;
  }

  if (action === 'projects.files.renderHtml' && value && typeof value === 'object' && !Array.isArray(value)) {
    const raw = value as Record<string, unknown>;
    const { html, ...rest } = raw;
    const projected = sanitizeGenericValue(rest) as Record<string, unknown>;
    if (typeof html === 'string') {
      // Preserve inlined base64 image/font data URLs verbatim while sanitizing all surrounding text.
      const dataUrlRe = /data:(?:image|font)\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]+/gi;
      let out = '';
      let lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = dataUrlRe.exec(html)) !== null) {
        if (match.index > lastIndex) {
          out += sanitizeFreeText(html.slice(lastIndex, match.index));
        }
        out += match[0];
        lastIndex = match.index + match[0].length;
      }
      if (lastIndex < html.length) {
        out += sanitizeFreeText(html.slice(lastIndex));
      }
      projected.html = out;
    }
    return projected;
  }

  if (
    (action === 'library.preview' ||
      action === 'projects.files.read' ||
      action === 'projects.files.thumb' ||
      action === 'projects.files.preview') &&
    value &&
    typeof value === 'object' &&
    !Array.isArray(value)
  ) {
    const raw = value as Record<string, unknown>;
    const { dataUrl, csvPreview, ...rest } = raw;
    const projected = sanitizeGenericValue(rest) as Record<string, unknown>;
    // Preserve valid binary data URLs verbatim so text/path redaction never corrupts base64 payloads.
    if (
      typeof dataUrl === 'string' &&
      /^data:(?:image\/[a-z0-9.+-]+|application\/pdf);base64,[A-Za-z0-9+/=]+$/i.test(dataUrl)
    ) {
      projected.dataUrl = dataUrl;
    }
    // Preserve tabular `headers` arrays on CSV/TSV previews (STRIPPED_KEYS strips HTTP `headers`).
    if (csvPreview && typeof csvPreview === 'object' && !Array.isArray(csvPreview)) {
      const rawCsv = csvPreview as Record<string, unknown>;
      const sanitizedCsv = sanitizeGenericValue(rawCsv) as Record<string, unknown>;
      if (Array.isArray(rawCsv.headers)) {
        sanitizedCsv.headers = rawCsv.headers.map((cell) => sanitizeGenericValue(cell));
      }
      projected.csvPreview = sanitizedCsv;
    }
    return projected;
  }

  if (
    (action === 'models.startRemoteDeviceOAuth' || action === 'models.oauthStatus') &&
    value &&
    typeof value === 'object' &&
    !Array.isArray(value)
  ) {
    const raw = value as Record<string, unknown>;
    return {
      sessionId: typeof raw.sessionId === 'string' ? raw.sessionId : '',
      presetId: typeof raw.presetId === 'string' ? raw.presetId : '',
      flow: typeof raw.flow === 'string' ? raw.flow : 'device-code',
      phase: typeof raw.phase === 'string' ? raw.phase : 'pending',
      ...(typeof raw.verificationUrl === 'string' ? { verificationUrl: raw.verificationUrl } : {}),
      ...(typeof raw.userCode === 'string' ? { userCode: raw.userCode } : {}),
      ...(typeof raw.expiresAt === 'number' ? { expiresAt: raw.expiresAt } : {}),
      ...(typeof raw.accountLabel === 'string' ? { accountLabel: sanitizeFreeText(raw.accountLabel) } : {}),
      ...(typeof raw.hasExistingPoolPeers === 'boolean' ? { hasExistingPoolPeers: raw.hasExistingPoolPeers } : {}),
      ...(typeof raw.existingPoolName === 'string' ? { existingPoolName: sanitizeFreeText(raw.existingPoolName) } : {}),
      ...(typeof raw.error === 'string' ? { error: raw.error } : {}),
    };
  }

  if (action === 'groupChats.sessions.list' && Array.isArray(value)) {
    return value.map((entry) => {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return sanitizeGenericValue(entry);
      const { botCursors: _omit, botCompactions: _omitCompactions, ...rest } = entry as Record<string, unknown>;
      return sanitizeGenericValue(rest);
    });
  }

  if (
    action.startsWith('groupChats.sessions.') &&
    value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    ('botCursors' in (value as Record<string, unknown>) || 'botCompactions' in (value as Record<string, unknown>))
  ) {
    const { botCursors: _omit, botCompactions: _omitCompactions, ...rest } = value as Record<string, unknown>;
    return sanitizeGenericValue(rest);
  }

  return sanitizeGenericValue(value);
}

function projectChannelSummary(entry: unknown): Record<string, unknown> {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return {};
  const row = entry as Record<string, unknown>;
  return {
    id: typeof row.id === 'string' ? row.id : '',
    name: typeof row.name === 'string' ? row.name : '',
    platform: typeof row.platform === 'string' ? row.platform : '',
    enabled: row.enabled === true,
    status: typeof row.status === 'string' ? row.status : 'offline',
    ...(typeof row.errorCode === 'string' && row.errorCode ? { errorCode: row.errorCode } : {}),
    ...(typeof row.lastDeliveryError === 'string' && row.lastDeliveryError
      ? { lastDeliveryError: row.lastDeliveryError }
      : {}),
    ownerBound: Boolean(typeof row.ownerUserId === 'string' && row.ownerUserId.trim()),
    hasOwnerDm: Boolean(typeof row.ownerDmChatId === 'string' && row.ownerDmChatId.trim()),
    ...(typeof row.defaultBotId === 'string' && row.defaultBotId ? { defaultBotId: row.defaultBotId } : {}),
    updatedAt: typeof row.updatedAt === 'number' ? row.updatedAt : 0,
  };
}
