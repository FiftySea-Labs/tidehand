import type { Completion, CompletionContext, CompletionResult } from '@codemirror/autocomplete';
import { syntaxTree } from '@codemirror/language';
import {
  Annotation,
  EditorSelection,
  EditorState,
  type Extension,
  Prec,
  RangeSetBuilder,
  StateField,
} from '@codemirror/state';
import { Decoration, type DecorationSet, EditorView, keymap, ViewPlugin, type ViewUpdate } from '@codemirror/view';
import { blockChatMath, inlineChatMath } from '@tidehand/composer-kit';
import { createTideHandCmTheme } from './cmTheme';
import {
  CalloutHeaderWidget,
  EmbedNoteWidget,
  parseCalloutHeaderLine,
  type EmbedNoteResolver,
} from './calloutAndEmbedWidgets';
import {
  CheckboxWidget,
  HorizontalRuleWidget,
  ImagePreviewWidget,
  LinkWidget,
  MathWidget,
  MermaidCodeWidget,
  TablePreviewWidget,
  type LivePreviewImageResolver,
  type LivePreviewWidgetLabels,
} from './widgets';

export { createTideHandCmTheme };

export interface LivePreviewCallbacks {
  onOpenLink?: (target: string) => void;
  onToggleCheckbox?: (from: number, to: number, checked: boolean) => void;
  imageResolver?: LivePreviewImageResolver;
  embedNoteResolver?: EmbedNoteResolver;
  embedCacheScope?: string;
  labels?: LivePreviewWidgetLabels;
}

const EMBED_IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif|avif|svg|bmp)$/i;

function stateSelectionOverlaps(state: EditorState, from: number, to: number): boolean {
  for (const range of state.selection.ranges) {
    if (range.from <= to && range.to >= from) return true;
  }
  return false;
}

function selectionOverlaps(view: EditorView, from: number, to: number): boolean {
  return stateSelectionOverlaps(view.state, from, to);
}

function selectionOnLine(view: EditorView, pos: number): boolean {
  const line = view.state.doc.lineAt(pos);
  return selectionOverlaps(view, line.from, line.to);
}

export const allowFrontmatterMutation = Annotation.define<boolean>();

export function computeFrontmatterEndPos(docHead: string): number {
  if (!docHead.startsWith('---\n') && !docHead.startsWith('---\r\n')) return 0;
  const closeMatch = docHead.slice(3).match(/\r?\n---(?=\r?\n|$)/);
  if (!closeMatch || closeMatch.index === undefined) return 0;
  return 3 + closeMatch.index + closeMatch[0].length;
}

/**
 * Computes the end offset `[0, hiddenEnd)` of the folded YAML frontmatter block, including its
 * trailing newline, or `0` when no frontmatter exists or the document contains no body line
 * after the closing `---` (so pure-frontmatter files never collapse into an empty uneditable stage).
 */
export function computeHiddenFrontmatterEndPos(doc: EditorState['doc']): number {
  const head = doc.sliceString(0, Math.min(doc.length, 16_384));
  const endPos = computeFrontmatterEndPos(head);
  if (endPos <= 0 || endPos >= doc.length) return 0;
  const hideTo =
    doc.sliceString(endPos, endPos + 2) === '\r\n'
      ? endPos + 2
      : doc.sliceString(endPos, endPos + 1) === '\n'
        ? endPos + 1
        : endPos;
  // Require at least one editable line after the hidden block (`hideTo <= doc.length` with `endPos < doc.length`:
  // when `hideTo === doc.length`, `doc.lineAt(hideTo)` is the trailing empty line after `\n`; however CM6 block
  // replace covering `[0, doc.length]` hides the trailing empty line too, so only fold up to `hideTo` when
  // `hideTo < doc.length`, and fold `[0, endPos]`? No: when `hideTo === doc.length` there is only an empty
  // trailing line, so if we only fold when `hideTo < doc.length`, a pure-frontmatter doc stays editable until
  // body text exists!).
  if (hideTo >= doc.length) return 0;
  return hideTo;
}

function buildFrontmatterFieldDecorations(state: EditorState): DecorationSet {
  const hiddenEnd = computeHiddenFrontmatterEndPos(state.doc);
  if (hiddenEnd <= 0) return Decoration.none;
  return Decoration.set([Decoration.replace({ block: true }).range(0, hiddenEnd)]);
}

