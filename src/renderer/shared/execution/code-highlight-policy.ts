export const LONG_STREAMING_CODE_DEFER_CHARS = 4_000;
export const LONG_STREAMING_CODE_DEFER_LINES = 80;

/**
 * Defers expensive `@speed-highlight/core` passes while an active streaming tail code block
 * exceeds 4,000 characters or 80 lines, highlighting once on fence close / stream completion.
 */
export function shouldDeferStreamingCodeHighlight(params: {
  streaming: boolean;
  isStreamingTail: boolean;
  codeLength: number;
  lineCount: number;
}): boolean {
  if (!params.streaming || !params.isStreamingTail) return false;
  return params.codeLength >= LONG_STREAMING_CODE_DEFER_CHARS || params.lineCount >= LONG_STREAMING_CODE_DEFER_LINES;
}

/**
 * Returns true when the user currently has a non-collapsed text selection intersecting `node`
 * so DOM `innerHTML` syntax highlighting replacement waits until selection leaves the block.
 */
export function selectionIntersectsNode(node: HTMLElement | undefined): boolean {
  if (!node || typeof document === 'undefined') return false;
  const sel = document.getSelection?.();
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) return false;
  try {
    return sel.containsNode(node, true);
  } catch {
    return false;
  }
}

export function createSelectionSafeCommitter<T>(
  getNode: () => HTMLElement | undefined,
  apply: (value: T) => void,
): { commit: (value: T) => void; dispose: () => void } {
  let pending: T | undefined;
  const onSelectionChange = () => {
    if (pending === undefined || selectionIntersectsNode(getNode())) return;
    const next = pending;
    pending = undefined;
    apply(next);
  };
  if (typeof document !== 'undefined') document.addEventListener('selectionchange', onSelectionChange);
  return {
    commit(value: T) {
      if (selectionIntersectsNode(getNode())) {
        pending = value;
        return;
      }
      pending = undefined;
      apply(value);
    },
    dispose() {
      pending = undefined;
      if (typeof document !== 'undefined') document.removeEventListener('selectionchange', onSelectionChange);
    },
  };
}
