import { isTokenWordChar, SecretAutomaton, type SecretPatternSpec } from './secret-automaton';

export const REDACTED_LITERAL = '[REDACTED]';
export const LONGEST_PEM_BLOCK = 20_000;
const MAX_STATIC_TOKEN_HOLD_CHARS = 256;
const MIN_VAULT_SECRET_LEN = 4;
const SHORT_WHOLE_TOKEN_MAX_LEN = 7;

const TRIVIAL_SECRET_LITERALS = new Set([
  'true',
  'false',
  'null',
  'none',
  'undefined',
  'localhost',
  'admin',
  'user',
  'test',
  'password',
]);

const STATIC_SECRET_PREFIXES: readonly string[] = [
  'sk-',
  'ghp_',
  'gho_',
  'ghu_',
  'ghs_',
  'ghr_',
  'github_pat_',
  'xoxb-',
  'xoxa-',
  'xoxp-',
  'xoxr-',
  'xoxs-',
  'AIza',
  'AKIA',
  'Bearer ',
];

const PEM_START_MARKER = '-----BEGIN ';
const OPEN_PEM_HEADER_RE = /^[A-Z0-9 ]{0,48}(?:-{0,5}$|-----[\s\S]*)/;
const PEM_BLOCK_RE = /-----BEGIN [A-Z0-9 ]{2,48}-----[\s\S]{0,20000}?-----END [A-Z0-9 ]{2,48}-----/g;

// Matches static provider token patterns cleanly (mirrors `redact.ts` plus PEM blocks).
const STATIC_SECRET_TOKEN_PATTERNS: readonly RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{16,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
  /\bAIza[0-9A-Za-z_-]{20,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/g,
];

function shouldUseWholeTokenBoundary(value: string): boolean {
  if (value.length <= SHORT_WHOLE_TOKEN_MAX_LEN) return true;
  // Short pure lowercase alphabetic words (e.g. dictionary words <= 12 chars) require token boundaries
  // so common prose words are not corrupted mid-word.
  if (value.length <= 12 && /^[a-z]+$/.test(value)) return true;
  return false;
}

export function buildSecretAutomaton(rawSecrets: Iterable<string>): SecretAutomaton {
  const seen = new Map<string, SecretPatternSpec>();

  const addSpec = (spec: SecretPatternSpec) => {
    const existing = seen.get(spec.pattern);
    if (!existing || (existing.kind !== 'secret' && spec.kind === 'secret')) {
      seen.set(spec.pattern, spec);
    } else if (existing.kind === 'secret' && spec.kind === 'secret' && !spec.wholeToken && existing.wholeToken) {
      seen.set(spec.pattern, spec);
    }
  };

  for (const prefix of STATIC_SECRET_PREFIXES) {
    addSpec({ pattern: prefix, wholeToken: false, kind: 'static_prefix' });
  }
  addSpec({ pattern: PEM_START_MARKER, wholeToken: false, kind: 'pem_start' });

  for (const raw of rawSecrets) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (trimmed.length < MIN_VAULT_SECRET_LEN) continue;
    if (TRIVIAL_SECRET_LITERALS.has(trimmed.toLowerCase())) continue;

    const wholeToken = shouldUseWholeTokenBoundary(trimmed);
    addSpec({ pattern: trimmed, wholeToken, kind: 'secret' });
    if (raw !== trimmed && raw.length >= MIN_VAULT_SECRET_LEN) {
      addSpec({ pattern: raw, wholeToken, kind: 'secret' });
    }
    if (trimmed.length >= 6) {
      const encoded = encodeURIComponent(trimmed);
      if (encoded !== trimmed && encoded.length >= 6) {
        addSpec({ pattern: encoded, wholeToken: false, kind: 'secret' });
      }
      const b64 = Buffer.from(trimmed, 'utf8').toString('base64');
      if (b64.length >= 8) {
        addSpec({ pattern: b64, wholeToken: false, kind: 'secret' });
      }
    }
  }

  return new SecretAutomaton([...seen.values()]);
}

interface ReplacementRange {
  start: number;
  end: number;
}

function mergeRanges(ranges: ReplacementRange[]): ReplacementRange[] {
  if (ranges.length <= 1) return ranges;
  ranges.sort((a, b) => a.start - b.start || b.end - a.end);
  const merged: ReplacementRange[] = [];
  for (const r of ranges) {
    const prev = merged[merged.length - 1];
    if (!prev || r.start >= prev.end) {
      merged.push({ start: r.start, end: r.end });
    } else if (r.end > prev.end) {
      prev.end = r.end;
    }
  }
  return merged;
}

