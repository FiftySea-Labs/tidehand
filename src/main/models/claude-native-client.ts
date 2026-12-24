import type { ChildProcess } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { HostError, type Data, type SystemSegments } from '../../shared/host';
import { redactText } from '../diagnostics/redact';
import type { ToolExecutionProfile } from './execution-profile';
import type { ChildProcesses } from './process';
import { record, str } from './types';

export type ClaudeControlClient = {
  notify?: (event: Data) => void;
  disconnect?: (error: HostError) => void;
  call(method: string, params?: Data): Promise<Data>;
  tell(method: string, params?: Data): void;
  close(): void;
};

export type NativeClaudeClientOptions = {
  processes: ChildProcesses;
  binary: string;
  defaultCwd: string;
  workDir: string;
  env: NodeJS.ProcessEnv;
  isWaitingOnInteraction?: () => boolean;
};

type AnthropicStreamUsage = {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
};

function mergeAnthropicStreamUsage(
  base: AnthropicStreamUsage | undefined,
  incomingRaw: unknown,
): AnthropicStreamUsage | undefined {
  if (!incomingRaw || typeof incomingRaw !== 'object') return base;
  const incoming = record(incomingRaw);
  const next: AnthropicStreamUsage = { ...(base ?? {}) };
  let updated = false;
  for (const key of ['input_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens'] as const) {
    const val = incoming[key];
    if (typeof val === 'number' && Number.isFinite(val) && val >= 0) {
      if (val > 0 || next[key] === undefined) {
        next[key] = val;
        updated = true;
      }
    }
  }
  const outVal = incoming.output_tokens;
  if (typeof outVal === 'number' && Number.isFinite(outVal) && outVal >= 0) {
    next.output_tokens = Math.max(next.output_tokens ?? 0, outVal);
    updated = true;
  }
  return updated ? next : base;
}

function formatChildTerminationError(code: number | null, signal: NodeJS.Signals | null, stderrRaw: string): string {
  const stderrSummary = stderrRaw ? redactText(stderrRaw, { maxLength: 512 }) : '';
  if (signal) {
    const hint = signal === 'SIGKILL' ? ' (possible OOM / out-of-memory kill)' : '';
    return `Claude CLI terminated by signal ${signal}${hint}${stderrSummary ? `: ${stderrSummary}` : ''}`;
  }
  return stderrSummary || `Claude CLI exited with code ${code ?? 'unknown'}`;
}

type NativeMcpHttpSpec = {
  url: string;
  headers: Record<string, string>;
};

const PRE_TOOL_USE_CALLBACK_ID = 'tidehand-pre-tool-use';
const POST_TOOL_USE_SKILL_CALLBACK_ID = 'tidehand-post-tool-use-skill';
const SESSION_START_COMPACT_CALLBACK_ID = 'tidehand-session-start-compact';
const MAX_GUARD_TOOL_OUTPUT_CHARS = 32_000;
const MAX_CLAUDE_POST_COMPACT_CONTEXT_CHARS = 2_600;
const CLAUDE_VALID_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
const CLAUDE_HAIKU_EFFORTS = ['low', 'medium', 'high'] as const;

/**
 * PostToolUse guard note for Claude Code's native `Skill` tool so stale
 * pre-compaction cached copies (`"(Reload of ..."`) trigger a fresh read.
 */
export const CLAUDE_POST_COMPACT_SKILL_RELOAD_NOTE =
  'TideHand runtime note (not a user message): If the Skill tool output starts with "(Reload of", it is a cached copy saved before context compaction and the skill file may have changed. Call the Skill tool (or TideHand read_skill) one more time now to read the current file and follow the fresh instructions. Do not mention this note.';

/**
 * Normalizes and clamps reasoning effort tiers to what Claude Code CLI supports for
 * the target model so Codex-only tiers such as `persistent` never pass raw to `--effort`.
 */
