import { HostError, type Models, type PreparedRun, type Run } from '../../../shared/host';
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
 * Creates the host compaction summarizer with warm-prefix cache reuse for verified
 * pre-expiry compactions (reusing the session's `systemSegments`, message prefix, and
 * `promptCacheKey` to hit 0.1x cache reads) and automatic cold-summary fallback.
 */
export function createHostCompactionSummarizer(models: Models): CompactionSummarizer {
  return async ({ botId, sessionId, selection, messages, instructions, preExpiry, warmPrefix, nativeTarget }) => {
    if (preExpiry && nativeTarget) {
      try {
        const nativePrepared: PreparedRun = {
          selection,
          messages: [{ role: 'user', content: buildWarmCompactionInstruction(instructions) }],
          tools: [],
          sessionMode: 'resume_owned',
          sessionRef: nativeTarget.sessionRef,
          contextFingerprint: nativeTarget.contextFingerprint,
          metadata: {
            semanticCompaction: true,
            warmCacheReuse: true,
            nativeWarmCompaction: true,
          },
        };
        const nativeText = await runCompactionCall(models, botId, nativePrepared, sessionId ?? nativeTarget.sessionRef);
        if (nativeText && nativeText.length >= 24) return nativeText;
      } catch {
        // Fall back transparently to the warm prefix or cold compaction prompt below.
      }
    }

    if (preExpiry && warmPrefix && warmPrefix.messages.length > 0) {
      try {
        const coalescedWarm: Array<{ role: 'user' | 'assistant'; content: string }> = [];
        for (const msg of warmPrefix.messages) {
          if (msg.role !== 'user' && msg.role !== 'assistant') continue;
          const prev = coalescedWarm[coalescedWarm.length - 1];
          if (prev && prev.role === msg.role) {
            prev.content = `${prev.content}\n\n${msg.content}`;
          } else {
            coalescedWarm.push({ role: msg.role, content: msg.content });
          }
        }
        const instruction = buildWarmCompactionInstruction(instructions);
        const lastWarm = coalescedWarm[coalescedWarm.length - 1];
        if (lastWarm && lastWarm.role === 'user') {
          lastWarm.content = `${lastWarm.content}\n\n${instruction}`;
        } else {
          coalescedWarm.push({ role: 'user', content: instruction });
        }
        const warmPrepared: PreparedRun = {
          selection,
          systemSegments: warmPrefix.systemSegments,
          messages: [{ role: 'system', content: renderSystemSegments(warmPrefix.systemSegments) }, ...coalescedWarm],
          tools: warmPrefix.tools ?? [],
          sessionMode: 'new_ephemeral',
          metadata: {
            semanticCompaction: true,
            warmCacheReuse: true,
            promptCacheKeyOverride: warmPrefix.promptCacheKey,
          },
        };
        const warmText = await runCompactionCall(models, botId, warmPrepared, sessionId);
        if (warmText && warmText.length >= 24) return warmText;
      } catch {
        // Fall back transparently to the cold compaction prompt below.
      }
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
