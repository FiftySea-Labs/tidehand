import type { CrossProviderHandoffPolicy, PromptMessage, SystemSegments } from '../../shared/host';
import { appendSystemBlocks, promptBlock, renderSystemSegments } from '../context/segments';
import { estimateTokens } from '../context/tokens';
import { redactInlineSecrets } from '../policy/redact';

export function redactHandoffText(raw: string): string {
  return redactInlineSecrets(raw, '[REDACTED]');
}

function stripMessageImagesToNotices(msg: PromptMessage): PromptMessage {
  if (!msg.parts?.length) return msg;
  const imageNotes: string[] = [];
  for (const part of msg.parts) {
    if (part.type === 'image') {
      imageNotes.push(`[Image omitted during context overflow recovery (${part.name}): ${JSON.stringify(part.path)}]`);
    }
  }
  if (!imageNotes.length) return msg;
  return {
    role: msg.role,
    content: msg.content ? `${msg.content}\n\n${imageNotes.join('\n')}` : imageNotes.join('\n'),
  };
}

function clipTextToTokenBudget(text: string, maxTokens: number): string {
  const currentTokens = estimateTokens(text);
  if (currentTokens <= maxTokens) return text;
  if (maxTokens <= 64) {
    const ratio = maxTokens / Math.max(1, currentTokens);
    return text.slice(0, Math.max(32, Math.floor(text.length * ratio)));
  }
  // Scale char budget using this text's actual CJK-aware chars-per-token ratio so
  // dense CJK transcripts never exceed the model's context window after emergency truncation.
  const charsPerToken = Math.max(0.5, text.length / Math.max(1, currentTokens));
  const maxChars = Math.max(200, Math.floor(maxTokens * charsPerToken));
  if (text.length <= maxChars) return text;
  const head = Math.floor(maxChars * 0.6);
  const tail = Math.max(0, maxChars - head - 72);
  let clipped = `${text.slice(0, head)}\n...[truncated ${text.length - head - tail} chars due to context overflow]...\n${tail > 0 ? text.slice(-tail) : ''}`;
  if (estimateTokens(clipped) > maxTokens) {
    const tightenRatio = (maxTokens * 0.92) / Math.max(1, estimateTokens(clipped));
    const tightChars = Math.max(160, Math.floor(maxChars * tightenRatio));
    const tHead = Math.floor(tightChars * 0.6);
    const tTail = Math.max(0, tightChars - tHead - 72);
    clipped = `${text.slice(0, tHead)}\n...[truncated ${text.length - tHead - tTail} chars due to context overflow]...\n${tTail > 0 ? text.slice(-tTail) : ''}`;
  }
  return clipped;
}

export function estimatePromptPayloadTokens(messages: readonly PromptMessage[]): number {
  let total = 0;
  for (const msg of messages) {
    total += estimateTokens(msg.content);
    if (msg.parts?.length) {
      for (const part of msg.parts) {
        if (part.type === 'image') total += 4_000;
      }
    }
  }
  return total;
}

/**
 * Builds a bounded emergency message set when an upstream model rejects a request with
 * context-length overflow (strictly before any output or tool side effects):
 * - Level 1: Deterministically condenses older turns into a concise digest appended to the
 *   system prompt while keeping the latest turn intact.
 * - Level 2: Falls back to minimal handoff messages with inline images stripped and head+tail
 *   clipping bounded to 50% of the model context window (CJK-aware token estimation).
 * Returns `undefined` when the prompt is already minimal and cannot be reduced meaningfully.
 */