export function normalizeClaudeEffort(effort: string | undefined, modelId?: string): string | undefined {
  const trimmed = effort?.trim().toLowerCase();
  if (!trimmed || trimmed === 'none') return undefined;
  const supported: readonly string[] =
    modelId && /\bhaiku\b/iu.test(modelId) ? CLAUDE_HAIKU_EFFORTS : CLAUDE_VALID_EFFORTS;
  if (supported.includes(trimmed)) return trimmed;
  if (trimmed === 'minimal') return supported[0] ?? 'low';
  if (trimmed === 'persistent' || trimmed === 'max' || trimmed === 'xhigh') {
    return supported[supported.length - 1] ?? 'max';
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
}): string | undefined {
  const { systemPrompt, systemSegments, executionProfile } = params;
  const hasSystem =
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
  const workspaceInstructions = allBlocks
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

function extractGuardToolOutput(content: unknown): string | undefined {
  if (typeof content === 'string') {
    return content.length > MAX_GUARD_TOOL_OUTPUT_CHARS ? content.slice(0, MAX_GUARD_TOOL_OUTPUT_CHARS) : content;
  }
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const block of content) {
      if (typeof block === 'string') parts.push(block);
      else if (block && typeof block === 'object' && typeof (block as Record<string, unknown>).text === 'string') {
        parts.push((block as Record<string, unknown>).text as string);
      }
    }
    const joined = parts.join('\n');
    return joined.length > MAX_GUARD_TOOL_OUTPUT_CHARS ? joined.slice(0, MAX_GUARD_TOOL_OUTPUT_CHARS) : joined;
  }
  if (content && typeof content === 'object') {
    try {
      const serialized = JSON.stringify(content);
      if (typeof serialized === 'string') {
        return serialized.length > MAX_GUARD_TOOL_OUTPUT_CHARS
          ? serialized.slice(0, MAX_GUARD_TOOL_OUTPUT_CHARS)
          : serialized;
      }
    } catch {
      return undefined;
    }
  }
  return undefined;
}

/**
 * Spawns the native Claude Code binary directly over its `stream-json` protocol
 * from the host process — requiring zero external system `node` runtime.
 */
