import { createHash, type Hash } from 'node:crypto';

const DEFAULT_CONSECUTIVE_LIMIT = 4;
const DEFAULT_WINDOW_SIZE = 12;
const DEFAULT_WINDOW_DISTINCT_LIMIT = 2;
const DEFAULT_ROTATION_WINDOW_SIZE = 16;
const DEFAULT_ROTATION_DISTINCT_LIMIT = 4;
const STABLE_READ_WINDOW_SIZE = 128;
const STABLE_READ_DISTINCT_LIMIT = 32;
const STABLE_READ_MIN_REPEATS = 4;
const MAX_TRACKED_CALL_STARTS = 256;
const DEFAULT_PACED_INTERVAL_MS = 30_000;
const DEFAULT_FINAL_CONSECUTIVE_LIMIT = 30;
const DEFAULT_FINAL_STREAK_MS = 60 * 60_000;
const EVIDENCE_SIZE = 12;
const EVIDENCE_CAPTURE_LIMIT = 4_000;
const EVIDENCE_MAX_DEPTH = 6;
const EVIDENCE_MAX_ENTRIES = 50;
const DEFAULT_CONTRACT_CONSECUTIVE_LIMIT = 3;
const DEFAULT_CONTRACT_PROGRESS_LIMIT = 6;
const CONTRACT_ERROR_MAX_OUTPUT_LENGTH = 1_200;
const CONTRACT_SIGNATURE_MAX_CHARS = 180;
const MAX_TRACKED_CONTRACT_SIGNATURES = 32;

export type ToolContractErrorCategory =
  | 'missing_required_field'
  | 'invalid_pages'
  | 'stale_locator'
  | 'ambiguous_locator'
  | 'no_changes'
  | 'invalid_tool_arguments';

const CONTRACT_ERROR_MATCHERS: ReadonlyArray<{
  category: ToolContractErrorCategory;
  pattern: RegExp;
}> = [
  {
    category: 'missing_required_field',
    pattern: /required parameter[\s\S]{0,80}\bmissing\b|missing required parameter|INVALID_FIELD/i,
  },
  {
    category: 'invalid_pages',
    pattern:
      /\bpages?\b[\s\S]{0,80}\b(invalid|only applicable|not applicable|out of range|must)\b|\binvalid\b[\s\S]{0,40}\bpages?\b/i,
  },
  {
    category: 'stale_locator',
    pattern: /string to replace not found|old_string[\s\S]{0,60}not found|EDIT_TARGET_NOT_FOUND/i,
  },
  {
    category: 'ambiguous_locator',
    pattern: /found \d+ matches of the string/i,
  },
  {
    category: 'no_changes',
    pattern: /old_string and new_string are exactly the same|no changes to make/i,
  },
  {
    category: 'invalid_tool_arguments',
    pattern: /\b(MCP_INVALID_TOOL_INPUT|INVALID_TOOL_ARGUMENTS|INVALID_ARGS)\b/i,
  },
];

export function classifyToolContractError(output: string): ToolContractErrorCategory | null {
  if (output.length === 0 || output.length > CONTRACT_ERROR_MAX_OUTPUT_LENGTH) return null;
  for (const matcher of CONTRACT_ERROR_MATCHERS) {
    if (matcher.pattern.test(output)) return matcher.category;
  }
  return null;
}

/**
 * Extracts a deterministic signature for a contract validation error so `ToolLoopGuard`
 * can distinguish a model repeating or oscillating on the same broken field from a model
 * actively fixing distinct schema violations across consecutive turns.
 */