export const frontmatterCollapseField = StateField.define<DecorationSet>({
  create(state) {
    return buildFrontmatterFieldDecorations(state);
  },
  update(decos, tr) {
    if (tr.docChanged) {
      return buildFrontmatterFieldDecorations(tr.state);
    }
    return decos;
  },
  provide: (f) => EditorView.decorations.from(f),
});

/**
 * Complete atomic frontmatter folding extension:
 * 1. Hides `[0, hiddenEnd)` via `frontmatterCollapseField` and declares it in `EditorView.atomicRanges`.
 * 2. Maps `Mod-a` (`Select All`) to select `[hiddenEnd, doc.length]` so deleting/replacing "all" text
 *    preserves the folded YAML frontmatter.
 * 3. Filters user transactions so `Backspace` at the start of the visible body cannot corrupt the closing
 *    `---` delimiter and cursor navigation (`ArrowLeft`, `ArrowUp`, `Home`, search) cannot disappear into
 *    the folded `[0, hiddenEnd)` range.
 */
export const frontmatterFoldGuardExtension: Extension = [
  frontmatterCollapseField,
  EditorView.atomicRanges.of((v) => v.state.field(frontmatterCollapseField, false) ?? Decoration.none),
  Prec.high(
    keymap.of([
      {
        key: 'Mod-a',
        run: (v) => {
          const hiddenEnd = computeHiddenFrontmatterEndPos(v.state.doc);
          if (hiddenEnd <= 0) return false;
          v.dispatch({
            selection: { anchor: hiddenEnd, head: v.state.doc.length },
          });
          return true;
        },
      },
    ]),
  ),
  EditorState.transactionFilter.of((tr) => {
    if (tr.annotation(allowFrontmatterMutation)) return tr;

    const prevHidden = computeHiddenFrontmatterEndPos(tr.startState.doc);
    if (prevHidden > 0 && tr.docChanged) {
      let touchesHiddenOnly = false;
      let crossesBoundary = false;
      let crossToA = 0;
      let crossInsert = '';
      let rangeCount = 0;

      tr.changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
        if (fromA < prevHidden) {
          rangeCount += 1;
          if (toA <= prevHidden) {
            touchesHiddenOnly = true;
          } else {
            crossesBoundary = true;
            crossToA = toA;
            crossInsert = inserted.toString();
          }
        }
      });

      // Block Backspace / stray edits inside the folded frontmatter block (e.g. Backspace at `pos === prevHidden`).
      if (touchesHiddenOnly) {
        return [];
      }
      // Clamp full-range or cross-boundary replacements (e.g. native menu Select All -> Delete) to `[prevHidden, crossToA]`.
      if (crossesBoundary && rangeCount === 1) {
        return {
          changes: { from: prevHidden, to: crossToA, insert: crossInsert },
          selection: { anchor: prevHidden + crossInsert.length },
          scrollIntoView: tr.scrollIntoView,
        };
      }
    }

    const nextHidden = computeHiddenFrontmatterEndPos(tr.newDoc);
    if (nextHidden > 0) {
      const ranges = tr.newSelection.ranges;
      if (ranges.some((r) => r.anchor < nextHidden || r.head < nextHidden)) {
        const clampedRanges = ranges.map((r) =>
          EditorSelection.range(Math.max(nextHidden, r.anchor), Math.max(nextHidden, r.head)),
        );
        return [
          tr,
          {
            selection: EditorSelection.create(clampedRanges, tr.newSelection.mainIndex),
          },
        ];
      }
    }

    return tr;
  }),
];

function parseMarkdownImageSyntax(raw: string): { alt: string; href: string; title: string } | null {
  // Supports ![alt](href) and ![alt](href "title") and ![alt](<href with spaces>)
  const match = raw.match(/^!\[([^\]]*)\]\(\s*(<[^>]+>|[^\s)]+)(?:\s+(?:"([^"]*)"|'([^']*)'))?\s*\)$/);
  if (!match) return null;
  const alt = match[1] ?? '';
  let href = match[2] ?? '';
  if (href.startsWith('<') && href.endsWith('>') && href.length > 2) {
    href = href.slice(1, -1);
  }
  const title = match[3] ?? match[4] ?? '';
  return href ? { alt, href, title } : null;
}

