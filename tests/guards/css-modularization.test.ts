import assert from 'node:assert/strict';
import test from 'node:test';
import { resolve } from 'node:path';
import { readCssBundle } from '../helpers/read-css';

const ROOT = resolve(import.meta.dirname, '../..');

test('modularized desktop CSS entrypoints resolve cleanly without dead legacy collisions', () => {
  const botsCss = readCssBundle(resolve(ROOT, 'src/renderer/features/bots/bots.css'));
  const settingsCss = readCssBundle(resolve(ROOT, 'src/renderer/features/settings/settings.css'));
  const executionCss = readCssBundle(resolve(ROOT, 'src/renderer/shared/execution/execution.css'));
  const appCss = readCssBundle(resolve(ROOT, 'src/renderer/app/app.css'));

  // All modular bundles should expand to substantial non-empty stylesheets.
  assert.ok(botsCss.length > 50_000);
  assert.ok(settingsCss.length > 50_000);
  assert.ok(executionCss.length > 50_000);
  assert.ok(appCss.length > 20_000);

  // Dead legacy avatar classes must not bleed into AvatarPicker's avatar.css tokens.
  assert.doesNotMatch(botsCss, /\.avatar-harbor\b|\.avatar-atlas\b|\.avatar-quill\b/);
  assert.doesNotMatch(botsCss, /\.avatar-tone-coral\b|\.avatar-tone-picker\b|\.tone-swatch\b/);

  // .turn-diff-hunk-header & .turn-diff-hunk-revert live authoritatively in execution.css, not app.css.
  assert.doesNotMatch(appCss, /\.turn-diff-hunk-header\b/);
  assert.match(executionCss, /\.turn-diff-hunk-header\s*\{[^}]*justify-content:\s*space-between;/s);
  assert.match(executionCss, /\.turn-diff-hunk-revert\s*\{/);

  // Dead legacy status dot & FTS classes are removed while active .host-dot-local stays intact.
  assert.match(appCss, /\.host-dot-local\s*\{/);
  assert.doesNotMatch(appCss, /\.host-dot-lan\b|\.host-dot-relay\b|\.host-dot-warn\b/);
  assert.doesNotMatch(appCss, /\.search-fts-entry\b/);
});