function applyReplacements(input: string, ranges: readonly ReplacementRange[]): string {
  if (ranges.length === 0) return input;
  let out = '';
  let cursor = 0;
  for (const r of ranges) {
    if (r.start > cursor) out += input.slice(cursor, r.start);
    out += REDACTED_LITERAL;
    cursor = r.end;
  }
  if (cursor < input.length) out += input.slice(cursor);
  return out;
}

function collectRedactionPlan(
  automaton: SecretAutomaton,
  input: string,
  isFinal: boolean,
): { safePrefixEnd: number; ranges: ReplacementRange[] } {
  const scan = automaton.scan(input);
  let holdStart = input.length;

  if (!isFinal && scan.activePrefixDepth > 0) {
    holdStart = Math.min(holdStart, input.length - scan.activePrefixDepth);
  }

  const ranges: ReplacementRange[] = [];

  // 1. Complete PEM blocks & unclosed PEM hold-back.
  PEM_BLOCK_RE.lastIndex = 0;
  let pemMatch: RegExpExecArray | null;
  let lastClosedPemEnd = 0;
  while ((pemMatch = PEM_BLOCK_RE.exec(input)) !== null) {
    ranges.push({ start: pemMatch.index, end: pemMatch.index + pemMatch[0].length });
    lastClosedPemEnd = Math.max(lastClosedPemEnd, pemMatch.index + pemMatch[0].length);
  }
  if (!isFinal) {
    const openPemIdx = input.indexOf(PEM_START_MARKER, lastClosedPemEnd);
    if (
      openPemIdx >= 0 &&
      input.length - openPemIdx <= LONGEST_PEM_BLOCK &&
      OPEN_PEM_HEADER_RE.test(input.slice(openPemIdx + PEM_START_MARKER.length))
    ) {
      holdStart = Math.min(holdStart, openPemIdx);
    }
  }

  // 2. Static regex secret tokens & tail static-prefix hold-back.
  for (const re of STATIC_SECRET_TOKEN_PATTERNS) {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(input)) !== null) {
      const start = m.index;
      const end = start + m[0].length;
      if (!isFinal && end === input.length) {
        // Token still growing at the exact end of stream: hold back until delimiter or finish().
        holdStart = Math.min(holdStart, start);
      } else {
        ranges.push({ start, end });
      }
    }
  }

  // 3. Automaton matches (Vault/MCP secrets + static prefix hold-back).
  for (const m of scan.matches) {
    if (m.kind === 'pem_start') {
      if (!isFinal && input.length - m.start <= LONGEST_PEM_BLOCK && OPEN_PEM_HEADER_RE.test(input.slice(m.end))) {
        const coveredByClosedPem = ranges.some((r) => r.start <= m.start && r.end > m.start);
        if (!coveredByClosedPem) {
          holdStart = Math.min(holdStart, m.start);
        }
      }
      continue;
    }
    if (m.kind === 'static_prefix') {
      if (!isFinal && input.length - m.start <= MAX_STATIC_TOKEN_HOLD_CHARS) {
        // Hold back only if no non-token delimiter has appeared after the prefix yet.
        // For space-delimited prefixes like `Bearer `, ignore additional horizontal whitespace before the token.
        const rawAfter = input.slice(m.end);
        const afterPrefix = input[m.end - 1] === ' ' ? rawAfter.replace(/^[ \t]+/, '') : rawAfter;
        const tokenTerminated = /[^A-Za-z0-9._~+/=-]/.test(afterPrefix);
        if (!tokenTerminated) {
          holdStart = Math.min(holdStart, m.start);
        }
      }
      continue;
    }

    // Registered Vault / MCP secret match.
    if (m.wholeToken) {
      const before = m.start > 0 ? input[m.start - 1] : undefined;
      const after = m.end < input.length ? input[m.end] : undefined;
      if (isTokenWordChar(before)) continue;
      if (!isFinal && m.end === input.length) {
        // Need 1 trailing character (or finish) to confirm whole-token boundary.
        holdStart = Math.min(holdStart, m.start);
        continue;
      }
      if (isTokenWordChar(after)) continue;
    }
    ranges.push({ start: m.start, end: m.end });
  }

  const safePrefixEnd = isFinal ? input.length : Math.max(0, holdStart);
  const safeRanges = mergeRanges(ranges.filter((r) => r.end <= safePrefixEnd));
  return { safePrefixEnd, ranges: safeRanges };
}

