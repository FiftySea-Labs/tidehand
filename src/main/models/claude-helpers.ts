import type { Data, PromptMessage, RunUsage } from '../../shared/host';
import { defaultInlineImagePreprocessor } from './inline-image-preprocessor';
import type { ListedModel } from './types';

export const DEFAULT_CLAUDE_MODELS: ListedModel[] = [
  {
    modelId: 'claude-opus-5',
    name: 'Claude Opus 5',
    modelKey: 'anthropic/claude-opus-5',
    contextWindow: 1_000_000,
    maxOutput: 64_000,
    images: true,
    efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    tools: true,
  },
  {
    modelId: 'claude-sonnet-5',
    name: 'Claude Sonnet 5',
    modelKey: 'anthropic/claude-sonnet-5',
    contextWindow: 1_000_000,
    maxOutput: 64_000,
    images: true,
    efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    tools: true,
  },
  {
    modelId: 'claude-haiku-4-5',
    name: 'Claude Haiku 4.5',
    modelKey: 'anthropic/claude-haiku-4-5',
    contextWindow: 200_000,
    maxOutput: 64_000,
    images: true,
    efforts: ['low', 'medium', 'high'],
    tools: true,
  },
];

export async function buildClaudeContentBlocks(
  promptMessages: PromptMessage[],
  envelopeText: string,
  signal: AbortSignal,
): Promise<Data[] | undefined> {
  const images = promptMessages.flatMap((message) =>
    message.role === 'user' ? (message.parts?.filter((part) => part.type === 'image') ?? []) : [],
  );
  if (images.length === 0) return undefined;
  const blocks: Data[] = envelopeText.trim().length > 0 ? [{ type: 'text', text: envelopeText }] : [];
  for (const img of images) {
    const encoded = await defaultInlineImagePreprocessor.prepareFromPath({
      path: img.path,
      name: img.name,
      mimeType: img.mimeType,
      signal,
    });
    if ('base64' in encoded) {
      blocks.push({
        type: 'image',
        source: { type: 'base64', media_type: encoded.mimeType, data: encoded.base64 },
      });
    } else {
      blocks.push({ type: 'text', text: encoded.omittedNotice });
    }
  }
  return blocks;
}

export function mergeClaudeMessageUsage(prev: RunUsage | undefined, next: RunUsage): RunUsage {
  if (!prev) return next;
  const inputTokens = Math.max(prev.inputTokens ?? 0, next.inputTokens ?? 0);
  const outputTokens = Math.max(prev.outputTokens ?? 0, next.outputTokens ?? 0);
  const cacheReadTokens = Math.max(
    prev.cacheReadTokens ?? prev.cachedTokens ?? 0,
    next.cacheReadTokens ?? next.cachedTokens ?? 0,
  );
  const cacheWriteTokens = Math.max(prev.cacheWriteTokens ?? 0, next.cacheWriteTokens ?? 0);
  const reasoningTokens = Math.max(prev.reasoningTokens ?? 0, next.reasoningTokens ?? 0);
  const contextTokens =
    prev.contextTokens !== undefined || next.contextTokens !== undefined
      ? Math.max(prev.contextTokens ?? 0, next.contextTokens ?? 0)
      : undefined;
  const totalTokens = inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens + reasoningTokens;
  return {
    ...prev,
    ...next,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    ...(cacheReadTokens > 0 ? { cachedTokens: cacheReadTokens } : {}),
    ...(reasoningTokens > 0 ? { reasoningTokens } : {}),
    totalTokens,
    ...(contextTokens !== undefined && contextTokens > 0 ? { contextTokens } : {}),
  };
}
