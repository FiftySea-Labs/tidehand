import { existsSync, realpathSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { HostError, type Data, type SystemSegments } from '../../shared/host';
import { isWorkspaceInstructionsReadByCli } from '../context/workspace-instructions-snapshot';
import { redactText } from '../diagnostics/redact';
import { readBoundedUtf8File } from '../platform/safe-fs';
import type { ToolExecutionProfile } from './execution-profile';
import {
  isClaudeCompactionThrashingMessage,
  isContentFilteredErrorMessage,
  isContextOverflowErrorMessage,
  isRefusedSessionMessage,
  RunError,
  str,
} from './types';

export const MAX_CLAUDE_POST_COMPACT_CONTEXT_CHARS = 2_600;
const MAX_FRESH_WORKSPACE_INSTRUCTIONS_CHARS = 32_000;
const MAX_RETIRED_CLAUDE_SESSIONS = 256;
const SAFE_CLAUDE_SESSION_ID_RE = /^[A-Za-z0-9._-]{1,128}$/u;

/**
 * PostToolUse guard note for Claude Code's native `Skill` tool so stale
 * pre-compaction cached copies (`"(Reload of ..."`) trigger a fresh read.
 */
export const CLAUDE_POST_COMPACT_SKILL_RELOAD_NOTE =
  'TideHand runtime note (not a user message): If the Skill tool output starts with "(Reload of", it is a cached copy saved before context compaction and the skill file may have changed. Call the Skill tool (or TideHand read_skill) one more time now to read the current file and follow the fresh instructions. Do not mention this note.';

/**
 * Re-reads workspace instruction files (`AGENTS.md`, `CLAUDE.md`, `PROJECT.md`) directly
 * from disk during mid-turn compaction. Skips `CLAUDE.md` (and symlinks resolving to it)
 * when Claude CLI already loads it natively in the workspace directory.
 */
export function readFreshClaudeWorkspaceInstructions(params: {
  workspacePath?: string;
  nativeWorkspaceEnabled?: boolean;
}): { fileName: string; content: string; realPath: string } | undefined {
  const rawWorkspace = params.workspacePath?.trim();
  if (!rawWorkspace) return undefined;
  let root: string;
  try {
    root = realpathSync(rawWorkspace);
  } catch {
    // Workspace directory is unavailable or inaccessible.
    return undefined;
  }
  const nativeWorkspaceEnabled = params.nativeWorkspaceEnabled === true;
  for (const fileName of ['AGENTS.md', 'CLAUDE.md', 'PROJECT.md'] as const) {
    const candidate = join(root, fileName);
    if (!existsSync(candidate)) continue;
    try {
      const realPath = realpathSync(candidate);
      if (
        isWorkspaceInstructionsReadByCli({
          runtimeKind: 'claude',
          nativeWorkspaceEnabled,
          workspacePath: root,
          docFileName: fileName,
          docRealPath: realPath,
        })
      ) {
        continue;
      }
      const content = readBoundedUtf8File(candidate, root, MAX_FRESH_WORKSPACE_INSTRUCTIONS_CHARS).text.trim();
      if (content) {
        return { fileName, content, realPath };
      }
    } catch {
      // Unreadable instruction candidate; continue checking fallback filenames.
    }
  }
  return undefined;
}

/**
 * Builds a concise post-compaction anchor injected via Claude Code's `SessionStart` (`compact`)
 * hook so mid-turn compaction preserves active workspace policy/instructions and reply language.
 */
export function buildClaudePostCompactContext(params: {
  systemPrompt?: string;
  systemSegments?: SystemSegments;
  executionProfile?: ToolExecutionProfile;
  freshWorkspaceDoc?: { fileName: string; content: string };
}): string | undefined {
  const { systemPrompt, systemSegments, executionProfile, freshWorkspaceDoc } = params;
  const hasSystem =
    Boolean(freshWorkspaceDoc?.content.trim()) ||
    Boolean(systemPrompt?.trim()) ||
    Boolean(
      systemSegments &&
        (systemSegments.stable.length > 0 || systemSegments.context.length > 0 || systemSegments.volatile.length > 0),
    );
  if (!hasSystem) return undefined;

  const lines: string[] = [
    'Post-compaction reminder: stay aligned with the active TideHand session rules.',
    '- Reply in the same language the user is using unless they ask otherwise.',
    '- Active Skill files may have been updated since earlier turns; call read_skill (or re-invoke Skill if it returns "(Reload of ...") before relying on previously loaded Skill text.',
  ];

  if (executionProfile) {
    if (executionProfile.planMode) {
      lines.push('- Plan Mode is active (read-only): do not modify files or execute mutating shell commands.');
    } else if (executionProfile.workspacePath && executionProfile.mode !== 'host_controlled_strict') {
      lines.push(
        `- Active workspace: ${executionProfile.workspacePath} (permission policy: ${executionProfile.permissionPolicy}). Follow workspace boundaries and TideHand host tool policies.`,
      );
    }
  }

  const allBlocks = systemSegments
    ? [...systemSegments.stable, ...systemSegments.context, ...systemSegments.volatile]
    : [];
  const planBlocks = allBlocks
    .filter((block) => block.source === 'plan_mode')
    .map((block) => block.content.trim())
    .filter(Boolean);
  const workspaceInstructions = freshWorkspaceDoc?.content.trim()
    ? [...planBlocks, `Workspace instructions (${freshWorkspaceDoc.fileName}):\n${freshWorkspaceDoc.content.trim()}`]
    : allBlocks
        .filter((block) => block.source === 'workspace_instructions' || block.source === 'plan_mode')
        .map((block) => block.content.trim())
        .filter(Boolean);

  if (workspaceInstructions.length > 0) {
    const joined = workspaceInstructions.join('\n\n');
    const budget = Math.max(256, MAX_CLAUDE_POST_COMPACT_CONTEXT_CHARS - lines.join('\n').length - 48);
    const clipped = joined.length > budget ? `${joined.slice(0, budget)}…` : joined;
    lines.push(`Active workspace instructions:\n${clipped}`);
  } else if (systemPrompt?.trim()) {
    const trimmed = systemPrompt.trim();
    const budget = Math.max(256, MAX_CLAUDE_POST_COMPACT_CONTEXT_CHARS - lines.join('\n').length - 48);
    const clipped = trimmed.length > budget ? `${trimmed.slice(0, budget)}…` : trimmed;
    lines.push(`Active session instructions:\n${clipped}`);
  }

  return lines.join('\n').slice(0, MAX_CLAUDE_POST_COMPACT_CONTEXT_CHARS);
}

/**
 * Creates an on-demand callback for `SessionStart(compact)` that freshly re-reads
 * on-disk workspace instructions (`AGENTS.md`, `PROJECT.md`, or non-native `CLAUDE.md`)
 * at compaction time before falling back to the turn-start `fallbackContext`.
 */
export function createClaudeCompactContextResolver(params: {
  systemPrompt?: string;
  systemSegments?: SystemSegments;
  executionProfile?: ToolExecutionProfile;
  nativeToolsEnabled?: boolean;
  fallbackContext?: string;
}): () => string | undefined {
  return () => {
    const freshWorkspaceDoc = readFreshClaudeWorkspaceInstructions({
      workspacePath: params.executionProfile?.workspacePath,
      nativeWorkspaceEnabled: Boolean(params.nativeToolsEnabled && params.executionProfile?.workspacePath),
    });
    if (freshWorkspaceDoc) {
      return buildClaudePostCompactContext({
        systemPrompt: params.systemPrompt,
        systemSegments: params.systemSegments,
        executionProfile: params.executionProfile,
        freshWorkspaceDoc,
      });
    }
    return params.fallbackContext;
  };
}

interface RetiredClaudeSessionEntry {
  retiredAt: number;
  executedToolSteps: number;
  toolNames: string[];
  recoveryNote: string | undefined;
}

const retiredClaudeSessions = new Map<string, RetiredClaudeSessionEntry>();

export function buildPostToolRefusalRecoveryNote(params: {
  executedToolSteps: number;
  toolNames?: readonly string[];
}): string {
  const uniqueNames = [...new Set((params.toolNames ?? []).map((n) => n.trim()).filter(Boolean))].slice(0, 8);
  const toolsSummary = uniqueNames.length > 0 ? ` (${uniqueNames.join(', ')})` : '';
  return (
    `[Session recovery note — one-shot runtime notice] The previous turn in this conversation executed ` +
    `${params.executedToolSteps} tool step(s)${toolsSummary} before terminating with a model safety refusal, ` +
    `so the prior native CLI session handle was retired. Prior tool side effects from that refused turn may ` +
    `still exist on disk; inspect workspace state before repeating file writes or commands.`
  );
}

/**
 * Retires a native Claude session handle poisoned by a post-tool safety refusal (`stop_reason === 'refusal'`)
 * and records a one-shot recovery note warning the next turn that tool side effects from the refused turn
 * may already exist on disk. Also quarantine-renames the on-disk `.jsonl` transcript when reachable.
 */
export function retirePoisonedClaudeSession(params: {
  sessionHandle: string | undefined;
  executedToolSteps: number;
  toolNames?: readonly string[];
  configDir?: string;
  cwd?: string;
}): { retired: boolean; recoveryNote?: string } {
  const handle = params.sessionHandle?.trim();
  if (!handle || params.executedToolSteps <= 0) {
    return { retired: false };
  }
  const recoveryNote = buildPostToolRefusalRecoveryNote({
    executedToolSteps: params.executedToolSteps,
    toolNames: params.toolNames,
  });
  if (retiredClaudeSessions.has(handle)) {
    retiredClaudeSessions.delete(handle);
  } else if (retiredClaudeSessions.size >= MAX_RETIRED_CLAUDE_SESSIONS) {
    const oldest = retiredClaudeSessions.keys().next().value;
    if (oldest) retiredClaudeSessions.delete(oldest);
  }
  retiredClaudeSessions.set(handle, {
    retiredAt: Date.now(),
    executedToolSteps: params.executedToolSteps,
    toolNames: [...(params.toolNames ?? [])],
    recoveryNote,
  });

  if (params.configDir && params.cwd && SAFE_CLAUDE_SESSION_ID_RE.test(handle) && !handle.includes('..')) {
    try {
      const encodedCwd = params.cwd.replace(/[^A-Za-z0-9-]/gu, '-');
      const jsonlPath = join(params.configDir, 'projects', encodedCwd, `${handle}.jsonl`);
      if (existsSync(jsonlPath)) {
        renameSync(jsonlPath, `${jsonlPath}.retired`);
      }
    } catch {
      // Best-effort transcript quarantine; in-memory retirement map still blocks resume.
    }
  }

  return { retired: true, recoveryNote };
}

export function isClaudeSessionRetired(sessionHandle: string | undefined): boolean {
  const handle = sessionHandle?.trim();
  return Boolean(handle && retiredClaudeSessions.has(handle));
}

/**
 * Checks whether `sessionHandle` was retired after a post-tool refusal and atomically
 * consumes its one-shot recovery note while keeping the handle permanently retired.
 */
export function consumeClaudeSessionRecovery(sessionHandle: string | undefined): {
  retired: boolean;
  recoveryNote?: string;
} {
  const handle = sessionHandle?.trim();
  if (!handle) return { retired: false };
  const entry = retiredClaudeSessions.get(handle);
  if (!entry) return { retired: false };
  const note = entry.recoveryNote;
  entry.recoveryNote = undefined;
  return { retired: true, ...(note ? { recoveryNote: note } : {}) };
}

export function clearRetiredClaudeSessionsForTest(): void {
  retiredClaudeSessions.clear();
}

/**
 * Classifies a failed Claude `completed`, `failed`, or `ended` notification into
 * a typed `RunError` or `HostError`, retiring any poisoned session handle when
 * `MODEL_CONTENT_FILTERED` occurs after one or more executed tool steps.
 */
export function classifyClaudeFailureOutcome(params: {
  eventKind: 'completed' | 'failed' | 'ended';
  event: Data;
  sessionHandle?: string;
  executedToolSteps: number;
  executedToolNames: readonly string[];
  configDir?: string;
  cwd?: string;
  onOutputLimit?: (outputLimit?: { outputTokens: number }) => void;
  resolvedOutputTokens?: number;
}): Error {
  const { eventKind, event } = params;
  const retireIfPostToolRefusal = (detailMsg?: string): RunError => {
    const retiredInfo =
      params.executedToolSteps > 0
        ? retirePoisonedClaudeSession({
            sessionHandle: params.sessionHandle,
            executedToolSteps: params.executedToolSteps,
            toolNames: params.executedToolNames,
            configDir: params.configDir,
            cwd: params.cwd,
          })
        : { retired: false };
    return new RunError('MODEL_CONTENT_FILTERED', 'failed', false, {
      reason: 'CONTENT_FILTERED',
      ...(detailMsg ? { protocolMessage: redactText(detailMsg, { maxLength: 512 }) } : {}),
      ...(params.executedToolSteps > 0 ? { executedToolSteps: params.executedToolSteps } : {}),
      ...(retiredInfo.retired ? { sessionRetired: true, recoveryNoteRecorded: true } : {}),
    });
  };

  if (eventKind === 'completed') {
    const errorDetail = str(event.error);
    const textDetail = str(event.text);
    const stopReason = str(event.stopReason);
    if (isClaudeCompactionThrashingMessage(errorDetail) || isClaudeCompactionThrashingMessage(textDetail)) {
      const thrashMsg = errorDetail ?? textDetail ?? 'Autocompact is thrashing';
      return new RunError('MODEL_CONTEXT_OVERFLOW', 'failed', false, {
        reason: 'CLAUDE_COMPACTION_THRASHING',
        causeCode: 'context_too_long',
        protocolMessage: redactText(thrashMsg, { maxLength: 512 }),
      });
    }
    if (isContextOverflowErrorMessage(errorDetail)) {
      return new RunError('MODEL_CONTEXT_OVERFLOW', 'unexecuted', true, {
        reason: 'CONTEXT_LENGTH_EXCEEDED',
        protocolMessage: redactText(errorDetail!, { maxLength: 512 }),
      });
    }
    if (stopReason === 'max_tokens') {
      const outputLimit =
        typeof params.resolvedOutputTokens === 'number' && params.resolvedOutputTokens > 0
          ? { outputTokens: params.resolvedOutputTokens }
          : undefined;
      params.onOutputLimit?.(outputLimit);
      return new RunError('MODEL_OUTPUT_TRUNCATED', 'failed', false, {
        reason: 'MAX_OUTPUT_TOKENS',
        ...(outputLimit ? { outputLimit } : {}),
        ...(errorDetail ? { protocolMessage: redactText(errorDetail, { maxLength: 512 }) } : {}),
      });
    }
    if (
      stopReason === 'refusal' ||
      isContentFilteredErrorMessage(errorDetail) ||
      isContentFilteredErrorMessage(textDetail)
    ) {
      return retireIfPostToolRefusal(errorDetail ?? textDetail);
    }
    if (isRefusedSessionMessage(errorDetail)) {
      return new RunError('MODEL_SESSION_REFUSED', 'unexecuted', true);
    }
    if (isContextOverflowErrorMessage(textDetail)) {
      return new RunError('MODEL_CONTEXT_OVERFLOW', 'unexecuted', true, {
        reason: 'CONTEXT_LENGTH_EXCEEDED',
        protocolMessage: redactText(textDetail!, { maxLength: 512 }),
      });
    }
    if (isRefusedSessionMessage(textDetail)) {
      return new RunError('MODEL_SESSION_REFUSED', 'unexecuted', true);
    }
    return new RunError('MODEL_PROVIDER_FAILED', 'failed');
  }

  const detail = str(event.error);
  if (eventKind === 'failed' && isClaudeCompactionThrashingMessage(detail)) {
    return new RunError('MODEL_CONTEXT_OVERFLOW', 'failed', false, {
      reason: 'CLAUDE_COMPACTION_THRASHING',
      causeCode: 'context_too_long',
      ...(detail ? { protocolMessage: redactText(detail, { maxLength: 512 }) } : {}),
    });
  }
  if (eventKind === 'failed' && isContextOverflowErrorMessage(detail)) {
    return new RunError('MODEL_CONTEXT_OVERFLOW', 'unexecuted', true, {
      reason: 'CONTEXT_LENGTH_EXCEEDED',
      ...(detail ? { protocolMessage: redactText(detail, { maxLength: 512 }) } : {}),
    });
  }
  if (eventKind === 'failed' && isContentFilteredErrorMessage(detail)) {
    return retireIfPostToolRefusal(detail);
  }
  if (eventKind === 'failed' && isRefusedSessionMessage(detail)) {
    return new RunError('MODEL_SESSION_REFUSED', 'unexecuted', true);
  }
  return new HostError(
    'MODEL_RUNTIME_DISCONNECTED',
    detail ? { message: redactText(detail, { maxLength: 512 }) } : undefined,
  );
}
