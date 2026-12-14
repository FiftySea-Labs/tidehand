import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

/**
 * Static contract guard ensuring desktop popover/overflow menus consistently use
 * the `sm` (14px SVG in 16px x 16px slot) icon scale so leading icons and menu
 * item labels never misalign horizontally across rows.
 */
test('desktop popover menus use uniform sm icon slots and matching sigil box dimensions', () => {
  const sessionPopover = readFileSync(join(process.cwd(), 'src/renderer/features/bots/SessionPopover.tsx'), 'utf8');
  const sessionMenuBlock = sessionPopover.match(
    /<AnchoredMenuPortal[\s\S]*?class="session-row-more-menu"[\s\S]*?<\/AnchoredMenuPortal>/,
  )?.[0];
  assert.ok(sessionMenuBlock, 'Expected SessionPopover AnchoredMenuPortal block');
  for (const tag of sessionMenuBlock.match(/<Icon\b[^>]*\/>/g) ?? []) {
    assert.match(tag, /\bsize="sm"/, `SessionPopover menu icon must pass size="sm": ${tag}`);
  }

  const groupPopover = readFileSync(
    join(process.cwd(), 'src/renderer/features/groups/GroupSessionPopover.tsx'),
    'utf8',
  );
  const groupMenuBlock = groupPopover.match(
    /<AnchoredMenuPortal[\s\S]*?class="session-row-more-menu"[\s\S]*?<\/AnchoredMenuPortal>/,
  )?.[0];
  assert.ok(groupMenuBlock, 'Expected GroupSessionPopover AnchoredMenuPortal block');
  for (const tag of groupMenuBlock.match(/<Icon\b[^>]*\/>/g) ?? []) {
    assert.match(tag, /\bsize="sm"/, `GroupSessionPopover menu icon must pass size="sm": ${tag}`);
  }

  const runMenu = readFileSync(
    join(process.cwd(), 'src/renderer/shared/execution/run-detail/RunDetailActionBar.tsx'),
    'utf8',
  ).match(/<div class="run-more-menu"[\s\S]*?<\/div>\s*<\/Show>/)?.[0];
  assert.ok(runMenu, 'Expected run-more-menu block');
  for (const tag of runMenu.match(/<Icon\b[^>]*\/>/g) ?? []) {
    assert.match(tag, /\bsize="sm"/, `RunDetailActionBar menu icon must pass size="sm": ${tag}`);
  }

  const providerMenu = readFileSync(
    join(process.cwd(), 'src/renderer/features/settings/ProviderDetail.tsx'),
    'utf8',
  ).match(/class="action-popover provider-more-menu"[\s\S]*?<\/div>/)?.[0];
  assert.ok(providerMenu, 'Expected provider-more-menu block');
  for (const tag of providerMenu.match(/<Icon\b[^>]*\/>/g) ?? []) {
    assert.match(tag, /\bsize="sm"/, `ProviderDetail menu icon must pass size="sm": ${tag}`);
  }

  const automationMenu = readFileSync(
    join(process.cwd(), 'src/renderer/features/operations/EntityAutomationSection.tsx'),
    'utf8',
  ).match(/class="action-popover inspector-more-menu"[\s\S]*?<\/div>/)?.[0];
  assert.ok(automationMenu, 'Expected inspector-more-menu block');
  for (const tag of automationMenu.match(/<Icon\b[^>]*\/>/g) ?? []) {
    assert.match(tag, /\bsize="sm"/, `EntityAutomationSection menu icon must pass size="sm": ${tag}`);
  }

  const runtimeMenu = readFileSync(
    join(process.cwd(), 'src/renderer/features/settings/ModelRuntimes.tsx'),
    'utf8',
  ).match(/<div class="runtime-overflow-menu"[\s\S]*?<\/div>/)?.[0];
  assert.ok(runtimeMenu, 'Expected runtime-overflow-menu block');
  for (const tag of runtimeMenu.match(/<Icon\b[^>]*\/>/g) ?? []) {
    assert.match(tag, /\bsize="sm"/, `ModelRuntimes menu icon must pass size="sm": ${tag}`);
  }

  const composerCss = readFileSync(join(process.cwd(), 'src/renderer/features/bots/styles/composer.css'), 'utf8');
  assert.match(
    composerCss,
    /\.composer-plus-sigil\s*\{[^}]*width:\s*16px;[^}]*height:\s*16px;/s,
    '.composer-plus-sigil must match the 16px x 16px .icon--sm slot',
  );
});
