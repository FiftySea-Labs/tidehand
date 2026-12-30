import { GFM, parser } from '@lezer/markdown';
import { inlineChatMath, type MarkdownTransferSelection } from '@tidehand/composer-kit';

const markdown = parser.configure([
  GFM,
  {
    defineNodes: ['WikiLink', 'Math'],
    parseInline: [
      {
        name: 'WikiLink',
        before: 'Link',
        parse(cx, next, pos) {
          if (next !== 91 && next !== 33) return -1;
          const match = /^!?\[\[[^[\]\r\n]+\]\]/.exec(cx.slice(pos, cx.end));
          return match ? cx.addElement(cx.elt('WikiLink', pos, pos + match[0].length)) : -1;
        },
      },
      {
        name: 'Math',
        before: 'Escape',
        parse(cx, next, pos) {
          if (next !== 36 && next !== 92) return -1;
          const math = inlineChatMath(cx.slice(pos, cx.end), cx.slice(pos - 1, pos));
          return math ? cx.addElement(cx.elt('Math', pos, pos + math.raw.length)) : -1;
        },
      },
    ],
  },
]);

function normalizedLabel(raw: string) {
  return raw.slice(1, -1).trim().replace(/\s+/g, ' ').toLowerCase();
}

/** Parse the source document once. Parsing just the selection loses code fences and reference definitions. */
export function inspectMarkdownSelection(document: string, from = 0, to = document.length): MarkdownTransferSelection {
  const text = document.slice(from, to);
  const result: MarkdownTransferSelection = { text, links: [], unresolved: [], keepSource: false };
  if (!document.includes('[')) return result;
  const frontmatter = /^\uFEFF?---[ \t]*\r?\n(?:[\s\S]*?\n)?(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/.exec(document);
  const offset = frontmatter?.[0].length ?? 0;
  const source = document.slice(offset);
  const start = from - offset;
  const end = to - offset;
  const definitions = new Map<string, boolean[]>();
  const uses: Array<{ label: string; selected: boolean; explicit: boolean; at: number }> = [];
  const slice = (node: { from: number; to: number }) => source.slice(node.from, node.to);
  markdown.parse(source).iterate({
    enter(node) {
      const { name, from: left, to: right } = node;
      if (name !== 'Link' && name !== 'Image' && name !== 'LinkReference' && name !== 'WikiLink') return;
      const selected = left >= start && right <= end;
      const at = Math.max(0, left - start);
      if (!selected && left < end && right > start) {
        result.unresolved.push({ reason: 'partial', at });
        return false;
      }
      if (name === 'WikiLink') {
        if (selected) {
          const href = slice(node)
            .replace(/^!?\[\[/, '')
            .slice(0, -2)
            .split('|')[0]!
            .trim();
          result.links.push({ from: at, to: right - start, href, wiki: true });
        }
        return false;
      }
      const url = node.node.getChild('URL');
      const label = node.node.getChild('LinkLabel');
      if (name === 'LinkReference' && label) {
        const id = normalizedLabel(slice(label));
        const matches = definitions.get(id) ?? [];
        matches.push(selected);
        definitions.set(id, matches);
        if (selected && matches.length > 1) result.unresolved.push({ reason: 'definition', at });
      }
      if (url && selected) {
        result.links.push({ from: url.from - start, to: url.to - start, href: slice(url), wiki: false });
      } else if (!url && name !== 'LinkReference') {
        if (source[right] === '(' || slice(node).endsWith('()')) {
          if (selected) result.unresolved.push({ reason: 'partial', at });
          return;
        }
        const raw =
          label && slice(label) !== '[]'
            ? slice(label)
            : source.slice(left + Number(name === 'Image'), label?.from ?? right);
        uses.push({ label: normalizedLabel(raw), selected, explicit: !!label, at });
      }
    },
  });
  for (const use of uses) {
    const matches = definitions.get(use.label);
    if (!use.selected) {
      if (matches?.includes(true)) result.keepSource = true;
    } else if (matches ? matches.length !== 1 || !matches[0] : use.explicit) {
      result.unresolved.push({ reason: 'definition', at: use.at });
    }
  }
  // Images inside linked labels precede the enclosing link destination in the original text.
  result.links.sort((a, b) => a.from - b.from);
  return result;
}
