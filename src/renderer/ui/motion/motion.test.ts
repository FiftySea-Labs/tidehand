import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { isSoftwareWebGLRenderer } from './ambient-gate';
import { isReducedMotion } from './reduced-motion';
import { isComposerTypingRecently, markComposerTyping } from './typing-activity';
import { isCrossRouteTransition, runMainStageTransition } from './view-transition';

describe('ui/motion pure helpers', () => {
  it('detects software WebGL renderer strings accurately', () => {
    assert.equal(isSoftwareWebGLRenderer('Google SwiftShader'), true);
    assert.equal(isSoftwareWebGLRenderer('llvmpipe (LLVM 15.0.7, 256 bits)'), true);
    assert.equal(isSoftwareWebGLRenderer('Microsoft Basic Render Driver'), true);
    assert.equal(isSoftwareWebGLRenderer('ANGLE (Apple, ANGLE Metal Renderer: Apple M3 Max)'), false);
    assert.equal(isSoftwareWebGLRenderer(''), false);
    assert.equal(isSoftwareWebGLRenderer(undefined), false);
  });

  it('defaults isReducedMotion to false outside browser DOM', () => {
    assert.equal(isReducedMotion(), false);
  });

  it('tracks recent composer typing within decay window', () => {
    markComposerTyping(1_000);
    assert.equal(isComposerTypingRecently(350, 1_200), true);
    assert.equal(isComposerTypingRecently(350, 1_350), true);
    assert.equal(isComposerTypingRecently(350, 1_400), false);
  });

  it('classifies cross-route transitions strictly across top-level sections and skips intra-section switches', () => {
    assert.equal(isCrossRouteTransition('#/bots/bot-1', 'flows/flow-1'), true);
    assert.equal(isCrossRouteTransition('#/bots/bot-1', 'settings/general'), true);
    assert.equal(isCrossRouteTransition('#/inbox', 'bots/bot-1'), true);
    // Intra-section conversation & workspace switches skip View Transitions for instant response.
    assert.equal(isCrossRouteTransition('#/bots/bot-1', 'bots/bot-2'), false);
    assert.equal(isCrossRouteTransition('#/bots/bot-1/sess-1', 'bots/bot-1/sess-2'), false);
    assert.equal(isCrossRouteTransition('#/bots/bot-1', 'bots/bot-1/sess-1'), false);
    assert.equal(isCrossRouteTransition('#/bots/bot-1/sess-1', 'bots/bot-1/new'), false);
    assert.equal(isCrossRouteTransition('#/home', 'bots/bot-1'), false);
    assert.equal(isCrossRouteTransition('#/groups/g-1', 'groups/g-2'), false);
    assert.equal(isCrossRouteTransition('#/projects/p-1', 'projects/p-2'), false);
    assert.equal(isCrossRouteTransition('#/settings/general?target=foo', 'settings/general?target=bar'), false);
    assert.equal(isCrossRouteTransition('#/settings/general', 'settings/models'), false);
    assert.equal(isCrossRouteTransition('', 'bots/bot-1'), false);

    let ran = false;
    runMainStageTransition(() => {
      ran = true;
    });
    assert.equal(ran, true);
  });
});