function parseMarkdownLinkSyntax(raw: string): { label: string; href: string } | null {
  // Supports [label](href), [label](href "title"), and balanced one-level parentheses inside URLs.
  const match = raw.match(/^\[([^\]]+)\]\(\s*(<[^>]+>|(?:[^\s()]|\([^()\s]*\))+)(?:\s+(?:"[^"]*"|'[^']*'))?\s*\)$/);
  if (!match?.[1] || !match[2]) return null;
  let href = match[2];
  if (href.startsWith('<') && href.endsWith('>') && href.length > 2) {
    href = href.slice(1, -1);
  }
  return { label: match[1], href };
}

/**
 * Builds multi-line block-level Live Preview decorations via a CodeMirror `StateField`
 * (CM6 prohibits `ViewPlugin` from producing multi-line `block: true` replace decorations):
 * - GFM Tables (`TablePreviewWidget`)
 * - Standalone block Images (`ImagePreviewWidget`)
 * - Mermaid fenced code blocks (`MermaidCodeWidget`)
 * - Multi-line `$$...$$` and `\[...\]` display math blocks (`MathWidget`)
 */
function buildBlockPreviewDecorations(state: EditorState, callbacks: LivePreviewCallbacks): DecorationSet {
  const docText = state.doc.toString();
  const frontmatterEndPos = computeFrontmatterEndPos(docText.slice(0, 16_384));
  const isReadOnly = state.readOnly;
  const items: Array<{ from: number; to: number; deco: Decoration }> = [];
  const codeRanges: Array<{ from: number; to: number }> = [];

  syntaxTree(state).iterate({
    enter: (node) => {
      if (frontmatterEndPos > 0 && node.to <= frontmatterEndPos) return;
      const name = node.name;

      if (name === 'FencedCode') {
        codeRanges.push({ from: node.from, to: node.to });
        if (!stateSelectionOverlaps(state, node.from, node.to)) {
          const raw = state.doc.sliceString(node.from, node.to);
          const firstNl = raw.indexOf('\n');
          if (firstNl > 0) {
            const fenceLine = raw.slice(0, firstNl).trim();
            const langMatch = fenceLine.match(/^(?:`{3,}|~{3,})\s*([a-zA-Z0-9_-]+)/);
            const lang = (langMatch?.[1] ?? '').toLowerCase();
            if (lang === 'mermaid') {
              const lastNl = raw.lastIndexOf('\n');
              const body = lastNl > firstNl ? raw.slice(firstNl + 1, lastNl).trim() : '';
              if (body) {
                items.push({
                  from: node.from,
                  to: node.to,
                  deco: Decoration.replace({
                    block: true,
                    widget: new MermaidCodeWidget(body, callbacks.labels),
                  }),
                });
              }
            }
          }
        }
        return false;
      }

      if (name === 'CodeBlock' || name === 'InlineCode') {
        codeRanges.push({ from: node.from, to: node.to });
        return false;
      }

      if (name === 'Blockquote') {
        if (!stateSelectionOverlaps(state, node.from, node.to)) {
          const firstLine = state.doc.lineAt(node.from);
          const parsedCallout = parseCalloutHeaderLine(firstLine.text);
          if (parsedCallout) {
            const rawBlock = state.doc.sliceString(node.from, node.to);
            const rawLines = rawBlock.split(/\r?\n/).slice(1);
            const bodyLines = rawLines.map((ln) => ln.replace(/^\s*>\s?/, ''));
            items.push({
              from: node.from,
              to: node.to,
              deco: Decoration.replace({
                block: true,
                widget: new CalloutHeaderWidget(parsedCallout, bodyLines),
              }),
            });
            return false;
          }
        }
        return;
      }

      if (name === 'Table') {
        if (!stateSelectionOverlaps(state, node.from, node.to)) {
          const raw = state.doc.sliceString(node.from, node.to);
          items.push({
            from: node.from,
            to: node.to,
            deco: Decoration.replace({
              block: true,
              widget: new TablePreviewWidget(raw, isReadOnly, callbacks.labels),
            }),
          });
        }
        return false;
      }

      if (name === 'Image') {
        const line = state.doc.lineAt(node.from);
        const isStandaloneLine =
          node.to <= line.to && line.text.trim() === state.doc.sliceString(node.from, node.to).trim();
        if (isStandaloneLine && !stateSelectionOverlaps(state, line.from, line.to)) {
          const parsed = parseMarkdownImageSyntax(state.doc.sliceString(node.from, node.to));
          if (parsed) {
            items.push({
              from: line.from,
              to: line.to,
              deco: Decoration.replace({
                block: true,
                widget: new ImagePreviewWidget(
                  parsed.href,
                  parsed.alt,
                  parsed.title,
                  true,
                  callbacks.imageResolver,
                  callbacks.labels,
                ),
              }),
            });
          }
        }
        return false;
      }
    },
  });

  // Scan document for multi-line display math blocks (`$$...$$` / `\[...\]`) outside code ranges.
  const isInsideCode = (a: number, b: number) => codeRanges.some((r) => a < r.to && b > r.from);
  let pos = Math.max(0, frontmatterEndPos);
  while (pos < docText.length) {
    const ch = docText[pos];
    if ((ch === '$' && docText[pos + 1] === '$') || (ch === '\\' && docText[pos + 1] === '[')) {
      const matched = blockChatMath(docText.slice(pos));
      if (matched) {
        const mFrom = pos;
        const mTo = pos + matched.raw.length;
        const spansMultipleLines = matched.raw.includes('\n');
        const line = state.doc.lineAt(mFrom);
        const endLine = state.doc.lineAt(Math.max(mFrom, mTo - 1));
        const coversWholeLines =
          docText.slice(line.from, mFrom).trim() === '' && docText.slice(mTo, endLine.to).trim() === '';
        if (
          (spansMultipleLines || coversWholeLines) &&
          !isInsideCode(mFrom, mTo) &&
          !stateSelectionOverlaps(state, line.from, endLine.to)
        ) {
          items.push({
            from: line.from,
            to: endLine.to,
            deco: Decoration.replace({
              block: true,
              widget: new MathWidget(matched.tex, true),
            }),
          });
          pos = endLine.to;
          continue;
        }
        pos = mTo;
        continue;
      }
    }
    pos += 1;
  }

  // Scan standalone Obsidian `![[target]]` / `![[image.png|400]]` / `![[note#heading]]` lines outside code ranges.
  for (let lineNo = 1; lineNo <= state.doc.lines; lineNo += 1) {
    const ln = state.doc.line(lineNo);
    if (frontmatterEndPos > 0 && ln.to <= frontmatterEndPos) continue;
    if (isInsideCode(ln.from, ln.to) || stateSelectionOverlaps(state, ln.from, ln.to)) continue;
    const embedMatch = /^\s*!\[\[([^\]|\n]+?)(?:\|([^\]\n]+?))?\]\]\s*$/.exec(ln.text);
    if (!embedMatch?.[1]) continue;
    const rawTarget = embedMatch[1].trim();
    const pipeArg = embedMatch[2]?.trim();
    const [filePart, headingPart] = rawTarget.split('#');
    const cleanFile = (filePart ?? '').trim();
    if (!cleanFile) continue;
    if (EMBED_IMAGE_EXT_RE.test(cleanFile)) {
      items.push({
        from: ln.from,
        to: ln.to,
        deco: Decoration.replace({
          block: true,
          widget: new ImagePreviewWidget(
            cleanFile,
            pipeArg && !/^\d+$/.test(pipeArg) ? pipeArg : cleanFile,
            '',
            true,
            callbacks.imageResolver,
            callbacks.labels,
          ),
        }),
      });
    } else {
      items.push({
        from: ln.from,
        to: ln.to,
        deco: Decoration.replace({
          block: true,
          widget: new EmbedNoteWidget(
            callbacks.embedCacheScope ?? 'default',
            cleanFile,
            headingPart?.trim() || undefined,
            callbacks.embedNoteResolver,
            callbacks.onOpenLink,
          ),
        }),
      });
    }
  }

  items.sort((a, b) => a.from - b.from || a.to - b.to);
  const builder = new RangeSetBuilder<Decoration>();
  let lastEnd = -1;
  for (const item of items) {
    if (item.from < lastEnd) continue;
    lastEnd = item.to;
    try {
      builder.add(item.from, item.to, item.deco);
    } catch {
      // Skip overlapping range safely.
    }
  }
  return builder.finish();
}

/**
 * Obsidian-inspired CodeMirror 6 Live Preview extension.
 * Keeps raw Markdown as the lossless plain-text source of truth while dynamically hiding syntax
 * markers and rendering headings (H1-H6 + Setext), checkboxes, wiki-links, images, GFM tables,
 * horizontal rules, Mermaid diagrams, and KaTeX math whenever the cursor is outside the node.
 */
export function createMarkdownLivePreviewExtension(callbacks: LivePreviewCallbacks = {}): Extension {
  const hiddenMark = Decoration.replace({});

  const blockPreviewField = StateField.define<DecorationSet>({
    create(state) {
      return buildBlockPreviewDecorations(state, callbacks);
    },
    update(decos, tr) {
      if (tr.docChanged || tr.selection || tr.reconfigured) {
        return buildBlockPreviewDecorations(tr.state, callbacks);
      }
      return decos;
    },
    provide: (f) => EditorView.decorations.from(f),
  });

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
                name === 'ATXHeading4' ||
                name === 'ATXHeading5' ||
                name === 'ATXHeading6'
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

              if (name === 'SetextHeading1' || name === 'SetextHeading2') {
                const level = name.slice(-1);
                const line = view.state.doc.lineAt(node.from);
                items.push({
                  from: line.from,
                  to: line.from,
                  deco: Decoration.line({ class: `cm-lp-h${level}` }),
                });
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
                  const marks = node.node.getChildren('EmphasisMark');
                  for (const m of marks) {
                    items.push({ from: m.from, to: m.to, deco: hiddenMark });
                  }
                }
                return;
              }

              if (name === 'Emphasis') {
                items.push({ from: node.from, to: node.to, deco: Decoration.mark({ class: 'cm-lp-em' }) });
                if (!selectionOverlaps(view, node.from, node.to)) {
                  const marks = node.node.getChildren('EmphasisMark');
                  for (const m of marks) {
                    items.push({ from: m.from, to: m.to, deco: hiddenMark });
                  }
                }
                return;
              }

              if (name === 'Strikethrough') {
                items.push({ from: node.from, to: node.to, deco: Decoration.mark({ class: 'cm-lp-strike' }) });
                if (!selectionOverlaps(view, node.from, node.to)) {
                  const marks = node.node.getChildren('StrikethroughMark');
                  for (const m of marks) {
                    items.push({ from: m.from, to: m.to, deco: hiddenMark });
                  }
                }
                return;
              }

              if (name === 'FencedCode') {
                codeRanges.push({ from: node.from, to: node.to });
                const firstLine = view.state.doc.lineAt(node.from);
                const lastLine = view.state.doc.lineAt(Math.max(node.from, node.to - 1));
                let pos = firstLine.from;
                while (pos <= lastLine.from && pos <= view.state.doc.length) {
                  const ln = view.state.doc.lineAt(pos);
                  const isEdge = ln.number === firstLine.number || ln.number === lastLine.number;
                  items.push({
                    from: ln.from,
                    to: ln.from,
                    deco: Decoration.line({
                      class: isEdge
                        ? ln.number === firstLine.number
                          ? 'cm-lp-codeblock-line is-first is-fence'
                          : 'cm-lp-codeblock-line is-last is-fence'
                        : 'cm-lp-codeblock-line',
                    }),
                  });
                  if (ln.to >= view.state.doc.length) break;
                  pos = ln.to + 1;
                }
                return;
              }

              if (name === 'CodeBlock') {
                codeRanges.push({ from: node.from, to: node.to });
                return;
              }

              if (name === 'InlineCode') {
                codeRanges.push({ from: node.from, to: node.to });
                items.push({ from: node.from, to: node.to, deco: Decoration.mark({ class: 'cm-lp-code' }) });
                if (!selectionOverlaps(view, node.from, node.to)) {
                  const marks = node.node.getChildren('CodeMark');
                  for (const m of marks) {
                    items.push({ from: m.from, to: m.to, deco: hiddenMark });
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
                    deco: Decoration.replace({
                      widget: new CheckboxWidget(checked, callbacks.onToggleCheckbox),
                    }),
                  });
                }
                return;
              }

              if (name === 'Image') {
                const line = view.state.doc.lineAt(node.from);
                const raw = view.state.doc.sliceString(node.from, node.to);
                const isStandaloneLine = node.to <= line.to && line.text.trim() === raw.trim();
                // Standalone images are rendered as block widgets in `blockPreviewField`.
                if (!isStandaloneLine && !selectionOverlaps(view, node.from, node.to)) {
                  const parsed = parseMarkdownImageSyntax(raw);
                  if (parsed) {
                    items.push({
                      from: node.from,
                      to: node.to,
                      deco: Decoration.replace({
                        widget: new ImagePreviewWidget(
                          parsed.href,
                          parsed.alt,
                          parsed.title,
                          false,
                          callbacks.imageResolver,
                          callbacks.labels,
                        ),
                      }),
                    });
                  }
                }
                return;
              }

              if (name === 'Link') {
                if (!selectionOverlaps(view, node.from, node.to)) {
                  const raw = view.state.doc.sliceString(node.from, node.to);
                  const parsed = parseMarkdownLinkSyntax(raw);
                  if (parsed) {
                    items.push({
                      from: node.from,
                      to: node.to,
                      deco: Decoration.replace({
                        widget: new LinkWidget(parsed.href, parsed.label, false, callbacks.onOpenLink),
                      }),
                    });
                  }
                }
              }
            },
          });

          // Scan visible range for [[wiki-links]], ==highlights==, and inline math outside code ranges.
          const isInsideCode = (a: number, b: number) => codeRanges.some((r) => a < r.to && b > r.from);
          const sliceStart = Math.max(from, frontmatterEndPos);
          if (sliceStart < to) {
            const slice = view.state.doc.sliceString(sliceStart, to);

            const wikiRe = /(?<!!)\[\[([^\]|\n]+?)(?:\|([^\]\n]+?))?\]\]/g;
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
                  widget: new LinkWidget(target, label, true, callbacks.onOpenLink),
                }),
              });
            }

            const highlightRe = /(?<!\\)==([^=\n]+?)==/g;
            let hm: RegExpExecArray | null;
            while ((hm = highlightRe.exec(slice)) !== null) {
              const mFrom = sliceStart + hm.index;
              const mTo = mFrom + hm[0].length;
              if (isInsideCode(mFrom, mTo)) continue;
              items.push({ from: mFrom, to: mTo, deco: Decoration.mark({ class: 'cm-lp-highlight' }) });
              if (!selectionOverlaps(view, mFrom, mTo)) {
                items.push({ from: mFrom, to: mFrom + 2, deco: hiddenMark });
                items.push({ from: mTo - 2, to: mTo, deco: hiddenMark });
              }
            }

            // Inline math via shared `@tidehand/composer-kit` scanner (strict currency & CJK prose guards).
            let cursor = 0;
            while (cursor < slice.length) {
              const ch = slice[cursor];
              if (ch === '$' || (ch === '\\' && (slice[cursor + 1] === '(' || slice[cursor + 1] === '['))) {
                const prevChar = cursor > 0 ? slice[cursor - 1] : undefined;
                const matched = inlineChatMath(slice.slice(cursor), prevChar);
                if (matched) {
                  const mFrom = sliceStart + cursor;
                  const mTo = mFrom + matched.raw.length;
                  if (!isInsideCode(mFrom, mTo) && !selectionOverlaps(view, mFrom, mTo)) {
                    items.push({
                      from: mFrom,
                      to: mTo,
                      deco: Decoration.replace({
                        widget: new MathWidget(matched.tex, matched.display),
                      }),
                    });
                  }
                  cursor += matched.raw.length;
                  continue;
                }
              }
              cursor += 1;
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

  return [frontmatterFoldGuardExtension, blockPreviewField, inlinePlugin];
}

