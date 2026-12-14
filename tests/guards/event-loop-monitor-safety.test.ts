import { doesNotMatch, match } from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

const REPO_ROOT = join(import.meta.dirname, '..', '..');

test('Core host avoids native monitorEventLoopDelay and uses rollback-safe event loop monitor', () => {
  const hostSource = readFileSync(join(REPO_ROOT, 'src/main/core/host.ts'), 'utf8');
  doesNotMatch(
    hostSource,
    /\bmonitorEventLoopDelay\b/,
    'host.ts must not call native perf_hooks.monitorEventLoopDelay (aborts on monotonic clock rollback)',
  );
  match(
    hostSource,
    /\bcreateEventLoopDelayMonitor\b/,
    'host.ts must use createEventLoopDelayMonitor from ./event-loop-monitor',
  );
});
