import {
  autocompletion,
  type Completion,
  type CompletionContext,
  type CompletionResult,
} from '@codemirror/autocomplete';
import { syntaxTree } from '@codemirror/language';
import { type EditorState, type Extension, RangeSetBuilder, StateField } from '@codemirror/state';
import { Decoration, type DecorationSet, EditorView, ViewPlugin, type ViewUpdate, WidgetType } from '@codemirror/view';
import katex from 'katex';

export interface LivePreviewCallbacks {
  onOpenLink?: (target: string) => void;
  onToggleCheckbox?: (from: number, to: number, checked: boolean) => void;
}

class CheckboxWidget extends WidgetType {
  constructor(
    readonly checked: boolean,
    readonly from: number,
    readonly to: number,
  ) {
    super();
  }

  override eq(other: CheckboxWidget): boolean {
    return this.checked === other.checked && this.from === other.from && this.to === other.to;
  }

  override toDOM(view: EditorView): HTMLElement {
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.checked = this.checked;
    box.className = 'cm-lp-checkbox';
    box.setAttribute('aria-label', 'Toggle task');
    box.addEventListener('mousedown', (e) => {
      e.preventDefault();
      const nextText = this.checked ? '[ ]' : '[x]';
      view.dispatch({
        changes: { from: this.from, to: this.to, insert: nextText },
      });
    });
    return box;
  }

  override ignoreEvent(): boolean {
    return false;
  }
}

class HorizontalRuleWidget extends WidgetType {
  override eq(): boolean {
    return true;
  }

  override toDOM(): HTMLElement {
    const hr = document.createElement('hr');
    hr.className = 'cm-lp-hr';
    return hr;
  }
}

class WikiLinkWidget extends WidgetType {
  constructor(
    readonly target: string,
    readonly label: string,
    readonly onOpen?: (target: string) => void,
  ) {
    super();
  }

  override eq(other: WikiLinkWidget): boolean {
    return this.target === other.target && this.label === other.label;
  }

  override toDOM(): HTMLElement {
    const span = document.createElement('span');
    span.className = 'cm-lp-wikilink';
    span.textContent = this.label;
    span.title = `${this.target} (⌘/Ctrl + Click)`;
    span.addEventListener('mousedown', (e) => {
      if (e.metaKey || e.ctrlKey) {
        e.preventDefault();
        e.stopPropagation();
        this.onOpen?.(this.target);
      }
    });
    return span;
  }

  override ignoreEvent(): boolean {
    return false;
  }
}

class MathWidget extends WidgetType {
  constructor(
    readonly latex: string,
    readonly displayMode: boolean,
  ) {
    super();
  }

  override eq(other: MathWidget): boolean {
    return this.latex === other.latex && this.displayMode === other.displayMode;
  }

  override toDOM(): HTMLElement {
    const el = document.createElement(this.displayMode ? 'div' : 'span');
    el.className = this.displayMode ? 'cm-lp-math-block' : 'cm-lp-math-inline';
    try {
      katex.render(this.latex, el, {
        displayMode: this.displayMode,
        throwOnError: false,
        strict: 'ignore',
      });
    } catch {
      el.textContent = this.displayMode ? `$$${this.latex}$$` : `$${this.latex}$`;
    }
    return el;
  }
}

function selectionOverlaps(view: EditorView, from: number, to: number): boolean {
  for (const range of view.state.selection.ranges) {
    if (range.from <= to && range.to >= from) return true;
  }
  return false;
}

function selectionOnLine(view: EditorView, pos: number): boolean {
  const line = view.state.doc.lineAt(pos);
  return selectionOverlaps(view, line.from, line.to);
}

export function computeFrontmatterEndPos(docHead: string): number {
  if (!docHead.startsWith('---\n') && !docHead.startsWith('---\r\n')) return 0;
  const closeMatch = docHead.slice(3).match(/\r?\n---(?=\r?\n|$)/);
  if (!closeMatch || closeMatch.index === undefined) return 0;
  return 3 + closeMatch.index + closeMatch[0].length;
}

function buildFrontmatterFieldDecorations(state: EditorState): DecorationSet {
  const head = state.doc.sliceString(0, Math.min(state.doc.length, 16_384));
  const endPos = computeFrontmatterEndPos(head);
  if (endPos <= 0) return Decoration.none;
  // Consume the trailing line break right after `---` when hiding, while allowing cursor on the body line after it.
  const hideTo =
    state.doc.sliceString(endPos, endPos + 2) === '\r\n'
      ? endPos + 2
      : state.doc.sliceString(endPos, endPos + 1) === '\n'
        ? endPos + 1
        : endPos;
  for (const range of state.selection.ranges) {
    if (range.from <= endPos && range.to >= 0) return Decoration.none;
  }
  const clamped = Math.min(hideTo, state.doc.length);
  return Decoration.set([Decoration.replace({ block: true }).range(0, clamped)]);
}

