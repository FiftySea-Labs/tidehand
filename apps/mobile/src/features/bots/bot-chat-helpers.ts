export const MAX_DRAFT_ATTACHMENTS = 8;
export const ATTACHMENT_UPLOAD_CONCURRENCY = 2;

export function computeRemainingAttachmentSlots(currentCount: number, max = MAX_DRAFT_ATTACHMENTS): number {
  const safeCount = Number.isFinite(currentCount) ? Math.max(0, Math.floor(currentCount)) : 0;
  return Math.max(0, max - safeCount);
}

export function appendDraftLine(prevDraft: string, nextLine: string): string {
  const trimmedNext = nextLine.trim();
  if (!trimmedNext) return prevDraft;
  const trimmedPrev = prevDraft.trim();
  return trimmedPrev ? `${trimmedPrev}\n${trimmedNext}` : trimmedNext;
}

export function isImageAttachmentDescriptor(input: { kind?: string; mimeType?: string }): boolean {
  if (input.kind === 'image') return true;
  return typeof input.mimeType === 'string' && input.mimeType.toLowerCase().startsWith('image/');
}

export function buildQuotedMessagePrefix(
  quote: { text: string; imageName?: string } | null,
  imageLabel: string,
  renderDisplayText: (text: string) => string,
): string {
  if (!quote) return '';
  if (quote.text.trim()) {
    return (renderDisplayText(quote.text).split('\n')[0] ?? '').slice(0, 160);
  }
  if (quote.imageName) {
    return `[${imageLabel}: ${quote.imageName}]`;
  }
  return '';
}

export interface BotHeaderRunSummary {
  runningCount: number;
  hasAwaiting: boolean;
  hasErr: boolean;
}

export function computeBotHeaderRunSummary(
  conversations: readonly { archived?: boolean; runtimeSummary?: { state?: string } }[],
  isStreaming: boolean,
): BotHeaderRunSummary {
  let runningCount = 0;
  let hasAwaiting = false;
  let hasErr = false;
  for (const conv of conversations) {
    if (conv.archived) continue;
    const st = conv.runtimeSummary?.state;
    if (st === 'awaiting') hasAwaiting = true;
    else if (st === 'error') hasErr = true;
    else if (st === 'running') runningCount += 1;
  }
  if (isStreaming && runningCount === 0) {
    runningCount = 1;
  }
  return { runningCount, hasAwaiting, hasErr };
}