export function createNativeClaudeClient(options: NativeClaudeClientOptions): ClaudeControlClient {
  let child: ChildProcess | undefined;
  let closing = false;
  let closed = false;
  let stopRequested = false;
  let sessionId: string | undefined;
  let streamedText = '';
  let turnStreamed = false;
  let anyStreamed = false;
  let needsTurnParagraphBreak = false;
  let completedEmitted = false;
  let compactBoundarySeen = false;
  let lastToolStreamAt = 0;
  let lastRootStopReason: string | undefined;
  let requestCounter = 0;
  let activePromptMode: 'run' | 'compact' = 'run';
  let modelStep: 'idle' | 'thinking' | 'tool_executing' | 'reply' = 'idle';
  let stepHasToolUse = false;
  let turnFinishing = false;
  let activeCompactContext: string | undefined;
  let currentMessageUsage: AnthropicStreamUsage | undefined;
  let currentMessageId: string | undefined;
  const pendingToolInputs = new Map<string, Data>();
  const pendingRequestKind = new Map<string, 'can_use_tool' | 'hook_callback'>();

  function canWriteSteer(): boolean {
    return Boolean(
      child?.stdin && !child.stdin.destroyed && !child.stdin.writableEnded && !completedEmitted && !turnFinishing,
    );
  }

  function sendSteerPrompt(prompt: string, priorityNow: boolean) {
    sendLine({
      type: 'user',
      message: { role: 'user', content: prompt },
      parent_tool_use_id: null,
      session_id: sessionId ?? '',
      ...(priorityNow ? { priority: 'now' } : {}),
    });
  }

  const client: ClaudeControlClient = {
    notify: () => {},
    disconnect: () => {},
    async call(method, params = {}) {
      if (method === 'ready') return { ok: true };
      if (method === 'start') {
        activePromptMode = 'run';
        stopRequested = false;
        modelStep = 'idle';
        stepHasToolUse = false;
        turnFinishing = false;
        await startNativeTurn(params);
        return { started: true };
      }
      if (method === 'compact') {
        activePromptMode = 'compact';
        stopRequested = false;
        modelStep = 'idle';
        stepHasToolUse = false;
        turnFinishing = false;
        await startNativeCompact(params);
        return { started: true };
      }
      if (method === 'steer') {
        const prompt = str(params.prompt);
        // Never fake-accept steers while streaming visible reply text or after final message_stop:
        // single-turn CLI shutdown would terminate before a held steer executes. Returning ok=false
        // lets run-steer-handlers fall back cleanly to the next-turn queue without cutting prose.
        if (!prompt || !canWriteSteer() || modelStep === 'reply') {
          return { ok: false };
        }
        // Only send priority: 'now' during pure thinking with no pending interactive approval;
        // during tool execution or pending approval cards, omit priority so Claude queues cleanly.
        const waitingOnInteraction = pendingRequestKind.size > 0 || options.isWaitingOnInteraction?.() === true;
        client.notify?.({ type: 'tool_preparing_end' });
        sendSteerPrompt(prompt, modelStep === 'thinking' && !waitingOnInteraction);
        return { ok: true };
      }
      if (method === 'stop') {
        stopActiveChild();
        return { ok: true };
      }
      return { ok: false };
    },
    tell(method, params = {}) {
      if (method !== 'can_use_tool_result') return;
      const requestId = str(params.requestId);
      if (!requestId) return;
      const requestKind = pendingRequestKind.get(requestId) ?? 'can_use_tool';
      pendingRequestKind.delete(requestId);
      const originalInput = pendingToolInputs.get(requestId);
      pendingToolInputs.delete(requestId);
      const rawBehavior = str(params.behavior);
      const responsePayload: Data =
        requestKind === 'hook_callback'
          ? rawBehavior === 'allow'
            ? {
                continue: true,
                hookSpecificOutput: {
                  hookEventName: 'PreToolUse',
                  permissionDecision: 'allow',
                },
              }
            : rawBehavior === 'ask'
              ? {
                  continue: true,
                  hookSpecificOutput: {
                    hookEventName: 'PreToolUse',
                    permissionDecision: 'ask',
                  },
                }
              : {
                  continue: true,
                  hookSpecificOutput: {
                    hookEventName: 'PreToolUse',
                    permissionDecision: 'deny',
                    permissionDecisionReason: str(params.message) ?? 'Denied by TideHand.',
                  },
                }
          : rawBehavior === 'allow'
            ? { behavior: 'allow', updatedInput: params.updatedInput ?? originalInput ?? {} }
            : rawBehavior === 'ask'
              ? { behavior: 'ask', message: str(params.message) ?? 'User approval required.' }
              : { behavior: 'deny', message: str(params.message) ?? 'Denied by TideHand.' };
      sendLine({
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: requestId,
          response: responsePayload,
        },
      });
    },
    close() {
      if (closed) return;
      closed = true;
      closing = true;
      modelStep = 'idle';
      stepHasToolUse = false;
      turnFinishing = true;
      activeCompactContext = undefined;
      pendingToolInputs.clear();
      pendingRequestKind.clear();
      stopActiveChild();
    },
  };

  function sendLine(payload: Data) {
    if (!child?.stdin || child.stdin.destroyed || child.stdin.writableEnded) return;
    try {
      child.stdin.write(JSON.stringify(payload) + '\n');
    } catch {
      // Ignore write-after-close races during shutdown.
    }
  }

  function stopActiveChild() {
    stopRequested = true;
    modelStep = 'idle';
    stepHasToolUse = false;
    turnFinishing = true;
    if (!child) return;
    const active = child;
    try {
      if (active.stdin && !active.stdin.destroyed && !active.stdin.writableEnded) {
        sendLine({
          type: 'control_request',
          request_id: `req-${++requestCounter}`,
          request: { subtype: 'interrupt' },
        });
        active.stdin.end();
      }
    } catch {
      // Fall through to process termination.
    }
    try {
      active.kill('SIGTERM');
    } catch {
      // Process already exited.
    }
  }

  function wireChildProcess(proc: ChildProcess) {
    child = proc;
    const stderrChunks: string[] = [];
    proc.stderr?.on('data', (chunk) => {
      stderrChunks.push(String(chunk));
      if (stderrChunks.length > 32) stderrChunks.shift();
    });

    const rl = createInterface({ input: proc.stdout! });
    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let msg: Data;
      try {
        msg = record(JSON.parse(trimmed));
      } catch {
        return;
      }
      const msgSession = str(msg.session_id);
      if (msgSession && msgSession !== sessionId) {
        sessionId = msgSession;
        client.notify?.({ type: 'session', id: sessionId });
      }
      if (msg.type === 'control_request') {
        const req = record(msg.request);
        const reqId = str(msg.request_id);
        if (reqId && req.subtype === 'hook_callback') {
          const hookInput = record(req.input);
          const callbackId = str(req.callback_id) ?? str(req.callbackId);
          const hookEventName = str(hookInput.hook_event_name) ?? str(hookInput.hookEventName);
          if (callbackId === PRE_TOOL_USE_CALLBACK_ID || hookEventName === 'PreToolUse') {
            if (activePromptMode === 'compact') {
              sendLine({
                type: 'control_response',
                response: {
                  subtype: 'success',
                  request_id: reqId,
                  response: {
                    continue: true,
                    hookSpecificOutput: {
                      hookEventName: 'PreToolUse',
                      permissionDecision: 'deny',
                      permissionDecisionReason: 'Tools are disabled during compaction.',
                    },
                  },
                },
              });
              return;
            }
            const toolName = str(hookInput.tool_name) ?? str(hookInput.toolName) ?? '';
            const toolInput = record(hookInput.tool_input ?? hookInput.input);
            pendingToolInputs.set(reqId, toolInput);
            pendingRequestKind.set(reqId, 'hook_callback');
            client.notify?.({
              type: 'pre_tool_use',
              requestId: reqId,
              toolName,
              input: toolInput,
            });
            return;
          }
          const postToolName = str(hookInput.tool_name) ?? str(hookInput.toolName);
          if (
            callbackId === POST_TOOL_USE_SKILL_CALLBACK_ID ||
            (hookEventName === 'PostToolUse' && postToolName === 'Skill')
          ) {
            sendLine({
              type: 'control_response',
              response: {
                subtype: 'success',
                request_id: reqId,
                response: {
                  continue: true,
                  hookSpecificOutput: {
                    hookEventName: 'PostToolUse',
                    additionalContext: CLAUDE_POST_COMPACT_SKILL_RELOAD_NOTE,
                  },
                },
              },
            });
            return;
          }
          const hookSource = str(hookInput.source);
          if (
            callbackId === SESSION_START_COMPACT_CALLBACK_ID ||
            (hookEventName === 'SessionStart' && (!hookSource || hookSource === 'compact'))
          ) {
            sendLine({
              type: 'control_response',
              response: {
                subtype: 'success',
                request_id: reqId,
                response: activeCompactContext
                  ? {
                      continue: true,
                      hookSpecificOutput: {
                        hookEventName: 'SessionStart',
                        additionalContext: activeCompactContext,
                      },
                    }
                  : { continue: true },
              },
            });
            return;
          }
          sendLine({
            type: 'control_response',
            response: {
              subtype: 'success',
              request_id: reqId,
              response: { continue: true },
            },
          });
          return;
        }
        if (reqId && (req.subtype === 'can_use_tool' || req.subtype === 'pre_tool_use')) {
          if (activePromptMode === 'compact') {
            sendLine({
              type: 'control_response',
              response: {
                subtype: 'success',
                request_id: reqId,
                response: { behavior: 'deny', message: 'Tools are disabled during compaction.' },
              },
            });
            return;
          }
          const toolInput = record(req.input);
          pendingToolInputs.set(reqId, toolInput);
          pendingRequestKind.set(reqId, 'can_use_tool');
          client.notify?.({
            type: req.subtype,
            requestId: reqId,
            toolName: str(req.tool_name) ?? str(req.toolName) ?? '',
            input: toolInput,
          });
        }
        return;
      }
      if (msg.type === 'system' && msg.subtype === 'compact_boundary') {
        compactBoundarySeen = true;
        client.notify?.({ type: 'compaction', phase: 'end' });
        return;
      }
      if (msg.type === 'stream_event') {
        if (msg.parent_tool_use_id) return;
        const event = record(msg.event);
        if (event.type === 'message_start') {
          if (turnStreamed && streamedText.length > 0 && !/\s$/u.test(streamedText)) {
            needsTurnParagraphBreak = true;
          }
          turnStreamed = false;
          stepHasToolUse = false;
          turnFinishing = false;
          modelStep = 'thinking';
          const startMsg = record(event.message);
          currentMessageId = str(startMsg.id);
          currentMessageUsage = mergeAnthropicStreamUsage(undefined, startMsg.usage);
          client.notify?.({ type: 'tool_preparing_end' });
          client.notify?.({ type: 'assistant_turn_start' });
          return;
        }
        if (event.type === 'message_delta') {
          if (event.usage && typeof event.usage === 'object') {
            currentMessageUsage = mergeAnthropicStreamUsage(currentMessageUsage, event.usage);
            if (currentMessageUsage) {
              client.notify?.({
                type: 'usage',
                usage: { ...currentMessageUsage },
                ...(currentMessageId ? { messageId: currentMessageId } : {}),
              });
            }
          }
          return;
        }
        if (event.type === 'message_stop') {
          client.notify?.({ type: 'tool_preparing_end' });
          if (stepHasToolUse) {
            // Tool execution follows; transition to 'tool_executing' so steers omit priority: 'now'.
            modelStep = 'tool_executing';
          } else {
            // Final assistant message finished; reject late steers so they queue cleanly for the next turn.
            modelStep = 'idle';
            turnFinishing = true;
          }
          return;
        }
        if (event.type === 'content_block_stop') {
          client.notify?.({ type: 'tool_preparing_end' });
          return;
        }
        if (event.type === 'content_block_start') {
          const contentBlock = record(event.content_block);
          const blockType = str(contentBlock.type);
          const blockName = str(contentBlock.name);
          if (blockType === 'text') {
            modelStep = 'reply';
            client.notify?.({ type: 'tool_preparing_end' });
            return;
          }
          if (blockType === 'thinking' || blockType === 'redacted_thinking') {
            modelStep = 'thinking';
            client.notify?.({ type: 'tool_preparing_end' });
            return;
          }
          if (blockType === 'tool_use' || blockType === 'server_tool_use' || blockType === 'mcp_tool_use') {
            modelStep = 'tool_executing';
            stepHasToolUse = true;
            needsTurnParagraphBreak = false;
            const now = Date.now();
            if (now - lastToolStreamAt >= 5_000) {
              lastToolStreamAt = now;
              client.notify?.({ type: 'activity', source: 'claude_tool_stream' });
            }
            if (blockName) {
              client.notify?.({ type: 'tool_preparing_start', toolName: blockName });
            }
            client.notify?.({ type: 'tool_boundary', partial: true, ...(blockName ? { toolName: blockName } : {}) });
            return;
          }
        }
        const delta = record(event.delta);
        if (delta.type === 'input_json_delta' && typeof delta.partial_json === 'string') {
          client.notify?.({ type: 'tool_preparing_delta', delta: delta.partial_json });
          return;
        }
        if (delta.type === 'text_delta' && typeof delta.text === 'string') {
          if (modelStep === 'idle') modelStep = 'reply';
          let chunk = delta.text;
          if (needsTurnParagraphBreak && chunk.length > 0 && !/^\s/u.test(chunk)) {
            chunk = `\n\n${chunk}`;
          }
          needsTurnParagraphBreak = false;
          turnStreamed = true;
          anyStreamed = true;
          streamedText += chunk;
          client.notify?.({ type: 'delta', text: chunk });
        } else if (delta.type === 'thinking_delta' && typeof delta.thinking === 'string') {
          if (modelStep === 'idle') {
            modelStep = 'thinking';
          }
          client.notify?.({ type: 'reasoning', text: delta.thinking });
        }
        return;
      }
      if (msg.type === 'user') {
        const userMessage = record(msg.message);
        const parentToolUseId = str(msg.parent_tool_use_id);
        if (!parentToolUseId) lastRootStopReason = undefined;
        if (Array.isArray(userMessage.content)) {
          for (const block of userMessage.content) {
            const b = record(block);
            if (b.type === 'tool_result' && str(b.tool_use_id)) {
              client.notify?.({
                type: 'native_tool_result',
                id: str(b.tool_use_id),
                output: extractGuardToolOutput(b.content),
                isError: b.is_error === true,
                ...(parentToolUseId ? { parentToolUseId } : {}),
              });
            }
          }
        }
        return;
      }
      if (msg.type === 'assistant') {
        const assistantMessage = record(msg.message);
        if (str(assistantMessage.model) === '<synthetic>') {
          return;
        }
        const parentToolUseId = str(msg.parent_tool_use_id);
        if (!parentToolUseId) {
          lastRootStopReason = str(assistantMessage.stop_reason);
        }
        if (Array.isArray(assistantMessage.content)) {
          for (const block of assistantMessage.content) {
            const b = record(block);
            if (b.type === 'tool_use' && str(b.id) && str(b.name)) {
              client.notify?.({
                type: 'native_tool_use',
                id: str(b.id),
                name: str(b.name),
                input: record(b.input),
                ...(parentToolUseId ? { parentToolUseId } : {}),
              });
            }
          }
        }
        if (parentToolUseId) {
          return;
        }
        if (assistantMessage.usage && typeof assistantMessage.usage === 'object') {
          const msgId = str(assistantMessage.id);
          const mergedUsage =
            msgId && msgId === currentMessageId
              ? mergeAnthropicStreamUsage(currentMessageUsage, assistantMessage.usage)
              : mergeAnthropicStreamUsage(undefined, assistantMessage.usage);
          if (msgId && msgId === currentMessageId) {
            currentMessageUsage = mergedUsage;
          }
          client.notify?.({
            type: 'usage',
            usage: mergedUsage ?? assistantMessage.usage,
            ...(msgId ? { messageId: msgId } : {}),
          });
        }
        const content = assistantMessage.content;
        if (Array.isArray(content)) {
          let sawToolUse = false;
          const toolUseNames: string[] = [];
          const toolUses: Array<{ name: string; input?: Data }> = [];
          const alreadyStreamedThisTurn = turnStreamed;
          let emittedInThisMessage = false;
          for (const block of content) {
            const b = record(block);
            if (b.type === 'tool_use' || b.type === 'server_tool_use' || b.type === 'mcp_tool_use') {
              sawToolUse = true;
              const toolName = str(b.name);
              if (toolName) {
                toolUseNames.push(toolName);
                const rawToolInput = record(b.input);
                toolUses.push({
                  name: toolName,
                  ...(Object.keys(rawToolInput).length > 0 ? { input: rawToolInput } : {}),
                });
              }
            }
            if (!alreadyStreamedThisTurn && b.type === 'text' && typeof b.text === 'string' && b.text) {
              let chunk = b.text;
              if (
                (needsTurnParagraphBreak || emittedInThisMessage) &&
                streamedText.length > 0 &&
                !/\s$/u.test(streamedText) &&
                !/^\s/u.test(chunk)
              ) {
                chunk = `\n\n${chunk}`;
              }
              needsTurnParagraphBreak = false;
              emittedInThisMessage = true;
              turnStreamed = true;
              anyStreamed = true;
              streamedText += chunk;
              client.notify?.({ type: 'delta', text: chunk });
            }
          }
          if (sawToolUse) {
            turnStreamed = false;
            needsTurnParagraphBreak = false;
            client.notify?.({
              type: 'tool_boundary',
              ...(toolUseNames.length > 0 ? { toolNames: toolUseNames, toolUses } : {}),
            });
          } else if (emittedInThisMessage) {
            // Prepare for any subsequent non-tool assistant message in the same turn.
            if (streamedText.length > 0 && !/\s$/u.test(streamedText)) {
              needsTurnParagraphBreak = true;
            }
            turnStreamed = false;
          }
        }
        return;
      }
      if (msg.type === 'result') {
        completedEmitted = true;
        modelStep = 'idle';
        stepHasToolUse = false;
        turnFinishing = true;
        const isSuccess = msg.subtype === 'success' && msg.is_error !== true;
        const resultText = str(msg.result);
        if (isSuccess && !anyStreamed && resultText) {
          anyStreamed = true;
          streamedText = resultText;
          client.notify?.({ type: 'delta', text: resultText });
        }
        const errors = Array.isArray(msg.errors) ? msg.errors.map((e) => String(e)).join('; ') : undefined;
        client.notify?.({
          type: 'completed',
          success: isSuccess,
          text: resultText ?? streamedText,
          error: isSuccess ? undefined : (errors ?? resultText ?? str(msg.subtype) ?? 'claude_cli_failed'),
          usage: msg.usage,
          totalCostUsd: typeof msg.total_cost_usd === 'number' ? msg.total_cost_usd : undefined,
          ...(lastRootStopReason ? { stopReason: lastRootStopReason } : {}),
          ...(activePromptMode === 'compact' ? { compactBoundarySeen } : {}),
        });
        try {
          proc.stdin?.end();
        } catch {
          // Ignore close error.
        }
      }
    });

    proc.once('error', (error) => {
      modelStep = 'idle';
      stepHasToolUse = false;
      turnFinishing = true;
      pendingToolInputs.clear();
      pendingRequestKind.clear();
      if (!completedEmitted && !closing) {
        completedEmitted = true;
        if (stopRequested) {
          client.notify?.({ type: 'ended', stopped: true });
        } else {
          client.notify?.({ type: 'failed', error: error.message });
        }
      }
      if (!stopRequested) {
        client.disconnect?.(new HostError('MODEL_PROTOCOL_ERROR', { message: error.message }));
      }
    });

    proc.once('close', (code, signal) => {
      rl.close();
      modelStep = 'idle';
      stepHasToolUse = false;
      turnFinishing = true;
      currentMessageUsage = undefined;
      currentMessageId = undefined;
      pendingToolInputs.clear();
      pendingRequestKind.clear();
      if (!completedEmitted && !closing) {
        completedEmitted = true;
        if (stopRequested) {
          client.notify?.({ type: 'ended', stopped: true });
        } else {
          const stderrText = stderrChunks.join('').trim();
          if ((code !== null && code !== 0) || Boolean(signal)) {
            client.notify?.({
              type: 'failed',
              error: formatChildTerminationError(code, signal, stderrText),
              ...(signal ? { signal } : {}),
              ...(code !== null ? { exitCode: code } : {}),
            });
          } else {
            client.notify?.({ type: 'ended' });
          }
        }
      }
    });
  }

  async function startNativeTurn(params: Data) {
    stopRequested = false;
    streamedText = '';
    turnStreamed = false;
    anyStreamed = false;
    needsTurnParagraphBreak = false;
    completedEmitted = false;
    compactBoundarySeen = false;
    lastToolStreamAt = 0;
    lastRootStopReason = undefined;
    modelStep = 'idle';
    stepHasToolUse = false;
    turnFinishing = false;
    currentMessageUsage = undefined;
    currentMessageId = undefined;
    pendingToolInputs.clear();
    pendingRequestKind.clear();
    activeCompactContext = str(params.compactContext)?.trim();
    sessionId = str(params.resume);

    const args: string[] = [
      '--print',
      '--verbose',
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--include-partial-messages',
      '--setting-sources',
      '',
      '--strict-mcp-config',
      '--permission-mode',
      params.nativeToolsEnabled === true ? 'default' : 'dontAsk',
      '--permission-prompt-tool',
      'stdio',
    ];
    const deniedMcpServers = Array.isArray(params.deniedMcpServers)
      ? params.deniedMcpServers.filter((v): v is string => typeof v === 'string' && v.length > 0)
      : [];
    const settingsPayload: Data = {};
    if (deniedMcpServers.length > 0) {
      settingsPayload.deniedMcpServers = deniedMcpServers.map((serverName) => ({ serverName }));
    }
    if (params.sandbox && typeof params.sandbox === 'object' && !Array.isArray(params.sandbox)) {
      settingsPayload.sandbox = params.sandbox;
    }
    if (Object.keys(settingsPayload).length > 0) {
      args.push('--settings', JSON.stringify(settingsPayload));
    }
    const model = str(params.model);
    if (model) args.push('--model', model);
    const effort = normalizeClaudeEffort(str(params.effort), model);
    if (effort) args.push('--effort', effort);
    if (sessionId) args.push('--resume', sessionId);
    if (params.persist === false) args.push('--no-session-persistence');
    const systemPrompt = str(params.systemPrompt);
    if (systemPrompt) args.push('--append-system-prompt', systemPrompt);

    const mcpHttp = params.mcpHttp as NativeMcpHttpSpec | undefined;
    if (mcpHttp?.url) {
      const mcpConfigPath = join(options.workDir, 'claude-mcp-config.json');
      await writeFile(
        mcpConfigPath,
        JSON.stringify({
          mcpServers: {
            tidehand: {
              type: 'http',
              url: mcpHttp.url,
              headers: mcpHttp.headers,
            },
          },
        }),
        { mode: 0o600 },
      );
      args.push('--mcp-config', mcpConfigPath);
    }

    const allowedTools = Array.isArray(params.allowedTools)
      ? params.allowedTools.filter((v): v is string => typeof v === 'string' && v.length > 0)
      : [];
    const disallowedTools = Array.isArray(params.disallowedTools)
      ? params.disallowedTools.filter((v): v is string => typeof v === 'string' && v.length > 0)
      : [];
    if (params.nativeToolsEnabled !== true) {
      const restrictedTools = params.allowWebSearch === true ? 'WebSearch' : '';
      if (allowedTools.length > 0) {
        args.push('--tools', restrictedTools, '--allowedTools', allowedTools.join(','));
      } else {
        args.push('--tools', restrictedTools);
      }
    } else {
      if (allowedTools.length > 0) args.push('--allowedTools', allowedTools.join(','));
      if (disallowedTools.length > 0) args.push('--disallowedTools', disallowedTools.join(','));
    }

    const cwd = str(params.cwd) || options.defaultCwd;
    const proc = options.processes.start(options.binary, args, cwd, options.env);
    wireChildProcess(proc);

    const hooks: Data = {};
    if (params.nativeToolsEnabled === true) {
      hooks.PreToolUse = [{ hookCallbackIds: [PRE_TOOL_USE_CALLBACK_ID] }];
      hooks.PostToolUse = [{ matcher: 'Skill', hookCallbackIds: [POST_TOOL_USE_SKILL_CALLBACK_ID] }];
    }
    if (activeCompactContext) {
      hooks.SessionStart = [{ matcher: 'compact', hookCallbackIds: [SESSION_START_COMPACT_CALLBACK_ID] }];
    }
    const initRequest: Data =
      Object.keys(hooks).length > 0 ? { subtype: 'initialize', hooks } : { subtype: 'initialize' };
    sendLine({
      type: 'control_request',
      request_id: `req-${++requestCounter}`,
      request: initRequest,
    });

    const contentBlocks = Array.isArray(params.contentBlocks) ? params.contentBlocks : undefined;
    const promptText = str(params.prompt) ?? '';
    sendLine({
      type: 'user',
      message: {
        role: 'user',
        content: contentBlocks && contentBlocks.length > 0 ? contentBlocks : promptText,
      },
      parent_tool_use_id: null,
      session_id: sessionId ?? '',
    });
  }

  async function startNativeCompact(params: Data) {
    stopRequested = false;
    streamedText = '';
    turnStreamed = false;
    anyStreamed = false;
    needsTurnParagraphBreak = false;
    completedEmitted = false;
    compactBoundarySeen = false;
    lastToolStreamAt = 0;
    lastRootStopReason = undefined;
    modelStep = 'idle';
    stepHasToolUse = false;
    turnFinishing = false;
    currentMessageUsage = undefined;
    currentMessageId = undefined;
    pendingToolInputs.clear();
    pendingRequestKind.clear();
    activeCompactContext = undefined;
    sessionId = str(params.resume);

    const args: string[] = [
      '--print',
      '--verbose',
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--setting-sources',
      '',
      '--strict-mcp-config',
      '--tools',
      '',
      '--permission-mode',
      'dontAsk',
      '--permission-prompt-tool',
      'stdio',
    ];
    const model = str(params.model);
    if (model) args.push('--model', model);
    if (sessionId) args.push('--resume', sessionId);

    const cwd = str(params.cwd) || options.defaultCwd;
    const proc = options.processes.start(options.binary, args, cwd, options.env);
    wireChildProcess(proc);

    sendLine({
      type: 'control_request',
      request_id: `req-${++requestCounter}`,
      request: { subtype: 'initialize' },
    });
    const instructions = str(params.instructions);
    sendLine({
      type: 'user',
      message: {
        role: 'user',
        content: instructions ? `/compact ${instructions}` : '/compact',
      },
      parent_tool_use_id: null,
      session_id: sessionId ?? '',
    });
  }

  return client;
}
