/**
 * Periodic runaway repetition detector for Pi streamed assistant text and reasoning.
 *
 * Watches incoming chunks starting from `FIRST_CHECK_CHARACTERS` (16,000 chars),
 * inspecting the newest `TAIL_CHARACTERS` (64,000 chars) for a genuine exact periodic
 * run (`text[i] === text[i + period]`) covering at least `MIN_REPEATS * period` and
 * at least `DOMINANCE_RATIO` (50%) of the trailing window.
 *
 * Requiring an exact contiguous periodic run avoids false positives on legitimate
 * long structured outputs such as JSON arrays, YAML lists sharing long lines, or
 * Markdown tables with distinct rows.
 */

export const FIRST_CHECK_CHARACTERS = 16_000;
export const TAIL_CHARACTERS = 4 * FIRST_CHECK_CHARACTERS;
export const REPEAT_WINDOW = 60;
export const MIN_REPEATS = 5;
export const DOMINANCE_RATIO = 0.5;
export const ANCHOR_SAMPLES = 32;
export const ANCHOR_MATCHES = 8;

export interface RunawayRepetitionOptions {
  readonly firstCheckCharacters?: number;
  readonly tailCharacters?: number;
  readonly repeatWindow?: number;
  readonly minRepeats?: number;
  readonly dominanceRatio?: number;
  readonly anchorSamples?: number;
  readonly anchorMatches?: number;
}

interface PeriodicRun {
  readonly left: number;
  readonly right: number;
  readonly period: number;
}

function anchorStarts(lastStart: number, samples: number): number[] {
  const safeSamples = Math.max(2, samples);
  const step = Math.max(1, Math.floor((lastStart + safeSamples - 2) / (safeSamples - 1)));
  const starts: number[] = [];
  for (let start = 0; start <= lastStart; start += step) {
    starts.push(start);
  }
  if (starts[starts.length - 1] !== lastStart) {
    starts.push(lastStart);
  }
  return starts;
}

function expandRun(text: string, start: number, period: number, repeatWindow: number): PeriodicRun {
  let left = start;
  while (left > 0 && text[left - 1] === text[left - 1 + period]) {
    left -= 1;
  }
  let right = start + repeatWindow;
  while (right + period < text.length && text[right] === text[right + period]) {
    right += 1;
  }
  return { left, right: right + period, period };
}

/**
 * Returns true when `text` contains a single exact periodic repetition run covering
 * at least `minRepeats * period` characters AND at least `dominanceRatio` of `text`.
 */
export function isPeriodicRunDominated(
  text: string,
  options?: Pick<
    RunawayRepetitionOptions,
    'repeatWindow' | 'minRepeats' | 'dominanceRatio' | 'anchorSamples' | 'anchorMatches'
  >,
): boolean {
  const repeatWindow = options?.repeatWindow ?? REPEAT_WINDOW;
  const minRepeats = options?.minRepeats ?? MIN_REPEATS;
  const dominanceRatio = options?.dominanceRatio ?? DOMINANCE_RATIO;
  const samples = options?.anchorSamples ?? ANCHOR_SAMPLES;
  const maxMatches = options?.anchorMatches ?? ANCHOR_MATCHES;

  const lastStart = text.length - repeatWindow;
  if (lastStart < 1) return false;

  const rejected: PeriodicRun[] = [];
  for (const start of anchorStarts(lastStart, samples)) {
    const anchor = text.slice(start, start + repeatWindow);
    let searchFrom = start + 1;
    for (let attempt = 0; attempt < maxMatches; attempt += 1) {
      const match = text.indexOf(anchor, searchFrom);
      if (match < 0) break;
      const period = match - start;
      searchFrom = match + 1;
      if (rejected.some((run) => run.left <= start && start < run.right && period % run.period === 0)) {
        continue;
      }
      const run = expandRun(text, start, period, repeatWindow);
      const covered = run.right - run.left;
      if (covered >= minRepeats * period && covered >= text.length * dominanceRatio) {
        return true;
      }
      rejected.push(run);
    }
  }
  return false;
}

export class RunawayRepetitionWatch {
  private readonly firstCheckCharacters: number;
  private readonly tailCharacters: number;
  private readonly checkOptions: Pick<
    RunawayRepetitionOptions,
    'repeatWindow' | 'minRepeats' | 'dominanceRatio' | 'anchorSamples' | 'anchorMatches'
  >;
  private parts: string[] = [];
  private characters = 0;
  private nextCheck: number;

  constructor(options?: RunawayRepetitionOptions) {
    this.firstCheckCharacters = options?.firstCheckCharacters ?? FIRST_CHECK_CHARACTERS;
    this.tailCharacters = options?.tailCharacters ?? Math.max(this.firstCheckCharacters * 4, TAIL_CHARACTERS);
    this.checkOptions = {
      ...(options?.repeatWindow !== undefined ? { repeatWindow: options.repeatWindow } : {}),
      ...(options?.minRepeats !== undefined ? { minRepeats: options.minRepeats } : {}),
      ...(options?.dominanceRatio !== undefined ? { dominanceRatio: options.dominanceRatio } : {}),
      ...(options?.anchorSamples !== undefined ? { anchorSamples: options.anchorSamples } : {}),
      ...(options?.anchorMatches !== undefined ? { anchorMatches: options.anchorMatches } : {}),
    };
    this.nextCheck = this.firstCheckCharacters;
  }

  /**
   * Feeds a streamed delta chunk. Returns `true` when runaway exact periodic
   * repetition is detected and the turn should be aborted.
   */
  feed(text: string): boolean {
    if (!text) return false;
    this.parts.push(text);
    this.characters += text.length;
    if (this.characters < this.nextCheck) return false;
    this.nextCheck = this.characters + Math.min(this.characters, this.tailCharacters);
    const tail = this.parts.join('').slice(-this.tailCharacters);
    this.parts = [tail];
    return isPeriodicRunDominated(tail, this.checkOptions);
  }

  reset(): void {
    this.parts = [];
    this.characters = 0;
    this.nextCheck = this.firstCheckCharacters;
  }
}
