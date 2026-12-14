export interface PostSendClearGuard {
  arm(justSentText: string): void;
  disarm(): void;
  shouldSuppressChange(nextText: string): boolean;
}

function normalizeWords(value: string): string {
  return value.trim().replace(/\s+/g, ' ').toLowerCase();
}

/**
 * Checks whether `candidate` looks like a delayed iOS autocorrect/IME echo of
 * `justSent` rather than genuinely new user typing.
 */
function isLikelyAutocorrectEcho(justSent: string, candidate: string): boolean {
  const sentNorm = normalizeWords(justSent);
  const nextNorm = normalizeWords(candidate);
  if (!sentNorm || !nextNorm) return false;
  if (nextNorm === sentNorm) return true;
  if (nextNorm.startsWith(sentNorm) && nextNorm.length - sentNorm.length <= 4) return true;
  if (sentNorm.startsWith(nextNorm) && sentNorm.length - nextNorm.length <= 4) return true;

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
 * Guards against late iOS `UITextInput` autocorrect commits firing `onChangeText`
 * right after a message is sent and the composer draft has cleared to `""`.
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
      if (isLikelyAutocorrectEcho(armedText, nextText)) {
        return true;
      }
      // Genuine new user input disarms immediately.
      armedText = '';
      armedAt = 0;
      return false;
    },
  };
}
