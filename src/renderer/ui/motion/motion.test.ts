import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { isSoftwareWebGLRenderer } from './ambient-gate';
import { isReducedMotion } from './reduced-motion';
import { isComposerTypingRecently, markComposerTyping } from './typing-activity';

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
});
