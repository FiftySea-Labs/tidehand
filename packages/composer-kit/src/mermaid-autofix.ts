export interface MermaidRepairResult {
  repaired: string;
  changed: boolean;
}

/**
 * Collapses literal newlines inside double-quoted Mermaid node/edge labels into `<br/>`
 * while preserving escaped quotes and leaving outside-quote line breaks intact.
 */
function fixMultilineQuotedLabels(source: string): string {
  let out = '';
  let inQuotes = false;
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i]!;
    if (inQuotes) {
      if (ch === '\\' && i + 1 < source.length) {
        out += ch + source[i + 1]!;
        i += 1;
        continue;
      }
      if (ch === '"') {
        inQuotes = false;
        out += ch;
        continue;
      }
      if (ch === '\r') {
        if (source[i + 1] === '\n') i += 1;
        out += '<br/>';
        continue;
      }
      if (ch === '\n') {
        out += '<br/>';
        continue;
      }
      out += ch;
    } else {
      if (ch === '"') inQuotes = true;
      out += ch;
    }
  }
  return out;
}

/**
 * Lightweight, deterministic single-retry normalizer for common LLM Mermaid syntax hiccups:
 * 1. Strips leading `//` and `#` comment lines before the diagram header.
 * 2. Normalizes Unicode arrows (`→` -> `-->`, `⇒` -> `==>`, `←` -> `<--`, `↔` -> `<-->`).
 * 3. Collapses raw line breaks inside double-quoted labels into `<br/>`.
 */
export function repairMermaidSource(source: string): MermaidRepairResult {
  const normalizedNewlines = source.replace(/\r\n?/g, '\n');
  const lines = normalizedNewlines.split('\n');

  // Strip leading blank lines and non-Mermaid comment lines (`// ...` or `# ...`) before diagram header.
  let firstContentIdx = 0;
  while (firstContentIdx < lines.length) {
    const trimmed = lines[firstContentIdx]!.trim();
    if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith('#')) {
      firstContentIdx += 1;
    } else {
      break;
    }
  }
  const withoutLeadingComments = lines.slice(firstContentIdx).join('\n');

  // Normalize Unicode arrows to standard Mermaid edges.
  const arrowsNormalized = withoutLeadingComments
    .replace(/\u2194/g, '<-->')
    .replace(/\u21D2/g, '==>')
    .replace(/\u2192/g, '-->')
    .replace(/\u2190/g, '<--');

  // Collapse raw multiline quoted labels to `<br/>`.
  const repaired = fixMultilineQuotedLabels(arrowsNormalized);

  return {
    repaired,
    changed: repaired !== source,
  };
}
