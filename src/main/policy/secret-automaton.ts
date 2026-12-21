/**
 * Zero-dependency Aho-Corasick automaton with active prefix-depth tracking for
 * zero-lag CJK streaming secret redaction.
 */

export interface SecretPatternSpec {
  readonly pattern: string;
  readonly wholeToken: boolean;
  readonly kind: 'secret' | 'static_prefix' | 'pem_start';
}

interface AutomatonOutput {
  readonly len: number;
  readonly wholeToken: boolean;
  readonly kind: SecretPatternSpec['kind'];
}

interface AutomatonNode {
  readonly next: Map<string, number>;
  fail: number;
  readonly depth: number;
  readonly outputs: AutomatonOutput[];
}

export interface SecretMatchSpan {
  readonly start: number;
  readonly end: number;
  readonly wholeToken: boolean;
  readonly kind: SecretPatternSpec['kind'];
}

export interface SecretScanResult {
  /** All pattern occurrences matched within `input`. */
  readonly matches: SecretMatchSpan[];
  /**
   * Length of the longest suffix of `input` that is a non-empty prefix of any registered
   * pattern (`0` for normal CJK/Latin prose that does not currently overlap a secret prefix).
   */
  readonly activePrefixDepth: number;
}

const TOKEN_CHAR_RE = /[A-Za-z0-9_]/;

export function isTokenWordChar(ch: string | undefined): boolean {
  return ch !== undefined && TOKEN_CHAR_RE.test(ch);
}

export class SecretAutomaton {
  private readonly nodes: AutomatonNode[];
  readonly maxPatternLength: number;

  constructor(specs: readonly SecretPatternSpec[]) {
    const nodes: AutomatonNode[] = [{ next: new Map(), fail: 0, depth: 0, outputs: [] }];
    let maxLen = 0;

    for (const spec of specs) {
      if (!spec.pattern) continue;
      if (spec.pattern.length > maxLen) maxLen = spec.pattern.length;
      let cur = 0;
      for (let i = 0; i < spec.pattern.length; i += 1) {
        const ch = spec.pattern[i]!;
        let nxt = nodes[cur]!.next.get(ch);
        if (nxt === undefined) {
          nxt = nodes.length;
          nodes[cur]!.next.set(ch, nxt);
          nodes.push({ next: new Map(), fail: 0, depth: i + 1, outputs: [] });
        }
        cur = nxt;
      }
      nodes[cur]!.outputs.push({
        len: spec.pattern.length,
        wholeToken: spec.wholeToken,
        kind: spec.kind,
      });
    }

    // Build failure links via BFS.
    const queue: number[] = [];
    for (const nxt of nodes[0]!.next.values()) {
      nodes[nxt]!.fail = 0;
      queue.push(nxt);
    }
    let head = 0;
    while (head < queue.length) {
      const state = queue[head++]!;
      for (const [ch, nxt] of nodes[state]!.next.entries()) {
        queue.push(nxt);
        let f = nodes[state]!.fail;
        while (f !== 0 && !nodes[f]!.next.has(ch)) {
          f = nodes[f]!.fail;
        }
        const failTarget = nodes[f]!.next.get(ch) ?? 0;
        nodes[nxt]!.fail = failTarget;
        if (nodes[failTarget]!.outputs.length > 0) {
          nodes[nxt]!.outputs.push(...nodes[failTarget]!.outputs);
        }
      }
    }

    this.nodes = nodes;
    this.maxPatternLength = maxLen;
  }

  scan(input: string): SecretScanResult {
    const matches: SecretMatchSpan[] = [];
    const nodes = this.nodes;
    let state = 0;

    for (let i = 0; i < input.length; i += 1) {
      const ch = input[i]!;
      while (state !== 0 && !nodes[state]!.next.has(ch)) {
        state = nodes[state]!.fail;
      }
      state = nodes[state]!.next.get(ch) ?? 0;
      const outputs = nodes[state]!.outputs;
      if (outputs.length > 0) {
        const end = i + 1;
        for (let k = 0; k < outputs.length; k += 1) {
          const out = outputs[k]!;
          matches.push({
            start: end - out.len,
            end,
            wholeToken: out.wholeToken,
            kind: out.kind,
          });
        }
      }
    }

    return {
      matches,
      activePrefixDepth: nodes[state]!.depth,
    };
  }
}
