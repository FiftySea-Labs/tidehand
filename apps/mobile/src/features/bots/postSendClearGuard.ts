export interface PostSendClearGuard {
  arm(justSentText: string): void;
  disarm(): void;
  shouldSuppressChange(nextText: string): boolean;
}

const MAX_POST_SEND_PREFIX_TAIL_CHARS = 16;
// Matches a CJK prefix followed by 1..6 unconfirmed ASCII Pinyin syllables (with optional
// spaces/apostrophes inserted by iOS Chinese keyboards, e.g. "帮我看看 zui xin").
const CJK_PREFIX_WITH_ASCII_TAIL_RE =
  /^([\u3400-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af][^\n]*?[\u3400-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af\u3000-\u303f\uff00-\uffef])\s*([a-z']+(?:\s+[a-z']+){0,5})$/i;

function normalizeWords(value: string): string {
  return value.trim().replace(/\s+/g, ' ').toLowerCase();
}

/**
 * Checks whether `candidate` looks like a delayed iOS autocorrect, system dictation,
 * or CJK Pinyin IME echo of `justSent` rather than genuinely new user typing.
 */
export function isLikelyPostSendEcho(justSent: string, candidate: string): boolean {
  const sentNorm = normalizeWords(justSent);
  const nextNorm = normalizeWords(candidate);
  if (!sentNorm || !nextNorm) return false;
  if (nextNorm === sentNorm) return true;

  // Guard 1-character messages conservatively so typing a new sentence starting with the
  // same character (e.g. "好" -> "好的，谢谢") is never suppressed.
  if (sentNorm.length === 1) {
    return nextNorm.startsWith(sentNorm) && nextNorm.length - sentNorm.length <= 1;
  }

  // Late dictation / IME tail commit extending the just-sent prefix (e.g. "帮我看看最新" -> "帮我看看最新的新闻").
  if (nextNorm.startsWith(sentNorm) && nextNorm.length - sentNorm.length <= MAX_POST_SEND_PREFIX_TAIL_CHARS) {
    return true;
  }

  // Partial truncation echo from native text buffer reset.
  if (sentNorm.startsWith(nextNorm) && sentNorm.length - nextNorm.length <= 4) {
    return true;
  }

  // CJK draft with trailing unconfirmed ASCII Pinyin marked text committed on Send
  // (e.g. "帮我看看zuixin" -> "帮我看看最新").
  const pinyinMatch = CJK_PREFIX_WITH_ASCII_TAIL_RE.exec(sentNorm);
  if (pinyinMatch?.[1]) {
    const cjkPrefix = pinyinMatch[1].trimEnd();
    if (
      cjkPrefix.length >= 2 &&
      nextNorm.startsWith(cjkPrefix) &&
      nextNorm.length - cjkPrefix.length <= MAX_POST_SEND_PREFIX_TAIL_CHARS
    ) {
      return true;
    }
  }

  // Compare multi-word prefixes when iOS autocorrects only the final word upon Send.
  const sentWords = sentNorm.split(' ');
  const nextWords = nextNorm.split(' ');
  if (sentWords.length >= 2 && sentWords.length === nextWords.length) {
    const sharedPrefix = sentWords.slice(0, -1).every((word, idx) => word === nextWords[idx]);
    if (sharedPrefix) {
      const sentTail = sentWords[sentWords.length - 1] ?? '';
      const nextTail = nextWords[nextWords.length - 1] ?? '';
      if (
        sentTail.length >= 2 &&
        nextTail.length >= 2 &&
        sentTail[0] === nextTail[0] &&
        Math.abs(sentTail.length - nextTail.length) <= 3
      ) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Guards against late iOS `UITextInput` autocorrect, system dictation, and IME commits
 * firing `onChangeText` right after a message is sent and the composer draft has cleared to `""`.
 */
export function createPostSendClearGuard(options?: { windowMs?: number; now?: () => number }): PostSendClearGuard {
  const windowMs = options?.windowMs ?? 400;
  const now = options?.now ?? Date.now;
  let armedText = '';
  let armedAt = 0;

  return {
    arm(justSentText: string): void {
      const trimmed = justSentText.trim();
      if (!trimmed) {
        armedText = '';
        armedAt = 0;
        return;
      }
      armedText = trimmed;
      armedAt = now();
    },

    disarm(): void {
      armedText = '';
      armedAt = 0;
    },

    shouldSuppressChange(nextText: string): boolean {
      if (!armedText) return false;
      if (now() - armedAt > windowMs) {
        armedText = '';
        armedAt = 0;
        return false;
      }
      if (nextText === '') {
        // Confirming clear keeps guard armed for the remainder of the short window.
        return false;
      }
      if (isLikelyPostSendEcho(armedText, nextText)) {
        return true;
      }
      // Genuine new user input disarms immediately.
      armedText = '';
      armedAt = 0;
      return false;
    },
  };
}

export type SendSubmissionBlockReason = 'cooldown' | 'echo';

export interface SendSubmissionGate {
  /** Acquires the synchronous pre-clear commit lock to prevent same-frame re-entrancy. */
  beginCommit(): boolean;
  /** Validates cooldown / echo rules and records a committed send; returns a rollback token. */
  commitPayload(params: {
    text: string;
    hasPayloadExtras?: boolean;
  }): { allowed: true; token: number } | { allowed: false; reason: SendSubmissionBlockReason };
  /** Releases the synchronous commit lock once composer clearing and dispatch handoff start. */
  finishCommit(): void;
  /**
   * Clears cooldown & echo memory if the committed send fails and rolls back into the composer.
   * Returns `true` only when `token` matches the latest committed send so stale async failures
   * never disarm a newer send's guards.
   */
  rollback(token: number): boolean;
  /** Resets all state (used when switching BOT/Group/Session). */
  reset(): void;
}

/**
 * Prevents accidental double-sends from touch bounce, rapid duplicate taps, or late
 * voice/dictation/IME text echoes right after a message is committed on mobile.
 */
export function createSendSubmissionGate(options?: {
  cooldownMs?: number;
  echoWindowMs?: number;
  now?: () => number;
}): SendSubmissionGate {
  const cooldownMs = options?.cooldownMs ?? 350;
  const echoWindowMs = options?.echoWindowMs ?? 1200;
  const now = options?.now ?? Date.now;

  let committing = false;
  let seq = 0;
  let lastCommittedToken = 0;
  let lastCommittedAt = 0;
  let lastCommittedText = '';

  return {
    beginCommit(): boolean {
      if (committing) return false;
      committing = true;
      return true;
    },

    commitPayload({ text, hasPayloadExtras = false }) {
      const currentMs = now();
      const elapsed = lastCommittedAt > 0 ? currentMs - lastCommittedAt : Number.POSITIVE_INFINITY;
      const trimmed = text.trim();

      if (elapsed < cooldownMs) {
        return { allowed: false, reason: 'cooldown' };
      }
      if (!hasPayloadExtras && elapsed < echoWindowMs && trimmed && lastCommittedText) {
        if (isLikelyPostSendEcho(lastCommittedText, trimmed)) {
          return { allowed: false, reason: 'echo' };
        }
      }

      seq += 1;
      lastCommittedToken = seq;
      lastCommittedAt = currentMs;
      lastCommittedText = trimmed;
      return { allowed: true, token: seq };
    },

    finishCommit(): void {
      committing = false;
    },

    rollback(token: number): boolean {
      if (token > 0 && token === lastCommittedToken) {
        lastCommittedToken = 0;
        lastCommittedAt = 0;
        lastCommittedText = '';
        return true;
      }
      return false;
    },

    reset(): void {
      committing = false;
      lastCommittedToken = 0;
      lastCommittedAt = 0;
      lastCommittedText = '';
    },
  };
}

/**
 * Applies an explicit post-send commit signal to the iOS clear guard and native TextInput.
 * Only non-zero monotonic `sendCommitSeq` transitions arm the guard (when `sentText` is
 * non-empty) or disarm it (when a failed send rolls back with empty `sentText`).
 * Arbitrary draft edits (such as backspacing to `""`) never invoke this helper.
 */
export function applySendCommitToClearGuard(params: {
  platformOs: string;
  sendCommitSeq: number;
  lastHandledSeq: number;
  sentText: string;
  guard: PostSendClearGuard;
  clearNativeInput?: () => void;
}): number {
  const { platformOs, sendCommitSeq, lastHandledSeq, sentText, guard, clearNativeInput } = params;
  if (sendCommitSeq <= 0 || sendCommitSeq === lastHandledSeq) {
    return lastHandledSeq;
  }
  if (platformOs !== 'ios') {
    return sendCommitSeq;
  }
  const trimmed = sentText.trim();
  if (!trimmed) {
    guard.disarm();
    return sendCommitSeq;
  }
  guard.arm(trimmed);
  clearNativeInput?.();
  return sendCommitSeq;
}
