import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it } from 'node:test';

const ROOT = resolve(import.meta.dirname, '../..');

describe('Kinetic Stone motion & reduced-motion guard', () => {
  it('prevents stale data-reduce-motion and data-motion="reduced" regressions', () => {
    const flowBuilderCss = readFileSync(resolve(ROOT, 'src/renderer/features/flows/builder/flow-builder.css'), 'utf8');
    assert.doesNotMatch(flowBuilderCss, /data-reduce-motion/);
    assert.match(flowBuilderCss, /:root\[data-motion="reduce"\]/);

    const settingsOverviewCss = readFileSync(
      resolve(ROOT, 'src/renderer/features/settings/settings-overview.css'),
      'utf8',
    );
    assert.doesNotMatch(settingsOverviewCss, /data-motion="reduced"/);
    assert.match(settingsOverviewCss, /:root\[data-motion="reduce"\]/);

    const settingsAnchorTs = readFileSync(resolve(ROOT, 'src/renderer/features/settings/search/anchor.ts'), 'utf8');
    assert.doesNotMatch(settingsAnchorTs, /dataset\.motion\s*===\s*['"]reduced['"]/);
  });

  it('wires ambient power gate and L3 rim highlight tokens cleanly', () => {
    const motionCss = readFileSync(resolve(ROOT, 'src/renderer/ui/motion/motion.css'), 'utf8');
    assert.match(motionCss, /:root\[data-ambient-paused="true"\]/);
    assert.match(motionCss, /:root\[data-gpu-fallback="true"\]/);
    assert.match(motionCss, /var\(--rim-l3\)/);
  });
});
