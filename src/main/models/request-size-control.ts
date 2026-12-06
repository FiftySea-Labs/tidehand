import { statSync } from 'node:fs';
import type { PromptMessage, PromptPart } from '../../shared/host';

const MiB = 1024 * 1024;
export const DEFAULT_IMAGE_TRIGGER_BYTES = 12 * MiB;
export const DEFAULT_IMAGE_TARGET_BYTES = Math.floor(DEFAULT_IMAGE_TRIGGER_BYTES * 0.45);

export type RequestSizeModelFamily = 'gpt' | 'claude' | 'other';

export interface InlineMediaBudget {
  triggerBytes: number;
  targetBytes: number;
  triggerImages?: number;
  targetImages?: number;
}

export interface InlineMediaControlResult {
  messages: PromptMessage[];
  removedImages: number;
  retainedImages: number;
  retainedBytes: number;
  changed: boolean;
}

export function resolveModelMediaFamily(modelId = ''): RequestSizeModelFamily {
  const lower = modelId.toLowerCase();
  if (/(?:^|[/_-])(?:gpt|o[1-9]|codex)(?:[/_.-]|$)/u.test(lower)) return 'gpt';
  if (lower.includes('claude')) return 'claude';
  return 'other';
}

export function defaultFamilyImageLimits(
  family: RequestSizeModelFamily,
): { trigger: number; keep: number } | undefined {
  if (family === 'gpt') return { trigger: 50, keep: 22 };
  if (family === 'claude') return { trigger: 100, keep: 44 };
  return undefined;
}

export function defaultInlineMediaBudget(modelId: string, maxBodyBytes?: number): InlineMediaBudget {
  const family = resolveModelMediaFamily(modelId);
  const limits = defaultFamilyImageLimits(family);
  const triggerBytes =
    typeof maxBodyBytes === 'number' && maxBodyBytes > 0
      ? Math.min(DEFAULT_IMAGE_TRIGGER_BYTES, Math.floor(maxBodyBytes * 0.85))
      : DEFAULT_IMAGE_TRIGGER_BYTES;
  return {
    triggerBytes: Math.max(256 * 1024, triggerBytes),
    targetBytes: Math.max(128 * 1024, Math.floor(triggerBytes * 0.45)),
    ...(limits ? { triggerImages: limits.trigger, targetImages: limits.keep } : {}),
  };
}

export function tightenMediaBudgetAfterRejection(
  previous: InlineMediaBudget,
  observed?: { retainedBytes?: number; retainedImages?: number },
): InlineMediaBudget {
  const byteStep = Math.floor(previous.triggerBytes * 0.45);
  const observedByteStep =
    observed?.retainedBytes && observed.retainedBytes > 0
      ? Math.floor(observed.retainedBytes * 0.6)
      : Number.POSITIVE_INFINITY;
  const nextTriggerBytes = Math.max(64 * 1024, Math.min(byteStep, observedByteStep));
  const nextTargetBytes =
    observed?.retainedBytes && observed.retainedBytes > 0
      ? Math.max(32 * 1024, Math.min(Math.floor(nextTriggerBytes * 0.85), Math.floor(observed.retainedBytes * 0.55)))
      : Math.max(32 * 1024, Math.floor(nextTriggerBytes * 0.45));

  if (observed?.retainedImages === 1) {
    return {
      triggerBytes: nextTriggerBytes,
      targetBytes: nextTargetBytes,
      triggerImages: 0,
      targetImages: 0,
    };
  }
  const prevImages = previous.triggerImages ?? Math.max(2, observed?.retainedImages ?? 8);
  const imageStep = Math.floor(prevImages * 0.45);
  const observedImageStep =
    observed?.retainedImages && observed.retainedImages > 1
      ? Math.max(1, Math.floor(observed.retainedImages * 0.45))
      : Number.POSITIVE_INFINITY;
  const nextTriggerImages = Math.max(1, Math.min(imageStep, observedImageStep));
  const nextTargetImages = Math.max(1, Math.min(nextTriggerImages, Math.floor(nextTriggerImages * 0.5)));
  return {
    triggerBytes: nextTriggerBytes,
    targetBytes: nextTargetBytes,
    triggerImages: nextTriggerImages,
    targetImages: nextTargetImages,
  };
}

export function isRequestSizeOrImageLimitError(status: number, bodyText: string): boolean {
  if (status === 413) return true;
  if (status !== 400) return false;
  return /(?:request\s+too\s+large|payload\s+too\s+large|too\s+many\s+images|maximum\s+number\s+of\s+images|image\s+count\s+exceeds|exceeds\s+the\s+maximum\s+request\s+size)/iu.test(
    bodyText,
  );
}

function estimateBase64ImageBytes(path: string, customSize?: (p: string) => number): number {
  try {
    const rawBytes = customSize ? customSize(path) : statSync(path).size;
    return Math.ceil((Math.max(0, rawBytes) * 4) / 3) + 128;
  } catch {
    return 0;
  }
}

function buildOmittedImageStub(name: string, path: string, seenAssistant: boolean): string {
  return `[Media omitted to keep request within budget (${name}). ${seenAssistant ? 'An assistant reply already followed this image.' : 'Read this local file on demand if needed.'} Preserved read-only path: ${JSON.stringify(path)}]`;
}

/**
 * Applies historical-position hysteresis offloading for inline image attachments across a
 * message transcript. Offloading decisions advance strictly along historical positions so
 * untouched messages and previously offloaded placeholders remain byte-identical across
 * subsequent turns (preserving upstream KV prompt caches).
 */
