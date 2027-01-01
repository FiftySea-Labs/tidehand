import { isAbsolute } from 'node:path';
import { type EntityAvatarConfig, normalizeAvatarTone, normalizeEntityAvatarConfig } from '@tidehand/avatar-kit';
import type { StructuredContextRef } from '@tidehand/composer-kit';
import type {
  MemoryReadReceipt,
  MessageCardActionMeta,
  MessageTriggerMeta,
  MobileLocationSnapshot,
  SessionTitleSource,
} from '@tidehand/remote-protocol';
import type { BrowserProfileBinding } from '../../../shared/browser';
import {
  HostError,
  type AttachmentMeta,
  type BotPermissionPolicy,
  type Item,
  type ModelSelection,
  type Run,
  type RunErrorDetail,
  type UiBlock,
} from '../../../shared/host';
import { redactInlineSecrets } from '../../policy/redact';
import { defaultBotWorkspacePath, isDefaultBotWorkspace } from '../../policy/workspace-scope';
import { digest, text } from '../common';
import { assertSafeDirectoryRootSync } from '../workspace/path-policy';

export const PERMISSION_POLICIES = new Set<BotPermissionPolicy>(['ask', 'workspace_auto', 'trusted']);

export type Bot = Item & {
  version: number;
  name: string;
  role: string;
  summary?: string;
  avatarColor?: string;
  avatar?: EntityAvatarConfig;
  workspacePath?: string;
  permissionPolicy?: BotPermissionPolicy;
  permissionPolicyExplicit?: boolean;
  allowWebSearch?: boolean;
  allowShell?: boolean;
  notificationLevel?: 'all' | 'needs_me' | 'muted';
  browserProfile?: BrowserProfileBinding;
  autoCompactThreshold?: number;
  allowExtendedContextWindow?: boolean;
  starterPrompts?: string[];
  dedicatedPrincipalId?: string;
  groupId?: string;
  archived: boolean;
  selection?: ModelSelection;
  createdAt: number;
  updatedAt: number;
  historyEpoch: number;
};

export type SessionSyncWatermark = {
  memoryEpoch?: number;
  memoryDate?: string;
  compactionId?: string;
  snapshotAnchorKey?: string;
  rosterFingerprint?: string;
  profileVersion?: number;
  lastDelegationSeq?: number;
  lastSchedulePushSeq?: number;
  capabilityFingerprint?: string;
  workspaceDocDigest?: string;
};

export type ScheduleDigestRecord = Item & {
  id: string;
  botId: string;
  scheduleId?: string;
  title: string;
  summary: string;
  runId: string;
  createdAt: number;
  consumedAt?: number;
};

export type Session = Item & {
  version: number;
  botId: string;
  projectId?: string;
  /** Sticky isolation marker stamped when created in or detached from a privacyIsolated project. */
  privacyIsolated?: boolean;
  title: string;
  titleSource?: SessionTitleSource;
  titlePrefix?: string;
  purpose: 'chat' | 'schedule' | 'call' | 'channel';
  purposeRef?: string;
  ownerPrincipalId?: string;
  visibility?: 'private' | 'shared';
  forkedFromSessionId?: string;
  forkedFromMessageId?: string;
  referencedRelPaths?: string[];
  rolloverFromSessionId?: string;
  handoffSummary?: string;
  planMode?: boolean;
  /** Conversation-scoped temporary model override (undefined = inherit BOT / workspace default). */
  modelOverride?: ModelSelection;
  /** Timestamp of the most recent explicit session-level model override or reset. */
  modelOverrideUpdatedAt?: number;
  pinned?: boolean;
  lastReadAt?: number;
  readByPrincipal?: Record<string, number>;
  lastAssistantMessageAt?: number;
  syncWatermark?: SessionSyncWatermark;
  /** One-shot recovery hint injected on the next turn after an automated loop/safety abort. */
  pendingRecoveryHint?: {
    code: string;
    reason: string;
    createdAt: number;
    runId?: string;
  };
  /** Recent caller-owned mirrored attachment IDs produced by synchronous BOT delegations (capped at 12). */
  delegationAttachmentIds?: string[];
  archived: boolean;
  /** Timestamp when this session was automatically archived (cleared on restore). */
  autoArchivedAt?: number;
  /** Reason for automatic archiving (`idle_14d` or `soft_cap_50`, cleared on restore). */
  autoArchiveReason?: 'idle_14d' | 'soft_cap_50';
  /** One-shot bounded handoff summary prepared when rewinding across a model/engine switch boundary. */
  pendingRewindHandoff?: {
    historyEpoch: number;
    summary: string;
    previousHarness?: string;
    activeHarness?: string;
    priorTurnCount: number;
    createdAt: number;
  };
  historyEpoch?: number;
  historyResetAt?: number;
  createdAt: number;
  updatedAt: number;
  nextSeq: number;
  completedSeq: number;
};

export type DelegationResultMeta = {
  taskId: string;
  childRunId: string;
  targetBotId: string;
  targetBotName: string;
  status: string;
  requestSummary: string;
  resultExcerpt?: string;
  durationMs?: number;
  error?: string;
  errorDetail?: RunErrorDetail;
  needsVerification?: boolean;
};