export function extractContractErrorSignature(output: string): string {
  const trimmed = output.trim();
  if (!trimmed) return 'empty';

  // Parse structured ToolErrorPayload JSON when available (e.g. Pi/Codex/ACP tool error responses).
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try {
      const parsed = JSON.parse(trimmed) as {
        field?: unknown;
        reason?: unknown;
        issues?: unknown;
        message?: unknown;
      };
      if (Array.isArray(parsed.issues) && parsed.issues.length > 0) {
        const paths = parsed.issues
          .map((item) =>
            item && typeof item === 'object' && typeof (item as { path?: unknown }).path === 'string'
              ? (item as { path: string }).path.toLowerCase()
              : '',
          )
          .filter(Boolean);
        if (paths.length > 0) {
          return `fields:${[...new Set(paths)].sort().join(',')}`.slice(0, CONTRACT_SIGNATURE_MAX_CHARS);
        }
      }
      if (typeof parsed.field === 'string' && parsed.field) {
        const reason = typeof parsed.reason === 'string' ? parsed.reason.trim().toLowerCase().replace(/\s+/g, ' ') : '';
        return `field:${parsed.field.toLowerCase()}|${reason}`.slice(0, CONTRACT_SIGNATURE_MAX_CHARS);
      }
    } catch {
      // Fall through to text-based extraction.
    }
  }

  // Extract any listed secondary invalid fields before stripping trailing allowed/received-keys hints.
  const fieldPaths = new Set<string>();
  const otherFieldsMatch = /Other invalid field\(s\):\s*([^.\n]+)/i.exec(trimmed);
  if (otherFieldsMatch?.[1]) {
    for (const part of otherFieldsMatch[1].split(',')) {
      const candidatePath = part.trim();
      if (candidatePath && /^[a-zA-Z0-9_$.[\]-]+$/.test(candidatePath)) {
        fieldPaths.add(candidatePath.toLowerCase());
      }
    }
  }
  const additionalMatch = /Additional (?:schema )?issues:\s*([^.\n]+)/i.exec(trimmed);
  if (additionalMatch?.[1]) {
    for (const part of additionalMatch[1].split(';')) {
      const colonIdx = part.indexOf(':');
      if (colonIdx > 0) {
        const candidatePath = part.slice(0, colonIdx).trim();
        if (candidatePath && /^[a-zA-Z0-9_$.[\]-]+$/.test(candidatePath)) {
          fieldPaths.add(candidatePath.toLowerCase());
        }
      }
    }
  }

  // Strip trailing allowed-keys / received-keys hints that remain constant across edits.
  const withoutKeyHints = trimmed
    .replace(
      /\s+(?:Allowed keys|Expected top-level keys|Received keys|Missing required field\(s\)|Other invalid field\(s\))[\s\S]*$/i,
      '',
    )
    .trim();

  const primaryAtMatch = /\b(?:at|for field|field)\s+"([^"]+)"(?::\s*([^.;\n]+))?/i.exec(withoutKeyHints);
  if (primaryAtMatch?.[1]) {
    fieldPaths.add(primaryAtMatch[1].toLowerCase());
  }
  if (fieldPaths.size > 1) {
    return `fields:${[...fieldPaths].sort().join(',')}`.slice(0, CONTRACT_SIGNATURE_MAX_CHARS);
  }
  if (primaryAtMatch?.[1]) {
    const reason = (primaryAtMatch[2] ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
    return `field:${primaryAtMatch[1].toLowerCase()}|${reason}`.slice(0, CONTRACT_SIGNATURE_MAX_CHARS);
  }
  const pathPrefixMatch = /^([a-zA-Z0-9_$.[\]-]+):\s*([^.;\n]+)/.exec(withoutKeyHints);
  if (pathPrefixMatch?.[1]) {
    const reason = (pathPrefixMatch[2] ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
    return `field:${pathPrefixMatch[1].toLowerCase()}|${reason}`.slice(0, CONTRACT_SIGNATURE_MAX_CHARS);
  }
  return withoutKeyHints.toLowerCase().replace(/\s+/g, ' ').slice(0, CONTRACT_SIGNATURE_MAX_CHARS);
}

const LOOP_GUARD_EXEMPT_TOOL_NAMES = new Set(['wait', 'sleep', 'write_stdin', 'get_bot_task', 'TaskOutput']);

function isPollingTool(name: string, input: unknown, isError: boolean): boolean {
  if (LOOP_GUARD_EXEMPT_TOOL_NAMES.has(name)) return true;
  if (!input || typeof input !== 'object') return false;
  const record = input as Record<string, unknown>;
  if (!isError && (name === 'run_shell' || name === 'exec' || name === 'Bash' || name === 'bash')) {
    const command = record.command ?? record.cmd;
    if (typeof command === 'string') {
      const logPath = String.raw`(?:[A-Za-z0-9_./:@%+=,-]+\.log|'[A-Za-z0-9_./ :@%+=,-]+\.log'|"[A-Za-z0-9_./ :@%+=,-]+\.log")`;
      const tailRe = new RegExp(
        String.raw`^(?:/usr/bin/|/bin/)?tail\s+(?:(?:-\d+|-n\s+\d+)\s+)?${logPath}(?:\s+${logPath})*\s*$`,
      );
      if (command.split(/;|&&/).every((part) => tailRe.test(part.trim()))) return true;
    }
  }
  if (name === 'subagent') {
    return record.action === 'status' || record.action === 'list';
  }
  return false;
}

interface PendingToolUse {
  name: string;
  input: unknown;
  readOnly: boolean;
  startedAt: number;
  callFingerprint?: string;
  burstRepeat?: boolean;
}

export interface ToolLoopEvidence {
  toolName: string;
  input: unknown;
  output: string;
  isError: boolean;
  startedAt: number;
  finishedAt: number;
}

export interface ToolLoopGuardOptions {
  consecutiveLimit?: number;
  windowSize?: number;
  windowDistinctLimit?: number;
  rotationWindowSize?: number;
  rotationDistinctLimit?: number;
  stableReadWindowSize?: number;
  stableReadDistinctLimit?: number;
  stableReadMinRepeats?: number;
  contractConsecutiveLimit?: number;
  contractProgressLimit?: number;
  pacedIntervalMs?: number;
  burstRepeatGapMs?: number;
  finalConsecutiveLimit?: number;
  finalStreakMs?: number;
  isReadOnlyTool?: (toolName: string, input: unknown) => boolean;
  now?: () => number;
}

export type ToolLoopReason = 'consecutive' | 'pingpong' | 'rotation' | 'contract';

export type ToolLoopGuardVerdict =
  | { kind: 'ok' }
  | {
      kind: 'hard';
      reason: ToolLoopReason;
      count: number;
      toolName: string;
      contractCategory?: ToolContractErrorCategory;
      repeatedInvalidArgs?: true;
      final: boolean;
    };

interface ContractStreakState {
  broadStreak: number;
  stalledStreak: number;
  seenCallFingerprints: Set<string>;
  seenErrorSignatures: Set<string>;
}

interface ActiveBatchContractEntry {
  readonly priorStalledStreak: number;
  readonly callFingerprints: Set<string>;
  readonly errorSignatures: Set<string>;
  hadStall: boolean;
}

/**
 * Tier-1 deterministic tool loop detector covering identical consecutive streaks,
 * ping-pong alternation, small-set rotations, long-window stable read spinning,
 * and repeated parameter contract failures.
 */
export class ToolLoopGuard {
  readonly consecutiveLimit: number;
  readonly windowSize: number;
  readonly windowDistinctLimit: number;
  readonly rotationWindowSize: number;
  readonly rotationDistinctLimit: number;
  readonly stableReadWindowSize: number;
  readonly stableReadDistinctLimit: number;
  readonly stableReadMinRepeats: number;
  readonly contractConsecutiveLimit: number;
  readonly contractProgressLimit: number;
  readonly pacedIntervalMs: number;
  readonly burstRepeatGapMs: number | undefined;
  readonly finalConsecutiveLimit: number;
  readonly finalStreakMs: number;
  private readonly isReadOnlyTool: (toolName: string, input: unknown) => boolean;
  private readonly now: () => number;

  private pendingToolUses = new Map<string, PendingToolUse>();
  private lastResultObservedValue = false;
  private lastResultCallFingerprintValue: string | null = null;
  private lastSuspectPatternValue: ReadonlySet<string> = new Set();

  private lastOrdinaryStartedAt: number | null = null;
  private lastOrdinaryFinishedAt: number | null = null;
  private evidence: ToolLoopEvidence[] = [];
  private suspicionGraceResults = 0;

  private lastFullFingerprint: string | null = null;
  private consecutiveStreak = 0;
  private unpacedStreakResults = 0;
  private streakResults = 0;
  private streakStartedAt = 0;

  private callWindow: string[] = [];
  private stableReadWindow: string[] = [];
  private lastStartByCall = new Map<string, number>();

  private lastContractKey: string | null = null;
  private singleContractStreak: ContractStreakState | null = null;

  private activeContractBatchId: string | null = null;
  private activeContractKeys = new Set<string>();
  private activeBatchContractData = new Map<string, ActiveBatchContractEntry>();
  private contractStreaksByKey = new Map<string, ContractStreakState>();

  constructor(options: ToolLoopGuardOptions = {}) {
    this.consecutiveLimit = options.consecutiveLimit ?? DEFAULT_CONSECUTIVE_LIMIT;
    this.windowSize = options.windowSize ?? DEFAULT_WINDOW_SIZE;
    this.windowDistinctLimit = options.windowDistinctLimit ?? DEFAULT_WINDOW_DISTINCT_LIMIT;
    this.rotationWindowSize = options.rotationWindowSize ?? DEFAULT_ROTATION_WINDOW_SIZE;
    this.rotationDistinctLimit = options.rotationDistinctLimit ?? DEFAULT_ROTATION_DISTINCT_LIMIT;
    this.stableReadWindowSize = options.stableReadWindowSize ?? STABLE_READ_WINDOW_SIZE;
    this.stableReadDistinctLimit = options.stableReadDistinctLimit ?? STABLE_READ_DISTINCT_LIMIT;
    this.stableReadMinRepeats = options.stableReadMinRepeats ?? STABLE_READ_MIN_REPEATS;
    this.contractConsecutiveLimit = options.contractConsecutiveLimit ?? DEFAULT_CONTRACT_CONSECUTIVE_LIMIT;
    this.contractProgressLimit =
      options.contractProgressLimit ??
      (Number.isFinite(this.contractConsecutiveLimit)
        ? Math.max(this.contractConsecutiveLimit * 2, DEFAULT_CONTRACT_PROGRESS_LIMIT)
        : Number.POSITIVE_INFINITY);
    this.pacedIntervalMs = options.pacedIntervalMs ?? DEFAULT_PACED_INTERVAL_MS;
    this.burstRepeatGapMs = options.burstRepeatGapMs;
    this.finalConsecutiveLimit = options.finalConsecutiveLimit ?? DEFAULT_FINAL_CONSECUTIVE_LIMIT;
    this.finalStreakMs = options.finalStreakMs ?? DEFAULT_FINAL_STREAK_MS;
    this.isReadOnlyTool = options.isReadOnlyTool ?? (() => false);
    this.now = options.now ?? Date.now;
  }

  onToolUse(toolUseId: string, toolName: unknown, input: unknown): void {
    if (toolUseId.length === 0) return;
    if (typeof toolName !== 'string' || toolName.length === 0) return;
    const previous = this.pendingToolUses.get(toolUseId);
    const startedAt = previous?.startedAt ?? this.now();
    const pending: PendingToolUse = {
      name: toolName,
      input,
      readOnly: this.isReadOnlyTool(toolName, input),
      startedAt,
    };
    if (this.burstRepeatGapMs !== undefined) {
      const callFingerprint = fingerprintToolCall(toolName, input, null);
      if (previous?.callFingerprint === callFingerprint) {
        pending.burstRepeat = previous.burstRepeat;
      } else {
        if (
          previous?.callFingerprint !== undefined &&
          this.lastStartByCall.get(previous.callFingerprint) === startedAt
        ) {
          this.lastStartByCall.delete(previous.callFingerprint);
        }
        pending.burstRepeat = this.noteCallStart(callFingerprint, startedAt);
      }
      pending.callFingerprint = callFingerprint;
    }
    this.pendingToolUses.set(toolUseId, pending);
  }

  get lastResultObserved(): boolean {
    return this.lastResultObservedValue;
  }

  get lastResultCallFingerprint(): string | null {
    return this.lastResultCallFingerprintValue;
  }

  hasPendingCallOutside(pattern: ReadonlySet<string>): boolean {
    for (const call of this.pendingToolUses.values()) {
      if (isPollingTool(call.name, call.input, false)) continue;
      if (!pattern.has(fingerprintToolCall(call.name, call.input, null))) return true;
    }
    return false;
  }

  get lastSuspectPattern(): ReadonlySet<string> {
    return this.lastSuspectPatternValue;
  }

  recentEvidence(): readonly ToolLoopEvidence[] {
    return [...this.evidence];
  }

  acceptCurrentPattern(graceResults: number): void {
    this.suspicionGraceResults = Math.max(this.suspicionGraceResults, graceResults);
  }

  onToolResult(
    toolUseId: string,
    output: string | null,
    isError = false,
    toolResultBatchId?: string,
  ): ToolLoopGuardVerdict {
    const toolUse = this.pendingToolUses.get(toolUseId);
    this.pendingToolUses.delete(toolUseId);
    this.lastResultObservedValue = false;
    this.lastResultCallFingerprintValue = null;
    if (!toolUse) return { kind: 'ok' };
    if (isPollingTool(toolUse.name, toolUse.input, isError)) return { kind: 'ok' };
    this.lastResultObservedValue = true;

    const finishedAt = this.now();
    const paced =
      (this.lastOrdinaryStartedAt !== null && toolUse.startedAt - this.lastOrdinaryStartedAt >= this.pacedIntervalMs) ||
      (this.lastOrdinaryFinishedAt !== null && finishedAt - this.lastOrdinaryFinishedAt >= this.pacedIntervalMs);
    this.lastOrdinaryStartedAt = Math.max(this.lastOrdinaryStartedAt ?? toolUse.startedAt, toolUse.startedAt);
    this.lastOrdinaryFinishedAt = finishedAt;
    this.recordEvidence(toolUse, output ?? '[Tool output omitted; contents unknown]', isError);

    const fullFingerprint = output === null ? null : fingerprintToolCall(toolUse.name, toolUse.input, output);
    if (output === null) {
      this.lastFullFingerprint = null;
      this.consecutiveStreak = 0;
      this.unpacedStreakResults = 0;
      this.streakResults = 0;
      this.streakStartedAt = 0;
      this.stableReadWindow = [];
    }
    const callFingerprint = toolUse.callFingerprint ?? fingerprintToolCall(toolUse.name, toolUse.input, null);
    this.lastResultCallFingerprintValue = callFingerprint;
    const burstRepeat = toolUse.burstRepeat === true;
    const inGrace = this.suspicionGraceResults > 0;
    if (inGrace && !burstRepeat) this.suspicionGraceResults -= 1;

    if (paced) {
      if (!toolUse.readOnly) this.stableReadWindow = [];
      if (fullFingerprint !== null) this.observeStreak(fullFingerprint, false, false);
      return this.finalVerdict(toolUse.name);
    }
    if (burstRepeat) {
      this.lastResultObservedValue = false;
      if (!toolUse.readOnly) this.stableReadWindow = [];
      if (fullFingerprint === null || fullFingerprint !== this.lastFullFingerprint) return { kind: 'ok' };
      this.observeStreak(fullFingerprint, false, true);
      return this.finalVerdict(toolUse.name);
    }

    const suspect = (verdict: ToolLoopGuardVerdict, pattern: Iterable<string>): ToolLoopGuardVerdict => {
      if (inGrace) return { kind: 'ok' };
      this.lastSuspectPatternValue = new Set(pattern);
      return verdict;
    };

    const contractCategory = isError && output !== null ? classifyToolContractError(output) : null;
    let sameBatchContractDuplicate = false;
    if (toolResultBatchId !== undefined) {
      this.beginContractBatch(toolResultBatchId);
      if (contractCategory !== null && output !== null) {
        const contractKey = `${toolUse.name}\n${contractCategory}`;
        const errorSignature = extractContractErrorSignature(output);
        let streak = this.contractStreaksByKey.get(contractKey);
        if (!this.activeContractKeys.has(contractKey)) {
          this.activeContractKeys.add(contractKey);
          const isNewStreak = !streak;
          if (!streak) {
            streak = {
              broadStreak: 0,
              stalledStreak: 0,
              seenCallFingerprints: new Set(),
              seenErrorSignatures: new Set(),
            };
            this.contractStreaksByKey.set(contractKey, streak);
          }
          const priorStalled = streak.stalledStreak;
          const isStalled =
            !isNewStreak &&
            (streak.seenCallFingerprints.has(callFingerprint) || streak.seenErrorSignatures.has(errorSignature));
          streak.broadStreak += 1;
          streak.stalledStreak = isNewStreak ? 1 : isStalled ? priorStalled + 1 : 1;
          this.activeBatchContractData.set(contractKey, {
            priorStalledStreak: priorStalled,
            callFingerprints: new Set([callFingerprint]),
            errorSignatures: new Set([errorSignature]),
            hadStall: isStalled,
          });
        } else if (streak) {
          sameBatchContractDuplicate = true;
          const batchEntry = this.activeBatchContractData.get(contractKey);
          if (batchEntry) {
            if (batchEntry.callFingerprints.size < MAX_TRACKED_CONTRACT_SIGNATURES) {
              batchEntry.callFingerprints.add(callFingerprint);
            }
            if (batchEntry.errorSignatures.size < MAX_TRACKED_CONTRACT_SIGNATURES) {
              batchEntry.errorSignatures.add(errorSignature);
            }
            if (
              !batchEntry.hadStall &&
              streak.broadStreak > 1 &&
              (streak.seenCallFingerprints.has(callFingerprint) || streak.seenErrorSignatures.has(errorSignature))
            ) {
              batchEntry.hadStall = true;
              streak.stalledStreak = batchEntry.priorStalledStreak + 1;
            }
          }
        }
        const activeStreak = this.contractStreaksByKey.get(contractKey);
        if (activeStreak) {
          const tripCount =
            activeStreak.stalledStreak >= this.contractConsecutiveLimit
              ? activeStreak.stalledStreak
              : activeStreak.broadStreak >= this.contractProgressLimit
                ? activeStreak.broadStreak
                : 0;
          if (tripCount > 0) {
            return suspect(
              {
                kind: 'hard',
                reason: 'contract',
                count: tripCount,
                toolName: toolUse.name,
                contractCategory,
                ...(contractCategory === 'invalid_tool_arguments' ? { repeatedInvalidArgs: true as const } : {}),
                final: false,
              },
              [callFingerprint],
            );
          }
        }
      }
    } else {
      this.resetContractBatchState();
      if (contractCategory !== null && output !== null) {
        const contractKey = `${toolUse.name}\n${contractCategory}`;
        const errorSignature = extractContractErrorSignature(output);
        if (contractKey !== this.lastContractKey || !this.singleContractStreak) {
          this.lastContractKey = contractKey;
          this.singleContractStreak = {
            broadStreak: 1,
            stalledStreak: 1,
            seenCallFingerprints: new Set([callFingerprint]),
            seenErrorSignatures: new Set([errorSignature]),
          };
        } else {
          const state = this.singleContractStreak;
          const isStalled =
            state.seenCallFingerprints.has(callFingerprint) || state.seenErrorSignatures.has(errorSignature);
          state.broadStreak += 1;
          state.stalledStreak = isStalled ? state.stalledStreak + 1 : 1;
          if (state.seenCallFingerprints.size < MAX_TRACKED_CONTRACT_SIGNATURES) {
            state.seenCallFingerprints.add(callFingerprint);
          }
          if (state.seenErrorSignatures.size < MAX_TRACKED_CONTRACT_SIGNATURES) {
            state.seenErrorSignatures.add(errorSignature);
          }
        }
        const tripCount =
          this.singleContractStreak.stalledStreak >= this.contractConsecutiveLimit
            ? this.singleContractStreak.stalledStreak
            : this.singleContractStreak.broadStreak >= this.contractProgressLimit
              ? this.singleContractStreak.broadStreak
              : 0;
        if (tripCount > 0) {
          return suspect(
            {
              kind: 'hard',
              reason: 'contract',
              count: tripCount,
              toolName: toolUse.name,
              contractCategory,
              ...(contractCategory === 'invalid_tool_arguments' ? { repeatedInvalidArgs: true as const } : {}),
              final: false,
            },
            [callFingerprint],
          );
        }
      } else {
        this.lastContractKey = null;
        this.singleContractStreak = null;
      }
    }

    if (fullFingerprint !== null && toolUse.readOnly) {
      this.stableReadWindow.push(fullFingerprint);
      if (this.stableReadWindow.length > this.stableReadWindowSize) this.stableReadWindow.shift();
      if (this.stableReadWindow.length === this.stableReadWindowSize) {
        const counts = new Map<string, number>();
        for (const fp of this.stableReadWindow) {
          counts.set(fp, (counts.get(fp) ?? 0) + 1);
        }
        const repeated = [...counts.values()].reduce(
          (sum, count) => sum + (count >= this.stableReadMinRepeats ? count : 0),
          0,
        );
        if (counts.size <= this.stableReadDistinctLimit && repeated >= Math.ceil(this.stableReadWindowSize * 0.9)) {
          return {
            kind: 'hard',
            reason: 'rotation',
            count: this.stableReadWindowSize,
            toolName: toolUse.name,
            final: true,
          };
        }
      }
    } else {
      this.stableReadWindow = [];
    }

    if (fullFingerprint !== null) this.observeStreak(fullFingerprint, !sameBatchContractDuplicate, true);
    const final = this.finalVerdict(toolUse.name);
    if (final.kind === 'hard') return final;

    if (sameBatchContractDuplicate) {
      return { kind: 'ok' };
    }

    if (this.consecutiveStreak >= this.consecutiveLimit) {
      const repeatedInvalidArgs =
        !inGrace &&
        isError &&
        output !== null &&
        classifyToolContractError(output) === 'invalid_tool_arguments' &&
        this.consecutiveLimit <= this.evidence.length &&
        this.evidence.slice(-this.consecutiveLimit).every((call) => call.isError);
      return suspect(
        {
          ...(repeatedInvalidArgs ? { repeatedInvalidArgs: true as const } : {}),
          kind: 'hard',
          reason: 'consecutive',
          count: this.consecutiveStreak,
          toolName: toolUse.name,
          final: false,
        },
        [callFingerprint],
      );
    }

    this.callWindow.push(callFingerprint);
    const bufferSize = Math.max(this.windowSize, this.rotationWindowSize);
    if (this.callWindow.length > bufferSize) this.callWindow.shift();

    if (this.callWindow.length >= this.windowSize) {
      const recent = this.callWindow.slice(-this.windowSize);
      const distinct = new Set(recent).size;
      if (distinct <= this.windowDistinctLimit) {
        return suspect(
          {
            kind: 'hard',
            reason: 'pingpong',
            count: recent.length,
            toolName: toolUse.name,
            final: false,
          },
          recent,
        );
      }
    }

    if (this.callWindow.length >= this.rotationWindowSize) {
      const recent = this.callWindow.slice(-this.rotationWindowSize);
      const distinct = new Set(recent).size;
      if (distinct <= this.rotationDistinctLimit) {
        return suspect(
          {
            kind: 'hard',
            reason: 'rotation',
            count: recent.length,
            toolName: toolUse.name,
            final: false,
          },
          recent,
        );
      }
    }

    return { kind: 'ok' };
  }

  resetTurn(): void {
    this.pendingToolUses.clear();
    this.lastFullFingerprint = null;
    this.consecutiveStreak = 0;
    this.unpacedStreakResults = 0;
    this.streakResults = 0;
    this.streakStartedAt = 0;
    this.lastOrdinaryStartedAt = null;
    this.lastOrdinaryFinishedAt = null;
    this.evidence = [];
    this.suspicionGraceResults = 0;
    this.callWindow = [];
    this.stableReadWindow = [];
    this.lastStartByCall.clear();
    this.lastContractKey = null;
    this.singleContractStreak = null;
    this.resetContractBatchState();
  }

  private noteCallStart(callFingerprint: string, startedAt: number): boolean {
    const previous = this.lastStartByCall.get(callFingerprint);
    this.lastStartByCall.delete(callFingerprint);
    this.lastStartByCall.set(callFingerprint, previous === undefined ? startedAt : Math.max(previous, startedAt));
    if (this.lastStartByCall.size > MAX_TRACKED_CALL_STARTS) {
      const oldest = this.lastStartByCall.keys().next().value;
      if (oldest !== undefined) this.lastStartByCall.delete(oldest);
    }
    return (
      this.burstRepeatGapMs !== undefined && previous !== undefined && startedAt - previous < this.burstRepeatGapMs
    );
  }

  private observeStreak(fingerprint: string, counted: boolean, unpaced = true): void {
    if (fingerprint === this.lastFullFingerprint) {
      if (counted) this.consecutiveStreak += 1;
      if (unpaced) this.unpacedStreakResults += 1;
      this.streakResults += 1;
      return;
    }
    this.lastFullFingerprint = fingerprint;
    this.consecutiveStreak = counted ? 1 : 0;
    this.unpacedStreakResults = unpaced ? 1 : 0;
    this.streakResults = 1;
    this.streakStartedAt = this.now();
  }

  private finalVerdict(toolName: string): ToolLoopGuardVerdict {
    if (this.consecutiveStreak >= this.finalConsecutiveLimit) {
      return { kind: 'hard', reason: 'consecutive', count: this.consecutiveStreak, toolName, final: true };
    }
    if (this.unpacedStreakResults >= this.finalConsecutiveLimit) {
      return { kind: 'hard', reason: 'consecutive', count: this.unpacedStreakResults, toolName, final: true };
    }
    if (this.streakResults >= this.consecutiveLimit && this.now() - this.streakStartedAt >= this.finalStreakMs) {
      return { kind: 'hard', reason: 'consecutive', count: this.streakResults, toolName, final: true };
    }
    return { kind: 'ok' };
  }

  private recordEvidence(toolUse: PendingToolUse, output: string, isError: boolean): void {
    this.evidence.push({
      toolName: toolUse.name,
      input: captureEvidenceValue(toolUse.input, 0),
      output: captureEvidence(output),
      isError,
      startedAt: toolUse.startedAt,
      finishedAt: this.now(),
    });
    if (this.evidence.length > EVIDENCE_SIZE) this.evidence.shift();
  }

  private beginContractBatch(batchId: string): void {
    if (this.activeContractBatchId === batchId) return;
    this.lastContractKey = null;
    this.singleContractStreak = null;
    for (const [key, streak] of this.contractStreaksByKey.entries()) {
      if (!this.activeContractKeys.has(key)) {
        this.contractStreaksByKey.delete(key);
        continue;
      }
      const batchEntry = this.activeBatchContractData.get(key);
      if (batchEntry) {
        for (const fp of batchEntry.callFingerprints) {
          if (streak.seenCallFingerprints.size < MAX_TRACKED_CONTRACT_SIGNATURES) {
            streak.seenCallFingerprints.add(fp);
          }
        }
        for (const sig of batchEntry.errorSignatures) {
          if (streak.seenErrorSignatures.size < MAX_TRACKED_CONTRACT_SIGNATURES) {
            streak.seenErrorSignatures.add(sig);
          }
        }
      }
    }
    this.activeContractKeys = new Set<string>();
    this.activeBatchContractData = new Map<string, ActiveBatchContractEntry>();
    this.activeContractBatchId = batchId;
  }

  private resetContractBatchState(): void {
    this.activeContractBatchId = null;
    this.activeContractKeys = new Set<string>();
    this.activeBatchContractData = new Map<string, ActiveBatchContractEntry>();
    this.contractStreaksByKey = new Map<string, ContractStreakState>();
  }
}

function captureEvidenceValue(value: unknown, depth: number): unknown {
  if (typeof value === 'string') return captureEvidence(value);
  if (value === null || typeof value !== 'object') return value;
  if (depth >= EVIDENCE_MAX_DEPTH) return '[nested]';
  if (Array.isArray(value)) {
    return value.slice(0, EVIDENCE_MAX_ENTRIES).map((item) => captureEvidenceValue(item, depth + 1));
  }
  const copy: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value).slice(0, EVIDENCE_MAX_ENTRIES)) {
    copy[key] = captureEvidenceValue(item, depth + 1);
  }
  return copy;
}

