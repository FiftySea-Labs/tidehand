/**
 * Zero-dependency LaTeX-to-MathML serializer for tiered Mobile math rendering.
 *
 * Simple inline formulas remain native `<Text>` (via Unicode formatting); complex
 * display formulas (fractions, radicals, sums/integrals with limits, matrices,
 * cases, aligned equations, accents) compile to standards-compliant MathML rendered
 * natively by iOS WKWebView and Android Chromium WebView with zero external fonts
 * and zero network egress.
 */

const RICH_MATH_TRIGGER_RE =
  /\\(?:frac|dfrac|tfrac|cfrac|sqrt|sum|prod|int|iint|iiint|oint|lim|binom|begin|overline|underline|overset|underset|hat|bar|vec|tilde|dot|ddot|widetilde|widehat|matrix|pmatrix|bmatrix|cases)\b|\\\\|\^\{[^}]{2,}\}|_\{[^}]{2,}\}/;

export function shouldUseRichMathView(expression: string): boolean {
  return RICH_MATH_TRIGGER_RE.test(expression);
}

function escXml(raw: string): string {
  return raw
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

const GREEK_AND_SYMBOLS: Readonly<Record<string, [tag: 'mi' | 'mo' | 'mspace', glyph: string]>> = {
  alpha: ['mi', 'α'],
  beta: ['mi', 'β'],
  gamma: ['mi', 'γ'],
  delta: ['mi', 'δ'],
  epsilon: ['mi', 'ϵ'],
  varepsilon: ['mi', 'ε'],
  zeta: ['mi', 'ζ'],
  eta: ['mi', 'η'],
  theta: ['mi', 'θ'],
  vartheta: ['mi', 'ϑ'],
  iota: ['mi', 'ι'],
  kappa: ['mi', 'κ'],
  lambda: ['mi', 'λ'],
  mu: ['mi', 'μ'],
  nu: ['mi', 'ν'],
  xi: ['mi', 'ξ'],
  pi: ['mi', 'π'],
  varpi: ['mi', 'ϖ'],
  rho: ['mi', 'ρ'],
  sigma: ['mi', 'σ'],
  tau: ['mi', 'τ'],
  upsilon: ['mi', 'υ'],
  phi: ['mi', 'ϕ'],
  varphi: ['mi', 'φ'],
  chi: ['mi', 'χ'],
  psi: ['mi', 'ψ'],
  omega: ['mi', 'ω'],
  Gamma: ['mi', 'Γ'],
  Delta: ['mi', 'Δ'],
  Theta: ['mi', 'Θ'],
  Lambda: ['mi', 'Λ'],
  Xi: ['mi', 'Ξ'],
  Pi: ['mi', 'Π'],
  Sigma: ['mi', 'Σ'],
  Upsilon: ['mi', 'Υ'],
  Phi: ['mi', 'Φ'],
  Psi: ['mi', 'Ψ'],
  Omega: ['mi', 'Ω'],
  infty: ['mi', '∞'],
  partial: ['mo', '∂'],
  nabla: ['mo', '∇'],
  pm: ['mo', '±'],
  mp: ['mo', '∓'],
  times: ['mo', '×'],
  cdot: ['mo', '·'],
  cdots: ['mo', '⋯'],
  ldots: ['mo', '…'],
  dots: ['mo', '…'],
  div: ['mo', '÷'],
  leq: ['mo', '≤'],
  le: ['mo', '≤'],
  geq: ['mo', '≥'],
  ge: ['mo', '≥'],
  neq: ['mo', '≠'],
  ne: ['mo', '≠'],
  approx: ['mo', '≈'],
  equiv: ['mo', '≡'],
  sim: ['mo', '∼'],
  simeq: ['mo', '≃'],
  propto: ['mo', '∝'],
  in: ['mo', '∈'],
  notin: ['mo', '∉'],
  subset: ['mo', '⊂'],
  subseteq: ['mo', '⊆'],
  supset: ['mo', '⊃'],
  supseteq: ['mo', '⊇'],
  cup: ['mo', '∪'],
  cap: ['mo', '∩'],
  emptyset: ['mi', '∅'],
  varnothing: ['mi', '∅'],
  forall: ['mo', '∀'],
  exists: ['mo', '∃'],
  neg: ['mo', '¬'],
  land: ['mo', '∧'],
  lor: ['mo', '∨'],
  to: ['mo', '→'],
  rightarrow: ['mo', '→'],
  leftarrow: ['mo', '←'],
  leftrightarrow: ['mo', '↔'],
  Rightarrow: ['mo', '⇒'],
  Leftarrow: ['mo', '⇐'],
  Leftrightarrow: ['mo', '⇔'],
  implies: ['mo', '⇒'],
  iff: ['mo', '⇔'],
  mapsto: ['mo', '↦'],
  perp: ['mo', '⊥'],
  parallel: ['mo', '∥'],
  angle: ['mo', '∠'],
  star: ['mo', '⋆'],
  circ: ['mo', '∘'],
  oplus: ['mo', '⊕'],
  otimes: ['mo', '⊗'],
  ell: ['mi', 'ℓ'],
  hbar: ['mi', 'ℏ'],
  Re: ['mi', 'ℜ'],
  Im: ['mi', 'ℑ'],
  aleph: ['mi', 'ℵ'],
  quad: ['mspace', '1em'],
  qquad: ['mspace', '2em'],
};

const BIG_OPS: Readonly<Record<string, string>> = {
  sum: '∑',
  prod: '∏',
  coprod: '∐',
  int: '∫',
  iint: '∬',
  iiint: '∭',
  oint: '∮',
  bigcup: '⋃',
  bigcap: '⋂',
  bigoplus: '⨁',
  bigotimes: '⨂',
  lim: 'lim',
  limsup: 'lim sup',
  liminf: 'lim inf',
  sup: 'sup',
  inf: 'inf',
  max: 'max',
  min: 'min',
  arg: 'arg',
};

const NAMED_FUNCTIONS = new Set([
  'sin',
  'cos',
  'tan',
  'cot',
  'sec',
  'csc',
  'arcsin',
  'arccos',
  'arctan',
  'sinh',
  'cosh',
  'tanh',
  'log',
  'ln',
  'exp',
  'det',
  'dim',
  'ker',
  'deg',
  'gcd',
  'Pr',
  'mod',
]);

const ACCENTS: Readonly<Record<string, string>> = {
  hat: '^',
  widehat: '^',
  bar: '¯',
  overline: '¯',
  vec: '→',
  tilde: '~',
  widetilde: '~',
  dot: '˙',
  ddot: '¨',
};

const ENV_FENCES: Readonly<Record<string, [string, string]>> = {
  pmatrix: ['(', ')'],
  bmatrix: ['[', ']'],
  Bmatrix: ['{', '}'],
  vmatrix: ['|', '|'],
  Vmatrix: ['‖', '‖'],
  cases: ['{', ''],
  matrix: ['', ''],
};

const MAX_PARSE_DEPTH = 48;

class LatexParser {
  private pos = 0;

  constructor(
    private readonly src: string,
    private readonly depth = 0,
  ) {}

  private skipSpaces(): void {
    while (this.pos < this.src.length && /\s/.test(this.src[this.pos]!)) {
      this.pos += 1;
    }
  }

  private peek(): string | undefined {
    return this.src[this.pos];
  }

  private readCommand(): string {
    // Assumes current char is `\`
    this.pos += 1;
    if (this.pos >= this.src.length) return '';
    const ch = this.src[this.pos]!;
    if (!/[A-Za-z]/.test(ch)) {
      this.pos += 1;
      return ch;
    }
    const start = this.pos;
    while (this.pos < this.src.length && /[A-Za-z]/.test(this.src[this.pos]!)) {
      this.pos += 1;
    }
    return this.src.slice(start, this.pos);
  }

  private readBalancedBracesRaw(): string {
    this.skipSpaces();
    if (this.peek() !== '{') {
      const ch = this.peek() ?? '';
      if (ch) this.pos += 1;
      return ch;
    }
    this.pos += 1;
    let depth = 1;
    const start = this.pos;
    while (this.pos < this.src.length && depth > 0) {
      const c = this.src[this.pos]!;
      if (c === '\\') {
        this.pos += 2;
        continue;
      }
      if (c === '{') depth += 1;
      else if (c === '}') depth -= 1;
      if (depth > 0) this.pos += 1;
    }
    const content = this.src.slice(start, this.pos);
    if (this.peek() === '}') this.pos += 1;
    return content;
  }

  private readBracketRaw(): string | null {
    this.skipSpaces();
    if (this.peek() !== '[') return null;
    this.pos += 1;
    let depth = 1;
    const start = this.pos;
    while (this.pos < this.src.length && depth > 0) {
      const c = this.src[this.pos]!;
      if (c === '\\') {
        this.pos += 2;
        continue;
      }
      if (c === '[') depth += 1;
      else if (c === ']') depth -= 1;
      if (depth > 0) this.pos += 1;
    }
    const content = this.src.slice(start, this.pos);
    if (this.peek() === ']') this.pos += 1;
    return content;
  }

  private readGroupOrAtom(): string {
    this.skipSpaces();
    if (this.pos >= this.src.length || this.depth >= MAX_PARSE_DEPTH) return '<mrow></mrow>';
    if (this.peek() === '{') {
      this.pos += 1;
      const inner = this.parseSequence('}', this.depth + 1);
      if (this.peek() === '}') this.pos += 1;
      return `<mrow>${inner}</mrow>`;
    }
    // Single-character non-braced arguments such as `\frac12` or `x^2` consume one atom only.
    const ch = this.peek()!;
    if (/[0-9]/.test(ch)) {
      this.pos += 1;
      return `<mn>${escXml(ch)}</mn>`;
    }
    if (/[A-Za-z]/.test(ch)) {
      this.pos += 1;
      return `<mi>${escXml(ch)}</mi>`;
    }
    return this.parseAtom(false, this.depth + 1);
  }

  private parseAtom(allowScripts: boolean, depth = this.depth): string {
    this.skipSpaces();
    if (this.pos >= this.src.length) return '';
    if (depth >= MAX_PARSE_DEPTH) {
      const rest = this.src.slice(this.pos, this.pos + 64);
      this.pos = this.src.length;
      return `<mtext>${escXml(rest)}</mtext>`;
    }
    const ch = this.src[this.pos]!;
    let base = '';
    let isBigOp = false;

    if (ch === '{') {
      this.pos += 1;
      const inner = this.parseSequence('}', depth + 1);
      if (this.peek() === '}') this.pos += 1;
      base = `<mrow>${inner}</mrow>`;
    } else if (ch === '\\') {
      const cmd = this.readCommand();
      if (cmd === 'frac' || cmd === 'dfrac' || cmd === 'tfrac' || cmd === 'cfrac') {
        const num = this.readGroupOrAtom();
        const den = this.readGroupOrAtom();
        base = `<mfrac>${num}${den}</mfrac>`;
      } else if (cmd === 'binom' || cmd === 'dbinom' || cmd === 'tbinom') {
        const top = this.readGroupOrAtom();
        const bot = this.readGroupOrAtom();
        base = `<mrow><mo>(</mo><mfrac linethickness="0">${top}${bot}</mfrac><mo>)</mo></mrow>`;
      } else if (cmd === 'sqrt') {
        const rootIdx = this.readBracketRaw();
        const body = this.readGroupOrAtom();
        if (rootIdx !== null) {
          const idxMml = new LatexParser(rootIdx, depth + 1).parseSequence();
          base = `<mroot>${body}<mrow>${idxMml}</mrow></mroot>`;
        } else {
          base = `<msqrt>${body}</msqrt>`;
        }
      } else if (cmd === 'text' || cmd === 'textrm' || cmd === 'operatorname') {
        const raw = this.readBalancedBracesRaw();
        base = `<mtext>${escXml(raw)}</mtext>`;
      } else if (cmd === 'mathrm' || cmd === 'mathbf' || cmd === 'mathit' || cmd === 'mathbb' || cmd === 'mathcal') {
        const variant =
          cmd === 'mathbf'
            ? 'bold'
            : cmd === 'mathrm'
              ? 'normal'
              : cmd === 'mathbb'
                ? 'double-struck'
                : cmd === 'mathcal'
                  ? 'script'
                  : 'italic';
        const inner = this.readGroupOrAtom();
        base = `<mstyle mathvariant="${variant}">${inner}</mstyle>`;
      } else if (cmd === 'underline') {
        const body = this.readGroupOrAtom();
        base = `<munder accentunder="true">${body}<mo>_</mo></munder>`;
      } else if (cmd === 'overset') {
        const top = this.readGroupOrAtom();
        const body = this.readGroupOrAtom();
        base = `<mover>${body}${top}</mover>`;
      } else if (cmd === 'underset') {
        const bot = this.readGroupOrAtom();
        const body = this.readGroupOrAtom();
        base = `<munder>${body}${bot}</munder>`;
      } else if (ACCENTS[cmd]) {
        const body = this.readGroupOrAtom();
        base = `<mover accent="true">${body}<mo>${escXml(ACCENTS[cmd]!)}</mo></mover>`;
      } else if (cmd === 'left' || cmd === 'right') {
        this.skipSpaces();
        let delim = this.peek() ?? '';
        if (delim === '\\') {
          delim = this.readCommand();
          if (delim === '{' || delim === '}') {
            base = `<mo stretchy="true">${escXml(delim)}</mo>`;
          } else if (delim === 'langle') {
            base = '<mo stretchy="true">⟨</mo>';
          } else if (delim === 'rangle') {
            base = '<mo stretchy="true">⟩</mo>';
          } else if (delim === 'lfloor') {
            base = '<mo stretchy="true">⌊</mo>';
          } else if (delim === 'rfloor') {
            base = '<mo stretchy="true">⌋</mo>';
          } else if (delim === 'lceil') {
            base = '<mo stretchy="true">⌈</mo>';
          } else if (delim === 'rceil') {
            base = '<mo stretchy="true">⌉</mo>';
          } else if (delim === '|') {
            base = '<mo stretchy="true">‖</mo>';
          } else {
            base = '';
          }
        } else {
          if (delim) this.pos += 1;
          base = delim && delim !== '.' ? `<mo stretchy="true">${escXml(delim)}</mo>` : '';
        }
      } else if (cmd === 'begin') {
        base = this.parseEnvironment();
      } else if (BIG_OPS[cmd]) {
        isBigOp = true;
        const glyph = BIG_OPS[cmd]!;
        base = /^[a-z ]+$/.test(glyph)
          ? `<mo movablelimits="true">${escXml(glyph)}</mo>`
          : `<mo largeop="true">${escXml(glyph)}</mo>`;
      } else if (NAMED_FUNCTIONS.has(cmd)) {
        base = `<mi mathvariant="normal">${escXml(cmd)}</mi>`;
      } else if (GREEK_AND_SYMBOLS[cmd]) {
        const [tag, glyph] = GREEK_AND_SYMBOLS[cmd]!;
        base = tag === 'mspace' ? `<mspace width="${glyph}"/>` : `<${tag}>${escXml(glyph)}</${tag}>`;
      } else if (cmd === ',' || cmd === ';' || cmd === ':' || cmd === ' ') {
        base = '<mspace width="0.22em"/>';
      } else if (cmd === '!') {
        base = '';
      } else if (
        cmd === '{' ||
        cmd === '}' ||
        cmd === '%' ||
        cmd === '$' ||
        cmd === '#' ||
        cmd === '&' ||
        cmd === '_'
      ) {
        base = `<mo>${escXml(cmd)}</mo>`;
      } else if (cmd === '\\') {
        base = '<mspace linebreak="newline"/>';
      } else {
        base = `<mi>${escXml(cmd)}</mi>`;
      }
    } else if (/[0-9]/.test(ch)) {
      const start = this.pos;
      while (this.pos < this.src.length && /[0-9.]/.test(this.src[this.pos]!)) {
        this.pos += 1;
      }
      base = `<mn>${escXml(this.src.slice(start, this.pos))}</mn>`;
    } else if (/[A-Za-z]/.test(ch)) {
      this.pos += 1;
      base = `<mi>${escXml(ch)}</mi>`;
    } else {
      this.pos += 1;
      base = `<mo>${escXml(ch)}</mo>`;
    }

    if (!allowScripts || !base) return base;

    let sub: string | null = null;
    let sup: string | null = null;
    while (true) {
      this.skipSpaces();
      const next = this.peek();
      if (next === '_' && sub === null) {
        this.pos += 1;
        sub = this.readGroupOrAtom();
      } else if (next === '^' && sup === null) {
        this.pos += 1;
        sup = this.readGroupOrAtom();
      } else if (next === "'" && sup === null) {
        let primes = '';
        while (this.peek() === "'") {
          primes += '′';
          this.pos += 1;
        }
        sup = `<mo>${primes}</mo>`;
      } else {
        break;
      }
    }

    if (sub !== null && sup !== null) {
      return isBigOp ? `<munderover>${base}${sub}${sup}</munderover>` : `<msubsup>${base}${sub}${sup}</msubsup>`;
    }
    if (sub !== null) {
      return isBigOp ? `<munder>${base}${sub}</munder>` : `<msub>${base}${sub}</msub>`;
    }
    if (sup !== null) {
      return isBigOp ? `<mover>${base}${sup}</mover>` : `<msup>${base}${sup}</msup>`;
    }
    return base;
  }

  private parseEnvironment(): string {
    const envName = this.readBalancedBracesRaw().trim();
    // Skip column alignment specification for `\begin{array}{cc}` / `\begin{tabular}{lr}`.
    if (envName === 'array' || envName === 'tabular') {
      this.skipSpaces();
      if (this.peek() === '{') {
        this.readBalancedBracesRaw();
      }
    }
    const endToken = `\\end{${envName}}`;
    const endIdx = this.src.indexOf(endToken, this.pos);
    const body = endIdx >= 0 ? this.src.slice(this.pos, endIdx) : this.src.slice(this.pos);
    this.pos = endIdx >= 0 ? endIdx + endToken.length : this.src.length;

    const rawRows = body
      .trim()
      .split(/\\\\/)
      .map((r) => r.trim())
      .filter((r) => r.length > 0);
    const mtrList = rawRows.map((row) => {
      const cells = row.split('&').map((cell) => {
        const mml = new LatexParser(cell.trim(), this.depth + 1).parseSequence();
        return `<mtd>${mml}</mtd>`;
      });
      return `<mtr>${cells.join('')}</mtr>`;
    });
    const table = `<mtable rowspacing="0.4ex" columnspacing="0.8em">${mtrList.join('')}</mtable>`;
    const fences = ENV_FENCES[envName];
    if (fences && (fences[0] || fences[1])) {
      const open = fences[0] ? `<mo stretchy="true">${escXml(fences[0])}</mo>` : '';
      const close = fences[1] ? `<mo stretchy="true">${escXml(fences[1])}</mo>` : '';
      return `<mrow>${open}${table}${close}</mrow>`;
    }
    return table;
  }

  parseSequence(stopChar?: string, depth = this.depth): string {
    if (depth >= MAX_PARSE_DEPTH) {
      const rest = this.src.slice(this.pos, this.pos + 64);
      this.pos = this.src.length;
      return `<mtext>${escXml(rest)}</mtext>`;
    }
    const parts: string[] = [];
    let guard = 0;
    while (this.pos < this.src.length && guard < 4096) {
      guard += 1;
      this.skipSpaces();
      if (this.pos >= this.src.length) break;
      if (stopChar && this.peek() === stopChar) break;
      const prevPos = this.pos;
      const chunk = this.parseAtom(true, depth);
      if (chunk) parts.push(chunk);
      if (this.pos === prevPos) {
        this.pos += 1;
      }
    }
    return parts.join('');
  }
}

/**
 * Compiles a LaTeX math expression into a standards-compliant `<math>` MathML element.
 */
export function latexToMathMl(expression: string, displayMode: 'block' | 'inline' = 'block'): string {
  const inner = new LatexParser(expression.trim()).parseSequence();
  return `<math xmlns="http://www.w3.org/1998/Math/MathML" display="${displayMode}"><mrow>${inner}</mrow></math>`;
}
