import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it } from 'node:test';
import { readCssBundle } from './helpers/read-css';

const ROOT = resolve(import.meta.dirname, '..');

describe('Cross-platform motion & reduced-motion contract', () => {
  it('zeroes both semantic --motion-* and legacy --duration-* tokens under reduced motion', () => {
    const tokens = readFileSync(resolve(ROOT, 'src/renderer/theme/tokens.css'), 'utf8');
    assert.match(tokens, /--ease-spring-calm:\s*linear\(/);
    assert.match(tokens, /--rim-l3:\s*inset 0 1px 0/);
    assert.match(tokens, /:root\[data-motion="reduce"\][\s\S]*?--motion-base:\s*0ms/);
    assert.match(tokens, /:root\[data-motion="reduce"\][\s\S]*?--motion-stage:\s*0ms/);
    assert.match(tokens, /:root\[data-motion="reduce"\][\s\S]*?--delay-loading-show:\s*0ms/);
    assert.match(tokens, /:root\[data-motion="reduce"\][\s\S]*?--duration-normal:\s*0ms/);
    assert.match(tokens, /@media\s*\(prefers-reduced-motion:\s*reduce\)[\s\S]*?--duration-normal:\s*0ms/);
  });

  it('has no stale data-reduce-motion selectors or undefined popoverReveal keyframes in Desktop CSS', () => {
    const executionCss = readCssBundle(resolve(ROOT, 'src/renderer/shared/execution/execution.css'));
    assert.doesNotMatch(executionCss, /data-reduce-motion/);
    assert.match(executionCss, /:root\[data-motion="reduce"\]/);

    const workspaceCss = readFileSync(resolve(ROOT, 'src/renderer/app/workspace/workspace.css'), 'utf8');
    assert.doesNotMatch(workspaceCss, /popoverReveal/);
    assert.match(workspaceCss, /popoverFloatIn/);
  });

  it('respects theme.reduceMotion across Mobile animated components', () => {
    const mobileFiles = [
      'apps/mobile/src/components/FloatingGlassTabBar.tsx',
      'apps/mobile/src/components/AnchoredHeaderMenu.tsx',
      'apps/mobile/src/components/ConnectionDot.tsx',
      'apps/mobile/src/components/ImageGenerationBlock.tsx',
      'apps/mobile/src/components/KeyboardAwareBottomSheet.tsx',
      'apps/mobile/src/components/RunActivityPanel.tsx',
      'apps/mobile/src/components/StreamingIndicator.tsx',
      'apps/mobile/src/components/TactilePressable.tsx',
    ];
    for (const rel of mobileFiles) {
      const src = readFileSync(resolve(ROOT, rel), 'utf8');
      assert.match(src, /reduceMotion/, `${rel} must honor theme.reduceMotion`);
    }
  });
});
