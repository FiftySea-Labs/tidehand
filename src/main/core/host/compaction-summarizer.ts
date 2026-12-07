import {
  HostError,
  type ModelSelection,
  type Models,
  type PreparedRun,
  type PromptMessage,
  type Run,
} from '../../../shared/host';
import { renderSystemSegments } from '../../context/segments';
import {
  buildCompactionPrompt,
  buildWarmCompactionInstruction,
  type CompactionSummarizer,
} from '../../domains/context';

function buildCompactionRun(ephemeralId: string, botId: string, sessionId?: string): Run {
  const now = Date.now();
  return {
    id: ephemeralId,
    request: {
      requestId: ephemeralId,
      trigger: 'memory_review',
      executor: { kind: 'bot', id: botId },
      target: sessionId ? { sessionId } : {},
      input: {},
    },
    status: 'running',
    lastSeq: 0,
    text: '',
    createdAt: now,
    updatedAt: now,
  };
}

async function runCompactionCall(
  models: Models,
  botId: string,
  prepared: PreparedRun,
  sessionId?: string,
): Promise<string | undefined> {
  const ephemeralId = `compact:${botId}:${Date.now()}`;
  const signal = AbortSignal.timeout(45_000);
  let streamed = '';
  const result = await models.execute({
    run: buildCompactionRun(ephemeralId, botId, sessionId),
    prepared,
    signal,
    attempt: () => `attempt:${ephemeralId}`,
    delta: (chunk) => {
      streamed += chunk;
    },
    phase: () => {},
    callTool: async () => {
      throw new HostError('COMPACTION_TOOLS_DISABLED');
    },
    ask: async () => {
      throw new HostError('COMPACTION_INTERACTION_DISABLED');
    },
  });
  const text = (result.text ?? streamed).trim();
  return text || undefined;
}

/**
 * Creates the host compaction summarizer with:
 * 1. Runtime-native compaction (`claude` `/compact`, `codex` `thread/compact/start`,
 *    and `pi` `compact` RPC + `get_session_stats`) via `models.compactNativeSession`;
 * 2. Warm-prefix cache reuse for verified `host_warm_session` sessions
 *    (prioritized ahead of native compaction during `preExpiry` so 1h prompt caches
 *    reuse warm prefixes at 0.1x read cost);
 * 3. Transparent cold-summary fallback when native or warm paths are unavailable or fail.
 */
