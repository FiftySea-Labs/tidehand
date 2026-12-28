import type { Data } from '../../../shared/host';
import {
  collectNonArchivingToolContext,
  isNonArchivingToolName,
  isToolCallWrapperName,
  shouldPreserveProseBeforeTool,
} from '../../policy/step-narration-policy';
import { isControlledBridgeTitle, isControlledBridgeTool } from '../acp-bridge';
import { classifyNativeToolEffect, type RuntimeObservationEvent } from '../runtime-events';
import { record, RunError, str } from '../types';
import type { AcpToolBridge } from './http-mcp-bridge';
import { nonEmptyStr, normalizeAcpUsage } from './protocol';

export const MAX_REPEATED_TOOL_FAILURES = 5;

const OPEN_THINK_TAGS = ['<think>', '<thinking>'] as const;
const CLOSE_THINK_TAGS = ['</think>', '</thinking>'] as const;

/**
 * Stateful splitter for models/ACP agents that emit inline `<think>...</think>`
 * or `<thinking>...</thinking>` blocks inside `agent_message_chunk` text.
 */
export class LeadingThoughtSplitter {
  private mode: 'start' | 'thinking' | 'answer' = 'start';
  private buffer = '';
  private closeTag = '</think>';

  push(chunk: string): { thought: string; answer: string } {
    if (!chunk) return { thought: '', answer: '' };
    if (this.mode === 'answer') {
      return { thought: '', answer: chunk };
    }
    this.buffer += chunk;

    if (this.mode === 'start') {
      const trimmedLeft = this.buffer.replace(/^\s+/u, '');
      if (!trimmedLeft) return { thought: '', answer: '' };
      for (let i = 0; i < OPEN_THINK_TAGS.length; i++) {
        const tag = OPEN_THINK_TAGS[i];
        if (trimmedLeft.startsWith(tag)) {
          this.mode = 'thinking';
          this.closeTag = CLOSE_THINK_TAGS[i];
          this.buffer = trimmedLeft.slice(tag.length);
          return this.drainThinking();
        }
        if (tag.startsWith(trimmedLeft)) {
          // Wait for more characters to complete the opening tag.
          return { thought: '', answer: '' };
        }
      }
      // Does not begin with a think tag; emit everything as normal answer prose.
      this.mode = 'answer';
      const out = this.buffer;
      this.buffer = '';
      return { thought: '', answer: out };
    }

    return this.drainThinking();
  }

  flush(): { thought: string; answer: string } {
    if (!this.buffer) return { thought: '', answer: '' };
    const rest = this.buffer;
    this.buffer = '';
    if (this.mode === 'thinking') {
      return { thought: rest, answer: '' };
    }
    return { thought: '', answer: rest };
  }

  private drainThinking(): { thought: string; answer: string } {
    const closeIdx = this.buffer.indexOf(this.closeTag);
    if (closeIdx !== -1) {
      const thought = this.buffer.slice(0, closeIdx);
      const answer = this.buffer.slice(closeIdx + this.closeTag.length).replace(/^\s+/u, '');
      this.buffer = '';
      this.mode = 'answer';
      return { thought, answer };
    }
    // Keep a tail matching any prefix of closeTag in case the closing tag splits across chunks.
    const keep = this.closeTag.length - 1;
    if (this.buffer.length <= keep) {
      return { thought: '', answer: '' };
    }
    const safeEnd = this.buffer.length - keep;
    const thought = this.buffer.slice(0, safeEnd);
    this.buffer = this.buffer.slice(safeEnd);
    return { thought, answer: '' };
  }
}

export type AcpUpdateTranslatorCallbacks = {
  onAccepted(): void;
  onDelta(text: string): void;
  onReasoningDelta(text: string): void;
  onToolCallStart?(): void;
  onNativeToolHoldStart?(toolCallId: string): void;
  onNativeToolHoldEnd?(toolCallId: string): void;
  onUsage(usage: Data): void;
  onLoopDetected(error: RunError): void;
  onEvent?(event: RuntimeObservationEvent): void;
  onCustomUpdate?(update: Data): void;
};

