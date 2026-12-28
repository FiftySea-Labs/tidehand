/**
 * Zero-dependency, seeded, deterministic shrinking Property-Based Testing (PBT) engine.
 *
 * Design goals:
 * - Deterministic reproducible seeds (xoshiro128** PRNG) so CI never flakes.
 * - Composable arbitraries with built-in automatic shrinking to minimal counterexamples.
 * - Zero external dependencies so `pnpm test` runs completely offline.
 */

export interface Prng {
  nextUint32(): number;
  nextFloat(): number;
  nextInt(min: number, max: number): number;
  fork(salt: number): Prng;
}

function splitmix32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x9e3779b9) >>> 0;
    let z = state;
    z = Math.imul(z ^ (z >>> 16), 0x85ebca6b) >>> 0;
    z = Math.imul(z ^ (z >>> 13), 0xc2b2ae35) >>> 0;
    return (z ^ (z >>> 16)) >>> 0;
  };
}

export function createPrng(seed: number): Prng {
  const sm = splitmix32(seed);
  let s0 = sm();
  let s1 = sm();
  let s2 = sm();
  let s3 = sm();

  function rotl(x: number, k: number): number {
    return ((x << k) | (x >>> (32 - k))) >>> 0;
  }

  function nextUint32(): number {
    const result = Math.imul(rotl(Math.imul(s1, 5) >>> 0, 7), 9) >>> 0;
    const t = (s1 << 9) >>> 0;
    s2 = (s2 ^ s0) >>> 0;
    s3 = (s3 ^ s1) >>> 0;
    s1 = (s1 ^ s2) >>> 0;
    s0 = (s0 ^ s3) >>> 0;
    s2 = (s2 ^ t) >>> 0;
    s3 = rotl(s3, 11);
    return result;
  }

  function nextFloat(): number {
    return nextUint32() / 0x100000000;
  }

  function nextInt(min: number, max: number): number {
    if (max <= min) return min;
    const span = max - min + 1;
    return min + Math.floor(nextFloat() * span);
  }

  function fork(salt: number): Prng {
    return createPrng((nextUint32() ^ Math.imul(salt >>> 0, 0x9e3779b1)) >>> 0);
  }

  return { nextUint32, nextFloat, nextInt, fork };
}

export interface Arbitrary<T> {
  generate(rng: Prng, size: number): T;
  shrink?(value: T): Iterable<T>;
}

