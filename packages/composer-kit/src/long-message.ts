/**
 * Shared long-message collapse thresholds, visual-line estimation heuristics,
 * and assistant fold summary builders for TideHand Desktop and Mobile.
 */

export const LONG_USER_LINES_DESKTOP = 8;
export const COLLAPSED_USER_LINES_DESKTOP = 6;
export const LONG_USER_LINES_MOBILE = 6;
export const COLLAPSED_USER_LINES_MOBILE = 5;
export const LONG_USER_LINES_AUTOMATION = 4;
export const COLLAPSED_USER_LINES_AUTOMATION = 3;

export const LONG_CODE_LINES = 28;
export const COLLAPSED_CODE_LINES = 18;

export const LONG_ASSISTANT_LINES = 26;
export const LONG_ASSISTANT_CHARS = 1_600;
export const LONG_ASSISTANT_HEIGHT_PX = 520;

const WIDE_CHAR_RE =
  /[\u1100-\u115f\u2e80-\u303e\u3041-\u33ff\u3400-\u4dbf\u4e00-\u9fff\ua000-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6]/g;

/** Conservative half-width character capacity per visual line. */
const HALF_WIDTH_PER_LINE_DESKTOP = 58;
const HALF_WIDTH_PER_LINE_MOBILE = 38;
const MIN_HALF_WIDTH_PER_LINE = 22;

export function estimateVisualLines(text: string, platform: 'desktop' | 'mobile' = 'desktop'): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  const capacity = platform === 'mobile' ? HALF_WIDTH_PER_LINE_MOBILE : HALF_WIDTH_PER_LINE_DESKTOP;
  let total = 0;
  for (const line of trimmed.split(/\r\n|\r|\n/)) {
    if (!line) {
      total += 1;
      continue;
    }
    const wide = line.match(WIDE_CHAR_RE)?.length ?? 0;
    const units = line.length + wide;
    total += Math.max(1, Math.ceil(units / capacity));
  }
  return total;
}

/** Fast upper-bound screen so short messages skip ResizeObserver mirror nodes completely. */
export function mayExceedVisualLineThreshold(text: string, threshold: number): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  const logicalLines = trimmed.split(/\r\n|\r|\n/).length;
  return logicalLines + (trimmed.length * 2) / MIN_HALF_WIDTH_PER_LINE > threshold;
}

export function shouldAutoCollapseUserMessage(
  text: string,
  options?: { platform?: 'desktop' | 'mobile'; automation?: boolean },
): { shouldCollapse: boolean; estimatedLines: number; clampLines: number; threshold: number } {
  const platform = options?.platform ?? 'desktop';
  const threshold = options?.automation
    ? LONG_USER_LINES_AUTOMATION
    : platform === 'mobile'
      ? LONG_USER_LINES_MOBILE
      : LONG_USER_LINES_DESKTOP;
  const clampLines = options?.automation
    ? COLLAPSED_USER_LINES_AUTOMATION
    : platform === 'mobile'
      ? COLLAPSED_USER_LINES_MOBILE
      : COLLAPSED_USER_LINES_DESKTOP;
  const estimatedLines = estimateVisualLines(text, platform);
  return {
    shouldCollapse: estimatedLines > threshold,
    estimatedLines,
    clampLines,
    threshold,
  };
}

export function isAssistantMessageCollapsible(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (trimmed.length >= LONG_ASSISTANT_CHARS) return true;
  return estimateVisualLines(trimmed, 'desktop') >= LONG_ASSISTANT_LINES;
}

export interface AssistantFoldSummary {
  headline: string;
  charCount: number;
  codeBlockCount: number;
}

/** Builds a calm 1-line summary for a user-collapsed long assistant message. */
export function buildAssistantFoldSummary(text: string): AssistantFoldSummary {
  const trimmed = text.trim();
  const codeBlockCount = Math.floor((trimmed.match(/```/g)?.length ?? 0) / 2);
  let headline = '';
  for (const rawLine of trimmed.split(/\r\n|\r|\n/)) {
    const cleaned = rawLine
      .replace(/^#{1,6}\s+/, '')
      .replace(/^[-*+]\s+/, '')
      .replace(/^>\s+/, '')
      .replace(/[*_`~]/g, '')
      .trim();
    if (cleaned && !cleaned.startsWith('```')) {
      headline = cleaned.slice(0, 72) + (cleaned.length > 72 ? '…' : '');
      break;
    }
  }
  return {
    headline: headline || trimmed.slice(0, 64),
    charCount: trimmed.length,
    codeBlockCount,
  };
}