export type Message = Item & {
  botId: string;
  sessionId: string;
  seq: number;
  role: 'user' | 'assistant' | 'system';
  text: string;
  runId?: string;
  createdAt: number;
  completedSeq?: number;
  userMessageId?: string;
  steered?: boolean;
  /** Internal wire-only marker preserved across retries when the user turn came from voice dictation. */
  voiceDictation?: true;
  answeredAttentionId?: string;
  attachments?: AttachmentMeta[];
  location?: MobileLocationSnapshot;
  cardAction?: MessageCardActionMeta;
  replyToMessageId?: string;
  replyPreview?: string;
  uiBlocks?: UiBlock[];
  kind?: 'compaction' | 'delegation_result' | 'handoff';
  compaction?: { beforeTokens: number; afterTokens: number; coveredUntilSeq: number; auto?: boolean };
  delegation?: DelegationResultMeta;
  trigger?: MessageTriggerMeta;
  memoryReads?: MemoryReadReceipt[];
  systemNotice?: { code: string; params?: Record<string, string | number> };
};

export type ConversationRequest = Item & {
  fingerprint: string;
  sessionId: string;
  messageId: string;
  runId: string;
  queued?: boolean;
  resolvedAttentionId?: string;
  rolledOverFromSessionId?: string;
  rolloverReason?: 'daily_idle' | 'context_threshold';
};

export function sanitizeContextRefsInput(raw: unknown): StructuredContextRef[] {
  if (!Array.isArray(raw)) return [];
  const validKinds = new Set(['bot', 'file', 'dir', 'skill', 'flow', 'session']);
  const out: StructuredContextRef[] = [];
  for (const entry of raw.slice(0, 32)) {
    if (!entry || typeof entry !== 'object') continue;
    const rec = entry as Record<string, unknown>;
    if (typeof rec.kind !== 'string' || !validKinds.has(rec.kind)) continue;
    if (typeof rec.id !== 'string' || !rec.id.trim() || rec.id.length > 512) continue;
    const label = typeof rec.label === 'string' && rec.label.trim() ? rec.label.trim().slice(0, 200) : rec.id.trim();
    out.push({ kind: rec.kind as StructuredContextRef['kind'], id: rec.id.trim(), label });
  }
  return out;
}

export function normalizeWorkspacePath(
  value: unknown,
  options?: { dataRoot?: string; botId?: string },
): string | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const raw = text(value, 'workspacePath', 4096);
  if (!isAbsolute(raw)) throw new HostError('INVALID_FIELD', { field: 'workspacePath' });
  const allowOwnDefault =
    Boolean(options?.dataRoot && options?.botId) && isDefaultBotWorkspace(options!.dataRoot!, options!.botId!, raw);
  return assertSafeDirectoryRootSync(raw, {
    dataRoot: options?.dataRoot,
    ownWorkspacePath: allowOwnDefault ? defaultBotWorkspacePath(options!.dataRoot!, options!.botId!) : undefined,
    allowOwnWorkspace: allowOwnDefault,
    rejectRootAndHomeDirs: true,
    field: 'workspacePath',
  });
}

export function normalizePermissionPolicy(value: unknown): BotPermissionPolicy {
  if (value === undefined || value === null || value === '') return 'workspace_auto';
  if (typeof value === 'string' && PERMISSION_POLICIES.has(value as BotPermissionPolicy)) {
    return value as BotPermissionPolicy;
  }
  throw new HostError('INVALID_FIELD', { field: 'permissionPolicy' });
}

export function normalizeAvatarColor(value: unknown): string | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const normalized = normalizeAvatarTone(value);
  if (normalized) return normalized;
  throw new HostError('INVALID_FIELD', { field: 'avatarColor' });
}

export function normalizeBotAvatar(value: unknown): EntityAvatarConfig | undefined {
  if (value === undefined || value === null) return undefined;
  try {
    return normalizeEntityAvatarConfig(value, 'bot');
  } catch {
    throw new HostError('INVALID_FIELD', { field: 'avatar' });
  }
}

export function normalizeAutoCompactThreshold(value: unknown): number | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0.6 && value <= 0.9) {
    return Math.round(value * 100) / 100;
  }
  throw new HostError('INVALID_FIELD', { field: 'autoCompactThreshold' });
}

export function normalizeStarterPrompts(value: unknown): string[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) throw new HostError('INVALID_FIELD', { field: 'starterPrompts' });
  const cleaned: string[] = [];
  const seen = new Set<string>();
  for (const raw of value) {
    if (typeof raw !== 'string') throw new HostError('INVALID_FIELD', { field: 'starterPrompts' });
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (trimmed.length > 120) throw new HostError('INVALID_FIELD', { field: 'starterPrompts' });
    if (seen.has(trimmed)) continue;
    seen.add(trimmed);
    cleaned.push(trimmed);
    if (cleaned.length >= 4) break;
  }
  return cleaned.length ? cleaned : undefined;
}

