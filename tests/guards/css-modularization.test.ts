import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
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

  // Narrow-screen settings navigation grid lives authoritatively in settings-overview.css,
  // never overridden by an obsolete flex rule in settings.css regardless of import order.
  const settingsOverviewCss = readCssBundle(resolve(ROOT, 'src/renderer/features/settings/settings-overview.css'));
  assert.doesNotMatch(settingsCss, /@media\s*\(max-width:\s*900px\)\s*\{[^@]*\.settings-nav\s*\{[^}]*display:\s*flex/s);
  assert.match(
    settingsOverviewCss,
    /@media\s*\(max-width:\s*900px\)\s*\{[^@]*\.settings-nav\s*\{[^}]*display:\s*grid/s,
  );

  // Settings, bots, library, and groups styles must only reference defined semantic CSS tokens (no --ink / --line-strong / --accent-soft / --danger).
  const libraryCss = readCssBundle(resolve(ROOT, 'src/renderer/features/library/library.css'));
  assert.doesNotMatch(settingsCss, /var\(--ink\)|var\(--line-strong\)|var\(--accent-soft\)|var\(--danger\)/);
  assert.doesNotMatch(botsCss, /var\(--danger\)/);
  assert.doesNotMatch(libraryCss, /var\(--danger\)/);

  // Rich composer suppresses inner focus-visible ring (outer dock halo handles focus) and uses muted disabled placeholder.
  const richComposerCss = readCssBundle(resolve(ROOT, 'src/renderer/shared/composer/rich-composer.css'));
  assert.match(richComposerCss, /\.rich-composer-editor:focus-visible\s*\{[^}]*outline:\s*none;/s);
  assert.match(richComposerCss, /\.rich-composer-editor\.is-empty::before\s*\{[^}]*color:\s*var\(--text-disabled\);/s);

  // Sidebar folder action buttons keep icons bounded inside the 22x22 control and use defined --status-danger.
  const groupsCss = readCssBundle(resolve(ROOT, 'src/renderer/features/groups/groups.css'));
  assert.match(groupsCss, /\.sidebar-folder-action-btn\s+\.icon\s*\{[^}]*width:\s*14px;[^}]*height:\s*14px;/s);
  assert.doesNotMatch(groupsCss, /var\(--danger\)/);

  // Renderer entrypoint must import base.css before App so component stylesheets win cascade order.
  const rendererEntry = readFileSync(resolve(ROOT, 'src/renderer/index.tsx'), 'utf8');
  const baseCssIdx = rendererEntry.indexOf("import './ui/base.css';");
  const appImportIdx = Math.max(
    rendererEntry.indexOf("import('./app/App')"),
    rendererEntry.indexOf("import { App } from './app/App';"),
  );
  assert.ok(baseCssIdx !== -1, 'src/renderer/index.tsx must import ./ui/base.css');
  assert.ok(appImportIdx !== -1, 'src/renderer/index.tsx must import App');
  assert.ok(baseCssIdx < appImportIdx, './ui/base.css must be imported before App in src/renderer/index.tsx');
});
