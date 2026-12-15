/**
 * Tier 1 zero-WebView KaTeX MathML AST engine for Mobile.
 *
 * Runs `katex.renderToString(tex, { displayMode, output: 'mathml', throwOnError: true,
 * trust: false, strict: 'ignore', maxExpand: 1000, maxSize: 10 })` synchronously with a
 * bounded 300-entry LRU cache, parses the emitted MathML into a typed AST, and classifies
 * whether the formula is cleanly supported by the pure React Native renderer or should
 * escalate to Tier 2 (`katex.cgz` inside `SandboxedWebView`).
 */

export interface MathElement {
  tag: string;
  attributes: Readonly<Record<string, string>>;
  children: readonly MathNode[];
}

export type MathNode = MathElement | string;

export type KatexNativeResult =
  | {
      supported: true;
      valid: true;
      tree: MathElement;
    }
  | {
      supported: false;
      valid: true;
      reason: string;
    }
  | {
      supported: false;
      valid: false;
      error: string;
    };

interface KatexModuleLike {
  renderToString(
    tex: string,
    options?: {
      displayMode?: boolean;
      output?: 'html' | 'mathml' | 'htmlAndMathml';
      throwOnError?: boolean;
      trust?: boolean;
      strict?: 'ignore' | 'warn' | 'error' | boolean;
      maxExpand?: number;
      maxSize?: number;
      errorColor?: string;
    },
  ): string;
}

export const KATEX_NATIVE_CACHE_LIMIT = 300;
export const KATEX_MAX_EXPAND = 1000;
export const KATEX_MAX_SIZE = 10;
const KATEX_TRUST_ERROR_SENTINEL = '__th_katex_trust_err__';
const MAX_NATIVE_TABLE_ROWS = 4;
const MAX_NATIVE_TABLE_COLS = 4;

const SUPPORTED_MATHML_TAGS = new Set([
  'math',
  'semantics',
  'annotation',
  'mrow',
  'mstyle',
  'mpadded',
  'mphantom',
  'menclose',
  'mi',
  'mn',
  'mo',
  'mtext',
  'ms',
  'mspace',
  'msup',
  'msub',
  'msubsup',
  'mfrac',
  'msqrt',
  'mroot',
  'mover',
  'munder',
  'munderover',
  'mtable',
  'mtr',
  'mtd',
]);

/**
 * LaTeX constructs that are valid in KaTeX but have richer layout fidelity in Tier 2
 * `katex.cgz` (numbered alignments, cancellations, ruled arrays, commutative diagrams).
 */
const COMPLEX_ENV_PATTERN =
  /\\begin\{(?:aligned|align\*?|alignat\*?|alignedat|gather\*?|gathered|equation\*?|eqnarray\*?|CD|darray)\}|\\(?:tag\*?|cancel|bcancel|xcancel|sout|phase|hline|hdashline)\b/u;

const NAMED_HTML_ENTITIES: Readonly<Record<string, string>> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: '\u00a0',
  minus: '\u2212',
  plusmn: '\u00b1',
  times: '\u00d7',
  divide: '\u00f7',
  middot: '\u00b7',
  le: '\u2264',
  ge: '\u2265',
  ne: '\u2260',
  asymp: '\u2248',
  equiv: '\u2261',
  infin: '\u221e',
  sum: '\u2211',
  prod: '\u220f',
  int: '\u222b',
  radic: '\u221a',
  part: '\u2202',
  nabla: '\u2207',
  forall: '\u2200',
  exist: '\u2203',
  isin: '\u2208',
  notin: '\u2209',
  sub: '\u2282',
  sup: '\u2283',
  sube: '\u2286',
  supe: '\u2287',
  cap: '\u2229',
  cup: '\u222a',
  and: '\u2227',
  or: '\u2228',
  rarr: '\u2192',
  larr: '\u2190',
  harr: '\u2194',
  rArr: '\u21d2',
  lArr: '\u21d0',
  hArr: '\u21d4',
  ApplyFunction: '\u2061',
  InvisibleTimes: '\u2062',
  InvisibleComma: '\u2063',
  ThinSpace: '\u2009',
  MediumSpace: '\u205f',
  ThickSpace: '\u2005',
  NegativeThinSpace: '',
  NegativeMediumSpace: '',
  NegativeThickSpace: '',
};