export function buildEmergencyOverflowMessages(params: {
  currentMessages: readonly PromptMessage[];
  contextWindow?: number;
  toolTokensEstimate?: number;
  minLevel?: 1 | 2;
  handoffMessages: () => PromptMessage[];
}): { messages: PromptMessage[]; level: 1 | 2 } | undefined {
  const originalTokens = estimatePromptPayloadTokens(params.currentMessages);
  const minOriginalTokens = params.minLevel === 2 ? 250 : 600;
  if (originalTokens <= minOriginalTokens) return undefined;
  const windowTokens =
    typeof params.contextWindow === 'number' && Number.isFinite(params.contextWindow) && params.contextWindow > 0
      ? params.contextWindow
      : 128_000;
  const rawMaxWindowTokens = Math.max(1_000, Math.min(60_000, Math.floor(windowTokens * 0.5)));
  const toolDeduction =
    typeof params.toolTokensEstimate === 'number' &&
    Number.isFinite(params.toolTokensEstimate) &&
    params.toolTokensEstimate > 0
      ? Math.min(Math.floor(rawMaxWindowTokens * 0.4), Math.floor(params.toolTokensEstimate))
      : 0;
  const maxWindowTokens = Math.max(600, rawMaxWindowTokens - toolDeduction);
  const targetTokens = Math.min(maxWindowTokens, Math.max(500, Math.floor(originalTokens * 0.55)));

  const systemMsgs = params.currentMessages.filter((msg) => msg.role === 'system');
  const turnMsgs = params.currentMessages.filter((msg) => msg.role !== 'system');

  // Level 1: Multi-turn history exists -> condense older turns into a compact system digest.
  if (params.minLevel !== 2 && turnMsgs.length >= 2) {
    const older = turnMsgs.slice(0, -1);
    const latestTurn = stripMessageImagesToNotices(turnMsgs[turnMsgs.length - 1]!);
    const digestTokenBudget = Math.min(3_000, Math.max(250, Math.floor(targetTokens * 0.25)));
    const perLineTokenCap = Math.min(120, Math.max(32, Math.floor(digestTokenBudget / Math.max(1, older.length))));
    const lines: string[] = [];
    let usedTokens = 0;
    for (let i = older.length - 1; i >= 0; i -= 1) {
      const m = older[i]!;
      const cleaned = redactHandoffText(m.content).replace(/\s+/g, ' ').trim();
      const snippet =
        estimateTokens(cleaned) > perLineTokenCap ? `${clipTextToTokenBudget(cleaned, perLineTokenCap)}...` : cleaned;
      const line = `- ${m.role}: ${snippet}`;
      const lineTokens = estimateTokens(line);
      if (usedTokens + lineTokens > digestTokenBudget && lines.length > 0) break;
      lines.unshift(line);
      usedTokens += lineTokens;
    }
    const digestBlock =
      `[Emergency context summary — earlier turns were condensed after hitting the model context limit]\n` +
      lines.join('\n');
    const latestTokenBudget = Math.max(300, Math.floor(targetTokens * 0.45));
    const boundedLatest: PromptMessage = {
      role: latestTurn.role,
      content: clipTextToTokenBudget(latestTurn.content, latestTokenBudget),
    };
    const baseSystem = systemMsgs.map((m) => m.content).join('\n\n');
    const systemTokenBudget = Math.max(250, Math.floor(targetTokens * 0.3));
    const boundedSystem = baseSystem ? clipTextToTokenBudget(baseSystem, systemTokenBudget) : '';
    const mergedSystem = boundedSystem ? `${boundedSystem}\n\n${digestBlock}` : digestBlock;
    const candidate: PromptMessage[] = [{ role: 'system', content: mergedSystem }, boundedLatest];
    if (estimatePromptPayloadTokens(candidate) < originalTokens * 0.9) {
      return { level: 1, messages: candidate };
    }
  }

  // Level 2: Minimal handoff fallback with inline images stripped and deterministic truncation.
  const handoff = params.handoffMessages().map(stripMessageImagesToNotices);
  const handoffSystems = handoff.filter((m) => m.role === 'system');
  const handoffTurns = handoff.filter((m) => m.role !== 'system');
  const level2TargetTokens =
    params.minLevel === 2 ? Math.min(maxWindowTokens, Math.max(250, Math.floor(originalTokens * 0.45))) : targetTokens;
  const sysTokenCap = Math.max(160, Math.floor(level2TargetTokens * 0.35));
  const turnTokenCap = Math.max(200, Math.floor(level2TargetTokens * 0.65));
  const compactHandoff: PromptMessage[] = [
    ...(handoffSystems.length
      ? [
          {
            role: 'system' as const,
            content: clipTextToTokenBudget(handoffSystems.map((m) => m.content).join('\n\n'), sysTokenCap),
          },
        ]
      : []),
    ...handoffTurns.map((m) => ({
      role: m.role,
      content: clipTextToTokenBudget(
        m.content,
        Math.max(160, Math.floor(turnTokenCap / Math.max(1, handoffTurns.length))),
      ),
    })),
  ];
  const compactTokens = estimatePromptPayloadTokens(compactHandoff);
  if (
    compactHandoff.length > 0 &&
    (compactTokens < originalTokens * 0.9 || (params.minLevel === 2 && compactTokens < originalTokens))
  ) {
    return { level: 2, messages: compactHandoff };
  }
  return undefined;
}