/**
 * One-shot synchronous redaction using the compiled automaton (used for settled text,
 * `stepNotes`, non-streaming `result.text`, and history sanitization).
 */
export function maskTextWithAutomaton(automaton: SecretAutomaton, input: string): string {
  if (!input) return input;
  const { ranges } = collectRedactionPlan(automaton, input, true);
  return applyReplacements(input, ranges);
}

export interface ReplyMaskUpdate {
  /** Incremental suffix to emit when `replace` is false. */
  readonly emittedDelta: string;
  /** Full sanitized visible text emitted so far. */
  readonly visibleText: string;
  /** True when retroactive masking modified an already-emitted prefix (requires snapshot replace). */
  readonly replace: boolean;
}

/**
 * Stateful streaming redactor for a single run lane (`text` or `reasoning`).
 * Maintains zero-lag streaming for normal CJK/Latin prose while holding back only
 * active secret/static-prefix/PEM tails until confirmed safe or masked.
 */
export class ReplyMaskLane {
  private raw = '';
  private settledRawOffset = 0;
  private settledVisible = '';
  private emittedVisible = '';
  private lastAutomaton: SecretAutomaton | null = null;
  private readonly getAutomaton: () => SecretAutomaton;

  constructor(getAutomaton: () => SecretAutomaton) {
    this.getAutomaton = getAutomaton;
  }

  append(chunk: string): ReplyMaskUpdate {
    if (!chunk) {
      return { emittedDelta: '', visibleText: this.emittedVisible, replace: false };
    }
    this.raw += chunk;
    return this.computeUpdate(false);
  }

  finish(): ReplyMaskUpdate {
    return this.computeUpdate(true);
  }

  reset(): void {
    this.raw = '';
    this.settledRawOffset = 0;
    this.settledVisible = '';
    this.emittedVisible = '';
    this.lastAutomaton = null;
  }

  getVisibleText(): string {
    return this.emittedVisible;
  }

  private computeUpdate(isFinal: boolean): ReplyMaskUpdate {
    const automaton = this.getAutomaton();
    // If Vault/MCP secrets changed mid-run (new automaton instance), rescan from offset 0 once
    // so retroactively registered secrets overwrite previously emitted prefixes (`replace: true`).
    if (this.lastAutomaton !== automaton) {
      this.settledRawOffset = 0;
      this.settledVisible = '';
      this.lastAutomaton = automaton;
    }

    const tail = this.raw.slice(this.settledRawOffset);
    const { safePrefixEnd, ranges } = collectRedactionPlan(automaton, tail, isFinal);
    const tailVisible = applyReplacements(tail.slice(0, safePrefixEnd), ranges);
    const nextVisible = this.settledVisible + tailVisible;

    // Advance settled watermark incrementally for O(delta + tail) streaming on long replies,
    // leaving a small safety overlap when not final so whole-token boundaries stay accurate.
    if (isFinal) {
      this.settledRawOffset = this.raw.length;
      this.settledVisible = nextVisible;
    } else if (safePrefixEnd > 0) {
      const keepOverlap = Math.min(safePrefixEnd, 2);
      const commitEnd = safePrefixEnd - keepOverlap;
      if (commitEnd > 0 && !ranges.some((r) => r.start < commitEnd && r.end > commitEnd)) {
        const committedRanges = ranges.filter((r) => r.end <= commitEnd);
        this.settledVisible += applyReplacements(tail.slice(0, commitEnd), committedRanges);
        this.settledRawOffset += commitEnd;
      }
    }

    if (nextVisible === this.emittedVisible) {
      return { emittedDelta: '', visibleText: this.emittedVisible, replace: false };
    }
    if (nextVisible.startsWith(this.emittedVisible)) {
      const emittedDelta = nextVisible.slice(this.emittedVisible.length);
      this.emittedVisible = nextVisible;
      return { emittedDelta, visibleText: nextVisible, replace: false };
    }
    // Retroactive mask altered an already-emitted prefix (e.g. live Vault update mid-run).
    this.emittedVisible = nextVisible;
    return { emittedDelta: nextVisible, visibleText: nextVisible, replace: true };
  }
}

export interface ReplyMaskProvider {
  getAutomaton: () => SecretAutomaton;
  maskText: (input: string) => string;
  createLane: () => ReplyMaskLane;
}