const nativeCache = new Map<string, KatexNativeResult>();
let katexModule: KatexModuleLike | null = null;

function getKatex(): KatexModuleLike {
  if (katexModule) return katexModule;
  const loaded = require('katex') as KatexModuleLike & { default?: KatexModuleLike };
  katexModule = typeof loaded.renderToString === 'function' ? loaded : (loaded.default as KatexModuleLike);
  return katexModule;
}

export function decodeHtmlEntities(input: string): string {
  if (!input.includes('&')) return input;
  return input.replace(/&(?:#x([0-9a-fA-F]+)|#(\d+)|([a-zA-Z][\w-]*));/g, (full, hex, dec, name) => {
    if (hex) {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : full;
    }
    if (dec) {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : full;
    }
    if (name && Object.hasOwn(NAMED_HTML_ENTITIES, name)) {
      return NAMED_HTML_ENTITIES[name]!;
    }
    return full;
  });
}

/**
 * Parses KaTeX-emitted MathML markup into an immutable element tree.
 * Handles KaTeX's occasional whitespace around `=` in attributes (e.g. `class ="mtr-glue"`).
 */
export function parseMathMl(markup: string): MathElement {
  const root: MathElement & { children: MathNode[] } = { tag: '#root', attributes: {}, children: [] };
  const stack: Array<MathElement & { children: MathNode[] }> = [root];
  const tokenPattern = /<(\/?)([a-zA-Z][\w:-]*)((?:\s+[\w:-]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>|([^<]+)/gu;
  const attrPattern = /([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/gu;

  for (const match of markup.matchAll(tokenPattern)) {
    const parent = stack[stack.length - 1] ?? root;
    const [, closing, tag, attrSource, selfClosing, text] = match;
    if (text !== undefined) {
      parent.children.push(decodeHtmlEntities(text));
      continue;
    }
    if (!tag) continue;
    if (closing) {
      if (stack.length > 1 && parent.tag === tag) {
        stack.pop();
      }
      continue;
    }
    const attributes: Record<string, string> = {};
    if (attrSource) {
      for (const attr of attrSource.matchAll(attrPattern)) {
        const attrName = attr[1];
        if (attrName) {
          attributes[attrName] = decodeHtmlEntities(attr[2] ?? attr[3] ?? '');
        }
      }
    }
    const element: MathElement & { children: MathNode[] } = { tag, attributes, children: [] };
    parent.children.push(element);
    if (!selfClosing) {
      stack.push(element);
    }
  }
  return root;
}

function findElement(node: MathElement, tag: string): MathElement | undefined {
  if (node.tag === tag) return node;
  for (const child of node.children) {
    if (typeof child === 'string') continue;
    const found = findElement(child, tag);
    if (found) return found;
  }
  return undefined;
}

function inspectNativeSupport(node: MathNode, tableDepth: number): string | null {
  if (typeof node === 'string') return null;

  if (!SUPPORTED_MATHML_TAGS.has(node.tag)) {
    return `unsupported-tag:${node.tag}`;
  }

  const classAttr = node.attributes.class ?? '';
  if (classAttr.includes('mml-eqn-num') || classAttr.includes('mtr-glue')) {
    return 'numbered-equation';
  }

  if (node.tag === 'menclose') {
    const notation = (node.attributes.notation ?? '').trim();
    if (notation !== 'box') {
      return `complex-enclose:${notation || 'unknown'}`;
    }
  }

  if (node.tag === 'mtable') {
    if (tableDepth >= 1) {
      return 'nested-matrix';
    }
    if (node.attributes.columnlines || node.attributes.rowlines || node.attributes.frame) {
      return 'ruled-array';
    }
    const rows = node.children.filter(
      (child): child is MathElement => typeof child !== 'string' && child.tag === 'mtr',
    );
    if (rows.length > MAX_NATIVE_TABLE_ROWS) {
      return 'large-matrix-rows';
    }
    for (const row of rows) {
      const cells = row.children.filter(
        (child): child is MathElement => typeof child !== 'string' && child.tag === 'mtd',
      );
      if (cells.length > MAX_NATIVE_TABLE_COLS) {
        return 'large-matrix-cols';
      }
      for (const cell of cells) {
        if (cell.attributes.columnspan || cell.attributes.rowspan) {
          return 'spanned-matrix-cell';
        }
      }
    }
    for (const child of node.children) {
      const childReason = inspectNativeSupport(child, tableDepth + 1);
      if (childReason) return childReason;
    }
    return null;
  }

  for (const child of node.children) {
    const childReason = inspectNativeSupport(child, tableDepth);
    if (childReason) return childReason;
  }
  return null;
}

function extractFormulaBody(root: MathElement): { body: MathElement | null; escalateReason?: string } {
  const math = findElement(root, 'math');
  if (!math) return { body: null };
  const semantics = math.children.find(
    (child): child is MathElement => typeof child !== 'string' && child.tag === 'semantics',
  );
  const container = semantics ?? math;
  const children = container.children.filter(
    (child): child is MathElement => typeof child !== 'string' && child.tag !== 'annotation',
  );
  if (children.length === 0) return { body: null };

  for (const child of children) {
    const reason = inspectNativeSupport(child, 0);
    if (reason) {
      return { body: null, escalateReason: reason };
    }
  }
  return { body: { tag: 'mrow', attributes: {}, children } };
}

function setCachedResult(key: string, value: KatexNativeResult): void {
  if (nativeCache.has(key)) {
    nativeCache.delete(key);
  } else if (nativeCache.size >= KATEX_NATIVE_CACHE_LIMIT) {
    const oldest = nativeCache.keys().next();
    if (!oldest.done) {
      nativeCache.delete(oldest.value);
    }
  }
  nativeCache.set(key, value);
}

/**
 * Compiles LaTeX via KaTeX in MathML-only mode with strict security limits and parses it
 * into a native React Native math tree.
 *
 * - Valid formulas covered by Tier 1 return `{ supported: true, valid: true, tree }`.
 * - Valid formulas requiring Tier 2 (`katex.cgz`) return `{ supported: false, valid: true, reason }`.
 * - Invalid or disallowed LaTeX returns `{ supported: false, valid: false, error }`.
 */
export function parseKatexNative(tex: string, displayMode: boolean): KatexNativeResult {
  const trimmed = tex.trim();
  if (!trimmed) {
    return { supported: false, valid: false, error: 'EMPTY_EXPRESSION' };
  }

  const key = `${displayMode ? 'd' : 'i'}:${trimmed}`;
  const cached = nativeCache.get(key);
  if (cached !== undefined) {
    // Refresh LRU recency on cache hit.
    nativeCache.delete(key);
    nativeCache.set(key, cached);
    return cached;
  }

  let markup: string;
  try {
    markup = getKatex().renderToString(trimmed, {
      displayMode,
      output: 'mathml',
      throwOnError: true,
      trust: false,
      strict: 'ignore',
      maxExpand: KATEX_MAX_EXPAND,
      maxSize: KATEX_MAX_SIZE,
      errorColor: KATEX_TRUST_ERROR_SENTINEL,
    });
  } catch (err) {
    const result: KatexNativeResult = {
      supported: false,
      valid: false,
      error: err instanceof Error ? err.message : 'KATEX_PARSE_ERROR',
    };
    setCachedResult(key, result);
    return result;
  }

  // KaTeX with `trust: false` converts forbidden commands (`\href`, `\htmlClass`,
  // `\includegraphics`, even via `\def` macros) into an error-colored node without throwing.
  if (markup.includes(KATEX_TRUST_ERROR_SENTINEL)) {
    const result: KatexNativeResult = {
      supported: false,
      valid: false,
      error: 'UNTRUSTED_KATEX_COMMAND',
    };
    setCachedResult(key, result);
    return result;
  }

  // KaTeX succeeded, so the LaTeX is syntactically valid and passed trust/macro guards.
  if (COMPLEX_ENV_PATTERN.test(trimmed)) {
    const result: KatexNativeResult = {
      supported: false,
      valid: true,
      reason: 'complex-environment',
    };
    setCachedResult(key, result);
    return result;
  }

  const parsed = parseMathMl(markup);
  const { body, escalateReason } = extractFormulaBody(parsed);
  let result: KatexNativeResult;
  if (escalateReason) {
    result = { supported: false, valid: true, reason: escalateReason };
  } else if (!body) {
    result = { supported: false, valid: true, reason: 'empty-mathml-body' };
  } else {
    result = { supported: true, valid: true, tree: body };
  }

  setCachedResult(key, result);
  return result;
}

export function mathText(node: MathElement): string {
  return node.children.map((child) => (typeof child === 'string' ? child : mathText(child))).join('');
}

const SAFE_HEX_COLOR_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;
const SAFE_RGB_COLOR_RE =
  /^(rgb|rgba)\(\s*(\d{1,3})(%?)\s*,\s*(\d{1,3})(%?)\s*,\s*(\d{1,3})(%?)(?:\s*,\s*(0|1|0?\.\d+))?\s*\)$/i;
const SAFE_CSS_NAMED_COLORS = new Set([
  'aliceblue',
  'antiquewhite',
  'aqua',
  'aquamarine',
  'azure',
  'beige',
  'bisque',
  'black',
  'blanchedalmond',
  'blue',
  'blueviolet',
  'brown',
  'burlywood',
  'cadetblue',
  'chartreuse',
  'chocolate',
  'coral',
  'cornflowerblue',
  'cornsilk',
  'crimson',
  'cyan',
  'darkblue',
  'darkcyan',
  'darkgoldenrod',
  'darkgray',
  'darkgreen',
  'darkgrey',
  'darkkhaki',
  'darkmagenta',
  'darkolivegreen',
  'darkorange',
  'darkorchid',
  'darkred',
  'darksalmon',
  'darkseagreen',
  'darkslateblue',
  'darkslategray',
  'darkslategrey',
  'darkturquoise',
  'darkviolet',
  'deeppink',
  'deepskyblue',
  'dimgray',
  'dimgrey',
  'dodgerblue',
  'firebrick',
  'floralwhite',
  'forestgreen',
  'fuchsia',
  'gainsboro',
  'ghostwhite',
  'gold',
  'goldenrod',
  'gray',
  'green',
  'greenyellow',
  'grey',
  'honeydew',
  'hotpink',
  'indianred',
  'indigo',
  'ivory',
  'khaki',
  'lavender',
  'lavenderblush',
  'lawngreen',
  'lemonchiffon',
  'lightblue',
  'lightcoral',
  'lightcyan',
  'lightgoldenrodyellow',
  'lightgray',
  'lightgreen',
  'lightgrey',
  'lightpink',
  'lightsalmon',
  'lightseagreen',
  'lightskyblue',
  'lightslategray',
  'lightslategrey',
  'lightsteelblue',
  'lightyellow',
  'lime',
  'limegreen',
  'linen',
  'magenta',
  'maroon',
  'mediumaquamarine',
  'mediumblue',
  'mediumorchid',
  'mediumpurple',
  'mediumseagreen',
  'mediumslateblue',
  'mediumspringgreen',
  'mediumturquoise',
  'mediumvioletred',
  'midnightblue',
  'mintcream',
  'mistyrose',
  'moccasin',
  'navajowhite',
  'navy',
  'oldlace',
  'olive',
  'olivedrab',
  'orange',
  'orangered',
  'orchid',
  'palegoldenrod',
  'palegreen',
  'paleturquoise',
  'palevioletred',
  'papayawhip',
  'peachpuff',
  'peru',
  'pink',
  'plum',
  'powderblue',
  'purple',
  'rebeccapurple',
  'red',
  'rosybrown',
  'royalblue',
  'saddlebrown',
  'salmon',
  'sandybrown',
  'seagreen',
  'seashell',
  'sienna',
  'silver',
  'skyblue',
  'slateblue',
  'slategray',
  'slategrey',
  'snow',
  'springgreen',
  'steelblue',
  'tan',
  'teal',
  'thistle',
  'tomato',
  'transparent',
  'turquoise',
  'violet',
  'wheat',
  'white',
  'whitesmoke',
  'yellow',
  'yellowgreen',
]);

/**
 * Validates a MathML `mathcolor` attribute against safe CSS color formats (hex, standard
 * CSS named colors, and bounded RGB/RGBA functional notation) before passing it to React
 * Native's `Text` color style. Returns `undefined` for malformed or unrecognized values.
 */
export function sanitizeKatexMathColor(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (SAFE_HEX_COLOR_RE.test(trimmed)) return trimmed;
  const lower = trimmed.toLowerCase();
  if (SAFE_CSS_NAMED_COLORS.has(lower)) return lower;
  const rgbMatch = SAFE_RGB_COLOR_RE.exec(trimmed);
  if (rgbMatch) {
    const isRgba = rgbMatch[1]?.toLowerCase() === 'rgba';
    const hasAlpha = rgbMatch[8] !== undefined;
    if (isRgba !== hasAlpha) return undefined;
    const channels: Array<[number, boolean]> = [
      [Number(rgbMatch[2]), rgbMatch[3] === '%'],
      [Number(rgbMatch[4]), rgbMatch[5] === '%'],
      [Number(rgbMatch[6]), rgbMatch[7] === '%'],
    ];
    for (const [val, isPct] of channels) {
      if (!Number.isInteger(val) || val < 0 || val > (isPct ? 100 : 255)) {
        return undefined;
      }
    }
    return trimmed;
  }
  return undefined;
}

export function mathLength(value: string | undefined): number {
  const match = /^([+-]?\d*\.?\d+)em$/u.exec(value?.trim() ?? '');
  return match?.[1] ? Number(match[1]) : 0;
}

export function operatorSpacing(operator: string): { before: number; after: number } {
  if (RELATIONS.has(operator)) return { before: 0.2778, after: 0.2778 };
  if (BINARY_OPERATORS.has(operator)) return { before: 0.2222, after: 0.2222 };
  if (operator === ',' || operator === ';') return { before: 0, after: 0.1667 };
  return { before: 0, after: 0 };
}

const RELATIONS = new Set([...'=<>≤≥≠≈≡≅∼≃∝∈∉∋⊂⊃⊆⊇⊊⊋≺≻⪯⪰∣∥⊥⊨⊢⊣≪≫≐:→←↔⇒⇐⇔⟶⟵⟷⟹⟸⟺↦⟼↑↓⇑⇓≲≳']);
const BINARY_OPERATORS = new Set([...'+−-±∓×÷⋅·∘∙∗∪∩∧∨⊕⊖⊗⊘⊙∖⋆⋄◃▹△▽†‡⊎⊓⊔']);
export const LARGE_OPERATORS = new Set([...'∑∏∐∫∬∭∮∯∰⋃⋂⋁⋀⨁⨂⨀⨄⨆']);

export function clearKatexNativeCacheForTest(): void {
  nativeCache.clear();
}

export function getKatexNativeCacheSizeForTest(): number {
  return nativeCache.size;
}
