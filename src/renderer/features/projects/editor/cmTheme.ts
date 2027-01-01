import { HighlightStyle, syntaxHighlighting } from '@codemirror/language';
import type { Extension } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { tags as t } from '@lezer/highlight';

/**
 * Semantic Token-backed CodeMirror 6 syntax highlighting style.
 * Uses exclusively TideHand CSS custom properties (`--syntax-*`, `--text`, `--muted`, `--accent`)
 * so Light, Dark, and High Contrast themes adapt cleanly with zero hardcoded color literals.
 */
export const tideHandHighlightStyle = HighlightStyle.define([
  {
    tag: [t.keyword, t.modifier, t.operatorKeyword, t.controlKeyword, t.definitionKeyword],
    color: 'var(--syntax-keyword)',
  },
  { tag: [t.string, t.special(t.string), t.regexp, t.inserted], color: 'var(--syntax-string)' },
  { tag: [t.number, t.bool, t.null, t.atom, t.constant(t.name)], color: 'var(--syntax-number)' },
  {
    tag: [t.comment, t.lineComment, t.blockComment, t.docComment, t.meta],
    color: 'var(--syntax-comment)',
    fontStyle: 'italic',
  },
  { tag: [t.function(t.variableName), t.function(t.propertyName), t.labelName], color: 'var(--syntax-function)' },
  { tag: [t.typeName, t.className, t.namespace, t.tagName, t.attributeName], color: 'var(--syntax-type)' },
  { tag: [t.operator, t.compareOperator, t.logicOperator, t.arithmeticOperator], color: 'var(--syntax-operator)' },
  { tag: [t.punctuation, t.bracket, t.separator], color: 'var(--syntax-punctuation)' },
  { tag: [t.processingInstruction], color: 'var(--text-disabled, var(--muted))' },
  {
    tag: [t.heading, t.heading1, t.heading2, t.heading3, t.heading4, t.heading5, t.heading6],
    color: 'var(--text)',
    fontWeight: '700',
  },
  { tag: [t.strong], fontWeight: '700', color: 'var(--text)' },
  { tag: [t.emphasis], fontStyle: 'italic' },
  { tag: [t.strikethrough], textDecoration: 'line-through', color: 'var(--muted)' },
  { tag: [t.link, t.url], color: 'var(--accent)' },
  { tag: [t.monospace], fontFamily: 'var(--font-mono, monospace)', color: 'var(--code-text)' },
  { tag: [t.deleted], color: 'var(--diff-del-fg)' },
  { tag: [t.invalid], color: 'var(--status-danger)' },
]);

/**
 * TideHand Editorial Theme for CodeMirror 6 using exclusively semantic CSS custom properties.
 */
export function createTideHandCmTheme(): Extension {
  return [
    syntaxHighlighting(tideHandHighlightStyle),
    EditorView.theme({
      '&': {
        backgroundColor: 'transparent',
        color: 'var(--prose-body, var(--text))',
        fontSize: '14.5px',
        lineHeight: '1.76',
        fontFamily: 'var(--font-sans, inherit)',
        minHeight: '360px',
      },
      '&.cm-focused': {
        outline: 'none',
      },
      '.cm-scroller': {
        fontFamily: 'inherit',
        overflow: 'auto',
      },
      '.cm-content': {
        padding: '10px 2px 56px',
        caretColor: 'var(--accent)',
      },
      '.cm-activeLine': {
        backgroundColor: 'transparent',
        borderRadius: '4px',
      },
      '.cm-selectionBackground, ::selection': {
        backgroundColor: 'var(--accent-wash)',
      },
      '.cm-gutters': {
        backgroundColor: 'transparent',
        borderRight: '1px solid var(--line)',
        color: 'var(--muted)',
        paddingRight: '6px',
        marginRight: '6px',
      },
      '.cm-lineNumbers .cm-gutterElement': {
        fontSize: '12px',
        fontVariantNumeric: 'tabular-nums',
      },
      '.cm-panels': {
        backgroundColor: 'var(--surface-l2)',
        borderBottom: '1px solid var(--line)',
        color: 'var(--text)',
        borderRadius: '10px',
        marginBottom: '8px',
      },
      '.cm-search input, .cm-search button': {
        backgroundColor: 'var(--surface)',
        color: 'var(--text)',
        border: '1px solid var(--field-line)',
        borderRadius: '6px',
        padding: '3px 8px',
        fontSize: '12px',
      },
      '.cm-tooltip.cm-tooltip-autocomplete': {
        backgroundColor: 'var(--surface-l3)',
        border: '1px solid var(--field-line)',
        borderRadius: '12px',
        boxShadow: 'var(--shadow-l3)',
        padding: '4px',
        overflow: 'hidden',
      },
      '.cm-tooltip-autocomplete ul li': {
        padding: '6px 10px',
        borderRadius: '8px',
        color: 'var(--text)',
      },
      '.cm-tooltip-autocomplete ul li[aria-selected]': {
        backgroundColor: 'var(--accent-wash)',
        color: 'var(--text)',
      },
    }),
  ];
}