type TrackedToolCall = {
  toolCallId: string;
  title: string;
  inputKey: string;
  isBridged: boolean;
};

/**
 * Translates ACP `session/update` notifications into TideHand streaming callbacks,
 * normalizes usage snapshots, backfills omitted MCP results, and detects repeated
 * identical tool-failure loops.
 */
export class AcpUpdateTranslator {
  private readonly splitter = new LeadingThoughtSplitter();
  private readonly activeTools = new Map<string, TrackedToolCall>();
  private readonly nonArchivingExposedNames: ReadonlySet<string>;
  private readonly toolCallExposedNames: ReadonlySet<string>;
  private lastFailureSignature?: string;
  private consecutiveFailures = 0;
  private text = '';
  private lastArchivedText = '';
  private needsParagraphBreak = false;
  private lastThoughtMessageId?: string;
  private lastThoughtEndedWithNewline = true;
  private hasEmittedThought = false;
  private usage?: Data;
  private toolCallsCount = 0;
  private turnPhase: 'idle' | 'generating' | 'tooling' = 'idle';

  constructor(
    private readonly callbacks: AcpUpdateTranslatorCallbacks,
    private readonly options: {
      extractLeadingThoughts?: boolean;
      bridge?: AcpToolBridge;
    } = {},
  ) {
    const ctx = collectNonArchivingToolContext(options.bridge);
    this.nonArchivingExposedNames = ctx.exposedNonArchivingNames;
    this.toolCallExposedNames = ctx.exposedToolCallNames;
  }

  private emitAnswerDelta(rawChunk: string): void {
    let chunk = rawChunk;
    if (this.needsParagraphBreak && chunk.length > 0) {
      if (this.text.length > 0 && !this.text.endsWith('\n') && !chunk.startsWith('\n')) {
        chunk = `\n\n${chunk}`;
      }
      this.needsParagraphBreak = false;
    }
    this.text += chunk;
    this.callbacks.onDelta(chunk);
  }

  get accumulatedText(): string {
    return this.text.trim().length > 0 ? this.text : this.lastArchivedText;
  }

  /** True only when post-tool final-answer text has been emitted (excludes pre-tool narration). */
  get hasFinalAnswerText(): boolean {
    return this.text.trim().length > 0;
  }

  /** Ensures the next streamed text chunk after a mid-turn steer handoff starts on a new paragraph. */
  noteSteerBoundary(): void {
    if (this.text.length > 0) {
      this.needsParagraphBreak = true;
    }
  }

  get latestUsage(): Data | undefined {
    return this.usage;
  }

  get observedToolCalls(): number {
    return this.toolCallsCount;
  }

  /** Marks that tool execution occurred in the current turn (including bridged MCP calls). */
  noteToolActivity(): void {
    this.turnPhase = 'tooling';
  }

  private noteAssistantGenerationStart(): void {
    if (this.turnPhase === 'generating') return;
    this.turnPhase = 'generating';
    this.callbacks.onEvent?.({ kind: 'assistant_turn_start', authoritative: false });
  }

