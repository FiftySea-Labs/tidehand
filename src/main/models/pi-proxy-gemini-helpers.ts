import type { Data } from '../../shared/host';
import { record, str } from './types';

/**
 * Extracts Gemini `functionCall` names into `assistantCallNameById` keyed by explicit
 * `functionCall.id` and positional `gemini:<name>:<seq>` fallback IDs.
 */
export function collectGeminiCallNames(
  upstreamGeminiContents: readonly Data[],
  assistantCallNameById: Map<string, string>,
): void {
  let geminiCallSeq = 0;
  for (const item of upstreamGeminiContents) {
    const parts = Array.isArray(item.parts) ? item.parts.map(record) : [];
    for (const part of parts) {
      if (!part.functionCall) continue;
      const fnCall = record(part.functionCall);
      const fnName = str(fnCall.name);
      if (!fnName) continue;
      geminiCallSeq += 1;
      const fnId = str(fnCall.id);
      if (fnId) {
        assistantCallNameById.set(fnId, fnName);
      }
      assistantCallNameById.set(`gemini:${fnName}:${geminiCallSeq}`, fnName);
    }
  }
}

/**
 * Identifies local tool-error `functionResponse` entries in Gemini continuation turns
 * symmetrically with OpenAI Chat, Responses, and Anthropic handlers.
 */
export function collectGeminiLocalErrorToolIds(
  upstreamGeminiContents: readonly Data[],
  classifyLocalError: (rawCallId: string, rawText: string) => boolean,
): string[] {
  const localErrorIds: string[] = [];
  let geminiRespSeq = 0;
  for (const item of upstreamGeminiContents) {
    const parts = Array.isArray(item.parts) ? item.parts.map(record) : [];
    for (const part of parts) {
      if (!part.functionResponse) continue;
      const fnResp = record(part.functionResponse);
      const fnName = str(fnResp.name);
      if (!fnName) continue;
      geminiRespSeq += 1;
      const fnId = str(fnResp.id);
      const effectiveId = fnId ?? `gemini:${fnName}:${geminiRespSeq}`;
      const respPayload = record(fnResp.response);
      const respText =
        str(respPayload.error) ??
        str(respPayload.result) ??
        str(respPayload.output) ??
        (typeof fnResp.response === 'string' ? fnResp.response : JSON.stringify(fnResp.response ?? ''));
      if (classifyLocalError(effectiveId, respText)) {
        localErrorIds.push(effectiveId);
      }
    }
  }
  return localErrorIds;
}

/**
 * Builds verified Gemini continuation turns retaining only host-completed or locally
 * recovered tool calls/responses and authorized mid-turn steers, rewriting local
 * validation error payloads to their bounded sanitized notice.
 */
export function buildVerifiedGeminiContinuation(params: {
  upstreamGeminiContents: readonly Data[];
  allowedToolCallIds: ReadonlySet<string>;
  completedTools: ReadonlySet<string>;
  sanitizedLocalErrorContent: ReadonlyMap<string, string>;
  authorizedGeminiSteerByIndex: ReadonlyMap<number, string>;
}): Data[] {
  const {
    upstreamGeminiContents,
    allowedToolCallIds,
    completedTools,
    sanitizedLocalErrorContent,
    authorizedGeminiSteerByIndex,
  } = params;
  const geminiContinuation: Data[] = [];
  let geminiCallSeq = 0;
  let geminiRespSeq = 0;
  for (let idx = 0; idx < upstreamGeminiContents.length; idx += 1) {
    const item = upstreamGeminiContents[idx]!;
    const steerText = authorizedGeminiSteerByIndex.get(idx);
    if (steerText !== undefined) {
      geminiContinuation.push({ role: 'user', parts: [{ text: steerText }] });
      continue;
    }
    const parts = Array.isArray(item.parts) ? item.parts.map(record) : [];
    const hasFnCall = parts.some((part) => Boolean(part.functionCall));
    const hasFnResp = parts.some((part) => Boolean(part.functionResponse));
    if (hasFnCall) {
      const verifiedParts: Data[] = [];
      let verifiedCallCount = 0;
      for (const part of parts) {
        if (part.functionCall) {
          geminiCallSeq += 1;
          const fnCall = record(part.functionCall);
          const fnName = str(fnCall.name) ?? 'tool';
          const fnId = str(fnCall.id);
          const syntheticId = `gemini:${fnName}:${geminiCallSeq}`;
          const allowed = fnId
            ? allowedToolCallIds.has(fnId)
            : allowedToolCallIds.has(syntheticId) || allowedToolCallIds.size >= geminiCallSeq;
          if (allowed) {
            verifiedCallCount += 1;
            verifiedParts.push(part);
          }
        } else {
          verifiedParts.push(part);
        }
      }
      if (verifiedCallCount > 0) {
        geminiContinuation.push({ ...item, parts: verifiedParts });
      }
    } else if (hasFnResp) {
      const verifiedParts: Data[] = [];
      let verifiedRespCount = 0;
      for (const part of parts) {
        if (part.functionResponse) {
          geminiRespSeq += 1;
          const fnResp = record(part.functionResponse);
          const fnName = str(fnResp.name) ?? 'tool';
          const fnId = str(fnResp.id);
          const effectiveId = fnId ?? `gemini:${fnName}:${geminiRespSeq}`;
          const allowed = fnId
            ? allowedToolCallIds.has(fnId)
            : allowedToolCallIds.has(effectiveId) ||
              (completedTools.size >= geminiRespSeq && allowedToolCallIds.size >= geminiRespSeq);
          if (allowed) {
            verifiedRespCount += 1;
            const sanitized = sanitizedLocalErrorContent.get(effectiveId);
            verifiedParts.push(
              sanitized !== undefined
                ? {
                    ...part,
                    functionResponse: {
                      ...fnResp,
                      response: { error: sanitized },
                    },
                  }
                : part,
            );
          }
        } else {
          verifiedParts.push(part);
        }
      }
      if (verifiedRespCount > 0) {
        geminiContinuation.push({ ...item, parts: verifiedParts });
      }
    } else if (item.role === 'model' && authorizedGeminiSteerByIndex.has(idx + 1)) {
      geminiContinuation.push(item);
    }
  }
  return geminiContinuation;
}