export const arb = {
  boolean(): Arbitrary<boolean> {
    return {
      generate: (rng) => (rng.nextUint32() & 1) === 1,
      *shrink(value) {
        if (value) yield false;
      },
    };
  },

  integer(min = -1000, max = 1000): Arbitrary<number> {
    return {
      generate: (rng, size) => {
        if (size <= 2 && min <= 0 && max >= 0) {
          const edgeChoices = [min, max, 0, 1, -1].filter((n) => n >= min && n <= max);
          return edgeChoices[rng.nextInt(0, edgeChoices.length - 1)]!;
        }
        return rng.nextInt(min, max);
      },
      *shrink(value) {
        if (value === 0) return;
        const target = min <= 0 && max >= 0 ? 0 : min;
        if (value === target) return;
        yield target;
        let cur = value;
        for (let i = 0; i < 16; i += 1) {
          const mid = Math.trunc((cur + target) / 2);
          if (mid === cur || mid === target) break;
          if (mid >= min && mid <= max) yield mid;
          cur = mid;
        }
      },
    };
  },

  float(min = 0, max = 1): Arbitrary<number> {
    return {
      generate: (rng) => min + rng.nextFloat() * (max - min),
      *shrink(value) {
        if (value !== min) yield min;
      },
    };
  },

  constant<T>(value: T): Arbitrary<T> {
    return { generate: () => value };
  },

  constantFrom<T>(...values: readonly T[]): Arbitrary<T> {
    if (values.length === 0) throw new Error('constantFrom requires at least one value');
    return {
      generate: (rng) => values[rng.nextInt(0, values.length - 1)]!,
      *shrink(value) {
        if (value !== values[0]) yield values[0]!;
      },
    };
  },

  string(options?: { minLength?: number; maxLength?: number; alphabet?: string }): Arbitrary<string> {
    const minLength = options?.minLength ?? 0;
    const maxLength = options?.maxLength ?? 32;
    const alphabet =
      options?.alphabet ??
      'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 _-./:@#$%^&*()[]{}<>\\~!?=+,;:\'"';
    return {
      generate(rng, size) {
        const cap = Math.min(maxLength, Math.max(minLength, Math.floor(size * 1.5) + minLength));
        const len = rng.nextInt(minLength, cap);
        let out = '';
        for (let i = 0; i < len; i += 1) {
          out += alphabet[rng.nextInt(0, alphabet.length - 1)]!;
        }
        return out;
      },
      *shrink(value) {
        if (value.length <= minLength) return;
        if (minLength === 0) yield '';
        const half = Math.max(minLength, Math.floor(value.length / 2));
        if (half < value.length) {
          yield value.slice(0, half);
          yield value.slice(value.length - half);
        }
        if (value.length - 1 >= minLength) {
          yield value.slice(0, -1);
          yield value.slice(1);
        }
      },
    };
  },

  unicodeString(options?: { minLength?: number; maxLength?: number }): Arbitrary<string> {
    const pool = [
      'a',
      'Z',
      '0',
      '9',
      ' ',
      '/',
      '\\',
      '.',
      '$',
      '(',
      ')',
      '[',
      ']',
      '<',
      '>',
      '%',
      ':',
      '#',
      '~',
      '～',
      '中',
      '文',
      '测',
      '试',
      '（',
      '）',
      '¥',
      '€',
      'α',
      '∑',
      '\n',
      '\t',
      '🚀',
    ];
    const minLength = options?.minLength ?? 0;
    const maxLength = options?.maxLength ?? 28;
    return {
      generate(rng, size) {
        const cap = Math.min(maxLength, Math.max(minLength, size + minLength));
        const len = rng.nextInt(minLength, cap);
        let out = '';
        for (let i = 0; i < len; i += 1) {
          out += pool[rng.nextInt(0, pool.length - 1)]!;
        }
        return out;
      },
      *shrink(value) {
        const chars = [...value];
        if (chars.length <= minLength) return;
        if (minLength === 0) yield '';
        const half = Math.max(minLength, Math.floor(chars.length / 2));
        if (half < chars.length) yield chars.slice(0, half).join('');
        if (chars.length - 1 >= minLength) yield chars.slice(0, -1).join('');
      },
    };
  },

  array<T>(itemArb: Arbitrary<T>, options?: { minLength?: number; maxLength?: number }): Arbitrary<T[]> {
    const minLength = options?.minLength ?? 0;
    const maxLength = options?.maxLength ?? 16;
    return {
      generate(rng, size) {
        const cap = Math.min(maxLength, Math.max(minLength, Math.ceil(size / 2) + minLength));
        const len = rng.nextInt(minLength, cap);
        const out: T[] = [];
        for (let i = 0; i < len; i += 1) {
          out.push(itemArb.generate(rng, size));
        }
        return out;
      },
      *shrink(value) {
        if (value.length <= minLength) return;
        if (minLength === 0) yield [];
        const half = Math.max(minLength, Math.floor(value.length / 2));
        if (half < value.length) {
          yield value.slice(0, half);
          yield value.slice(value.length - half);
        }
        for (let i = 0; i < value.length && i < 8; i += 1) {
          if (value.length - 1 >= minLength) {
            yield [...value.slice(0, i), ...value.slice(i + 1)];
          }
        }
        if (itemArb.shrink) {
          for (let i = 0; i < value.length && i < 6; i += 1) {
            for (const shrunk of itemArb.shrink(value[i]!)) {
              const copy = [...value];
              copy[i] = shrunk;
              yield copy;
              break;
            }
          }
        }
      },
    };
  },

  oneOf<T>(...arbs: readonly Arbitrary<T>[]): Arbitrary<T> {
    if (arbs.length === 0) throw new Error('oneOf requires at least one arbitrary');
    return {
      generate: (rng, size) => arbs[rng.nextInt(0, arbs.length - 1)]!.generate(rng, size),
    };
  },

  map<A, B>(base: Arbitrary<A>, fn: (value: A) => B): Arbitrary<B> {
    return {
      generate: (rng, size) => fn(base.generate(rng, size)),
    };
  },

  record<Shape extends Record<string, Arbitrary<unknown>>>(
    shape: Shape,
  ): Arbitrary<{ [K in keyof Shape]: Shape[K] extends Arbitrary<infer U> ? U : never }> {
    const keys = Object.keys(shape) as Array<keyof Shape>;
    return {
      generate(rng, size) {
        const out = {} as { [K in keyof Shape]: Shape[K] extends Arbitrary<infer U> ? U : never };
        for (const k of keys) {
          out[k] = shape[k]!.generate(rng, size) as (typeof out)[typeof k];
        }
        return out;
      },
      *shrink(value) {
        for (const k of keys) {
          const fieldArb = shape[k]!;
          if (!fieldArb.shrink) continue;
          for (const shrunk of fieldArb.shrink(value[k])) {
            yield { ...value, [k]: shrunk };
          }
        }
      },
    };
  },
};

