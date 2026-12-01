/**
 * Lightweight zero-native-dependency syntax highlighter, inline/block math
 * beautifier, and RFC-4180 Markdown table CSV exporter for Mobile (M09 / P1-3).
 */

export type CodeTokenKind = 'plain' | 'keyword' | 'string' | 'comment' | 'number' | 'type';

export interface CodeToken {
  kind: CodeTokenKind;
  text: string;
}

const KEYWORDS = new Set([
  'const',
  'let',
  'var',
  'function',
  'return',
  'if',
  'else',
  'for',
  'while',
  'switch',
  'case',
  'break',
  'continue',
  'default',
  'try',
  'catch',
  'finally',
  'throw',
  'new',
  'class',
  'extends',
  'implements',
  'interface',
  'type',
  'enum',
  'import',
  'export',
  'from',
  'as',
  'async',
  'await',
  'true',
  'false',
  'null',
  'undefined',
  'void',
  'typeof',
  'instanceof',
  'in',
  'of',
  'readonly',
  'public',
  'private',
  'protected',
  'static',
  'def',
  'elif',
  'lambda',
  'pass',
  'None',
  'True',
  'False',
  'with',
  'yield',
  'fn',
  'pub',
  'struct',
  'impl',
  'trait',
  'match',
  'mut',
  'use',
  'mod',
  'func',
  'package',
  'defer',
  'go',
  'chan',
  'select',
  'val',
  'fun',
  'object',
  'when',
  'guard',
  'SELECT',
  'FROM',
  'WHERE',
  'INSERT',
  'INTO',
  'UPDATE',
  'DELETE',
  'CREATE',
  'TABLE',
  'JOIN',
  'LEFT',
  'RIGHT',
  'INNER',
  'GROUP',
  'ORDER',
  'BY',
  'LIMIT',
  'AND',
  'OR',
  'NOT',
  'AS',
  'ON',
]);

const COMMENT_PREFIXES = ['//', '#', '--'];

