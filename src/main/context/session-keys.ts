import { createHash } from 'node:crypto';

/**
 * Computes the canonical `harness_sessions` primary key shared across model dispatch
 * and pre-expiry / native compaction lookups.
 */
export function computeHarnessSessionKey(executorId: string, sessionRef: string): string {
  return createHash('sha256')
    .update(JSON.stringify([executorId, sessionRef]))
    .digest('hex');
}

/**
 * Derives the opaque <=64-char upstream prompt cache routing key from a canonical
 * `harness_sessions` key.
 */
export function computeSessionPromptCacheKey(harnessSessionKey: string): string {
  return `th_${harnessSessionKey.slice(0, 32)}`;
}

/**
 * Derives the exact upstream prompt cache routing key for an owned BOT session.
 */
export function computeBotSessionPromptCacheKey(botId: string, sessionId: string): string {
  return computeSessionPromptCacheKey(computeHarnessSessionKey(botId, sessionId));
}