const TRAILING_TOKEN_FRAGMENT_RE = /[A-Za-z0-9_\-+/=.:@%~]+$/;

export function captureEvidence(text: string): string {
  if (text.length <= EVIDENCE_CAPTURE_LIMIT) return text;
  const cut = text.slice(0, EVIDENCE_CAPTURE_LIMIT);
  const lastNewline = cut.lastIndexOf('\n');
  let kept = lastNewline >= 0 ? cut.slice(0, lastNewline + 1) : cut.replace(TRAILING_TOKEN_FRAGMENT_RE, '');
  if (lastNewline < 0) {
    for (const quote of ['"', "'"]) {
      if ((kept.split(quote).length - 1) % 2 === 1) kept = kept.slice(0, kept.lastIndexOf(quote));
    }
  }
  return `${kept}…(+${text.length - kept.length} chars)`;
}

export function fingerprintToolCall(toolName: string, input: unknown, output: string | null): string {
  const hash = createHash('sha256');
  hash.update('tool:');
  hash.update(toolName);
  hash.update('\ninput:');
  writeStableValue(hash, input, new WeakSet<object>());
  if (output !== null) {
    hash.update('\noutput:');
    hash.update(output);
  }
  return hash.digest('hex');
}

function writeStableValue(hash: Hash, value: unknown, seen: WeakSet<object>): void {
  if (value === null) {
    hash.update('null');
    return;
  }
  const t = typeof value;
  if (t === 'string') {
    hash.update(JSON.stringify(value));
    return;
  }
  if (t === 'number' || t === 'boolean') {
    hash.update(String(value));
    return;
  }
  if (t === 'undefined') {
    hash.update('undefined');
    return;
  }
  if (t === 'bigint') {
    hash.update(`bigint:${String(value)}`);
    return;
  }
  if (t === 'symbol' || t === 'function') {
    hash.update(t);
    return;
  }
  const obj = value as object;
  if (seen.has(obj)) {
    hash.update('"[Circular]"');
    return;
  }
  seen.add(obj);
  if (Array.isArray(value)) {
    hash.update('[');
    for (let i = 0; i < value.length; i += 1) {
      if (i > 0) hash.update(',');
      writeStableValue(hash, value[i], seen);
    }
    hash.update(']');
    seen.delete(obj);
    return;
  }
  const rec = value as Record<string, unknown>;
  const keys = Object.keys(rec).sort();
  hash.update('{');
  keys.forEach((key, index) => {
    if (index > 0) hash.update(',');
    hash.update(JSON.stringify(key));
    hash.update(':');
    writeStableValue(hash, rec[key], seen);
  });
  hash.update('}');
  seen.delete(obj);
}