export interface PropertyOptions {
  runs?: number;
  seed?: number;
  maxShrinkSteps?: number;
}

export interface PropertyFailure<T> {
  seed: number;
  iteration: number;
  originalInput: T;
  shrunkInput: T;
  shrinkSteps: number;
  error: unknown;
}

/**
 * Executes a synchronous property across `runs` deterministic pseudorandom inputs.
 * On first failure, automatically shrinks the counterexample to a minimal witness and throws.
 */
export function assertProperty<T>(
  name: string,
  arbitrary: Arbitrary<T>,
  predicate: (value: T) => boolean | undefined,
  options?: PropertyOptions,
): void {
  const runs = options?.runs ?? 200;
  const seed = options?.seed ?? 0x71de_4a2d;
  const maxShrinkSteps = options?.maxShrinkSteps ?? 120;
  const rng = createPrng(seed);

  const checkOne = (candidate: T): { ok: true } | { ok: false; error: unknown } => {
    try {
      const res = predicate(candidate);
      if (res === false) {
        return { ok: false, error: new Error(`Property "${name}" returned false`) };
      }
      return { ok: true };
    } catch (error) {
      return { ok: false, error };
    }
  };

  for (let i = 0; i < runs; i += 1) {
    const size = Math.min(40, Math.floor((i / Math.max(1, runs - 1)) * 32) + 1);
    const input = arbitrary.generate(rng, size);
    const res = checkOne(input);
    if (res.ok) continue;

    // Shrink counterexample greedily
    let bestInput = input;
    let bestError = res.error;
    let shrinkSteps = 0;
    if (arbitrary.shrink) {
      let improved = true;
      while (improved && shrinkSteps < maxShrinkSteps) {
        improved = false;
        for (const candidate of arbitrary.shrink(bestInput)) {
          shrinkSteps += 1;
          const candidateRes = checkOne(candidate);
          if (!candidateRes.ok) {
            bestInput = candidate;
            bestError = candidateRes.error;
            improved = true;
            break;
          }
          if (shrinkSteps >= maxShrinkSteps) break;
        }
      }
    }

    const detail = bestError instanceof Error ? bestError.message : String(bestError);
    const err = new Error(
      `Property "${name}" failed on iteration ${i} (seed=${seed}, shrinks=${shrinkSteps}): ${detail}\n` +
        `Minimal counterexample: ${JSON.stringify(bestInput)}`,
    );
    (err as Error & { pbtFailure?: PropertyFailure<T> }).pbtFailure = {
      seed,
      iteration: i,
      originalInput: input,
      shrunkInput: bestInput,
      shrinkSteps,
      error: bestError,
    };
    throw err;
  }
}
