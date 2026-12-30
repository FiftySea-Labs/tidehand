import { extractDocumentOutline, type DocumentOutlineHeading } from '@tidehand/composer-kit';

export interface Section extends DocumentOutlineHeading {
  from: number;
  to: number;
  parent?: number;
  path: string;
}

/** The original UTF-16 offsets include every physical CRLF in the host document. */
export function documentSections(text: string, headings = extractDocumentOutline(text)) {
  const starts = [0];
  for (let i = 0; i < text.length; i++) if (text[i] === '\n') starts.push(i + 1);
  const stack: Section[] = [];
  return headings.map((h) => {
    const from = starts[h.line - 1]!;
    while (stack.length && stack.at(-1)!.level >= h.level) stack.pop()!.to = from;
    const section = {
      ...h,
      from,
      to: text.length,
      parent: stack.at(-1)?.line,
      path: [...stack.map((row) => row.text), h.text].join(' › '),
    };
    stack.push(section);
    return section;
  });
}

export function moveSection(text: string, line: number, targetLine: number) {
  const sections = documentSections(text);
  const source = sections.find((h) => h.line === line),
    target = sections.find((h) => h.line === targetLine);
  if (!source || !target || source === target || source.level !== target.level || source.parent !== target.parent)
    return;
  const up = source.from > target.from;
  const from = up ? target.from : source.from,
    to = up ? source.to : target.to;
  const slice = text.slice(from, to);
  const middle = (up ? source.from : source.to) - from;
  const head = slice.slice(0, middle),
    tail = slice.slice(middle);
  const eol = head.endsWith('\r\n') ? '\r\n' : '\n';
  const ended = tail.endsWith('\n');
  const insert = ended ? tail + head : tail + eol + head.slice(0, -eol.length);
  return { from, to, insert, anchor: from + (up ? 0 : tail.length + (ended ? 0 : eol.length)) };
}