/**
 * Resolves whether a deferred compaction summary should be re-injected for the active
 * attempt and redacts inline secrets before crossing provider boundaries.
 */
export function resolveFallbackCompactionSummary(params: {
  wantOwned: boolean;
  emergencyOverride: boolean;
  changedDestination: boolean;
  restrictHistory: boolean;
  preserveBoundedHistory: boolean;
  sameProviderFallback: boolean;
  handoffPolicy: CrossProviderHandoffPolicy;
  rawSummary: unknown;
}): string | undefined {
  const {
    wantOwned,
    emergencyOverride,
    changedDestination,
    restrictHistory,
    preserveBoundedHistory,
    sameProviderFallback,
    handoffPolicy,
    rawSummary,
  } = params;
  if (wantOwned || emergencyOverride) return undefined;
  const allowSummary =
    (!changedDestination && !restrictHistory) || (preserveBoundedHistory && handoffPolicy !== 'strict_always_ask');
  if (!allowSummary) return undefined;
  const trimmed = typeof rawSummary === 'string' ? rawSummary.trim() : '';
  if (!trimmed) return undefined;
  return preserveBoundedHistory && !sameProviderFallback ? redactHandoffText(trimmed) : trimmed;
}

/**
 * Re-injects a deferred native-CLI compaction summary when a turn falls back to a cold
 * or different runtime (`!wantOwned`), keeping `messages` and `systemSegments` in sync.
 */
export function applyFallbackCompactionSummary(params: {
  fallbackSummary?: string;
  messages: PromptMessage[];
  systemSegments?: SystemSegments;
}): { messages: PromptMessage[]; systemSegments?: SystemSegments } {
  const { fallbackSummary, messages, systemSegments } = params;
  if (!fallbackSummary) return { messages, systemSegments };
  if (systemSegments) {
    if (systemSegments.context.some((block) => block.source === 'compaction_summary')) {
      return { messages, systemSegments };
    }
    const nextSegments = appendSystemBlocks(systemSegments, 'context', [
      promptBlock('bot:compaction_summary', 'compaction_summary', fallbackSummary),
    ]);
    const nextRendered = renderSystemSegments(nextSegments);
    const firstSysIdx = messages.findIndex((msg) => msg.role === 'system');
    const nextMessages =
      firstSysIdx >= 0
        ? messages.map((msg, idx) => (idx === firstSysIdx ? { ...msg, content: nextRendered } : msg))
        : messages;
    return { messages: nextMessages, systemSegments: nextSegments };
  }
  const firstSysIdx = messages.findIndex((msg) => msg.role === 'system');
  if (firstSysIdx >= 0 && !messages[firstSysIdx]!.content.includes(fallbackSummary)) {
    return {
      messages: messages.map((msg, idx) =>
        idx === firstSysIdx ? { ...msg, content: `${msg.content}\n\n${fallbackSummary}` } : msg,
      ),
      systemSegments,
    };
  }
  return { messages, systemSegments };
}