export function applyInlineImageHysteresis(
  messages: readonly PromptMessage[],
  budget: InlineMediaBudget,
  options?: { measureFileBytes?: (path: string) => number; preserveLatestUserFirstImage?: boolean },
): InlineMediaControlResult {
  type ImageRef = {
    msgIdx: number;
    partIdx: number;
    path: string;
    name: string;
    estimatedWireBytes: number;
    assistantCountAtPos: number;
  };

  const refs: ImageRef[] = [];
  let assistantCount = 0;
  let lastUserMsgIdx = -1;
  for (let m = 0; m < messages.length; m += 1) {
    const msg = messages[m]!;
    if (msg.role === 'user') lastUserMsgIdx = m;
    if (msg.role === 'assistant') assistantCount += 1;
    if (!msg.parts?.length) continue;
    for (let p = 0; p < msg.parts.length; p += 1) {
      const part = msg.parts[p]!;
      if (part.type !== 'image') continue;
      refs.push({
        msgIdx: m,
        partIdx: p,
        path: part.path,
        name: part.name,
        estimatedWireBytes: estimateBase64ImageBytes(part.path, options?.measureFileBytes),
        assistantCountAtPos: assistantCount,
      });
    }
  }

  if (refs.length === 0) {
    return { messages: [...messages], removedImages: 0, retainedImages: 0, retainedBytes: 0, changed: false };
  }

  const preserveLatestFirst = options?.preserveLatestUserFirstImage !== false;
  const protectedRefIdx = preserveLatestFirst ? refs.findIndex((ref) => ref.msgIdx === lastUserMsgIdx) : -1;

  // Advance cumulatively in historical message order so prefix decisions never oscillate when new turns arrive.
  let prefixBytes = 0;
  let retainedImages = 0;
  const retainedQueue: number[] = [];
  let head = 0;
  const evicted = new Map<number, string>();
  const refByMsg = new Map<number, number[]>();
  refs.forEach((ref, idx) => {
    const list = refByMsg.get(ref.msgIdx) ?? [];
    list.push(idx);
    refByMsg.set(ref.msgIdx, list);
  });

  const compactAt = (currentAssistants: number) => {
    const byteCrossing = prefixBytes > budget.triggerBytes;
    const countCrossing = budget.triggerImages !== undefined && retainedImages > budget.triggerImages;
    while (
      (byteCrossing && prefixBytes > budget.targetBytes) ||
      (countCrossing && budget.targetImages !== undefined && retainedImages > budget.targetImages)
    ) {
      while (head < retainedQueue.length && retainedQueue[head] === protectedRefIdx) {
        head += 1;
      }
      if (head >= retainedQueue.length) break;
      const idx = retainedQueue[head++]!;
      const ref = refs[idx]!;
      const stub = buildOmittedImageStub(ref.name, ref.path, ref.assistantCountAtPos < currentAssistants);
      evicted.set(idx, stub);
      prefixBytes += Buffer.byteLength(stub, 'utf8') - ref.estimatedWireBytes;
      retainedImages -= 1;
    }
  };

  let runningAssistants = 0;
  for (let m = 0; m < messages.length; m += 1) {
    const msg = messages[m]!;
    if (msg.role === 'assistant') runningAssistants += 1;
    prefixBytes += Buffer.byteLength(msg.content, 'utf8') + 64;
    const msgRefs = refByMsg.get(m);
    if (msgRefs) {
      for (const idx of msgRefs) {
        prefixBytes += refs[idx]!.estimatedWireBytes;
        retainedImages += 1;
        retainedQueue.push(idx);
        compactAt(runningAssistants);
      }
    }
  }
  compactAt(runningAssistants);

  const retainedBytes = refs.reduce((sum, ref, idx) => (evicted.has(idx) ? sum : sum + ref.estimatedWireBytes), 0);

  if (evicted.size === 0) {
    return { messages: [...messages], removedImages: 0, retainedImages, retainedBytes, changed: false };
  }

  const evictedByKey = new Map<string, string>();
  for (const [idx, stub] of evicted.entries()) {
    const ref = refs[idx]!;
    evictedByKey.set(`${ref.msgIdx}:${ref.partIdx}`, stub);
  }

  const nextMessages: PromptMessage[] = messages.map((msg, mIdx) => {
    if (!msg.parts?.length) return msg;
    const appendedStubs: string[] = [];
    const nextParts: PromptPart[] = [];
    let touched = false;
    for (let pIdx = 0; pIdx < msg.parts.length; pIdx += 1) {
      const part = msg.parts[pIdx]!;
      const stub = evictedByKey.get(`${mIdx}:${pIdx}`);
      if (stub !== undefined) {
        touched = true;
        appendedStubs.push(stub);
      } else {
        nextParts.push(part);
      }
    }
    if (!touched) return msg;
    const nextContent = appendedStubs.length > 0 ? `${msg.content}\n\n${appendedStubs.join('\n')}` : msg.content;
    const remainingImages = nextParts.some((p) => p.type === 'image');
    return {
      ...msg,
      content: nextContent,
      ...(remainingImages ? { parts: nextParts } : { parts: undefined }),
    };
  });

  return {
    messages: nextMessages,
    removedImages: evicted.size,
    retainedImages,
    retainedBytes,
    changed: true,
  };
}
