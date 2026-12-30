import type { MarkdownTextEdit } from '@tidehand/composer-kit';

export function captureSnippetSelection(document: string, selection: { start: number; end: number }) {
  const from = Math.max(0, Math.min(selection.start, selection.end, document.length));
  const to = Math.max(from, Math.min(Math.max(selection.start, selection.end), document.length));
  return { document, from, to, text: document.slice(from, to) };
}

export function insertSavedSnippet(
  current: string,
  snapshot: ReturnType<typeof captureSnippetSelection>,
  text: string,
): MarkdownTextEdit | null {
  if (current !== snapshot.document) return null;
  const { from, to } = snapshot;
  return {
    text: current.slice(0, from) + text + current.slice(to),
    changeFrom: from,
    changeTo: to,
    insertedText: text,
    selectionStart: from + text.length,
    selectionEnd: from + text.length,
  };
}