/**
 * CodeMirror 6 `[[` wiki-link autocompletion querying project files and optional `#heading` anchors.
 */
export function createWikiLinkCompletionSource(
  queryFiles: (query: string) => Promise<Array<{ relPath: string; title: string; name: string }>>,
  queryHeadings?: (fileTarget: string) => Promise<Array<{ text: string; slug: string }>>,
) {
  return async (context: CompletionContext): Promise<CompletionResult | null> => {
    const match = context.matchBefore(/\[\[[^\]\n]*$/);
    if (!match) return null;
    const rawInside = match.text.slice(2);
    const hashIdx = rawInside.indexOf('#');

    // Second-level heading completion: `[[file.md#...` or `[[#...`
    if (hashIdx >= 0 && queryHeadings) {
      const filePart = rawInside.slice(0, hashIdx).trim();
      const headingQuery = rawInside
        .slice(hashIdx + 1)
        .trim()
        .toLowerCase();
      const headings = await queryHeadings(filePart);
      const filtered = headingQuery
        ? headings.filter(
            (h) => h.text.toLowerCase().includes(headingQuery) || h.slug.toLowerCase().includes(headingQuery),
          )
        : headings;
      const options: Completion[] = filtered.slice(0, 20).map((h) => {
        const prefix = filePart ? `${filePart}#` : '#';
        return {
          label: h.text,
          detail: `${prefix}${h.text}`,
          type: 'keyword',
          apply: `[[${prefix}${h.text}]]`,
        };
      });
      return {
        from: match.from,
        options,
        validFor: /^\[\[[^\]\n]*#[^\]\n]*$/,
      };
    }

    const rawQuery = rawInside.trim();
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
      validFor: /^\[\[[^\]#\n]*$/,
    };
  };
}
