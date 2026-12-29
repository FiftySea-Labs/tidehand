/**
 * CodeMirror 6 inline `#tag` autocomplete (including nested `#parent/child` and CJK tags)
 * and subtle inline tag decoration outside fenced/inline code spans.
 */

import type { Completion, CompletionContext, CompletionResult } from '@codemirror/autocomplete';
import { syntaxTree } from '@codemirror/language';
import { type Extension, RangeSetBuilder } from '@codemirror/state';
import { Decoration, type DecorationSet, type EditorView, ViewPlugin, type ViewUpdate } from '@codemirror/view';

const INLINE_TAG_TRIGGER_RE = /(?:^|[\s([（【,;，；])#([A-Za-z0-9_\-/\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]*)$/;
const INLINE_TAG_SCAN_RE =
  /(?:^|[\s([（【,;，；])(#([A-Za-z\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af][A-Za-z0-9_\-/\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]{0,63}))/g;

export interface ProjectTagSuggestion {
  tag: string;
  count: number;
}

export function createInlineTagCompletionSource(queryTags: () => Promise<readonly ProjectTagSuggestion[]>) {
  return async (context: CompletionContext): Promise<CompletionResult | null> => {
    const match = context.matchBefore(INLINE_TAG_TRIGGER_RE);
    if (!match) return null;
    // Do not trigger on ATX headings at start of line (`# `).
    const hashIdx = match.text.lastIndexOf('#');
    if (hashIdx < 0) return null;
    const from = match.from + hashIdx;
    const query = match.text.slice(hashIdx + 1).toLowerCase();

    const allTags = await queryTags();
    if (allTags.length === 0) return null;

    const filtered = query ? allTags.filter((item) => item.tag.toLowerCase().includes(query)) : allTags.slice(0, 24);
    if (filtered.length === 0) return null;

    const options: Completion[] = filtered.slice(0, 24).map((item) => ({
      label: `#${item.tag}`,
      detail: `${item.count}`,
      type: 'keyword',
      apply: `#${item.tag} `,
    }));

    return {
      from,
      options,
      filter: false,
      validFor: /^#[A-Za-z0-9_\-/\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]*$/,
    };
  };
}

export function createInlineTagHighlightExtension(onClickTag?: (tag: string) => void): Extension {
  const tagMark = Decoration.mark({ class: 'cm-lp-inline-tag' });

  const plugin = ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;
      constructor(view: EditorView) {
        this.decorations = this.build(view);
      }
      update(update: ViewUpdate) {
        if (update.view.composing) return;
        if (update.docChanged || update.viewportChanged) {
          this.decorations = this.build(update.view);
        }
      }
      build(view: EditorView): DecorationSet {
        const builder = new RangeSetBuilder<Decoration>();
        const codeRanges: Array<{ from: number; to: number }> = [];
        const items: Array<{ from: number; to: number }> = [];

        for (const { from, to } of view.visibleRanges) {
          syntaxTree(view.state).iterate({
            from,
            to,
            enter: (node) => {
              if (node.name === 'FencedCode' || node.name === 'CodeBlock' || node.name === 'InlineCode') {
                codeRanges.push({ from: node.from, to: node.to });
              }
            },
          });
          const isCode = (a: number, b: number) => codeRanges.some((r) => a < r.to && b > r.from);
          const slice = view.state.doc.sliceString(from, to);
          INLINE_TAG_SCAN_RE.lastIndex = 0;
          let m: RegExpExecArray | null;
          while ((m = INLINE_TAG_SCAN_RE.exec(slice)) !== null) {
            const fullTag = m[1] ?? '';
            const bare = m[2] ?? '';
            if (!fullTag || !bare || /^[0-9a-fA-F]{3}$|^[0-9a-fA-F]{6}$/.test(bare)) continue;
            const offsetInMatch = m[0].lastIndexOf('#');
            const mFrom = from + m.index + offsetInMatch;
            const mTo = mFrom + fullTag.length;
            if (isCode(mFrom, mTo)) continue;
            items.push({ from: mFrom, to: mTo });
          }
        }
        items.sort((a, b) => a.from - b.from || a.to - b.to);
        for (const item of items) {
          builder.add(item.from, item.to, tagMark);
        }
        return builder.finish();
      }
    },
    {
      decorations: (v) => v.decorations,
      eventHandlers: onClickTag
        ? {
            mousedown(event, view) {
              if (!(event.metaKey || event.ctrlKey)) return false;
              const target = event.target as HTMLElement | null;
              if (!target?.closest('.cm-lp-inline-tag')) return false;
              const pos = view.posAtCoords({ x: event.clientX, y: event.clientY });
              if (pos === null) return false;
              const line = view.state.doc.lineAt(pos);
              const rel = pos - line.from;
              INLINE_TAG_SCAN_RE.lastIndex = 0;
              let m: RegExpExecArray | null;
              while ((m = INLINE_TAG_SCAN_RE.exec(line.text)) !== null) {
                const hashOffset = m.index + m[0].lastIndexOf('#');
                const end = hashOffset + (m[1]?.length ?? 0);
                if (rel >= hashOffset && rel <= end && m[2]) {
                  event.preventDefault();
                  onClickTag(m[2]);
                  return true;
                }
              }
              return false;
            },
          }
        : undefined,
    },
  );

  return plugin;
}