  handle(update: Data): void {
    const kind = str(update.sessionUpdate);
    if (!kind) return;

    this.callbacks.onCustomUpdate?.(update);

    if (kind === 'agent_thought_chunk') {
      const thought = str(record(update.content).text);
      if (thought) {
        this.callbacks.onAccepted();
        this.noteAssistantGenerationStart();
        const msgId = nonEmptyStr(update.messageId);
        const needsBreak =
          this.hasEmittedThought &&
          msgId !== undefined &&
          this.lastThoughtMessageId !== undefined &&
          msgId !== this.lastThoughtMessageId &&
          !this.lastThoughtEndedWithNewline &&
          !thought.startsWith('\n');
        const emitted = needsBreak ? `\n\n${thought}` : thought;
        this.hasEmittedThought = true;
        if (msgId !== undefined) this.lastThoughtMessageId = msgId;
        this.lastThoughtEndedWithNewline = emitted.endsWith('\n');
        this.callbacks.onReasoningDelta(emitted);
      }
      return;
    }

    if (kind === 'agent_message_chunk') {
      const delta = str(record(update.content).text);
      if (!delta) return;
      this.callbacks.onAccepted();
      this.noteAssistantGenerationStart();
      if (this.options.extractLeadingThoughts) {
        const split = this.splitter.push(delta);
        if (split.thought) this.callbacks.onReasoningDelta(split.thought);
        if (split.answer) {
          this.emitAnswerDelta(split.answer);
        }
      } else {
        this.emitAnswerDelta(delta);
      }
      return;
    }

    if (kind === 'usage_update') {
      const normalized = normalizeAcpUsage(update);
      if (normalized) {
        this.usage = { ...(this.usage ?? {}), ...normalized };
        this.callbacks.onUsage(this.usage);
      }
      return;
    }

    if (kind === 'tool_call') {
      this.turnPhase = 'tooling';
      this.toolCallsCount += 1;
      const toolCallId = nonEmptyStr(update.toolCallId) ?? `call-${this.toolCallsCount}`;
      const machineName = nonEmptyStr(update.name);
      const displayTitle = nonEmptyStr(update.title);
      const title = machineName ?? displayTitle ?? 'tool';
      const rawInput = record(update.rawInput);
      const inputKey = safeStableKey(update.rawInput);
      const exposedNames = this.options.bridge?.exposedNames;
      const structuredServer = str(rawInput.ServerName) ?? str(rawInput.serverName);
      const structuredTool = str(rawInput.ToolName) ?? str(rawInput.toolName) ?? str(rawInput.name);
      const allowStructuredToolLookup =
        structuredServer === 'tidehand' ||
        isToolCallWrapperName(machineName ?? title, this.toolCallExposedNames) ||
        isToolCallWrapperName(displayTitle, this.toolCallExposedNames);
      const structuredArgs = record(rawInput.Arguments ?? rawInput.arguments);
      const structuredInput = Object.keys(structuredArgs).length > 0 ? structuredArgs : rawInput;
      const preserveProse =
        shouldPreserveProseBeforeTool({
          toolName: machineName ?? title,
          input: rawInput,
          text: this.text,
          exposedNonArchivingNames: this.nonArchivingExposedNames,
          exposedToolCallNames: this.toolCallExposedNames,
        }) ||
        isNonArchivingToolName(displayTitle, rawInput, this.nonArchivingExposedNames, this.toolCallExposedNames) ||
        (allowStructuredToolLookup &&
          isNonArchivingToolName(
            structuredTool,
            structuredInput,
            this.nonArchivingExposedNames,
            this.toolCallExposedNames,
          ));
      if (preserveProse) {
        if (this.text.trim().length > 0) {
          this.needsParagraphBreak = true;
        }
      } else if (this.text.trim().length > 0) {
        this.lastArchivedText = this.text;
        this.text = '';
        this.needsParagraphBreak = false;
        this.callbacks.onToolCallStart?.();
      }
      // Fail closed: never trust arbitrary `tidehand_*` prefixes or `rawInput.ServerName`
      // without verifying against this run's authoritative `bridge.exposedNames` allowlist.
      const isBridged = Boolean(
        exposedNames &&
          exposedNames.size > 0 &&
          (exposedNames.has(title) ||
            isControlledBridgeTool(machineName, exposedNames) ||
            isControlledBridgeTitle(displayTitle, exposedNames) ||
            (structuredServer === 'tidehand' &&
              structuredTool !== undefined &&
              (exposedNames.has(structuredTool) || isControlledBridgeTool(structuredTool, exposedNames)))),
      );
      const previous = this.activeTools.get(toolCallId);
      if (previous && !previous.isBridged && isBridged) {
        this.callbacks.onNativeToolHoldEnd?.(toolCallId);
      }
      this.activeTools.set(toolCallId, { toolCallId, title, inputKey, isBridged });
      if (!isBridged) {
        this.callbacks.onNativeToolHoldStart?.(toolCallId);
      }
      this.callbacks.onEvent?.({
        kind: 'native_tool_start',
        callId: toolCallId,
        toolName: title,
        input: rawInput,
        effectClass: classifyNativeToolEffect('acp', title, { acpKind: str(update.kind) }),
        ...(isBridged ? { isBridged: true } : {}),
      });
      return;
    }

    if (kind === 'tool_call_update') {
      const toolCallId = str(update.toolCallId);
      const status = str(update.status)?.toLowerCase();
      const tracked = toolCallId ? this.activeTools.get(toolCallId) : undefined;
      const isTerminalStatus =
        status === 'completed' || status === 'failed' || status === 'cancelled' || status === 'canceled';
      if (tracked && !isTerminalStatus) {
        this.callbacks.onEvent?.({ kind: 'activity', source: 'acp_tool_progress' });
      }
      if (tracked && isTerminalStatus) {
        this.activeTools.delete(tracked.toolCallId);
        if (!tracked.isBridged) {
          this.callbacks.onNativeToolHoldEnd?.(tracked.toolCallId);
        }
        // Consume matching MCP bridge backfill if the agent omitted content on settlement.
        const hasContent = Array.isArray(update.content) && update.content.length > 0;
        const backfilled = !hasContent ? this.options.bridge?.consumeBackfillResult(tracked.title) : undefined;
        const failed = status !== 'completed' || backfilled?.isError === true;
        this.callbacks.onEvent?.({
          kind: 'native_tool_end',
          callId: tracked.toolCallId,
          toolName: tracked.title,
          output: backfilled?.text ?? update.content ?? update.rawOutput,
          isError: failed,
          ...(tracked.isBridged ? { isBridged: true } : {}),
        });
        // When unified `onEvent` observation is wired (production dispatch), AttemptGuards'
        // two-tier ToolLoopMonitor is authoritative; keep legacy 5-failure counter only for
        // standalone translator/driver callers without `onEvent`.
        if (!this.callbacks.onEvent) {
          if (failed) {
            const errorSummary = backfilled?.text ?? safeStableKey(update.content ?? update.rawOutput);
            const signature = `${tracked.title}|${tracked.inputKey}|${errorSummary.slice(0, 240)}`;
            if (signature === this.lastFailureSignature) {
              this.consecutiveFailures += 1;
            } else {
              this.lastFailureSignature = signature;
              this.consecutiveFailures = 1;
            }
            if (this.consecutiveFailures >= MAX_REPEATED_TOOL_FAILURES) {
              this.callbacks.onLoopDetected(new RunError('MODEL_TOOL_LOOP', 'failed', false));
            }
          } else {
            this.lastFailureSignature = undefined;
            this.consecutiveFailures = 0;
          }
        }
      }
    }
  }

  finish(): void {
    for (const tracked of this.activeTools.values()) {
      if (!tracked.isBridged) {
        this.callbacks.onNativeToolHoldEnd?.(tracked.toolCallId);
      }
    }
    this.activeTools.clear();
    if (this.options.extractLeadingThoughts) {
      const remaining = this.splitter.flush();
      if (remaining.thought) this.callbacks.onReasoningDelta(remaining.thought);
      if (remaining.answer) {
        this.text += remaining.answer;
        this.callbacks.onDelta(remaining.answer);
      }
    }
  }
}

function safeStableKey(value: unknown): string {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return value.slice(0, 240);
  try {
    return JSON.stringify(value).slice(0, 240);
  } catch {
    return '';
  }
}
