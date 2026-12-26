import { createHash } from 'node:crypto';
import { scrubAutoReviewText, type AutoReviewUserIntent } from './auto-review-contract';

export interface HostMessageLike {
  readonly role?: string;
  readonly text?: string;
}

const MAX_EARLIER_USER_MESSAGES = 4;
const MAX_TOTAL_INTENT_CHARS = 3_000;
const MAX_CURRENT_MESSAGE_CHARS = 1_600;
const MAX_EARLIER_MESSAGE_CHARS = 500;

/**
 * Extracts a bounded, secret-scrubbed `AutoReviewUserIntent` projection exclusively
 * from host-persisted `role === 'user'` messages (never trusting assistant, tool, or
 * system output as user authorization).
 */
export function buildAutoReviewUserIntent(
  messages: readonly HostMessageLike[],
  fallbackCurrentText?: string,
): AutoReviewUserIntent {
  const userTexts: string[] = [];
  for (const msg of messages) {
    if (msg.role !== 'user') continue;
    const raw = typeof msg.text === 'string' ? msg.text.trim() : '';
    if (!raw) continue;
    userTexts.push(raw);
  }
  if (userTexts.length === 0 && typeof fallbackCurrentText === 'string' && fallbackCurrentText.trim()) {
    userTexts.push(fallbackCurrentText.trim());
  }

  if (userTexts.length === 0) {
    return {
      currentUserMessage: '',
      earlierUserMessages: [],
      historyOmitted: false,
      intentHash: createHash('sha256').update('empty-intent').digest('hex'),
    };
  }

  const rawCurrent = userTexts[userTexts.length - 1]!;
  const currentUserMessage = scrubAutoReviewText(rawCurrent, MAX_CURRENT_MESSAGE_CHARS);
  let remainingBudget = Math.max(0, MAX_TOTAL_INTENT_CHARS - currentUserMessage.length);

  const precedingRaw = userTexts.slice(0, -1);
  let historyOmitted = precedingRaw.length > MAX_EARLIER_USER_MESSAGES;
  const candidateEarlier = precedingRaw.slice(-MAX_EARLIER_USER_MESSAGES);

  const selectedReversed: string[] = [];
  for (let i = candidateEarlier.length - 1; i >= 0; i -= 1) {
    if (remainingBudget < 40) {
      historyOmitted = true;
      break;
    }
    const perLimit = Math.min(MAX_EARLIER_MESSAGE_CHARS, remainingBudget);
    const cleaned = scrubAutoReviewText(candidateEarlier[i]!, perLimit);
    if (!cleaned) continue;
    selectedReversed.push(cleaned);
    remainingBudget = Math.max(0, remainingBudget - cleaned.length);
  }
  const earlierUserMessages = selectedReversed.reverse();
  if (rawCurrent.length > MAX_CURRENT_MESSAGE_CHARS) {
    historyOmitted = true;
  }

  const intentHash = createHash('sha256')
    .update(JSON.stringify({ currentUserMessage, earlierUserMessages, historyOmitted }))
    .digest('hex');

  return {
    currentUserMessage,
    earlierUserMessages,
    historyOmitted,
    intentHash,
  };
}