export function parseHistoryAfterBound(raw?: string): number | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  const rel = /^(\d{1,4})([mhdw])$/i.exec(trimmed);
  if (rel) {
    const amount = Number.parseInt(rel[1]!, 10);
    const unit = rel[2]!.toLowerCase();
    const mult = unit === 'm' ? 60_000 : unit === 'h' ? 3_600_000 : unit === 'd' ? 86_400_000 : 604_800_000;
    return Date.now() - amount * mult;
  }
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) ? parsed : undefined;
}

export function normalizeNotificationLevel(rawLevel: unknown): 'all' | 'needs_me' | 'muted' | undefined {
  if (rawLevel === 'all' || rawLevel === 'needs_me' || rawLevel === 'muted') return rawLevel;
  if (rawLevel === null || rawLevel === undefined || rawLevel === '' || rawLevel === 'inherit') return undefined;
  throw new HostError('INVALID_FIELD', { field: 'notificationLevel' });
}

export function redactSecretTokens(raw: string): string {
  return redactInlineSecrets(raw, '[REDACTED]');
}

export function isInternalProactiveReflectionRun(run: Pick<Run, 'request'>): boolean {
  return (
    run.request.trigger === 'proactive' &&
    (run.request.origin?.kind === 'heartbeat_bootstrap' || run.request.origin?.kind === 'loop_capture')
  );
}

export function resolveBotRunSessionId(run: Pick<Run, 'request'>): string | undefined {
  if (typeof run.request.target.sessionId === 'string' && run.request.target.sessionId.trim()) {
    return run.request.target.sessionId.trim();
  }
  if (isInternalProactiveReflectionRun(run)) {
    const inputSessionId = run.request.input?.sessionId;
    if (typeof inputSessionId === 'string' && inputSessionId.trim()) return inputSessionId.trim();
    const originSessionId = run.request.origin?.sourceSessionId;
    if (typeof originSessionId === 'string' && originSessionId.trim()) return originSessionId.trim();
  }
  return undefined;
}

/**
 * Single source of truth for BOT `contextFingerprint` used by both turn preparation
 * (`run-lifecycle.ts`) and native in-place compaction (`auto-compaction.ts`).
 */
export function computeBotContextFingerprint(params: {
  readonly botId: string;
  readonly version: number;
  readonly historyEpoch: number;
  readonly sessionHistoryEpoch: number;
  readonly compactionId?: string;
  readonly planMode: boolean;
  readonly nonOwner?: boolean;
  readonly principalScope?: string;
}): string {
  const scope =
    typeof params.principalScope === 'string' &&
    params.principalScope.trim().length > 0 &&
    params.principalScope.trim() !== 'owner'
      ? params.principalScope.trim()
      : undefined;
  return digest({
    botId: params.botId,
    version: params.version,
    history: params.historyEpoch,
    sessionHistoryEpoch: params.sessionHistoryEpoch,
    compaction: params.compactionId,
    planMode: params.planMode,
    ...(params.nonOwner === true ? { nonOwner: true } : {}),
    ...(scope ? { principalScope: scope } : {}),
  });
}

/**
 * Formats cache-friendly runtime environment metadata (local date, weekday, IANA timezone, OS)
 * plus optional external IM channel framing for interactive BOT turns.
 */
export function formatRuntimeEnvironmentContext(run: Run, nowMs = Date.now(), frozenDateOverride?: string): string[] {
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  const dateObj = frozenDateOverride ? new Date(`${frozenDateOverride}T12:00:00Z`) : new Date(nowMs);
  let dateLabel = frozenDateOverride ?? dateObj.toISOString().slice(0, 10);
  let weekday = '';
  try {
    if (!frozenDateOverride) {
      const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone: tz,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      }).formatToParts(dateObj);
      const part = (kind: string) => parts.find((p) => p.type === kind)?.value ?? '';
      const built = `${part('year')}-${part('month')}-${part('day')}`;
      if (/^\d{4}-\d{2}-\d{2}$/.test(built)) dateLabel = built;
    }
    weekday = new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'long' }).format(dateObj);
  } catch {
    // Fall back to UTC ISO date when Intl timezone formatting is unavailable.
  }
  const osLabel = process.platform === 'darwin' ? 'macOS' : process.platform === 'win32' ? 'Windows' : 'Linux';
  const lines = [
    `Runtime context: Local date ${dateLabel}${weekday ? ` (${weekday})` : ''}, timezone ${tz}, OS ${osLabel}.`,
  ];
  if (run.request.origin?.kind === 'channel') {
    const provider =
      (typeof run.request.origin.platform === 'string' && run.request.origin.platform.trim()
        ? run.request.origin.platform.trim()
        : undefined) ??
      (typeof run.request.origin.provider === 'string' && run.request.origin.provider.trim()
        ? run.request.origin.provider.trim()
        : undefined) ??
      'external IM';
    const chatType = run.request.origin.chatType === 'group' ? 'group' : 'direct';
    lines.push(
      `Channel context: External IM channel (${provider}, ${chatType} chat). Keep replies concise and readable on mobile chat clients.`,
    );
  }
  return lines;
}