const frontmatterCollapseField = StateField.define<DecorationSet>({
  create(state) {
    return buildFrontmatterFieldDecorations(state);
  },
  update(decos, tr) {
    if (tr.docChanged || tr.selection) {
      return buildFrontmatterFieldDecorations(tr.state);
    }
    return decos;
  },
  provide: (f) => EditorView.decorations.from(f),
});

/**
 * Obsidian-inspired CodeMirror 6 Live Preview extension.
 * Keeps raw Markdown as the lossless plain-text source of truth while dynamically hiding syntax
 * markers and rendering headings, checkboxes, wiki-links, horizontal rules, and KaTeX math
 * whenever the cursor is outside the corresponding syntax node.
 */
export function createMarkdownLivePreviewExtension(callbacks: LivePreviewCallbacks = {}): Extension {
  const hiddenMark = Decoration.replace({});

  const inlinePlugin = ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;

      constructor(view: EditorView) {
        this.decorations = this.buildDecorations(view);
      }

      update(update: ViewUpdate) {
        if (update.view.composing) return;
        if (update.docChanged || update.selectionSet || update.viewportChanged) {
          this.decorations = this.buildDecorations(update.view);
        }
      }

      buildDecorations(view: EditorView): DecorationSet {
        const items: Array<{ from: number; to: number; deco: Decoration }> = [];
        const codeRanges: Array<{ from: number; to: number }> = [];
        const head = view.state.doc.sliceString(0, Math.min(view.state.doc.length, 16_384));
        const frontmatterEndPos = computeFrontmatterEndPos(head);

        for (const { from, to } of view.visibleRanges) {
          // Style YAML frontmatter lines subtly whenever cursor is editing inside them.
          if (frontmatterEndPos > 0 && from < frontmatterEndPos && selectionOverlaps(view, 0, frontmatterEndPos)) {
            let pos = 0;
            while (pos < frontmatterEndPos && pos < view.state.doc.length) {
              const line = view.state.doc.lineAt(pos);
              items.push({
                from: line.from,
                to: line.from,
                deco: Decoration.line({ class: 'cm-lp-frontmatter-line' }),
              });
              pos = line.to + 1;
            }
          }

          syntaxTree(view.state).iterate({
            from,
            to,
            enter: (node) => {
              if (frontmatterEndPos > 0 && node.to <= frontmatterEndPos) return;
              const name = node.name;

              if (
                name === 'ATXHeading1' ||
                name === 'ATXHeading2' ||
                name === 'ATXHeading3' ||
                name === 'ATXHeading4'
              ) {
                const level = name.slice(-1);
                const line = view.state.doc.lineAt(node.from);
                items.push({
                  from: line.from,
                  to: line.from,
                  deco: Decoration.line({ class: `cm-lp-h${level}` }),
                });
                if (!selectionOnLine(view, node.from)) {
                  const mark = node.node.getChild('HeaderMark');
                  if (mark) {
                    const hideTo = view.state.doc.sliceString(mark.to, mark.to + 1) === ' ' ? mark.to + 1 : mark.to;
                    items.push({ from: mark.from, to: hideTo, deco: hiddenMark });
                  }
                }
                return;
              }

              if (name === 'Blockquote') {
                let pos = node.from;
                while (pos <= node.to && pos <= view.state.doc.length) {
                  const line = view.state.doc.lineAt(pos);
                  items.push({
                    from: line.from,
                    to: line.from,
                    deco: Decoration.line({ class: 'cm-lp-quote' }),
                  });
                  if (line.to >= view.state.doc.length) break;
                  pos = line.to + 1;
                }
                return;
              }

              if (name === 'QuoteMark') {
                if (!selectionOnLine(view, node.from)) {
                  const hideTo = view.state.doc.sliceString(node.to, node.to + 1) === ' ' ? node.to + 1 : node.to;
                  items.push({ from: node.from, to: hideTo, deco: hiddenMark });
                }
                return;
              }

              if (name === 'HorizontalRule') {
                if (!selectionOnLine(view, node.from)) {
                  items.push({
                    from: node.from,
                    to: node.to,
                    deco: Decoration.replace({ widget: new HorizontalRuleWidget() }),
                  });
                }
                return;
              }

              if (name === 'StrongEmphasis') {
                items.push({ from: node.from, to: node.to, deco: Decoration.mark({ class: 'cm-lp-strong' }) });
                if (!selectionOverlaps(view, node.from, node.to)) {
                  const raw = view.state.doc.sliceString(node.from, node.to);
                  if (raw.length >= 4) {
                    items.push({ from: node.from, to: node.from + 2, deco: hiddenMark });
                    items.push({ from: node.to - 2, to: node.to, deco: hiddenMark });
                  }
                }
                return;
              }

              if (name === 'Emphasis') {
                items.push({ from: node.from, to: node.to, deco: Decoration.mark({ class: 'cm-lp-em' }) });
                if (!selectionOverlaps(view, node.from, node.to)) {
                  const raw = view.state.doc.sliceString(node.from, node.to);
                  if (raw.length >= 2) {
                    items.push({ from: node.from, to: node.from + 1, deco: hiddenMark });
                    items.push({ from: node.to - 1, to: node.to, deco: hiddenMark });
                  }
                }
                return;
              }

              if (name === 'Strikethrough') {
                items.push({ from: node.from, to: node.to, deco: Decoration.mark({ class: 'cm-lp-strike' }) });
                if (!selectionOverlaps(view, node.from, node.to)) {
                  const raw = view.state.doc.sliceString(node.from, node.to);
                  if (raw.length >= 4) {
                    items.push({ from: node.from, to: node.from + 2, deco: hiddenMark });
                    items.push({ from: node.to - 2, to: node.to, deco: hiddenMark });
                  }
                }
                return;
              }

              if (name === 'FencedCode' || name === 'CodeBlock') {
                codeRanges.push({ from: node.from, to: node.to });
                return;
              }

              if (name === 'InlineCode') {
                codeRanges.push({ from: node.from, to: node.to });
                items.push({ from: node.from, to: node.to, deco: Decoration.mark({ class: 'cm-lp-code' }) });
                if (!selectionOverlaps(view, node.from, node.to)) {
                  const raw = view.state.doc.sliceString(node.from, node.to);
                  if (raw.startsWith('`') && raw.endsWith('`') && raw.length >= 2) {
                    items.push({ from: node.from, to: node.from + 1, deco: hiddenMark });
                    items.push({ from: node.to - 1, to: node.to, deco: hiddenMark });
                  }
                }
                return;
              }

              if (name === 'TaskMarker') {
                if (!selectionOverlaps(view, node.from, node.to)) {
                  const raw = view.state.doc.sliceString(node.from, node.to);
                  const checked = raw.toLowerCase() === '[x]';
                  items.push({
                    from: node.from,
                    to: node.to,
                    deco: Decoration.replace({ widget: new CheckboxWidget(checked, node.from, node.to) }),
                  });
                }
                return;
              }

              if (name === 'Link') {
                if (!selectionOverlaps(view, node.from, node.to)) {
                  const raw = view.state.doc.sliceString(node.from, node.to);
                  const match = raw.match(/^\[([^\]]+)\]\(([^)]+)\)$/);
                  if (match?.[1] && match[2]) {
                    items.push({
                      from: node.from,
                      to: node.to,
                      deco: Decoration.replace({
                        widget: new WikiLinkWidget(match[2], match[1], callbacks.onOpenLink),
                      }),
                    });
                  }
                }
              }
            },
          });

          // Scan visible range for [[wiki-links]] and inline/block KaTeX math outside code blocks/spans.
          const isInsideCode = (a: number, b: number) => codeRanges.some((r) => a < r.to && b > r.from);
          const sliceStart = Math.max(from, frontmatterEndPos);
          if (sliceStart < to) {
            const slice = view.state.doc.sliceString(sliceStart, to);

            const wikiRe = /\[\[([^\]|\n]+?)(?:\|([^\]\n]+?))?\]\]/g;
            let wm: RegExpExecArray | null;
            while ((wm = wikiRe.exec(slice)) !== null) {
              const mFrom = sliceStart + wm.index;
              const mTo = mFrom + wm[0].length;
              if (isInsideCode(mFrom, mTo) || selectionOverlaps(view, mFrom, mTo)) continue;
              const target = (wm[1] ?? '').trim();
              const label = (wm[2] ?? target).trim();
              if (!target) continue;
              items.push({
                from: mFrom,
                to: mTo,
                deco: Decoration.replace({
                  widget: new WikiLinkWidget(target, label, callbacks.onOpenLink),
                }),
              });
            }

            // Guarded inline math ($...$ where not currency like $12.50)
            const mathRe =
              /(?<!\\)\$\$([^$\n]+?)\$\$|(?<!\\)\$(?!\s)(?!\d+(?:[.,]\d+)?(?:\s|$|[,.)]))([^$\n]+?)(?<!\s)\$/g;
            let mm: RegExpExecArray | null;
            while ((mm = mathRe.exec(slice)) !== null) {
              const mFrom = sliceStart + mm.index;
              const mTo = mFrom + mm[0].length;
              if (isInsideCode(mFrom, mTo) || selectionOverlaps(view, mFrom, mTo)) continue;
              const isBlock = Boolean(mm[1]);
              const expr = (mm[1] ?? mm[2] ?? '').trim();
              if (!expr) continue;
              items.push({
                from: mFrom,
                to: mTo,
                deco: Decoration.replace({
                  widget: new MathWidget(expr, isBlock),
                }),
              });
            }
          }
        }

        // Sort decorations strictly by (from, startSide, to) and drop overlapping replace ranges.
        items.sort((a, b) => a.from - b.from || a.deco.startSide - b.deco.startSide || a.to - b.to);
        const builder = new RangeSetBuilder<Decoration>();
        let lastReplaceEnd = -1;
        for (const item of items) {
          const isLine = item.from === item.to && item.deco.spec?.class;
          if ((!isLine && item.deco.spec?.widget !== undefined) || item.deco === hiddenMark) {
            if (item.from < lastReplaceEnd) continue;
            lastReplaceEnd = Math.max(lastReplaceEnd, item.to);
          }
          try {
            builder.add(item.from, item.to, item.deco);
          } catch {
            // Skip conflicting range safely rather than breaking editor rendering.
          }
        }
        return builder.finish();
      }
    },
    { decorations: (v) => v.decorations },
  );

  return [frontmatterCollapseField, inlinePlugin];
}

