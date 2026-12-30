import { parseRichBlocks } from '../bots/richMarkdownBlocks';

/** Use a measured heading when possible. Never bind to headings inside code examples. */
export function readingBlock(body: string, raw: string, line: number) {
  if (!Number.isSafeInteger(line) || line < 1) return;
  const start = raw.endsWith(body) ? raw.length - body.length : 0;
  const first = raw.slice(0, start).split('\n').length;
  const lines = body.split(/\r?\n/);
  const blocks = parseRichBlocks(body);
  let found: number | undefined;
  let index = 0;
  let fence = '';
  for (let i = 0; i < lines.length && i + first <= line; i++) {
    const current = lines[i]!;
    const code = current.match(/^ {0,3}(`{3,}|~{3,})/);
    if (code) {
      const marker = code[1]!;
      if (!fence) fence = marker;
      else if (marker.startsWith(fence) && current.trim() === marker) fence = '';
      continue;
    }
    if (fence) continue;
    const hit = current.match(/^ {0,3}(#{1,6})\s+(.+)$/);
    if (!hit) continue;
    while (index < blocks.length && blocks[index]!.kind !== 'heading') index++;
    const block = blocks[index];
    if (block?.kind !== 'heading' || block.level !== hit[1]?.length) return;
    if (i + first <= line && line - (i + first) <= 8) found = index;
    index++;
  }
  return found;
}