export function tokenizeCodeLine(line: string, language?: string): CodeToken[] {
  if (!line) return [{ kind: 'plain', text: '' }];
  const lang = (language ?? '').toLowerCase();
  const isJson = lang === 'json' || lang === 'jsonc';

  const tokens: CodeToken[] = [];
  let i = 0;

  while (i < line.length) {
    // Line comments (non-JSON)
    if (!isJson) {
      const prefix = COMMENT_PREFIXES.find((p) => {
        if (p === '#' && !['py', 'python', 'sh', 'bash', 'zsh', 'yaml', 'yml', 'toml', 'rb', 'ruby'].includes(lang)) {
          return false;
        }
        if (p === '--' && lang !== 'sql') return false;
        return line.startsWith(p, i);
      });
      if (prefix) {
        tokens.push({ kind: 'comment', text: line.slice(i) });
        break;
      }
    }

    const ch = line[i]!;

    // Quoted strings
    if (ch === '"' || ch === "'" || ch === '`') {
      let j = i + 1;
      while (j < line.length) {
        if (line[j] === '\\' && j + 1 < line.length) {
          j += 2;
          continue;
        }
        if (line[j] === ch) {
          j++;
          break;
        }
        j++;
      }
      tokens.push({ kind: 'string', text: line.slice(i, j) });
      i = j;
      continue;
    }

    // Numbers
    if (/[0-9]/.test(ch) && (i === 0 || !/[A-Za-z0-9_$]/.test(line[i - 1]!))) {
      let j = i + 1;
      while (j < line.length && /[0-9a-fA-FxXoObB._]/.test(line[j]!)) j++;
      tokens.push({ kind: 'number', text: line.slice(i, j) });
      i = j;
      continue;
    }

    // Identifiers, keywords, and PascalCase types
    if (/[A-Za-z_$]/.test(ch)) {
      let j = i + 1;
      while (j < line.length && /[A-Za-z0-9_$]/.test(line[j]!)) j++;
      const word = line.slice(i, j);
      if (KEYWORDS.has(word)) {
        tokens.push({ kind: 'keyword', text: word });
      } else if (/^[A-Z][A-Za-z0-9_]*$/.test(word) && word.length > 1) {
        tokens.push({ kind: 'type', text: word });
      } else {
        tokens.push({ kind: 'plain', text: word });
      }
      i = j;
      continue;
    }

    // Punctuation / whitespace batch
    let j = i + 1;
    while (j < line.length && !/[A-Za-z0-9_$"'`/#-]/.test(line[j]!)) {
      j++;
    }
    tokens.push({ kind: 'plain', text: line.slice(i, j) });
    i = j;
  }

  return tokens;
}

const MATH_SYMBOLS: Array<[RegExp, string]> = [
  [/\\alpha(?![A-Za-z])/g, 'α'],
  [/\\beta(?![A-Za-z])/g, 'β'],
  [/\\gamma(?![A-Za-z])/g, 'γ'],
  [/\\delta(?![A-Za-z])/g, 'δ'],
  [/\\Delta(?![A-Za-z])/g, 'Δ'],
  [/\\epsilon(?![A-Za-z])/g, 'ε'],
  [/\\theta(?![A-Za-z])/g, 'θ'],
  [/\\lambda(?![A-Za-z])/g, 'λ'],
  [/\\mu(?![A-Za-z])/g, 'μ'],
  [/\\pi(?![A-Za-z])/g, 'π'],
  [/\\sigma(?![A-Za-z])/g, 'σ'],
  [/\\omega(?![A-Za-z])/g, 'ω'],
  [/\\Omega(?![A-Za-z])/g, 'Ω'],
  [/\\sum(?![A-Za-z])/g, '∑'],
  [/\\prod(?![A-Za-z])/g, '∏'],
  [/\\int(?![A-Za-z])/g, '∫'],
  [/\\infty(?![A-Za-z])/g, '∞'],
  [/\\sqrt(?![A-Za-z])/g, '√'],
  [/\\pm(?![A-Za-z])/g, '±'],
  [/\\times(?![A-Za-z])/g, '×'],
  [/\\cdot(?![A-Za-z])/g, '·'],
  [/\\div(?![A-Za-z])/g, '÷'],
  [/\\leq(?![A-Za-z])|\\le(?![A-Za-z])/g, '≤'],
  [/\\geq(?![A-Za-z])|\\ge(?![A-Za-z])/g, '≥'],
  [/\\neq(?![A-Za-z])|\\ne(?![A-Za-z])/g, '≠'],
  [/\\approx(?![A-Za-z])/g, '≈'],
  [/\\in(?![A-Za-z])/g, '∈'],
  [/\\notin(?![A-Za-z])/g, '∉'],
  [/\\subset(?![A-Za-z])/g, '⊂'],
  [/\\to(?![A-Za-z])|\\rightarrow(?![A-Za-z])/g, '→'],
  [/\\Rightarrow(?![A-Za-z])/g, '⇒'],
  [/\\leftrightarrow(?![A-Za-z])/g, '↔'],
  [/\\forall(?![A-Za-z])/g, '∀'],
  [/\\exists(?![A-Za-z])/g, '∃'],
  [/\\partial(?![A-Za-z])/g, '∂'],
  [/\\nabla(?![A-Za-z])/g, '∇'],
];

const SUPERSCRIPTS: Record<string, string> = {
  '0': '⁰',
  '1': '¹',
  '2': '²',
  '3': '³',
  '4': '⁴',
  '5': '⁵',
  '6': '⁶',
  '7': '⁷',
  '8': '⁸',
  '9': '⁹',
  '+': '⁺',
  '-': '⁻',
  n: 'ⁿ',
  i: 'ⁱ',
};

const SUBSCRIPTS: Record<string, string> = {
  '0': '₀',
  '1': '₁',
  '2': '₂',
  '3': '₃',
  '4': '₄',
  '5': '₅',
  '6': '₆',
  '7': '₇',
  '8': '₈',
  '9': '₉',
  '+': '₊',
  '-': '₋',
  i: 'ᵢ',
  j: 'ⱼ',
  k: 'ₖ',
  n: 'ₙ',
};

/**
 * Beautifies common LaTeX math expressions into crisp native Unicode text so
 * math formulas render inline and in blocks without WebView layout thrashing.
 */
export function formatMathExpression(raw: string): string {
  let out = raw.trim();
  // Convert simple \frac{a}{b} -> (a)/(b)
  out = out.replace(/\\frac\{([^{}]+)\}\{([^{}]+)\}/g, '($1)/($2)');
  for (const [pattern, replacement] of MATH_SYMBOLS) {
    out = out.replace(pattern, replacement);
  }
  out = out.replace(/\^([0-9+\-ni])/g, (_, ch: string) => SUPERSCRIPTS[ch] ?? `^${ch}`);
  out = out.replace(/_([0-9+\-ijkn])/g, (_, ch: string) => SUBSCRIPTS[ch] ?? `_${ch}`);
  out = out.replace(/\\(?:text|mathrm|mathbf)\{([^{}]+)\}/g, '$1');
  out = out.replace(/\\left|\\right/g, '');
  return out;
}

function escapeCsvCell(cell: string): string {
  const needsQuotes = /[",\r\n]/.test(cell);
  if (!needsQuotes) return cell;
  return `"${cell.replace(/"/g, '""')}"`;
}

/** Exports a Markdown table block into RFC-4180 CSV text. */
export function tableToCsv(headers: readonly string[], rows: readonly (readonly string[])[]): string {
  const allRows: Array<readonly string[]> = [headers, ...rows];
  return allRows.map((row) => row.map((cell) => escapeCsvCell(cell ?? '')).join(',')).join('\n');
}
