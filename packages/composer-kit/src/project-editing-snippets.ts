import { extractDocumentOutline } from './markdown-outline';
import { buildInitialsSignature } from './search';

export type ProjectSnippetKind = 'meeting' | 'excerpt';

export function projectSnippet(value: string) {
  const lines = value.split('\n\n');
  const fields = lines.slice(1).map((line) => line.replace(/^(- \[ \] |> )/, ''));
  const text = lines.join('\n\n') + '\n';
  const template =
    lines
      .map((line, i) => (i === 0 ? line : line.slice(0, -fields[i - 1].length) + '${' + fields[i - 1] + '}'))
      .join('\n\n') +
    '\n' +
    '$' +
    '{}';
  return { text, template, offset: lines[0].length + 2, length: fields[0]?.length ?? 0 };
}

export function builtinWritingModule(value: string, before: string) {
  const [heading, ...lines] = value.split('\n\n');
  const level = Math.min(6, (extractDocumentOutline(before).at(-1)?.level ?? 1) + 1);
  const title = heading!.replace(/^#+\s*/, '');
  const meeting = lines[1]?.startsWith('- [ ] ');
  let text = '#'.repeat(level) + ' ' + title + '\n';
  const fields = lines.map((line, i) => {
    const name = line.replace(/^(- \[ \] |> )/, '');
    if (meeting) text += i === 0 ? name + '　' : i === 1 ? '\n- [ ] ' : '　';
    else text += (i ? '\n' : '') + line.slice(0, line.length - name.length);
    const from = text.length;
    text += name;
    return { from, to: text.length, name, type: i === 3 && meeting ? ('date' as const) : ('text' as const) };
  });
  return { name: title, text: text + '\n', fields };
}

export interface WritingModuleMatch {
  name: string;
  text: string;
  id: string;
  aliases?: string;
  category?: string;
  starred?: boolean;
}

export function rankWritingModules<T extends WritingModuleMatch>(
  items: readonly T[],
  query: string,
  recent: readonly string[] = [],
  pronunciation?: (value: string) => string,
) {
  const q = query.trim().toLowerCase();
  function rank(item: T) {
    if (!q) return 0;
    const words = [item.name, ...(item.aliases?.split(/\s+/) ?? [])].map((s) => s.toLowerCase());
    if (words.includes(q)) return 0;
    if (words.some((w) => w.startsWith(q))) return 1;
    if (words.some((w) => w.includes(q))) return 2;
    if (
      /^[a-z]+$/.test(q) &&
      (buildInitialsSignature(item.name).letters.includes(q) || pronunciation?.(item.name).includes(q))
    )
      return 3;
    return (item.category ?? '').toLowerCase().includes(q) || item.text.toLowerCase().includes(q) ? 4 : Infinity;
  }
  return items
    .map((item) => ({ item, score: rank(item), recent: recent.includes(item.id) ? recent.indexOf(item.id) : Infinity }))
    .filter((row) => Number.isFinite(row.score))
    .sort((a, b) => a.score - b.score || Number(!!b.item.starred) - Number(!!a.item.starred) || a.recent - b.recent)
    .map((row) => row.item);
}
