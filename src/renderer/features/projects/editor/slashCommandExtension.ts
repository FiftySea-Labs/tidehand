import { ensureSyntaxTree, language } from '@codemirror/language';
import { parser } from '@lezer/markdown';
import { fillProjectSnippet, snippetContext } from '@tidehand/remote-protocol';
import { insertWritingModule } from './snippet-fields';
import { builtinWritingModule, type ProjectSnippetKind } from '@tidehand/composer-kit';
import type { Completion, CompletionContext, CompletionResult } from '@codemirror/autocomplete';

export type SlashCommandId =
  | 'h1'
  | 'h2'
  | 'h3'
  | 'todo'
  | 'list'
  | 'num'
  | 'quote'
  | 'callout'
  | 'code'
  | 'mermaid'
  | 'table'
  | 'math'
  | 'hr'
  | 'date'
  | 'time'
  | 'link'
  | 'meeting'
  | 'excerpt'
  | 'template'
  | 'ai'
  | 'image';

interface SlashItem {
  id: SlashCommandId;
  label: string;
  defaultDetail: string;
  keywords: string;
  snippet: string;
  caretOffset?: number;
  action?: 'upload_image' | 'insert_template' | 'inline_ai';
}

const SLASH_ITEMS: readonly SlashItem[] = [
  { id: 'h1', label: '/h1', defaultDetail: 'Heading 1', keywords: 'h1 heading title biaoti', snippet: '# ' },
  { id: 'h2', label: '/h2', defaultDetail: 'Heading 2', keywords: 'h2 heading subtitle erji', snippet: '## ' },
  { id: 'h3', label: '/h3', defaultDetail: 'Heading 3', keywords: 'h3 heading sanji', snippet: '### ' },
  {
    id: 'todo',
    label: '/todo',
    defaultDetail: 'Task checklist',
    keywords: 'todo task check daiban',
    snippet: '- [ ] ',
  },
  { id: 'list', label: '/list', defaultDetail: 'Bullet list', keywords: 'list bullet liebiao', snippet: '- ' },
  { id: 'num', label: '/num', defaultDetail: 'Numbered list', keywords: 'num ordered youxu', snippet: '1. ' },
  { id: 'quote', label: '/quote', defaultDetail: 'Blockquote', keywords: 'quote yinyong', snippet: '> ' },
  {
    id: 'callout',
    label: '/callout',
    defaultDetail: 'Note callout',
    keywords: 'callout note tip warn tishi',
    snippet: '> [!NOTE]\n> ',
  },
  {
    id: 'code',
    label: '/code',
    defaultDetail: 'Fenced code block',
    keywords: 'code fence daima',
    snippet: '```\n\n```',
    caretOffset: 4,
  },
  {
    id: 'mermaid',
    label: '/mermaid',
    defaultDetail: 'Mermaid diagram',
    keywords: 'mermaid diagram chart liuchengtu',
    snippet: '```mermaid\nflowchart LR\n  A[Start] --> B[End]\n```',
    caretOffset: 24,
  },
  {
    id: 'table',
    label: '/table',
    defaultDetail: 'GFM table',
    keywords: 'table grid biaoge',
    snippet: '| Column 1 | Column 2 |\n| :--- | :--- |\n|  |  |',
    caretOffset: 2,
  },
  {
    id: 'math',
    label: '/math',
    defaultDetail: 'Math block',
    keywords: 'math latex katex gongshi',
    snippet: '$$\n\n$$',
    caretOffset: 3,
  },
  {
    id: 'hr',
    label: '/hr',
    defaultDetail: 'Horizontal divider',
    keywords: 'hr divider line fengexian',
    snippet: '---\n',
  },
  {
    id: 'date',
    label: '/date',
    defaultDetail: 'Today ISO date',
    keywords: 'date today riqi',
    snippet: '__TODAY__',
  },
  {
    id: 'time',
    label: '/time',
    defaultDetail: 'Current time HH:MM',
    keywords: 'time clock shijian',
    snippet: '__TIME__',
  },
  {
    id: 'link',
    label: '/link',
    defaultDetail: 'Insert wiki-link',
    keywords: 'link wikilink note shuanglian',
    snippet: '[[]]',
    caretOffset: 2,
  },
  {
    id: 'meeting',
    label: '/meeting',
    defaultDetail: 'Meeting notes',
    keywords: 'meeting minutes huiyi jiyao huiyijiyao',
    snippet: '',
  },
  { id: 'excerpt', label: '/excerpt', defaultDetail: 'Excerpt', keywords: 'excerpt quote zhailu', snippet: '' },
  {
    id: 'template',
    label: '/template',
    defaultDetail: 'Insert document template',
    keywords: 'template moban snippet',
    snippet: '',
    action: 'insert_template',
  },
  {
    id: 'ai',
    label: '/ai',
    defaultDetail: 'Draft or write with AI at cursor',
    keywords: 'ai write draft generate xuxie',
    snippet: '',
    action: 'inline_ai',
  },
  {
    id: 'image',
    label: '/image',
    defaultDetail: 'Insert local image',
    keywords: 'image img photo tupian',
    snippet: '',
    action: 'upload_image',
  },
];