/**
 * CodeMirror 6 `[[` wiki-link autocompletion querying project files.
 */
export function createWikiLinkCompletionExtension(
  queryFiles: (query: string) => Promise<Array<{ relPath: string; title: string; name: string }>>,
): Extension {
  const source = async (context: CompletionContext): Promise<CompletionResult | null> => {
    const match = context.matchBefore(/\[\[[^\]\n]*$/);
    if (!match) return null;
    const rawQuery = match.text.slice(2).trim();
    const files = await queryFiles(rawQuery);
    const options: Completion[] = files.slice(0, 20).map((f) => {
      const stem = f.name.replace(/\.(md|markdown)$/i, '');
      const insertValue = f.title && f.title !== stem ? `[[${f.relPath}|${f.title}]]` : `[[${f.relPath}]]`;
      return {
        label: f.title || f.name,
        detail: f.relPath,
        type: 'file',
        apply: insertValue,
      };
    });
    return {
      from: match.from,
      options,
      validFor: /^\[\[[^\]\n]*$/,
    };
  };

  return autocompletion({
    override: [source],
    activateOnTyping: true,
    maxRenderedOptions: 15,
  });
}

/**
 * TideHand Editorial Theme for CodeMirror 6 using exclusively semantic CSS custom properties
 * (zero raw color literals) so Light, Dark, and High Contrast modes adapt seamlessly.
 */
export function createTideHandCmTheme(): Extension {
  return EditorView.theme({
    '&': {
      backgroundColor: 'transparent',
      color: 'var(--text)',
      fontSize: '14.5px',
      lineHeight: '1.7',
      fontFamily: 'var(--font-sans, inherit)',
      minHeight: '360px',
    },
    '.cm-scroller': {
      fontFamily: 'inherit',
      overflow: 'auto',
    },
    '.cm-content': {
      padding: '12px 4px 48px',
      caretColor: 'var(--accent)',
    },
    '.cm-focused': {
      outline: 'none',
    },
    '.cm-activeLine': {
      backgroundColor: 'var(--surface-l2)',
      borderRadius: '4px',
    },
    '.cm-selectionBackground, ::selection': {
      backgroundColor: 'var(--accent-soft)',
    },
    '.cm-gutters': {
      backgroundColor: 'transparent',
      borderRight: 'none',
      color: 'var(--muted)',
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
      backgroundColor: 'var(--accent-soft)',
      color: 'var(--text)',
    },
  });
}