export function createHostCompactionSummarizer(models: Models): CompactionSummarizer {
  return async ({
    botId,
    sessionId,
    selection,
    messages,
    instructions,
    preExpiry,
    warmPrefix,
    nativeTarget,
    onNativeCompacted,
  }) => {
    const tryNativeCompaction = async (): Promise<string | undefined> => {
      if (!nativeTarget || !models.compactNativeSession) return undefined;
      try {
        const nativeResult = await models.compactNativeSession({
          botId,
          sessionId: sessionId ?? nativeTarget.sessionRef,
          harnessSessionKey: nativeTarget.harnessSessionKey,
          expectedFingerprint: nativeTarget.contextFingerprint,
          ...(nativeTarget.cwd ? { cwd: nativeTarget.cwd } : {}),
          selection,
          instructions,
          signal: AbortSignal.timeout(60_000),
        });
        if (nativeResult.status === 'compacted') {
          onNativeCompacted?.({ ...(nativeResult.usage ? { usage: nativeResult.usage } : {}) });
          return nativeResult.summary?.trim() || 'Compacted in-place by native runtime session to preserve context.';
        }
      } catch {
        // Fall back transparently below without polluting the runtime thread.
      }
      return undefined;
    };

    const tryWarmPrefixCompaction = async (): Promise<string | undefined> => {
      if (!warmPrefix || warmPrefix.messages.length === 0) return undefined;
      try {
        const coalescedWarm: PromptMessage[] = [];
        for (const msg of warmPrefix.messages) {
          if (msg.role !== 'user' && msg.role !== 'assistant') continue;
          const prev = coalescedWarm[coalescedWarm.length - 1];
          if (prev && prev.role === msg.role) {
            const prevText = prev.content;
            prev.content = `${prevText}\n\n${msg.content}`;
            if (prev.parts?.length || msg.parts?.length) {
              const prevParts = prev.parts ?? (prevText ? [{ type: 'text' as const, text: prevText }] : []);
              const msgParts = msg.parts ?? (msg.content ? [{ type: 'text' as const, text: msg.content }] : []);
              prev.parts = [...prevParts, ...msgParts];
            }
          } else {
            coalescedWarm.push({
              role: msg.role,
              content: msg.content,
              ...(msg.parts?.length ? { parts: msg.parts.map((part) => ({ ...part })) } : {}),
            });
          }
        }
        const instruction = buildWarmCompactionInstruction(instructions);
        const lastWarm = coalescedWarm[coalescedWarm.length - 1];
        if (lastWarm && lastWarm.role === 'user') {
          lastWarm.content = `${lastWarm.content}\n\n${instruction}`;
          if (lastWarm.parts?.length) {
            const firstTextIdx = lastWarm.parts.findIndex((part) => part.type === 'text');
            if (firstTextIdx >= 0 && lastWarm.parts[firstTextIdx]?.type === 'text') {
              lastWarm.parts[firstTextIdx] = {
                type: 'text',
                text: `${lastWarm.parts[firstTextIdx].text}\n\n${instruction}`,
              };
            } else {
              lastWarm.parts.push({ type: 'text', text: instruction });
            }
          }
        } else {
          coalescedWarm.push({ role: 'user', content: instruction });
        }
        const hasImages = coalescedWarm.some((msg) => msg.parts?.some((part) => part.type === 'image'));
        const pinnedSelection: ModelSelection | undefined =
          warmPrefix.connectionId && warmPrefix.modelId
            ? {
                ...(selection?.effort !== undefined ? { effort: selection.effort } : {}),
                ...(selection?.fast !== undefined ? { fast: selection.fast } : {}),
                kind: 'direct',
                connectionId: warmPrefix.connectionId,
                modelId: warmPrefix.modelId,
              }
            : undefined;
        const warmPrepared: PreparedRun = {
          selection: pinnedSelection ?? selection,
          systemSegments: warmPrefix.systemSegments,
          messages: [{ role: 'system', content: renderSystemSegments(warmPrefix.systemSegments) }, ...coalescedWarm],
          tools: warmPrefix.tools ?? [],
          sessionMode: 'new_ephemeral',
          metadata: {
            semanticCompaction: true,
            warmCacheReuse: true,
            promptCacheKeyOverride: warmPrefix.promptCacheKey,
            ...(hasImages ? { hasImages: true } : {}),
          },
        };
        const warmText = await runCompactionCall(models, botId, warmPrepared, sessionId);
        if (warmText && warmText.length >= 24) return warmText;
      } catch {
        // Fall back transparently below.
      }
      return undefined;
    };

    if (preExpiry && warmPrefix) {
      const warmSummary = await tryWarmPrefixCompaction();
      if (warmSummary) return warmSummary;
      const nativeSummary = await tryNativeCompaction();
      if (nativeSummary) return nativeSummary;
    } else {
      const nativeSummary = await tryNativeCompaction();
      if (nativeSummary) return nativeSummary;
      const warmSummary = await tryWarmPrefixCompaction();
      if (warmSummary) return warmSummary;
    }

    const promptMessages = buildCompactionPrompt(messages, instructions);
    return runCompactionCall(
      models,
      botId,
      {
        selection,
        messages: promptMessages,
        tools: [],
        sessionMode: 'new_ephemeral',
        metadata: { semanticCompaction: true },
      },
      sessionId,
    );
  };
}