export function matchWritingSlash(context: CompletionContext) {
  const { state, pos } = context;
  if (state.readOnly || context.view?.composing || !state.selection.main.empty) return;
  const match = context.matchBefore(/(?:^|\s)\/[\p{L}\p{N}_-]*$/u);
  if (!match) return;
  const from = match.from + (match.text.startsWith('/') ? 0 : 1);
  const before = state.doc.sliceString(state.doc.lineAt(from).from, from);
  if ((before.match(/\x60/g)?.length ?? 0) % 2) return;
  const tree = state.facet(language) ? ensureSyntaxTree(state, pos) : parser.parse(state.doc.toString());
  if (!tree) return;
  for (let node = tree.resolveInner(from + 1, -1); node.parent; node = node.parent) {
    if (['InlineCode', 'FencedCode', 'CodeBlock', 'Link', 'Image', 'URL', 'Autolink', 'HTMLBlock'].includes(node.name))
      return;
  }
  const raw = state.sliceDoc(from, pos);
  return { from, raw, query: raw.slice(1).toLowerCase() };
}

/**
 * CodeMirror 6 `/` slash-command completion source triggered at the start of a line or after whitespace.
 */
export function createSlashCommandCompletionSource(callbacks?: {
  snippetText?: (kind: ProjectSnippetKind) => string;
  onPickImage?: () => void;
  onInsertTemplate?: (pos: number) => void;
  onInlineAi?: (pos: number) => void;
  getDetail?: (id: SlashCommandId, fallback: string) => string;
}) {
  return (context: CompletionContext): CompletionResult | null => {
    const match = matchWritingSlash(context);
    if (!match) return null;
    const { from, query } = match;
    const resolvedItems = SLASH_ITEMS.map((item) => ({
      ...item,
      detail: callbacks?.getDetail?.(item.id, item.defaultDetail) ?? item.defaultDetail,
    }));

    const matched = query
      ? resolvedItems.filter(
          (item) =>
            item.label.slice(1).includes(query) ||
            item.keywords.toLowerCase().includes(query) ||
            item.detail.toLowerCase().includes(query),
        )
      : resolvedItems;

    if (matched.length === 0) return null;
    if (query) matched.sort((a, b) => Number(b.id === query) - Number(a.id === query));

    const options: Completion[] = matched.map((item) => ({
      label: item.label,
      detail: item.detail,
      type: 'keyword',
      apply: (view, _completion, applyFrom, applyTo) => {
        const live = view.state.sliceDoc(applyFrom, applyTo);
        if (live !== match.raw || view.state.readOnly || view.composing) return;
        if (item.id === 'meeting' || item.id === 'excerpt') {
          const text = callbacks?.snippetText?.(item.id);
          if (text) {
            const module = builtinWritingModule(text, view.state.sliceDoc(0, applyFrom));
            insertWritingModule(view, applyFrom, applyTo, fillProjectSnippet(module, snippetContext(''))!);
          }
          return;
        }
        if (item.action === 'upload_image') {
          view.dispatch({ changes: { from: applyFrom, to: applyTo, insert: '' } });
          callbacks?.onPickImage?.();
          return;
        }
        if (item.action === 'insert_template') {
          view.dispatch({ changes: { from: applyFrom, to: applyTo, insert: '' }, selection: { anchor: applyFrom } });
          callbacks?.onInsertTemplate?.(applyFrom);
          return;
        }
        if (item.action === 'inline_ai') {
          view.dispatch({ changes: { from: applyFrom, to: applyTo, insert: '' }, selection: { anchor: applyFrom } });
          callbacks?.onInlineAi?.(applyFrom);
          return;
        }
        const now = new Date();
        const todayIso = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
        const timeHm = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
        const inserted = item.snippet === '__TODAY__' ? todayIso : item.snippet === '__TIME__' ? timeHm : item.snippet;
        const anchor = item.caretOffset !== undefined ? applyFrom + item.caretOffset : applyFrom + inserted.length;
        view.dispatch({
          changes: { from: applyFrom, to: applyTo, insert: inserted },
          selection: { anchor },
        });
      },
    }));

    return {
      from,
      options,
      filter: false,
      // The query is filtered by this source, so every edit must recompute the options.
    };
  };
}
