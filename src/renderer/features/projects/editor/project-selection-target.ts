import { ensureSyntaxTree, language } from '@codemirror/language';
import { parser } from '@lezer/markdown';
import { computeFrontmatterEndPos } from './livePreviewExtension';
import { isolateHistory } from '@codemirror/commands';
import type { EditorView } from '@codemirror/view';
import { DEFAULT_PROJECT_DAILY_NOTE_PATH_TEMPLATE } from '../../../../shared/projects';
import { expandLocalDateTemplate, formatLocalYmd } from '../project-date-utils';
import { validDirectory } from '../project-entry-navigation';

const protectedMarkup = new Set([
  'FencedCode',
  'CodeBlock',
  'InlineCode',
  'Link',
  'Image',
  'LinkReference',
  'Autolink',
]);

function cutsMarkup(view: EditorView, from: number, to: number) {
  const { state } = view;
  const { doc } = state;
  // A partially parsed document is safe to copy, but not safe to rewrite.
  const tree = state.facet(language) ? ensureSyntaxTree(state, doc.lineAt(to).to) : parser.parse(doc.toString());
  if (!tree) return true;
  for (const pos of [from, to]) {
    for (let node = tree.resolve(pos, 1); node.parent; node = node.parent) {
      if (node.from < pos && pos < node.to && protectedMarkup.has(node.name)) return true;
    }
    // Wiki links are editor decorations, not nodes in the base Markdown grammar.
    const line = doc.lineAt(pos);
    const offset = pos - line.from;
    for (const match of line.text.matchAll(/!?\[\[[^[\]\r\n]+\]\]/g)) {
      if (match.index < offset && offset < match.index + match[0].length) return true;
    }
  }
  return false;
}

export function captureSelection(view: EditorView | undefined) {
  if (!view || view.state.readOnly || view.state.selection.ranges.length !== 1) return;
  const { doc, selection } = view.state;
  const { from, to } = selection.main;
  const text = doc.sliceString(from, to);
  if (!text.trim()) return;
  const left = doc.sliceString(doc.lineAt(from).from, from);
  const inWikiLink = left.lastIndexOf('[[') > left.lastIndexOf(']]');
  const frontmatter = computeFrontmatterEndPos(doc.sliceString(0, Math.min(doc.length, 16_384)));
  const canReplace = from >= frontmatter && !inWikiLink && !/[!\\]$/.test(left) && !cutsMarkup(view, from, to);
  const current = (editor: EditorView | undefined) =>
    editor === view && !editor.state.readOnly && editor.state.doc === doc && editor.state.selection === selection;
  return {
    text,
    current,
    canReplace,
    replace(editor: EditorView | undefined, path: string) {
      if (!canReplace || !current(editor) || !canLinkSelection(path)) return false;
      const insert =
        text.slice(0, text.length - text.trimStart().length) + '[[' + path + ']]' + text.slice(text.trimEnd().length);
      view.dispatch({
        changes: { from, to, insert },
        selection: { anchor: from + insert.length },
        annotations: isolateHistory.of('full'),
      });
      return true;
    },
  };
}

export function canLinkSelection(path: string) {
  return validDirectory(path) && /\.(md|markdown)$/i.test(path) && !/[#[\]\r\n]/.test(path);
}

export function suggestedSelectionTitle(text: string) {
  return Array.from(
    text
      .trim()
      .split('\n')[0]!
      .replace(/^#+\s*/, '')
      .replace(/[\\/:*?"<>|#[\]]/g, ' ')
      .replace(/\.{2,}/g, ' ')
      .trim(),
  )
    .slice(0, 42)
    .join('')
    .trim();
}

export function dailySelectionTarget(template?: string, date = new Date()) {
  const raw = template?.trim() || DEFAULT_PROJECT_DAILY_NOTE_PATH_TEMPLATE;
  const path = expandLocalDateTemplate(raw, date).replaceAll('\\', '/').replace(/\/+$/, '');
  const relPath = /\.(md|markdown|txt)$/i.test(path) ? path : path + '.md';
  if (!validDirectory(relPath) || relPath.includes('{{')) return;
  return { date: formatLocalYmd(date), relPath, section: '## Highlights' };
}
