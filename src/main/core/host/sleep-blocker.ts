import type { SleepPreventionMode } from '../../../shared/settings-places';
import type { PowerBlocker } from '../../remote';

export interface SleepBlockerEvaluation {
  mode: SleepPreventionMode;
  awake: boolean;
  closed: boolean;
  executingRuns: number;
}

/**
 * Pure policy evaluation for whether the host should hold an OS idle-sleep
 * prevention assertion (`prevent-app-suspension`).
 *
 * - `'off'`: never hold
 * - `'during_runs'`: hold only while at least one run is actively executing
 * - `'always'`: hold whenever the host is awake and not closed
 */
export function shouldHoldSleepBlocker(state: SleepBlockerEvaluation): boolean {
  if (state.closed || !state.awake) return false;
  if (state.mode === 'always') return true;
  if (state.mode === 'during_runs') return state.executingRuns > 0;
  return false;
}

export interface SleepBlockerControllerDeps {
  powerBlocker?: PowerBlocker;
  getMode: () => SleepPreventionMode;
  isAwake: () => boolean;
  isClosed: () => boolean;
  countExecutingRuns: () => number;
}

/**
 * Coordinates the Electron `powerSaveBlocker('prevent-app-suspension')` handle
 * for desktop sleep prevention across cold start, mode changes, run transitions,
 * system suspend/resume, and shutdown.
 */
export function createSleepBlockerController(deps: SleepBlockerControllerDeps) {
  let blockerId: number | undefined;

  function isActive(): boolean {
    if (blockerId === undefined || !deps.powerBlocker) return false;
    try {
      return deps.powerBlocker.isStarted(blockerId);
    } catch {
      return false;
    }
  }

  function release(): void {
    if (blockerId === undefined || !deps.powerBlocker) return;
    const id = blockerId;
    blockerId = undefined;
    try {
      if (deps.powerBlocker.isStarted(id)) {
        deps.powerBlocker.stop(id);
      }
    } catch {
      // Ignore power blocker errors in headless/test runs.
    }
  }

  function reconcile(): void {
    if (!deps.powerBlocker) return;
    const shouldHold = shouldHoldSleepBlocker({
      mode: deps.getMode(),
      awake: deps.isAwake(),
      closed: deps.isClosed(),
      executingRuns: deps.countExecutingRuns(),
    });
    if (shouldHold) {
      try {
        if (blockerId === undefined || !deps.powerBlocker.isStarted(blockerId)) {
          blockerId = deps.powerBlocker.start('prevent-app-suspension');
        }
      } catch {
        // Ignore power blocker errors in headless/test runs.
      }
    } else {
      release();
    }
  }

  return {
    isActive,
    reconcile,
    release,
  };
}
