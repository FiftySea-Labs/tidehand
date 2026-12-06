import { HostError, type Models, type PreparedRun, type Run } from '../../../shared/host';
import { renderSystemSegments } from '../../context/segments';
import {
  buildCompactionPrompt,
  buildWarmCompactionInstruction,
  type CompactionSummarizer,
} from '../../domains/context';

function buildCompactionRun(ephemeralId: string, botId: string): Run {
  const now = Date.now();
  return {
    id: ephemeralId,
    request: {
      requestId: ephemeralId,
      trigger: 'memory_review',
      executor: { kind: 'bot', id: botId },
      target: {},
      input: {},
    },
    status: 'running',
    lastSeq: 0,
    text: '',
    createdAt: now,
    updatedAt: now,
  };
}

async function runCompactionCall(models: Models, botId: string, prepared: PreparedRun): Promise<string | undefined> {
  const ephemeralId = `compact:${botId}:${Date.now()}`;
  const signal = AbortSignal.timeout(45_000);
  let streamed = '';
  const result = await models.execute({
    run: buildCompactionRun(ephemeralId, botId),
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
  return async ({ botId, selection, messages, instructions, preExpiry, warmPrefix }) => {
    if (preExpiry && warmPrefix && warmPrefix.messages.length > 0) {
      try {
        const warmPrepared: PreparedRun = {
          selection,
          systemSegments: warmPrefix.systemSegments,
          messages: [
            { role: 'system', content: renderSystemSegments(warmPrefix.systemSegments) },
            ...warmPrefix.messages,
            { role: 'user', content: buildWarmCompactionInstruction(instructions) },
          ],
          tools: [],
          sessionMode: 'new_ephemeral',
          metadata: {
            semanticCompaction: true,
            warmCacheReuse: true,
            promptCacheKeyOverride: warmPrefix.promptCacheKey,
          },
        };
        const warmText = await runCompactionCall(models, botId, warmPrepared);
        if (warmText && warmText.length >= 24) return warmText;
      } catch {
        // Fall back transparently to the cold compaction prompt below.
      }
    }

    const promptMessages = buildCompactionPrompt(messages, instructions);
    return runCompactionCall(models, botId, {
      selection,
      messages: promptMessages,
      tools: [],
      sessionMode: 'new_ephemeral',
      metadata: { semanticCompaction: true },
    });
  };
}
