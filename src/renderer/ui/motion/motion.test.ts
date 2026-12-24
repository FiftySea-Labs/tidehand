import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { isSoftwareWebGLRenderer } from './ambient-gate';
import { isReducedMotion } from './reduced-motion';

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
});
