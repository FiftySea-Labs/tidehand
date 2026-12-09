export type ScannedMarkdownChunk =
  | { kind: 'prose'; text: string }
  | { kind: 'fence'; info: string; lang: string; code: string; closed: boolean };

const FENCE_OPEN_RE = /^[ ]{0,3}(`{3,}|~{3,})([^\n]*)$/;

/**
 * Line-by-line CommonMark-compliant fenced code block scanner.
 * Handles empty code blocks (e.g. ```ts\n```), consecutive blocks, 0–3 space indentation,
 * 3+ backticks or tildes, closing fences >= opening length, info-string attributes,
 * and unclosed streaming fences without swallowing trailing prose.
 */
export function scanMarkdownFences(raw: string): ScannedMarkdownChunk[] {
  const chunks: ScannedMarkdownChunk[] = [];
  const normalized = raw.replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  let proseLines: string[] = [];
  let i = 0;

  const flushProse = () => {
    if (proseLines.length > 0) {
      const text = proseLines.join('\n');
      if (text.length > 0) {
        chunks.push({ kind: 'prose', text });
      }
      proseLines = [];
    }
  };

  while (i < lines.length) {
    const line = lines[i]!;
    const open = FENCE_OPEN_RE.exec(line);
    if (open) {
      const marker = open[1]!;
      const markerChar = marker[0]!;
      const infoRaw = open[2] ?? '';
      // CommonMark: backtick fence info strings cannot contain backticks.
      if (markerChar === '`' && infoRaw.includes('`')) {
        proseLines.push(line);
        i += 1;
        continue;
      }
      flushProse();
      const markerLen = marker.length;
      const info = infoRaw.trim();
      const lang = (info.split(/\s+/)[0] ?? '').toLowerCase();
      const closeRe = new RegExp(`^[ ]{0,3}${markerChar === '~' ? '~' : '`'}{${markerLen},}[ \\t]*$`);
      const codeLines: string[] = [];
      let closed = false;
      i += 1;
      while (i < lines.length) {
        const candidate = lines[i]!;
        if (closeRe.test(candidate)) {
          closed = true;
          i += 1;
          break;
        }
        codeLines.push(candidate);
        i += 1;
      }
      chunks.push({
        kind: 'fence',
        info,
        lang,
        code: codeLines.join('\n'),
        closed,
      });
      continue;
    }

    proseLines.push(line);
    i += 1;
  }

  flushProse();
  return chunks;
}
